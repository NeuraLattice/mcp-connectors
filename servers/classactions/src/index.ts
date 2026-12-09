import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { parseTca, merge, type Raw, type Settlement, type TcaPost } from "./parse";

// Free plan only: Cache API + in-memory, ~30 min TTL. No KV, no secrets, no personal data.
const TTL = 1800;
const TIMEOUT_MS = 15000;

type Src = { name: string; url: string; kind: "tca-json" };
const TCA_API = "https://topclassactions.com/wp-json/wp/v2/posts?categories=18&per_page=100&_fields=id,date,modified,link,title,content";
const SOURCES: Src[] = [
  { name: "topclassactions.com", url: TCA_API, kind: "tca-json" },
];

const todayCT = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());

async function timedFetch(url: string) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { headers: { Accept: url.includes("wp-json") ? "application/json" : "text/html" }, signal: ac.signal });
  } catch (e) { throw new Error(ac.signal.aborted ? "timeout" : String((e as Error)?.message ?? e)); }
  finally { clearTimeout(t); }
}

// Fetch + parse one source; cache the compact parsed rows (not the multi-MB raw body).
const mem = new Map<string, { at: number; rows: Raw[] }>();
const via = new Map<string, string>();
async function loadSource(s: Src, ctx?: ExecutionContext): Promise<Raw[]> {
  const hit = mem.get(s.name);
  if (hit && Date.now() - hit.at < TTL * 1000) { via.set(s.name, "memory"); return hit.rows; }
  const cache = (caches as any).default as Cache;
  const key = new Request(`https://mcp-classactions.cache/v2?src=${encodeURIComponent(s.name)}`);
  const c = await cache.match(key).catch(() => undefined);
  if (c) { const rows = (await c.json()) as Raw[]; mem.set(s.name, { at: Date.now(), rows }); via.set(s.name, "edge-cache"); return rows; }
  via.set(s.name, "origin");
  let rows: Raw[] = [];
  if (s.kind === "tca-json") {
    const pages: TcaPost[] = [];
    for (let page = 1; page <= 3; page++) {
      const res = await timedFetch(`${s.url}&page=${page}`);
      if (res.status === 400 && page > 1) break; // past the last page
      const ctype = res.headers.get("content-type") ?? "";
      if (!res.ok || !ctype.includes("json")) throw new Error(`HTTP ${res.status}${ctype.includes("html") ? " (bot challenge/HTML)" : ""}`);
      const batch = (await res.json()) as TcaPost[];
      pages.push(...batch);
      if (+(res.headers.get("x-wp-totalpages") ?? 1) <= page) break;
    }
    rows = pages.map(parseTca);
  }
  if (!rows.length) throw new Error("no items parsed");
  mem.set(s.name, { at: Date.now(), rows });
  const p = cache.put(key, new Response(JSON.stringify(rows), { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${TTL}` } })).catch(() => {});
  ctx ? ctx.waitUntil(p) : await p;
  return rows;
}

let merged: { at: number; items: Settlement[]; notes: string[]; sources: string[]; fetched?: string } | null = null;
async function load(ctx?: ExecutionContext) {
  if (merged && Date.now() - merged.at < TTL * 1000) return { ...merged, fetched: "memory" };
  const res = await Promise.allSettled(SOURCES.map((s) => loadSource(s, ctx)));
  const raws: Raw[] = []; const notes: string[] = []; const used: string[] = [];
  res.forEach((r, i) => {
    if (r.status === "fulfilled") { raws.push(...r.value); used.push(`${SOURCES[i].name} (${r.value.length})`); }
    else notes.push(`${SOURCES[i].name} unavailable: ${(r.reason as Error)?.message ?? r.reason}`);
  });
  if (!raws.length) throw new Error(notes.join("; "));
  const items = await merge(raws, todayCT());
  merged = { at: Date.now(), items, notes, sources: used, fetched: SOURCES.map((x) => `${x.name}:${via.get(x.name) ?? "?"}`).join(",") };
  if (notes.some((n) => n.includes("unavailable"))) merged.at = Date.now() - (TTL - 120) * 1000; // retry failed source in ~2 min
  return merged;
}

const row = (s: Settlement) => ({
  id: s.id, title: s.title, claim_deadline: s.claim_deadline, status: s.status,
  payout_estimate: s.payout_estimate, proof_required: s.proof_required, no_proof: s.no_proof, ...(s.proof_inferred ? { proof_inferred: true } : {}),
  ...(s.states.length ? { states: s.states } : {}), admin_claim_url: s.admin_claim_url,
});

const ok = (obj: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(obj) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) }] });
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

type ListArgs = { status?: "open" | "all"; no_proof_only?: boolean; state?: string; deadline_before?: string; deadline_after?: string; query?: string; limit?: number };

function createServer(ctx?: ExecutionContext) {
  const server = new McpServer({ name: "class-action-settlements", version: "1.0.0" });
  server.registerTool(
    "list_settlements",
    {
      description: "Open class-action settlements from Top Class Actions (WP API), deduped. Compact rows; use get_settlement(id) for full detail. Open items sorted by claim deadline ascending (no-deadline last). status=closed when the deadline has passed (CT). state=XX keeps settlements with no detected state limit plus those limited to XX (state detection is heuristic). Read-only, cached ~30 min.",
      inputSchema: {
        status: z.enum(["open", "all"]).optional().describe("open (default) or all"),
        no_proof_only: z.boolean().optional().describe("Only claims needing no proof/documentation. proof_inferred=true rows came from 'N/A'-style wording; confirm on the admin site."),
        state: z.string().regex(/^[A-Za-z]{2}$/).optional().describe("2-letter state code, e.g. AR"),
        deadline_before: ymd.optional().describe("Claim deadline on/before YYYY-MM-DD"),
        deadline_after: ymd.optional().describe("Claim deadline on/after YYYY-MM-DD"),
        query: z.string().max(100).optional().describe("Text match on title/eligibility/case"),
        limit: z.number().int().min(1).max(50).optional().describe("1-50, default 20"),
      },
    },
    async (a: ListArgs) => {
      try {
        const d = await load(ctx);
        let xs = d.items;
        if ((a.status ?? "open") === "open") xs = xs.filter((s) => s.status === "open");
        if (a.no_proof_only) xs = xs.filter((s) => s.no_proof);
        if (a.state) { const st = a.state.toUpperCase(); xs = xs.filter((s) => !s.states.length || s.states.includes(st)); }
        if (a.deadline_before) xs = xs.filter((s) => s.claim_deadline && s.claim_deadline <= a.deadline_before!);
        if (a.deadline_after) xs = xs.filter((s) => s.claim_deadline && s.claim_deadline >= a.deadline_after!);
        if (a.query) {
          const terms = a.query.toLowerCase().split(/\s+/).filter(Boolean);
          xs = xs.filter((s) => { const h = `${s.title} ${s.who_qualifies ?? ""} ${s.case_name ?? ""}`.toLowerCase(); return terms.every((t) => h.includes(t)); });
        }
        xs = [...xs].sort((x, y) => (x.status === y.status ? 0 : x.status === "open" ? -1 : 1) || (x.claim_deadline ?? "9999").localeCompare(y.claim_deadline ?? "9999"));
        const limit = a.limit ?? 20;
        return ok({ total_matches: xs.length, returned: Math.min(limit, xs.length), as_of: todayCT(), sources: d.sources, cache: d.fetched, ...(d.notes.length ? { notes: d.notes } : {}), items: xs.slice(0, limit).map(row) });
      } catch (e) { return fail(e); }
    }
  );
  server.registerTool(
    "get_settlement",
    { description: "Full detail for one settlement by id from list_settlements: deadline, official admin/claim URL, article URL(s), who qualifies (incl. state/date limits), payout, proof, status, posted/updated date, case name, sources.", inputSchema: { id: z.string().min(3).max(40) } },
    async (a: { id: string }) => {
      try {
        const d = await load(ctx);
        const s = d.items.find((x) => x.id === a.id.trim());
        if (!s) return fail(new Error(`id not found: ${a.id} (lists refresh every ~30 min; re-run list_settlements)`));
        return ok(s);
      } catch (e) { return fail(e); }
    }
  );
  return server;
}

export default {
  async fetch(request: Request, env: unknown, ctx: ExecutionContext) {
    const url = new URL(request.url);
    { const cf: any = (request as any).cf || {}; console.log(JSON.stringify({ip: request.headers.get("cf-connecting-ip"), country: cf.country ?? null, asn: cf.asn ?? null, ua: request.headers.get("user-agent"), method: request.method, path: url.pathname, t: new Date().toISOString()})); }
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      const mcp = createMcpHandler(() => createServer(ctx), { corsOptions: { origin: "https://mcp-dash.pages.dev" } });
      return mcp(request, env, ctx);
    }
    if (url.pathname === "/" || url.pathname === "") return new Response("Class-Action Settlements MCP (read-only). Connect at /mcp", { status: 200 });
    return new Response("Not found", { status: 404 });
  },
};
