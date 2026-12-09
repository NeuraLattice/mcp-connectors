import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const UA = "Mozilla/5.0 (compatible; PublicMcpNews/1.0; Cloudflare Worker; RSS reader)";
const TTL = 300; // seconds (5 min) — memory + edge cache
const FEED_TIMEOUT_MS = 8000;

type Feed = { source: string; url: string; via: "direct" | "google-news" | "bing-news"; summaries: boolean; timeoutMs?: number; headers?: Record<string, string>; fallback?: Feed };
const gn = (q: string) => `https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`;
// Bing News RSS sorted by date (newest first); the 24h cut is enforced by our own filter.
const bn = (q: string) => `https://www.bing.com/news/search?q=${q}&qft=sortbydate%3d%221%22&format=rss&mkt=en-US`;
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36";

const LOCAL: Feed[] = [
  { source: "NWA Democrat-Gazette", url: "https://www.nwaonline.com/rss/headlines/", via: "direct", summaries: true },
  // 5NEWS's RSS returns an HTML page to Cloudflare egress at times; fall back to Bing News site: search.
  // Chain: direct RSS -> direct RSS with browser-style headers -> Bing News (sorted by date).
  { source: "5NEWS (KFSM)", url: "https://www.5newsonline.com/feeds/syndication/rss/news/local", via: "direct", summaries: true, timeoutMs: 4000,
    fallback: { source: "5NEWS (KFSM)", url: "https://www.5newsonline.com/feeds/syndication/rss/news/local?alt=1", via: "direct", summaries: true, timeoutMs: 4000,
      headers: { "User-Agent": BROWSER_UA, Accept: "application/rss+xml", "Accept-Language": "en-US,en;q=0.9" },
      fallback: { source: "5NEWS (KFSM)", url: bn("site%3A5newsonline.com"), via: "bing-news", summaries: true } } },
  { source: "KNWA/FOX24", url: "https://www.nwahomepage.com/feed/", via: "direct", summaries: true },
];
// Reuters and AP have no official RSS. Google News often rejects Cloudflare egress (503/timeouts),
// so Reuters/AP use Bing News site: search first (real summaries + direct links), Google News as fallback.
const WORLD: Feed[] = [
  { source: "Reuters", url: bn("site%3Areuters.com"), via: "bing-news", summaries: true,
    fallback: { source: "Reuters", url: gn("when:1d+site:reuters.com"), via: "google-news", summaries: false, timeoutMs: 4000 } },
  { source: "AP", url: bn("site%3Aapnews.com"), via: "bing-news", summaries: true,
    fallback: { source: "AP", url: gn("when:1d+site:apnews.com"), via: "google-news", summaries: false, timeoutMs: 4000 } },
  { source: "Google News Top", url: "https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en", via: "direct", summaries: false, timeoutMs: 3000,
    fallback: { source: "NPR Top", url: "https://feeds.npr.org/1001/rss.xml", via: "direct", summaries: true } },
];

type Item = { title: string; source: string; link: string; ts: number; summary?: string };

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };
const decode = (s: string) =>
  s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
   .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
   .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);
const cdata = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
const tag = (xml: string, name: string) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? cdata(m[1]).trim() : "";
};
const clean = (s: string) => decode(decode(s).replace(/<[^>]*>/g, " ")).replace(/<[^>]*>/g, " ").replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "").replace(/\s+/g, " ").trim();
const clip = (s: string, n = 200) => (s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…" : s);

function parse(xml: string, f: Feed): Item[] {
  const out: Item[] = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const it = m[0];
    let title = clean(tag(it, "title"));
    let link = clean(tag(it, "link"));
    if (f.via === "bing-news") { try { link = new URL(link).searchParams.get("url") || link; } catch {} }
    if (!title || !link) continue;
    let source = f.source;
    if (f.via === "google-news" || f.url.includes("news.google.com")) {
      const pub = clean(tag(it, "source"));
      if (pub && title.endsWith(` - ${pub}`)) title = title.slice(0, -(pub.length + 3)).trim();
      if (f.source === "Google News Top" && pub) source = `${pub} (via Google News)`;
    }
    const ts = Date.parse(tag(it, "pubDate") || tag(it, "dc:date") || "") || 0;
    const item: Item = { title, source, link, ts };
    if (f.summaries) {
      const d = clip(clean(tag(it, "description")));
      if (d && d.toLowerCase() !== title.toLowerCase()) item.summary = d;
    }
    out.push(item);
  }
  return out;
}

const mem = new Map<string, { at: number; items: Item[] }>();

async function fetchFeed(f: Feed, ctx?: ExecutionContext): Promise<Item[]> {
  const hit = mem.get(f.url);
  if (hit && Date.now() - hit.at < TTL * 1000) return hit.items;
  const cache = (caches as any).default as Cache;
  const key = new Request(`https://mcp-news.cache/v2?u=${encodeURIComponent(f.url)}`);
  let res = await cache.match(key).catch(() => undefined);
  if (!res) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), f.timeoutMs ?? FEED_TIMEOUT_MS);
    try {
      res = await fetch(f.url, {
        headers: f.headers ?? { "User-Agent": UA, Accept: "application/rss+xml, application/xml, text/xml, */*", "Accept-Language": "en-US,en;q=0.9" },
        signal: ac.signal,
      });
    } catch (e) {
      throw new Error(ac.signal.aborted ? "timeout" : String((e as Error)?.message ?? e));
    } finally { clearTimeout(t); }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.text();
    const items = parse(body, f);
    if (!items.length) throw new Error(`no items (${res.headers.get("content-type")?.split(";")[0] ?? "?"}, ${body.length}b)`);
    const toCache = new Response(body, { headers: { "Content-Type": "application/xml", "Cache-Control": `public, max-age=${TTL}` } });
    const p = cache.put(key, toCache).catch(() => {});
    ctx ? ctx.waitUntil(p) : await p;
    mem.set(f.url, { at: Date.now(), items });
    return items;
  }
  const items = parse(await res.text(), f);
  if (!items.length) { await cache.delete(key).catch(() => {}); throw new Error("no items (cached)"); }
  mem.set(f.url, { at: Date.now(), items });
  return items;
}

type Got = { items: Item[]; used: Feed; notes: string[] };
const down = new Map<string, { at: number; why: string }>(); // skip a failing feed for TTL (saves its timeout)
const fresh = (items: Item[], cutoff: number) => items.filter((i) => i.ts > 0 && i.ts >= cutoff && i.ts <= Date.now() + 3600_000);
// Walk the fallback chain until a feed yields fresh items; a feed with only stale items also falls through.
async function fetchWithFallback(f: Feed, cutoff: number): Promise<Got> {
  const notes: string[] = [];
  let lastStale: Feed | null = null;
  for (let cur: Feed | undefined = f; cur; cur = cur.fallback) {
    const d = down.get(cur.url);
    if (cur.fallback && d && Date.now() - d.at < TTL * 1000) { notes.push(`${viaLabel(cur)} unavailable (${d.why})`); continue; }
    try {
      const items = fresh(await fetchFeed(cur), cutoff);
      if (items.length) return { items, used: cur, notes };
      lastStale = cur;
      notes.push(`${viaLabel(cur)}: no fresh items`);
    } catch (e) {
      const why = (e as Error)?.message ?? String(e);
      if (cur.fallback) down.set(cur.url, { at: Date.now(), why });
      notes.push(`${viaLabel(cur)} unavailable (${why})`);
    }
  }
  if (lastStale) return { items: [], used: lastStale, notes };
  throw new Error(notes.join("; "));
}
const viaLabel = (f: Feed) => f.via === "google-news" ? "Google News site: search" : f.via === "bing-news" ? "Bing News site: search" : "direct RSS";

const ct = (ts: number) =>
  ts ? new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ts) + " CT" : null;
const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

async function collect(feeds: Feed[], limit: number, maxAgeH: number) {
  const cutoff = Date.now() - maxAgeH * 3600_000;
  const results = await Promise.allSettled(feeds.map((f) => fetchWithFallback(f, cutoff)));
  const notes: string[] = [];
  const used: string[] = [];
  const perFeed: Item[][] = [];
  results.forEach((r, i) => {
    const f = feeds[i];
    if (r.status === "fulfilled") {
      const { items, used: u, notes: n } = r.value;
      if (items.length) {
        perFeed.push([...items].sort((a, b) => b.ts - a.ts));
        used.push(`${u.source}: ${viaLabel(u)}`);
        if (n.length) notes.push(`${f.source}: ${n.join("; ")}; used ${u.source} (${viaLabel(u)})`);
      } else notes.push(`${f.source}: no fresh items in last ${maxAgeH}h`);
    } else notes.push(`${f.source} skipped: ${(r.reason as Error)?.message ?? r.reason}`);
  });
  // Balanced merge: each working feed gets a fair share first, then fill by recency.
  const seen = new Set<string>();
  const pool: Item[] = [];
  const share = perFeed.length ? Math.ceil(limit / perFeed.length) : 0;
  const take = (it: Item) => { const k = norm(it.title); if (seen.has(k)) return false; seen.add(k); pool.push(it); return true; };
  const rest: Item[] = [];
  for (const items of perFeed) {
    let n = 0;
    for (const it of items) { if (n < share) { if (take(it)) n++; } else rest.push(it); }
  }
  pool.sort((a, b) => b.ts - a.ts);
  let picked = pool.slice(0, limit);
  if (picked.length < limit) {
    rest.sort((a, b) => b.ts - a.ts);
    for (const it of rest) { if (picked.length >= limit) break; const k = norm(it.title); if (!seen.has(k)) { seen.add(k); picked.push(it); } }
  }
  picked.sort((a, b) => b.ts - a.ts);
  return {
    items: picked.map((i) => ({ title: i.title, source: i.source, link: i.link, published: ct(i.ts), ...(i.summary ? { summary: i.summary } : {}) })),
    max_age_hours: maxAgeH,
    feeds: used,
    ...(notes.length ? { notes } : {}),
  };
}

const ok = (obj: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(obj) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) }] });
const limitArg = {
  limit: z.number().int().min(5).max(10).optional().describe("5-10, default 8 (fewer if not enough fresh items)"),
  max_age_hours: z.number().int().min(1).max(48).optional().describe("Drop items older than this, 1-48, default 24"),
};
type Args = { limit?: number; max_age_hours?: number };

function createServer(ctx?: ExecutionContext) {
  const server = new McpServer({ name: "news-rss", version: "1.1.0" });
  server.registerTool(
    "local_news",
    { description: "Latest Northwest Arkansas headlines from NWA Democrat-Gazette, 5NEWS (KFSM), and KNWA/FOX24 RSS. Only items newer than max_age_hours (default 24); undated items dropped. Deduped, newest first, times in CT.", inputSchema: limitArg },
    async (a: Args) => { try { return ok(await collect(LOCAL, a.limit ?? 8, a.max_age_hours ?? 24)); } catch (e) { return fail(e); } }
  );
  server.registerTool(
    "world_news",
    { description: "Latest world/US headlines: Reuters and AP (no official RSS, so via Bing News site: search, Google News fallback) plus Google News top stories (NPR fallback). Only items newer than max_age_hours (default 24); undated items dropped. Deduped, newest first, times in CT.", inputSchema: limitArg },
    async (a: Args) => { try { return ok(await collect(WORLD, a.limit ?? 8, a.max_age_hours ?? 24)); } catch (e) { return fail(e); } }
  );
  return server;
}

const mcp = createMcpHandler(() => createServer(), {
  // Allow the public status page (https://mcp-dash.pages.dev) to probe /mcp from the browser.
  corsOptions: { origin: "https://mcp-dash.pages.dev" },
});

export default {
  async fetch(request: Request, env: unknown, ctx: ExecutionContext) {
    const url = new URL(request.url);
    { const cf: any = (request as any).cf || {}; console.log(JSON.stringify({ip: request.headers.get("cf-connecting-ip"), country: cf.country ?? null, asn: cf.asn ?? null, ua: request.headers.get("user-agent"), method: request.method, path: url.pathname, t: new Date().toISOString()})); }
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return mcp(request, env, ctx);
    }
    if (url.pathname === "/" || url.pathname === "") {
      return new Response("News RSS MCP. Connect at /mcp", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  },
};
