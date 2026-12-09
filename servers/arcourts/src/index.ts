import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Case-by-case lookups only (Ark. Sup. Ct. Admin. Order 19). No bulk export, no caching, no logging.
const UA = "PublicMcpArCourts/1.0 (Cloudflare Worker; case-by-case public lookups)";
const API = "https://caseinfo.arcourts.gov/opad/api";
const SOURCE = "Search ARCourts (caseinfo.arcourts.gov), Arkansas AOC. Not for official use; non-commercial use only (Admin. Order 19).";
class UserError extends Error {}

async function call(path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${API}/${path}`, {
    method: body ? "POST" : "GET",
    headers: { "User-Agent": UA, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cf: { cacheTtl: 0, cacheEverything: false },
  } as RequestInit);
  const text = await res.text();
  let j: any = null;
  try { j = JSON.parse(text); } catch {}
  if (!res.ok || j === null) return { __err: res.status, __msg: j?.message ?? text.slice(0, 120) };
  return j;
}

const CT = (s: unknown, withTime = false) => {
  if (typeof s !== "string" || !s) return null;
  const d = new Date(s);
  if (isNaN(+d)) return s;
  const t = d.toLocaleString("sv-SE", { timeZone: "America/Chicago" });
  return withTime ? t.slice(0, 16) + " CT" : t.slice(0, 10);
};
const strip = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length)));
const CASE_RE = /^[A-Za-z0-9 #.,_+-]{3,30}$/;
const NAME_RE = /^[A-Za-z][A-Za-z '.-]{0,59}$/;

const ok = (obj: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(obj) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) }] });
const wrap = <A,>(fn: (a: A) => Promise<unknown>) => async (a: A) => { try { return ok(await fn(a)); } catch (e) { return fail(e); } };

const JAIL = {
  washington: {
    county: "Washington County, AR",
    roster: "https://www.washcosoar.gov/res/DetaineeAlphaRoster.aspx",
  },
  benton: {
    county: "Benton County, AR",
    roster: "https://sheriff.bentoncountyar.gov/jail-dashboard/",
    note: "Official sheriff site; may block non-browser clients",
  },
};

function summarizeCase(c: any, docketLimit: number) {
  const parties = (c.caseParticipants ?? []).map((p: any) => strip({ type: p.partyType, name: p.name, aliases: p.aliases }));
  const sentencesBy = new Map<string, any[]>();
  for (const s of c.caseSentences ?? []) {
    const k = String(s.entityId);
    const arr = sentencesBy.get(k) ?? [];
    arr.push(strip({
      desc: s.sentenceDesc, length: s.sentenceLength ? `${s.sentenceLength}${s.sentenceUnit ?? ""}` : null,
      suspended: s.sentenceSuspLength ? `${s.sentenceSuspLength}${s.sentenceSuspUnit ?? ""}` : null,
      served: s.sentenceServedLength ? `${s.sentenceServedLength}${s.sentenceServedUnit ?? ""}` : null,
      signed: CT(s.sentenceSignedDate), counts: Array.isArray(s.offenseDesc) ? s.offenseDesc.map((x: string) => x.split(",")[0]).join(",") : null,
    }));
    sentencesBy.set(k, arr);
  }
  const charges = (c.caseOffenses ?? []).map((o: any) => strip({
    n: o.offenseChrgNo, defendant: o.name, statute: o.offenseCode, charge: o.offenseDesc, level: o.offenseLevelDesc,
    offense_date: CT(o.offenseViolationDate), plea: o.pleaDesc, plea_date: CT(o.pleaDate),
    disposition: o.dispositionDesc, disposition_date: CT(o.dispositionDate), citation: o.citationNo,
  }));
  const sentences = [...new Set([...sentencesBy.values()].flat().map((x) => JSON.stringify(x)))].map((x) => JSON.parse(x));
  const hearings = (c.caseEvents ?? [])
    .map((e: any) => strip({ when: CT(e.eventDateTime, true), event: e.eventDesc, room: e.room, court: e.locationDesc, judge: e.judgeName, _t: e.eventDateTime }))
    .sort((a: any, b: any) => String(b._t).localeCompare(String(a._t)))
    .map(({ _t, ...r }: any) => r);
  const dockets = [...(c.caseDockets ?? [])].sort((a: any, b: any) => String(b.docketFilingDate).localeCompare(String(a.docketFilingDate)) || b.docketSeqNo - a.docketSeqNo);
  const docket = dockets.slice(0, docketLimit).map((d: any) => strip({
    date: CT(d.docketFilingDate), entry: d.docketDesc, text: d.docketText && d.docketText !== d.docketDesc ? String(d.docketText).replace(/\s+/g, " ").slice(0, 200) : null,
    by: d.entityName, docs: d.docketDocuments?.length || null,
  }));
  const milestones = (c.caseMilestones ?? []).map((m: any) => strip({ desc: m.milestoneDesc, due: CT(m.changedDueDate ?? m.dueDate), filed: CT(m.filingDate) }));
  return strip({
    case_id: c.caseId, title: c.caseTitle, desc: c.caseDesc, type: c.caseType, court: c.courtName, county: c.courtDesc, division: c.courtLocation,
    status: c.statusDesc, filed: CT(c.caseFilingDate), trial: c.caseTrialDesc, citation: c.citationNo,
    parties, charges, sentences, hearings, milestones,
    docket_total: dockets.length, docket, ...(dockets.length > docketLimit ? { docket_truncated: true } : {}),
    documents: (c.caseDocuments?.length ?? 0) + dockets.reduce((n: number, d: any) => n + (d.docketDocuments?.length ?? 0), 0) || null,
    url: `https://caseinfo.arcourts.gov/opad/case/${encodeURIComponent(c.caseId)}`,
  });
}

function createServer() {
  const server = new McpServer({ name: "arcourts", version: "1.0.0" });
  let searchParty: (a: any) => Promise<any>;
  let getCase: (a: any) => Promise<any>;

  server.registerTool("search_party", {
    description: "Search Arkansas state court cases by party name (Search ARCourts). Returns one row per case: [case_id, filed, county, case_type, status, party_role, party_name, caption]. Use get_case for details.",
    inputSchema: {
      last_name: z.string().min(2).max(60).describe("Last name or business name start"),
      first_name: z.string().max(15).optional(),
      middle_name: z.string().max(15).optional(),
      county: z.string().max(30).optional().describe("e.g. Washington, Benton"),
      page: z.number().int().min(1).max(20).optional(),
      page_size: z.number().int().min(1).max(25).optional().describe("Default 15, max 25"),
    },
  }, wrap(searchParty = async (a: { last_name: string; first_name?: string; middle_name?: string; county?: string; page?: number; page_size?: number }): Promise<any> => {
    for (const [k, v] of Object.entries({ last_name: a.last_name, first_name: a.first_name, middle_name: a.middle_name, county: a.county }))
      if (v && !NAME_RE.test(v.trim())) throw new UserError(`${k} has unsupported characters`);
    const op = (v: string) => (v.length < 3 ? "EQUALS" : "STARTS_WITH");
    const f: any[] = [{ fieldName: "LastName", operator: op(a.last_name.trim()), fieldValue: a.last_name.trim().toUpperCase() }];
    if (a.first_name) f.push({ fieldName: "FirstName", operator: op(a.first_name.trim()), fieldValue: a.first_name.trim().toUpperCase() });
    if (a.middle_name) f.push({ fieldName: "MiddleName", operator: "STARTS_WITH", fieldValue: a.middle_name.trim().toUpperCase() });
    if (a.county) f.push({ fieldName: "CountyName", operator: "EQUALS", fieldValue: a.county.trim().replace(/\s+county$/i, "").toUpperCase() });
    const size = a.page_size ?? 15;
    const j = await call("participants/search", { participantSearchRequest: { searchCriteria: {
      filterBy: [f], paging: { pageSize: size, pageNumber: a.page ?? 1 }, sortBy: [{ fieldName: "CaseFilingDate", direction: "DESCENDING" }],
    } } });
    if (j.__err) throw new UserError(`ARCourts search failed (${j.__err}). Try a more specific name or add county.`);
    return {
      source: SOURCE, total: j.paging?.totalRecords ?? null, page: j.paging?.pageNumber ?? 1, pages: j.paging?.totalPages ?? null,
      cols: ["case_id", "filed", "county", "case_type", "status", "role", "name", "caption"],
      rows: (j.items ?? []).map((i: any) => [i.caseId, CT(i.caseFilingDate), i.countyName ?? null, i.caseType ?? null, i.statusDesc ?? null, i.partyType ?? null, i.fullName ?? null, i.caseDesc ?? null]),
    };
  }));

  server.registerTool("get_case", {
    description: "Full case detail by case number (e.g. 72CR-22-1000) or citation number: parties, charges with pleas/dispositions, sentences, hearings, milestones, latest docket entries.",
    inputSchema: {
      case_number: z.string().min(3).max(30),
      docket_limit: z.number().int().min(0).max(100).optional().describe("Most recent docket entries to return, default 25"),
    },
  }, wrap(getCase = async (a: { case_number: string; docket_limit?: number }): Promise<any> => {
    const id = a.case_number.trim().toUpperCase();
    if (!CASE_RE.test(id)) throw new UserError("case_number has unsupported characters");
    let c = await call(`cases/${encodeURIComponent(id)}`);
    if (c.__err) {
      const s = await call("cases/search", { caseSearchRequest: { searchCriteria: {
        filterBy: [[{ fieldName: "CaseId", operator: "EQUALS", fieldValue: id }], [{ fieldName: "CitationNo", operator: "EQUALS", fieldValue: id }]],
        paging: { pageSize: 5, pageNumber: 1 },
      } } });
      const items = s.__err ? [] : s.items ?? [];
      if (!items.length) throw new UserError(`No public case found for "${id}" (may be sealed, confidential, or mistyped).`);
      if (items.length > 1) return { source: SOURCE, matches: items.map((i: any) => strip({ case_id: i.caseId, desc: i.caseDesc, court: i.courtName, filed: CT(i.caseFilingDate), citation: i.citationNo })) };
      c = await call(`cases/${encodeURIComponent(items[0].caseId)}`);
      if (c.__err) throw new UserError(`ARCourts case fetch failed (${c.__err}).`);
    }
    return { source: SOURCE, ...summarizeCase(c, a.docket_limit ?? 25) };
  }));

  server.registerTool("lookup", {
    description: "One call: search a party name and return full details for the newest matching cases (search_party + get_case combined).",
    inputSchema: {
      last_name: z.string().min(2).max(60),
      first_name: z.string().max(15).optional(),
      county: z.string().max(30).optional(),
      max_cases: z.number().int().min(1).max(5).optional().describe("Cases to expand, default 3"),
      docket_limit: z.number().int().min(0).max(25).optional().describe("Docket entries per case, default 10"),
    },
  }, wrap(async (a: { last_name: string; first_name?: string; county?: string; max_cases?: number; docket_limit?: number }) => {
    const s = await searchParty({ last_name: a.last_name, first_name: a.first_name, county: a.county, page_size: 25 });
    const ids = [...new Set((s.rows as any[]).map((r) => r[0]))].slice(0, a.max_cases ?? 3);
    const cases = [];
    for (const id of ids) {
      try { const { source, ...c } = await getCase({ case_number: id, docket_limit: a.docket_limit ?? 10 }); cases.push(c); }
      catch (e) { cases.push({ case_id: id, error: e instanceof Error ? e.message : String(e) }); }
    }
    return { source: SOURCE, total_matches: s.total, rows_shown: s.rows.length, cases_expanded: cases.length, cases, more: s.rows.length > ids.length ? "use search_party / get_case for the rest" : undefined };
  }));

  server.registerTool("jail_roster_links", {
    description: "Official public jail/detention roster links for Washington and Benton County, Arkansas (links only; no data is fetched).",
    inputSchema: { county: z.enum(["washington", "benton"]).optional() },
  }, wrap(async (a: { county?: "washington" | "benton" }) => (a.county ? JAIL[a.county] : Object.values(JAIL))));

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
    if (url.pathname === "/" || url.pathname === "") return new Response("ARCourts MCP (case-by-case public lookups). Connect at /mcp", { status: 200 });
    return new Response("Not found", { status: 404 });
  },
};
