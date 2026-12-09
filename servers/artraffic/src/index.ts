import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const UA = "PublicMcpArTraffic/1.0 (Cloudflare Worker; public traffic tools)";
const BASE = "https://layers.idrivearkansas.com";
const SOURCE = "ARDOT / IDrive Arkansas (idrivearkansas.com)";
class UserError extends Error {}

const REGIONS: Record<string, string[]> = {
  nwa: ["Benton", "Washington", "Madison", "Carroll"],
  "river valley": ["Crawford", "Sebastian", "Franklin", "Johnson", "Logan", "Pope", "Yell"],
  central: ["Pulaski", "Saline", "Faulkner", "Lonoke", "Perry", "Grant", "Jefferson", "White"],
};

type Feat = { properties: Record<string, any>; geometry?: { type: string; coordinates: any } | null };

async function layer(name: string): Promise<{ feats: Feat[]; updated: string | null }> {
  const res = await fetch(`${BASE}/${name}.geojson`, { headers: { "User-Agent": UA, Accept: "application/json" }, cf: { cacheTtl: 60 } } as RequestInit);
  if (!res.ok) throw new UserError(`IDrive Arkansas ${name} error ${res.status}`);
  const j: any = await res.json();
  return { feats: j.features ?? [], updated: res.headers.get("last-modified") };
}

const toCT = (s: string | null) => {
  if (!s) return null;
  const d = new Date(s);
  if (isNaN(+d)) return s;
  return d.toLocaleString("sv-SE", { timeZone: "America/Chicago" }).slice(0, 16) + " CT";
};

type Filt = { region?: string; route?: string; county?: string };

function routeMatcher(route?: string) {
  if (!route) return null;
  const r = route.trim().toUpperCase().replace(/\s+/g, " ");
  const m = /^(I|INTERSTATE|US|U\.S\.|HWY|HIGHWAY|AR|SH|STATE|SR)?[\s-]*(\d{1,4}[A-Z]?)\b/.exec(r);
  if (!m) throw new UserError(`Unrecognized route "${route}". Try "I-49", "US 62", or "AR 112".`);
  const pre = m[1] ?? "";
  const kind = /^I/.test(pre) ? "Interstate" : /^U/.test(pre) ? "US" : /^(AR|SH|STATE|SR)$/.test(pre) ? "State" : null;
  const num = m[2];
  return (p: Record<string, any>) => {
    if (String(p.route ?? "").toUpperCase() !== num) return false;
    if (!kind) return true;
    const rt = String(p.route_type ?? "");
    if (rt) return rt === kind;
    const name = String(p.short_route_name ?? p.route_name ?? "").toUpperCase();
    return kind === "Interstate" ? name.startsWith("I") : kind === "US" ? name.startsWith("U") : !name.startsWith("I") && !name.startsWith("U");
  };
}

function filterer(f: Filt) {
  let counties: string[] | null = null;
  if (f.region) {
    const key = f.region.trim().toLowerCase().replace(/^northwest arkansas$/, "nwa");
    if (key !== "statewide" && key !== "arkansas" && key !== "ar") {
      counties = REGIONS[key] ?? null;
      if (!counties) throw new UserError(`Unknown region "${f.region}". Use NWA, River Valley, Central, or statewide (or pass county).`);
    }
  }
  if (f.county) counties = [f.county.trim().replace(/\s+county$/i, "")];
  const cset = counties?.map((c) => c.toLowerCase());
  const rm = routeMatcher(f.route);
  return (p: Record<string, any>) =>
    (!cset || cset.includes(String(p.county_name ?? p.county_nam ?? "").toLowerCase())) && (!rm || rm(p));
}

const pt = (g: Feat["geometry"]) => (g?.type === "Point" && Array.isArray(g.coordinates) ? [+(+g.coordinates[1]).toFixed(5), +(+g.coordinates[0]).toFixed(5)] : null);
const clean = (s: unknown, n = 240) => {
  if (typeof s !== "string") return null;
  const t = s.replace(/\s+/g, " ").trim();
  return t ? (t.length > n ? t.slice(0, n) + "…" : t) : null;
};
const lanes = (p: any) => p.lanes_closed ?? (Array.isArray(p.lanes) ? p.lanes.join(", ") : p.lanes) ?? null;
const mm = (p: any) => (p.beg_mile_marker != null && p.beg_mile_marker !== "" ? (p.end_mile_marker != null && p.end_mile_marker !== p.beg_mile_marker ? `MM ${p.beg_mile_marker}-${p.end_mile_marker}` : `MM ${p.beg_mile_marker}`) : null);
const rname = (p: any) => p.short_route_name ?? p.route_name ?? (p.route_type === "Interstate" ? `I-${p.route}` : p.route_type === "US" ? `US ${p.route}` : `AR ${p.route}`);
const strip = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ""));

const ok = (obj: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(obj) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) }] });
const wrap = <A,>(fn: (a: A) => Promise<unknown>) => async (a: A) => { try { return ok(await fn(a)); } catch (e) { return fail(e); } };

const filtArgs = {
  region: z.string().max(40).optional().describe("NWA (Benton/Washington/Madison/Carroll), River Valley, Central, or statewide (default)"),
  route: z.string().max(20).optional().describe("e.g. I-49, US 62, AR 112, or just 49"),
  county: z.string().max(40).optional().describe("County name, e.g. Washington"),
  limit: z.number().int().min(1).max(100).optional().describe("Max rows, default 40"),
};
type FA = Filt & { limit?: number };

function createServer() {
  const server = new McpServer({ name: "ar-traffic", version: "1.0.0" });

  server.registerTool("incidents", {
    description: "Current Arkansas traffic incidents (crashes, fires, debris, etc.) plus unplanned lane closures, from ARDOT IDrive Arkansas. Filter by region/route/county.",
    inputSchema: filtArgs,
  }, wrap(async (a: FA) => {
    const keep = filterer(a);
    const [cp, lc] = await Promise.all([layer("closures_points"), layer("laneclosures_points")]);
    const rows: any[] = [];
    for (const f of cp.feats) {
      const p = f.properties;
      if (p.closure_type !== "incident" || !keep(p)) continue;
      rows.push(strip({ kind: "incident", route: rname(p), county: p.county_name, location: clean(p.location ?? p.route_location_name), near: p.nearest_city, dir: p.travel_direction_name,
        type: p.reason_name ?? p.reason, lanes: lanes(p), impact: clean(p.travel_impact), desc: clean(p.description), status: "Active",
        start: p.closed_date ?? p.date_closed, updated: p.updated_at_time, latlon: pt(f.geometry) }));
    }
    for (const f of lc.feats) {
      const p = f.properties;
      if (p.unexpected !== "yes" || !keep(p)) continue;
      rows.push(strip({ kind: "unplanned_lane_closure", route: rname(p), county: p.county_name, location: clean(p.route_location_name) ?? mm(p), dir: p.travel_direction_name,
        type: "Lane closure", lanes: lanes(p), impact: clean(p.travel_impact), desc: clean(p.description), status: "Active",
        start: p.closure_starts ?? p.closed_date, end: p.closure_ends, updated: p.updated_date, latlon: pt(f.geometry) }));
    }
    const lim = a.limit ?? 40;
    return { source: SOURCE, last_updated: toCT(cp.updated), count: rows.length, incidents: rows.slice(0, lim), ...(rows.length > lim ? { truncated: true } : {}) };
  }));

  server.registerTool("closures", {
    description: "Arkansas road closures (full closures, bridge/flood/construction) and lane closures/restrictions from ARDOT IDrive Arkansas. Filter by region/route/county; lane closures split current vs scheduled.",
    inputSchema: {
      ...filtArgs,
      include_lane_closures: z.boolean().optional().describe("Default true"),
      include_scheduled: z.boolean().optional().describe("Include lane closures that start in the future. Default false"),
    },
  }, wrap(async (a: FA & { include_lane_closures?: boolean; include_scheduled?: boolean }) => {
    const keep = filterer(a);
    const wantLane = a.include_lane_closures !== false;
    const [cp, lc] = await Promise.all([layer("closures_points"), wantLane ? layer("laneclosures_points") : Promise.resolve(null)]);
    const now = Date.now();
    const road: any[] = [];
    for (const f of cp.feats) {
      const p = f.properties;
      if (p.closure_type === "incident" || !keep(p)) continue;
      road.push(strip({ kind: "road_closure", route: rname(p), county: p.county_name, location: clean(p.route_location_name ?? p.location) ?? (p.begin_log !== "" ? `log ${p.begin_log}-${p.end_log}` : null),
        dir: p.travel_direction_name, reason: p.reason_name ?? p.reason, lanes: lanes(p), detour: p.detour === "Yes" ? clean(p.detour_info, 300) ?? "Yes" : null,
        impact: clean(p.travel_impact), desc: clean(p.description), status: "Closed", start: p.closure_starts ?? p.date_closed, end: p.closure_ends, updated: p.updated_at_time,
        miles: p.closure_length || null, latlon: pt(f.geometry) }));
    }
    const lane: any[] = [];
    let scheduled = 0;
    for (const f of lc?.feats ?? []) {
      const p = f.properties;
      if (!keep(p)) continue;
      const st = p.closure_starts ? Date.parse(String(p.closure_starts).replace(" ", "T") + "-05:00") : NaN;
      const future = !isNaN(st) && st > now;
      if (future) { scheduled++; if (!a.include_scheduled) continue; }
      lane.push(strip({ kind: p.restriction_only ? "restriction" : "lane_closure", route: rname(p), county: p.county_name, location: clean(p.route_location_name) ?? mm(p), dir: p.travel_direction_name,
        lanes: lanes(p), hours: p.closure_hours, days: p.effective_dates_name, reason: clean(p.description, 200), impact: clean(p.travel_impact),
        width_limit: p.max_width_load_string, clearance: p.vertical_clearance_string, status: future ? "Scheduled" : "Active",
        start: p.closure_starts, end: p.closure_ends, updated: p.updated_date, job: p.job_number, latlon: pt(f.geometry) }));
    }
    const lim = a.limit ?? 40;
    const all = [...road, ...lane];
    return {
      source: SOURCE, last_updated: toCT(cp.updated), road_closures: road.length, lane_closures: lane.length,
      ...(scheduled && !a.include_scheduled ? { scheduled_hidden: scheduled } : {}),
      items: all.slice(0, lim), ...(all.length > lim ? { truncated: true } : {}),
    };
  }));

  return server;
}

const mcp = createMcpHandler(createServer, {
  // Allow the public status page (https://mcp-dash.pages.dev) to probe /mcp from the browser.
  corsOptions: { origin: "https://mcp-dash.pages.dev" },
});

export default {
  async fetch(request: Request, env: unknown, ctx: ExecutionContext) {
    const url = new URL(request.url);
    { const cf: any = (request as any).cf || {}; console.log(JSON.stringify({ip: request.headers.get("cf-connecting-ip"), country: cf.country ?? null, asn: cf.asn ?? null, ua: request.headers.get("user-agent"), method: request.method, path: url.pathname, t: new Date().toISOString()})); }
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) return mcp(request, env, ctx);
    if (url.pathname === "/" || url.pathname === "") return new Response("Arkansas traffic MCP (data: ARDOT / IDrive Arkansas). Connect at /mcp", { status: 200 });
    return new Response("Not found", { status: 404 });
  },
};
