import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Neutral identifier per Nominatim usage policy (no personal data).
const UA = "mcp-osm/1.0 (+https://github.com/NeuraLattice/mcp-connectors)";
const REFERER = "https://github.com/NeuraLattice/mcp-connectors";
const ATTR = "Data © OpenStreetMap contributors (ODbL)";

class UserError extends Error {}

// ---- per-isolate throttle: at most 1 request/sec per upstream ----
const nextSlot: Record<string, number> = {};
async function throttle(upstream: string) {
  const now = Date.now();
  const slot = Math.max(now, nextSlot[upstream] ?? 0);
  nextSlot[upstream] = slot + 1000;
  const wait = slot - now;
  if (wait > 8000) throw new UserError(`${upstream} is busy (rate limit 1 req/sec). Try again in a few seconds.`);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

// ---- Cache API wrapper for identical queries ----
async function cachedJson(
  upstream: string, key: string, ttl: number, ctx: ExecutionContext,
  doFetch: () => Promise<Response>,
): Promise<any> {
  const cache = (caches as any).default as Cache;
  const ck = new Request(`https://mcp-osm.cache/${upstream}?k=${encodeURIComponent(key)}`);
  const hit = await cache.match(ck);
  if (hit) return hit.json();
  await throttle(upstream);
  let res: Response;
  try { res = await doFetch(); } catch (e) {
    throw new UserError(`${upstream} request failed: ${e instanceof Error ? e.message : e}`);
  }
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = null; }
  if (!res.ok || body == null) throw new UserError(`${upstream} error ${res.status}: ${text.slice(0, 200)}`);
  ctx.waitUntil(cache.put(ck, new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttl}` },
  })));
  return body;
}

const hdrs = { "User-Agent": UA, Referer: REFERER, Accept: "application/json" };

// ---- helpers ----
const r = (v: number, d = 5) => Math.round(v * 10 ** d) / 10 ** d;
function haversineM(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 6371008.8, toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function fmtDur(s: number) {
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

// Common words -> OSM tag filters.
const CATS: Record<string, string[]> = {
  coffee: ['["amenity"="cafe"]', '["shop"="coffee"]'], cafe: ['["amenity"="cafe"]'],
  restaurant: ['["amenity"="restaurant"]'], food: ['["amenity"~"^(restaurant|fast_food|cafe)$"]'],
  fast_food: ['["amenity"="fast_food"]'], bar: ['["amenity"~"^(bar|pub)$"]'], pub: ['["amenity"="pub"]'],
  gas: ['["amenity"="fuel"]'], fuel: ['["amenity"="fuel"]'], ev: ['["amenity"="charging_station"]'],
  charging: ['["amenity"="charging_station"]'], parking: ['["amenity"="parking"]'],
  grocery: ['["shop"~"^(supermarket|grocery|convenience)$"]'], supermarket: ['["shop"="supermarket"]'],
  pharmacy: ['["amenity"="pharmacy"]'], hospital: ['["amenity"="hospital"]'], clinic: ['["amenity"~"^(clinic|doctors)$"]'],
  atm: ['["amenity"="atm"]'], bank: ['["amenity"="bank"]'], school: ['["amenity"="school"]'],
  library: ['["amenity"="library"]'], park: ['["leisure"="park"]'], playground: ['["leisure"="playground"]'],
  hotel: ['["tourism"~"^(hotel|motel)$"]'], post_office: ['["amenity"="post_office"]'],
  police: ['["amenity"="police"]'], fire_station: ['["amenity"="fire_station"]'], toilets: ['["amenity"="toilets"]'],
  church: ['["amenity"="place_of_worship"]'], gym: ['["leisure"="fitness_centre"]'],
  hardware: ['["shop"~"^(hardware|doityourself)$"]'], vet: ['["amenity"="veterinary"]'],
};
const safeTok = (s: string) => /^[A-Za-z0-9_:\-]{1,40}$/.test(s);
function categoryFilters(cat?: string): string[] {
  if (!cat) return ['["name"]["amenity"]', '["name"]["shop"]', '["name"]["tourism"]', '["name"]["leisure"]'];
  const c = cat.trim().toLowerCase().replace(/\s+/g, "_");
  if (c.includes("=")) {
    const [k, v] = c.split("=", 2);
    if (!safeTok(k) || !safeTok(v)) throw new UserError("category key=value may only use letters, digits, _ : -");
    return [`["${k}"="${v}"]`];
  }
  if (CATS[c]) return CATS[c];
  const sing = c.replace(/s$/, "");
  if (CATS[sing]) return CATS[sing];
  if (!safeTok(c)) throw new UserError("Unsupported category. Use a word like 'coffee' or a tag like 'amenity=cafe'.");
  return [`["amenity"="${c}"]`, `["shop"="${c}"]`, `["tourism"="${c}"]`, `["leisure"="${c}"]`];
}

// Overpass mirrors, tried in order; a failing host is skipped for 5 min (per isolate).
const OVERPASS = [
  { id: "overpass-de", url: "https://overpass-api.de/api/interpreter", ms: 8000 },
  { id: "overpass-mailru", url: "https://maps.mail.ru/osm/tools/overpass/api/interpreter", ms: 15000 },
  { id: "overpass-coffee", url: "https://overpass.private.coffee/api/interpreter", ms: 8000 },
  { id: "overpass-kumi", url: "https://overpass.kumi.systems/api/interpreter", ms: 8000 },
];
const downUntil: Record<string, number> = {};
async function overpass(query: string, ctx: ExecutionContext): Promise<any> {
  const cache = (caches as any).default as Cache;
  const ck = new Request(`https://mcp-osm.cache/overpass?k=${encodeURIComponent(query)}`);
  const hit = await cache.match(ck);
  if (hit) return hit.json();
  const errs: string[] = [];
  const now = Date.now();
  const order = OVERPASS.filter((m) => (downUntil[m.id] ?? 0) <= now);
  if (!order.length) throw new UserError("All Overpass servers were failing in the last 5 min.");
  for (const m of order) {
    try {
      const body = await cachedJson(m.id, query, 3600, ctx, () => fetch(m.url, {
        method: "POST", signal: AbortSignal.timeout(m.ms),
        headers: { ...hdrs, "Content-Type": "application/x-www-form-urlencoded" },
        body: "data=" + encodeURIComponent(query),
      }));
      if (!Array.isArray(body?.elements)) throw new Error("bad response");
      ctx.waitUntil(cache.put(ck, new Response(JSON.stringify(body), {
        headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" },
      })));
      return body;
    } catch (e) {
      downUntil[m.id] = Date.now() + 300000;
      errs.push(`${m.id}: ${(e instanceof Error ? e.message : String(e)).slice(0, 80)}`);
    }
  }
  throw new UserError(`All Overpass servers failed. ${errs.join("; ")}`);
}

// Fallback when Overpass is down: Nominatim structured amenity search inside a bounding box.
function tagValues(filters: string[]): string[] {
  const out: string[] = [];
  for (const f of filters) {
    const m = f.match(/\["[^"]+"(=|~)"([^"]+)"\]$/);
    if (!m) continue;
    if (m[1] === "=") out.push(m[2]);
    else out.push(...m[2].replace(/^\^\(|\)\$$/g, "").split("|"));
  }
  return [...new Set(out)].slice(0, 3);
}
async function nominatimNearby(lat: number, lng: number, radius: number, filters: string[], ctx: ExecutionContext) {
  const vals = tagValues(filters);
  if (!vals.length) throw new UserError("Overpass is unavailable and the fallback needs a category (e.g. coffee, gas, restaurant).");
  const dLat = radius / 111320, dLng = radius / (111320 * Math.cos((lat * Math.PI) / 180));
  const vb = [lng - dLng, lat + dLat, lng + dLng, lat - dLat].map((v) => r(v, 5)).join(",");
  const els: any[] = [];
  for (const v of vals) {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&extratags=0&limit=40&bounded=1&viewbox=${vb}&amenity=${encodeURIComponent(v)}`;
    const data = await cachedJson("nominatim", url, 3600, ctx, () => fetch(url, { headers: hdrs, signal: AbortSignal.timeout(15000) }));
    for (const p of Array.isArray(data) ? data : []) {
      if (!p.name) continue;
      els.push({ lat: +p.lat, lon: +p.lon, tags: { name: p.name, [p.category]: p.type } });
    }
  }
  return { elements: els };
}

const ok = (obj: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(obj) }] });
const fail = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) }],
});
const wrap = <A,>(fn: (a: A) => Promise<unknown>) => async (a: A) => { try { return ok(await fn(a)); } catch (e) { return fail(e); } };

function createServer(ctx: ExecutionContext) {
  // One-call helper: place name -> first Nominatim match (same cache as geocode).
  const geo = async (q: string) => {
    q = q.trim().replace(/\s+/g, " ");
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=0&limit=1&q=${encodeURIComponent(q)}`;
    const data = await cachedJson("nominatim", url.toLowerCase(), 86400, ctx, () => fetch(url, { headers: hdrs, signal: AbortSignal.timeout(25000) }));
    const p = Array.isArray(data) ? data[0] : null;
    if (!p) throw new UserError(`No match for "${q}".`);
    return { lat: r(+p.lat), lng: r(+p.lon), display_name: p.display_name as string };
  };
  const server = new McpServer({ name: "osm", version: "1.0.0" });

  server.registerTool(
    "geocode",
    {
      description: "Address or place name -> lat, lng, display name (OpenStreetMap Nominatim). Returns up to `limit` matches.",
      inputSchema: {
        query: z.string().min(2).max(200).describe("Address or place, e.g. 'Little Rock, AR'"),
        limit: z.number().int().min(1).max(5).optional().describe("1-5, default 1"),
        country: z.string().regex(/^[a-zA-Z]{2}(,[a-zA-Z]{2})*$/).optional().describe("ISO country code filter, e.g. 'us'"),
      },
    },
    wrap(async (a: { query: string; limit?: number; country?: string }) => {
      const limit = a.limit ?? 1;
      const q = a.query.trim().replace(/\s+/g, " ");
      let url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=0&limit=${limit}&q=${encodeURIComponent(q)}`;
      if (a.country) url += `&countrycodes=${a.country.toLowerCase()}`;
      const data = await cachedJson("nominatim", url.toLowerCase(), 86400, ctx, () => fetch(url, { headers: hdrs, signal: AbortSignal.timeout(25000) }));
      const results = (Array.isArray(data) ? data : []).map((p: any) => ({
        lat: r(+p.lat), lng: r(+p.lon), display_name: p.display_name, type: `${p.category ?? p.class}:${p.type}`,
      }));
      if (!results.length) throw new UserError(`No match for "${q}".`);
      return { query: q, results, attribution: ATTR };
    })
  );

  server.registerTool(
    "nearby",
    {
      description: "Named places near a point or a place name (OpenStreetMap via Overpass), nearest first. Give lat+lng, or place (e.g. 'Little Rock, AR'). Optional category: a word (coffee, restaurant, gas, grocery, pharmacy, park, atm, hotel...) or an OSM tag 'key=value' (e.g. amenity=cafe).",
      inputSchema: {
        lat: z.number().min(-90).max(90).optional(),
        lng: z.number().min(-180).max(180).optional(),
        place: z.string().min(2).max(200).optional().describe("Place name or address; used when lat/lng are omitted"),
        category: z.string().min(1).max(60).optional(),
        radius_m: z.number().int().min(50).max(10000).optional().describe("Search radius in meters, 50-10000, default 1500"),
        limit: z.number().int().min(1).max(50).optional().describe("1-50, default 15"),
      },
    },
    wrap(async (a: { lat?: number; lng?: number; place?: string; category?: string; radius_m?: number; limit?: number }) => {
      let resolved: any;
      if (a.lat == null || a.lng == null) {
        if (!a.place) throw new UserError("Give lat and lng, or place.");
        resolved = await geo(a.place); a.lat = resolved.lat; a.lng = resolved.lng;
      }
      const radius = a.radius_m ?? 1500, limit = a.limit ?? 15;
      const lat = r(a.lat, 5), lng = r(a.lng, 5);
      const filters = categoryFilters(a.category);
      const body = `[out:json][timeout:18];(${filters.map((f) => `nwr${f}${f.includes('"name"') ? "" : '["name"]'}(around:${radius},${lat},${lng});`).join("")});out center tags 200;`;
      let data: any, source = "overpass";
      try { data = await overpass(body, ctx); } catch (e) {
        data = await nominatimNearby(lat, lng, radius, filters, ctx);
        source = "nominatim-fallback";
      }
      const seen = new Set<string>();
      const places = (data.elements ?? []).map((e: any) => {
        const plat = e.lat ?? e.center?.lat, plng = e.lon ?? e.center?.lon;
        if (plat == null || plng == null) return null;
        const t = e.tags ?? {};
        const typeKey = ["amenity", "shop", "tourism", "leisure", "office", "craft"].find((k) => t[k]);
        const addr = [t["addr:housenumber"], t["addr:street"], t["addr:city"]].filter(Boolean).join(" ") || undefined;
        return {
          name: t.name, type: typeKey ? `${typeKey}=${t[typeKey]}` : null,
          lat: r(plat), lng: r(plng), distance_m: Math.round(haversineM(lat, lng, plat, plng)),
          ...(addr ? { address: addr } : {}), ...(t.brand && t.brand !== t.name ? { brand: t.brand } : {}),
        };
      }).filter((p: any) => {
        if (!p || !p.name || p.distance_m > radius) return false;
        const k = `${p.name}|${p.lat.toFixed(3)}|${p.lng.toFixed(3)}`;
        if (seen.has(k)) return false; seen.add(k); return true;
      }).sort((x: any, y: any) => x.distance_m - y.distance_m);
      return {
        center: { lat, lng, ...(resolved ? { place: resolved.display_name } : {}) }, radius_m: radius, category: a.category ?? null, source, total: places.length,
        places: places.slice(0, limit).map((p: any) => ({ ...p, distance_mi: r(p.distance_m / 1609.344, 2) })),
        attribution: ATTR,
      };
    })
  );

  server.registerTool(
    "route",
    {
      description: "Driving distance (mi + km) and duration between two points or place names; give from_lat/from_lng or from_place, and to_lat/to_lng or to_place (OSRM public demo server, driving profile, no live traffic).",
      inputSchema: {
        from_lat: z.number().min(-90).max(90).optional(), from_lng: z.number().min(-180).max(180).optional(),
        to_lat: z.number().min(-90).max(90).optional(), to_lng: z.number().min(-180).max(180).optional(),
        from_place: z.string().min(2).max(200).optional(), to_place: z.string().min(2).max(200).optional(),
      },
    },
    wrap(async (a: { from_lat?: number; from_lng?: number; to_lat?: number; to_lng?: number; from_place?: string; to_place?: string }) => {
      const names: Record<string, string> = {};
      for (const end of ["from", "to"] as const) {
        const A = a as any;
        if (A[`${end}_lat`] == null || A[`${end}_lng`] == null) {
          if (!A[`${end}_place`]) throw new UserError(`Give ${end}_lat and ${end}_lng, or ${end}_place.`);
          const g = await geo(A[`${end}_place`]); A[`${end}_lat`] = g.lat; A[`${end}_lng`] = g.lng; names[end] = g.display_name;
        }
      }
      const p = [a.from_lng, a.from_lat, a.to_lng, a.to_lat].map((v) => r(v, 5));
      const url = `https://router.project-osrm.org/route/v1/driving/${p[0]},${p[1]};${p[2]},${p[3]}?overview=false&alternatives=false&steps=false`;
      const data = await cachedJson("osrm", url, 3600, ctx, () => fetch(url, { headers: hdrs, signal: AbortSignal.timeout(25000) }));
      if (data.code !== "Ok" || !data.routes?.length) throw new UserError(`No route: ${data.code ?? "unknown"} ${data.message ?? ""}`.trim());
      const rt = data.routes[0];
      return {
        from: { lat: p[1], lng: p[0], ...(names.from ? { place: names.from } : {}) }, to: { lat: p[3], lng: p[2], ...(names.to ? { place: names.to } : {}) }, profile: "driving",
        distance_mi: r(rt.distance / 1609.344, 1), distance_km: r(rt.distance / 1000, 1),
        duration_min: r(rt.duration / 60, 1), duration: fmtDur(rt.duration),
        straight_line_mi: r(haversineM(p[1], p[0], p[3], p[2]) / 1609.344, 1),
        note: "Route from the public OSRM server; free-flow estimate without live traffic.", attribution: ATTR,
      };
    })
  );

  return server;
}

export default {
  async fetch(request: Request, env: unknown, ctx: ExecutionContext) {
    const url = new URL(request.url);
    { const cf: any = (request as any).cf || {}; console.log(JSON.stringify({ip: request.headers.get("cf-connecting-ip"), country: cf.country ?? null, asn: cf.asn ?? null, ua: request.headers.get("user-agent"), method: request.method, path: url.pathname, t: new Date().toISOString()})); }
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      const mcp = createMcpHandler(() => createServer(ctx), {
        corsOptions: { origin: "https://mcp-dash.pages.dev" },
      });
      return mcp(request, env, ctx);
    }
    if (url.pathname === "/" || url.pathname === "") {
      return new Response("OpenStreetMap MCP (geocode, nearby, route). Connect at /mcp", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  },
};
