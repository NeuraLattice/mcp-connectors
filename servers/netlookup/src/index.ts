import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const UA = "PublicMcpNetLookup/1.0 (Cloudflare Worker; public DNS/RDAP/IP tools)";
class UserError extends Error {}

const TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SOA", "CAA", "PTR", "SRV", "DS", "DNSKEY", "HTTPS"] as const;
const TYPE_NUM: Record<number, string> = { 1: "A", 2: "NS", 5: "CNAME", 6: "SOA", 12: "PTR", 15: "MX", 16: "TXT", 28: "AAAA", 33: "SRV", 43: "DS", 48: "DNSKEY", 65: "HTTPS", 257: "CAA" };
const RCODE: Record<number, string> = { 0: "NOERROR", 1: "FORMERR", 2: "SERVFAIL", 3: "NXDOMAIN", 4: "NOTIMP", 5: "REFUSED" };

const DOMAIN_RE = /^(?=.{1,253}$)(?!-)([a-z0-9_-]{1,63}\.)*[a-z0-9_-]{1,63}\.?$/i;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const isIPv6 = (s: string) => s.includes(":") && /^[0-9a-f:.]+$/i.test(s) && s.length <= 45;
const isIP = (s: string) => IPV4_RE.test(s) || isIPv6(s);

function cleanDomain(d: string) {
  let s = d.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").split(/[/?#]/)[0].replace(/:\d+$/, "");
  if (!DOMAIN_RE.test(s)) throw new UserError(`Not a valid domain: ${d}`);
  return s.replace(/\.$/, "");
}
function cleanIP(ip: string) {
  const s = ip.trim();
  if (!isIP(s)) throw new UserError(`Not a valid IPv4/IPv6 address: ${ip}`);
  return s;
}

async function getJson(url: string, label: string, accept = "application/json"): Promise<any> {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: accept }, redirect: "follow" });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch {}
  if (res.status === 404) throw new UserError(`${label}: not found`);
  if (res.status === 429) throw new UserError(`${label}: rate limited, try again later`);
  if (!res.ok || body === null) throw new UserError(`${label} error ${res.status}: ${text.slice(0, 160)}`);
  return body;
}

async function doh(name: string, type: string) {
  const q = `name=${encodeURIComponent(name)}&type=${type}`;
  let j: any;
  let resolver = "cloudflare";
  try {
    j = await getJson(`https://cloudflare-dns.com/dns-query?${q}`, "Cloudflare DoH", "application/dns-json");
  } catch {
    resolver = "google";
    j = await getJson(`https://dns.google/resolve?${q}`, "Google DoH");
  }
  const ans = (j.Answer ?? []).map((a: any) => ({ type: TYPE_NUM[a.type] ?? String(a.type), ttl: a.TTL, data: a.data }));
  const out: Record<string, unknown> = { name, type, status: RCODE[j.Status] ?? j.Status, ad: !!j.AD, resolver, answers: ans };
  if (!ans.length && j.Authority?.length) out.authority = j.Authority.map((a: any) => ({ type: TYPE_NUM[a.type] ?? String(a.type), data: a.data }));
  if (j.Comment) out.comment = Array.isArray(j.Comment) ? j.Comment.join("; ") : j.Comment;
  return out;
}

function ptrName(ip: string) {
  if (IPV4_RE.test(ip)) return ip.split(".").reverse().join(".") + ".in-addr.arpa";
  // expand IPv6
  let [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : [];
  if (ip.includes(".")) throw new UserError("IPv4-mapped IPv6 not supported; pass the IPv4 address");
  const fill = tail !== undefined ? Array(8 - h.length - t.length).fill("0") : [];
  const groups = [...h, ...fill, ...t];
  if (groups.length !== 8) throw new UserError(`Bad IPv6: ${ip}`);
  return groups.map((g) => g.padStart(4, "0")).join("").split("").reverse().join(".") + ".ip6.arpa";
}

const vcardName = (e: any) => {
  const v = e?.vcardArray?.[1];
  if (!Array.isArray(v)) return null;
  const fn = v.find((x: any) => x[0] === "fn") ?? v.find((x: any) => x[0] === "org");
  return fn ? String(fn[3]) || null : null;
};
const ev = (events: any[] | undefined, action: string) => events?.find((e) => e.eventAction === action)?.eventDate?.slice(0, 10) ?? null;
function entitiesByRole(ents: any[] | undefined) {
  const out: Record<string, string> = {};
  const walk = (list: any[] | undefined) => {
    for (const e of list ?? []) {
      const email = e?.vcardArray?.[1]?.find?.((x: any) => x[0] === "email")?.[3];
      const n = (e.roles ?? []).includes("abuse") && email ? String(email) : vcardName(e) ?? e.handle;
      for (const r of e.roles ?? []) if (n && !out[r] && !/redacted/i.test(n)) out[r] = n;
      walk(e.entities);
    }
  };
  walk(ents);
  return out;
}

const ok = (obj: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(obj) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) }] });
const wrap = <A,>(fn: (a: A) => Promise<unknown>) => async (a: A) => { try { return ok(await fn(a)); } catch (e) { return fail(e); } };

function createServer() {
  const server = new McpServer({ name: "netlookup", version: "1.0.0" });
  // Keep a handle on each tool's handler so `profile` can reuse them in one call.
  const H: Record<string, (a: any) => Promise<any>> = {};
  const reg = server.registerTool.bind(server) as any;
  (server as any).registerTool = (n: string, c: any, h: any) => { H[n] = h; return reg(n, c, h); };

  server.registerTool("dns_lookup", {
    description: "DNS records via DNS-over-HTTPS (Cloudflare 1.1.1.1, Google fallback). types default [A,AAAA,CNAME,MX,TXT,NS,SOA,CAA].",
    inputSchema: {
      domain: z.string().min(1).max(253),
      types: z.array(z.enum(TYPES)).min(1).max(8).optional(),
    },
  }, wrap(async (a: { domain: string; types?: string[] }) => {
    const d = cleanDomain(a.domain);
    const types = a.types ?? ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SOA", "CAA"];
    const res = await Promise.all(types.map((t) => doh(d, t).catch((e) => ({ type: t, error: e.message }))));
    const records: Record<string, unknown> = {};
    let status: unknown = null;
    for (const r of res as any[]) {
      if (r.error) { records[r.type] = { error: r.error }; continue; }
      status = status ?? r.status;
      const own = r.answers.filter((x: any) => x.type === r.type);
      const chain = r.answers.filter((x: any) => x.type !== r.type);
      if (own.length || chain.length) records[r.type] = { ttl: own[0]?.ttl ?? chain[0]?.ttl, data: own.map((x: any) => x.data), ...(chain.length ? { via: chain.map((x: any) => `${x.type} ${x.data}`) } : {}) };
    }
    return { domain: d, status, dnssec_ad: (res as any[]).some((r) => r.ad), records };
  }));

  server.registerTool("reverse_dns", {
    description: "Reverse DNS (PTR) for an IPv4/IPv6 address, plus forward-confirm (does the hostname resolve back to the IP).",
    inputSchema: { ip: z.string().min(2).max(45) },
  }, wrap(async (a: { ip: string }) => {
    const ip = cleanIP(a.ip);
    const r: any = await doh(ptrName(ip), "PTR");
    const names: string[] = r.answers.filter((x: any) => x.type === "PTR").map((x: any) => String(x.data).replace(/\.$/, ""));
    let fcrdns: boolean | null = null;
    if (names[0]) {
      const f: any = await doh(names[0], IPV4_RE.test(ip) ? "A" : "AAAA").catch(() => null);
      fcrdns = f ? f.answers.some((x: any) => String(x.data).toLowerCase() === ip.toLowerCase()) : null;
    }
    return { ip, ptr: names, status: r.status, forward_confirmed: fcrdns };
  }));

  server.registerTool("whois_domain", {
    description: "WHOIS for a domain via RDAP (rdap.org): registrar, dates, status, nameservers, DNSSEC. Personal contacts are usually redacted by the registry.",
    inputSchema: { domain: z.string().min(1).max(253) },
  }, wrap(async (a: { domain: string }) => {
    const d = cleanDomain(a.domain);
    const j = await getJson(`https://rdap.org/domain/${encodeURIComponent(d)}`, "RDAP", "application/rdap+json");
    const roles = entitiesByRole(j.entities);
    return {
      domain: (j.ldhName ?? d).toLowerCase(),
      registrar: roles.registrar ?? null,
      registrant_org: roles.registrant ?? null,
      created: ev(j.events, "registration"),
      updated: ev(j.events, "last changed"),
      expires: ev(j.events, "expiration"),
      status: j.status ?? [],
      nameservers: (j.nameservers ?? []).map((n: any) => String(n.ldhName ?? "").toLowerCase()).filter(Boolean),
      dnssec: j.secureDNS?.delegationSigned ?? null,
      source: j.links?.find((l: any) => l.rel === "self")?.href ?? null,
    };
  }));

  server.registerTool("whois_ip", {
    description: "WHOIS for an IP via RDAP (rdap.org -> RIR): network range, CIDR, name, org, country, dates.",
    inputSchema: { ip: z.string().min(2).max(45) },
  }, wrap(async (a: { ip: string }) => {
    const ip = cleanIP(a.ip);
    const j = await getJson(`https://rdap.org/ip/${encodeURIComponent(ip)}`, "RDAP", "application/rdap+json");
    const roles = entitiesByRole(j.entities);
    const cidrs = (j.cidr0_cidrs ?? []).map((c: any) => `${c.v4prefix ?? c.v6prefix}/${c.length}`);
    return {
      ip, range: j.startAddress && j.endAddress ? `${j.startAddress} - ${j.endAddress}` : null, cidr: cidrs,
      name: j.name ?? null, handle: j.handle ?? null, type: j.type ?? null, country: j.country ?? null,
      org: roles.registrant ?? null, abuse: roles.abuse ?? null,
      registered: ev(j.events, "registration"), updated: ev(j.events, "last changed"),
      rir: j.port43 ?? null,
    };
  }));

  server.registerTool("ip_info", {
    description: "IP geolocation + ASN (ipinfo.io keyless, HackerTarget ASN fallback): hostname, city/region/country, ASN/org, anycast. Approximate location only.",
    inputSchema: { ip: z.string().min(2).max(45) },
  }, wrap(async (a: { ip: string }) => {
    const ip = cleanIP(a.ip);
    try {
      const j = await getJson(`https://ipinfo.io/${encodeURIComponent(ip)}/json`, "ipinfo");
      if (j.bogon) return { ip, bogon: true, note: "Private/reserved address" };
      const m = /^AS(\d+)\s+(.*)$/.exec(j.org ?? "");
      return {
        ip, hostname: j.hostname ?? null, city: j.city ?? null, region: j.region ?? null, country: j.country ?? null,
        loc: j.loc ?? null, tz: j.timezone ?? null, asn: m ? +m[1] : null, org: m ? m[2] : j.org ?? null,
        anycast: !!j.anycast, source: "ipinfo.io",
      };
    } catch (e) {
      const res = await fetch(`https://api.hackertarget.com/aslookup/?q=${encodeURIComponent(ip)}`, { headers: { "User-Agent": UA } });
      const t = (await res.text()).trim();
      const p = t.split(",").map((s) => s.replace(/^"|"$/g, ""));
      if (!res.ok || p.length < 4) throw new UserError(`IP info unavailable (${e instanceof Error ? e.message : e}; HackerTarget: ${t.slice(0, 100)})`);
      return { ip, asn: +p[1] || null, prefix: p[2], org: p.slice(3).join(","), source: "hackertarget" };
    }
  }));

  server.registerTool("profile", {
    description: "One call: full profile of a domain (DNS + WHOIS, plus ip_info and whois_ip for its first A record) or an IP (reverse DNS + WHOIS + ip_info).",
    inputSchema: { target: z.string().min(1).max(253).describe("Domain or IP address") },
  }, wrap(async (a: { target: string }) => {
    const run = async (n: string, args: any) => { const r = await H[n](args); const v = JSON.parse(r.content[0].text); return r.isError ? { error: v.error } : v; };
    const t = a.target.trim();
    if (isIP(t)) {
      const [reverse_dns, whois, ip_info] = await Promise.all([run("reverse_dns", { ip: t }), run("whois_ip", { ip: t }), run("ip_info", { ip: t })]);
      return { kind: "ip", target: t, reverse_dns, whois, ip_info };
    }
    const d = cleanDomain(t);
    const [dns, whois] = await Promise.all([run("dns_lookup", { domain: d }), run("whois_domain", { domain: d })]);
    const ip = (dns as any)?.records?.A?.data?.[0];
    const host = ip && IPV4_RE.test(ip) ? await Promise.all([run("ip_info", { ip }), run("whois_ip", { ip })]).then(([info, w]) => ({ ip, ip_info: info, whois_ip: w })) : null;
    return { kind: "domain", target: d, dns, whois, host };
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
    if (url.pathname === "/" || url.pathname === "") return new Response("NetLookup MCP (DNS/RDAP/IP). Connect at /mcp", { status: 200 });
    return new Response("Not found", { status: 404 });
  },
};
