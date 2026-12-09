// Pure parsing / merge logic (no Worker APIs) so it can be unit-tested in Node.

export type Proof = "yes" | "no" | "unknown";
export type Settlement = {
  id: string;
  title: string;
  claim_deadline: string | null; // YYYY-MM-DD
  admin_claim_url: string | null; // official settlement admin / claim site (not the article)
  settlement_website?: string | null;
  article_urls: string[];
  who_qualifies: string | null;
  states: string[]; // 2-letter codes the class is limited to ([] = no state limit detected)
  payout_estimate: string | null;
  proof_required: Proof;
  proof_note?: string | null; // raw source wording
  no_proof: boolean;
  proof_inferred?: boolean; // true when proof_required was inferred from wording (e.g. "N/A"), not a plain Yes/No
  status: "open" | "closed";
  posted_or_updated: string | null; // YYYY-MM-DD
  case_name?: string | null;
  sources: string[];
};

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };
export const decode = (s: string) =>
  s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
   .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
   .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);
export const text = (h: string) => decode(h.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, " ")).replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "").replace(/\s+/g, " ").trim();
export const clip = (s: string | null, n = 400) => (!s ? s : s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…" : s);

// ---- dates ----
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n: number) => String(n).padStart(2, "0");
export function isoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  let m = s.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
  if (m) {
    let y = +m[3]; if (y < 100) y += 2000;
    const mo = +m[1], d = +m[2];
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return `${y}-${pad(mo)}-${pad(d)}`;
  }
  m = s.match(/\b(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/i);
  if (m) return `${m[3]}-${pad(MONTHS[m[1].toLowerCase()])}-${pad(+m[2])}`;
  return null;
}

// ---- URLs / keys ----
export function cleanUrl(u: string | null | undefined): string | null {
  if (!u) return null;
  let s = decode(u.trim());
  if (!/^https?:\/\//i.test(s)) { if (/^[\w.-]+\.[a-z]{2,}/i.test(s)) s = "https://" + s; else return null; }
  try { const x = new URL(s); if (/topclassactions\.com$|classaction\.org$/i.test(x.hostname)) return null; return x.toString(); } catch { return null; }
}
export const hostOf = (u: string | null) => { try { return u ? new URL(u).hostname.toLowerCase().replace(/^www\./, "") : null; } catch { return null; } };
// Admin firms that host many settlements under one domain: keep the first path segment in the key.
const SHARED = /(^|\.)(kccllc\.net|gilardi\.com|epiqglobal\.com|angeiongroup\.com|simpluris\.com|jndla\.com|cptgroup\.com|rustconsulting\.com|ankura\.com|atticusadmin\.com|kroll\.com|veritaglobal\.com|classactionadministration\.com|analyticsllc\.com)$/;
export function adminKey(u: string | null): string | null {
  const h = hostOf(u); if (!h) return null;
  if (!SHARED.test(h)) return h;
  const seg = new URL(u!).pathname.split("/").filter(Boolean)[0]?.toLowerCase();
  return seg ? `${h}/${seg}` : h;
}
// Brand stem of a host, e.g. skin360bipasettlement.pnclassaction.com -> skin360bipasettlement
export function stem(h: string | null): string | null {
  if (!h) return null;
  const parts = h.split(".");
  const s = parts.length > 2 && /classaction|settlement|admin|claims?/i.test(parts.slice(1).join(".")) && parts[0].length > 6 ? parts[0] : parts.slice(-2)[0];
  return s && s.length >= 6 ? s : null;
}

// ---- titles ----
export function normTitle(t: string): string {
  return t.toLowerCase()
    .replace(/\$[\d.,]+\s*(?:[mkb]|million|billion)?\b/g, " ")
    .replace(/\b(class action|settlements?|lawsuits?|the|a|an|of|and|for|in|to|over|claims?)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

// ---- proof ----
export function proofOf(raw: string | null): Proof {
  return proofInfo(raw).v;
}
// explicit = the source gave a plain Yes/No; otherwise inferred from descriptive wording.
export function proofInfo(raw: string | null): { v: Proof; explicit: boolean } {
  if (!raw) return { v: "unknown", explicit: false };
  const s = raw.toLowerCase().trim();
  if (/^(no|none|not required)\b/.test(s) && !/\b(should|must|required to) (provide|submit|include)|subclass b/.test(s)) return { v: "no", explicit: true };
  if (/^(yes|required)\b/.test(s)) return { v: "yes", explicit: true };
  // "Proof of Purchase: N/A" = no purchase proof applies. 
  if (/^n\/a\b/.test(s)) return { v: "no", explicit: false };
  if (/^(tbd|unknown)\b/.test(s)) return { v: "unknown", explicit: false };
  if (/\bnone required\b|\bnot required\b|\boptional\b|\bcan submit\b|\bmay submit\b|to receive a larger/.test(s)) return { v: "unknown", explicit: false };
  if (/receipt|invoice|statement|documentation|records|proof|must (provide|include)|serial number|model number|account information/.test(s)) return { v: "yes", explicit: false };
  return { v: "unknown", explicit: false };
}

// ---- states ----
const STATES: [string, string][] = [["Alabama","AL"],["Alaska","AK"],["Arizona","AZ"],["Arkansas","AR"],["California","CA"],["Colorado","CO"],["Connecticut","CT"],["Delaware","DE"],["Florida","FL"],["Georgia","GA"],["Hawaii","HI"],["Idaho","ID"],["Illinois","IL"],["Indiana","IN"],["Iowa","IA"],["Kansas","KS"],["Kentucky","KY"],["Louisiana","LA"],["Maine","ME"],["Maryland","MD"],["Massachusetts","MA"],["Michigan","MI"],["Minnesota","MN"],["Mississippi","MS"],["Missouri","MO"],["Montana","MT"],["Nebraska","NE"],["Nevada","NV"],["New Hampshire","NH"],["New Jersey","NJ"],["New Mexico","NM"],["New York","NY"],["North Carolina","NC"],["North Dakota","ND"],["Ohio","OH"],["Oklahoma","OK"],["Oregon","OR"],["Pennsylvania","PA"],["Rhode Island","RI"],["South Carolina","SC"],["South Dakota","SD"],["Tennessee","TN"],["Texas","TX"],["Utah","UT"],["Vermont","VT"],["Virginia","VA"],["Washington","WA"],["West Virginia","WV"],["Wisconsin","WI"],["Wyoming","WY"],["Puerto Rico","PR"],["District of Columbia","DC"]];
const STATE_RE = new RegExp(`\\b(${STATES.map((s) => s[0]).sort((a, b) => b.length - a.length).join("|")})\\b`, "g");
const CODE = Object.fromEntries(STATES);
// States the class is limited to. Heuristic: a state named in the title, or near residency/location words in the eligibility text.
export function statesOf(title: string, who: string | null): string[] {
  const out = new Set<string>();
  const strip = (x: string) => x.replace(/Washington,? D\.?C\.?/g, "District of Columbia").replace(/Washington (Nationals|Commanders|Wizards|Capitals|Post)/g, "").replace(/(University|College|County|Hospital|Health|Bank|Mutual|Gas|Electric|Power)\s+of\s+[A-Z][a-z]+/g, "");
  for (const m of strip(title).matchAll(STATE_RE)) out.add(CODE[m[1]]);
  if (who) {
    const w = strip(who);
    const cue = /(resident|residents|resided|residing|lived|living|located|purchased|bought|in the state|while in|state of|in)\s+(?:[^.]{0,40}?\s)?$/i;
    for (const m of w.matchAll(STATE_RE)) {
      const before = w.slice(Math.max(0, m.index! - 60), m.index!);
      if (cue.test(before) || /\b(in|of)\s*$/i.test(before)) {
        // skip "West Virginia" double-counting "Virginia"
        if (m[1] === "Virginia" && /West\s*$/.test(before)) continue;
        out.add(CODE[m[1]]);
      }
    }
  }
  return [...out].sort();
}

// ---- Top Class Actions (WP REST API, category 18 = open settlements) ----
export type TcaPost = { id: number; date: string; modified: string; link: string; title: { rendered: string }; content: { rendered: string } };
export type Raw = Omit<Settlement, "id" | "status" | "sources" | "article_urls"> & { source: string; article_url: string; alt_urls: string[]; past?: boolean };

function tcaFields(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /<h6[^>]*wp-block-heading[^>]*>([\s\S]*?)<\/h6>/gi;
  const hits = [...html.matchAll(re)];
  hits.forEach((m, i) => {
    const label = text(m[1]).toLowerCase().replace(/[’']/g, "'");
    const end = i + 1 < hits.length ? hits[i + 1].index! : Math.min(html.length, m.index! + 6000);
    out[label] = html.slice(m.index! + m[0].length, end);
  });
  return out;
}
const hrefIn = (h: string | undefined, cls?: RegExp) => {
  if (!h) return null;
  if (cls) { const m = h.match(cls); if (m) return m[1]; }
  const m = h.match(/href="([^"]+)"/i);
  return m ? m[1] : null;
};
const field = (h: string | undefined) => (h ? text(h.replace(/<div class="wp-block-columns[\s\S]*$/i, "")) || null : null);

export function parseTca(p: TcaPost): Raw {
  const f = tcaFields(p.content.rendered);
  const title = text(p.title.rendered);
  const claim = cleanUrl(hrefIn(f["claim form"], /tca-file-claim[\s\S]*?href="([^"]+)"/i));
  const site = cleanUrl(hrefIn(f["settlement website"]));
  const who = clip(field(f["who's eligible"]));
  const proofRaw = field(f["proof of purchase"]);
  const pay = field(f["potential award"]);
  const dl = isoDate(field(f["claim form deadline"]));
  return {
    source: "topclassactions.com",
    title,
    claim_deadline: dl,
    admin_claim_url: claim || site,
    settlement_website: site,
    alt_urls: [claim, site].filter(Boolean) as string[],
    article_url: p.link,
    who_qualifies: who,
    states: statesOf(title, who),
    payout_estimate: pay && !/^tbd$/i.test(pay) ? clip(pay, 160) : pay,
    proof_required: proofOf(proofRaw),
    proof_note: proofRaw,
    no_proof: proofOf(proofRaw) === "no",
    posted_or_updated: isoDate(p.modified) || isoDate(p.date),
    case_name: clip(field(f["case name"]), 200),
  };
}

// ---- merge / dedupe ----
async function sha(s: string) {
  const b = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].slice(0, 6).map((x) => x.toString(16).padStart(2, "0")).join("");
}
const better = <T>(a: T | null | undefined, b: T | null | undefined) => (a !== null && a !== undefined && a !== "" ? a : b ?? null);

export async function merge(raws: Raw[], todayIso: string): Promise<Settlement[]> {
  type G = { raws: Raw[]; keys: Set<string> };
  const groups: G[] = [];
  const index = new Map<string, G>();
  const rawKeys = (r: Raw) => {
    const k = new Set<string>();
    for (const u of r.alt_urls) { const a = adminKey(u); if (a) k.add("a:" + a); const h = hostOf(u); const s = h && !SHARED.test(h) ? stem(h) : null; if (s) k.add("s:" + s); }
    const nt = normTitle(r.title); if (nt.length >= 8) k.add("t:" + nt);
    return k;
  };
  // A key shared by 2+ different rows of the same source (e.g. a forms host like forms.ksacms.com) is not identifying: drop it.
  const count = new Map<string, number>();
  const keyed = raws.map((r) => ({ r, ks: rawKeys(r) }));
  for (const { r, ks } of keyed) for (const k of ks) count.set(r.source + "|" + k, (count.get(r.source + "|" + k) ?? 0) + 1);
  const generic = new Set([...count].filter(([, n]) => n > 1).map(([k]) => k.split("|")[1]));
  const keysOf = (r: Raw) => new Set([...rawKeys(r)].filter((k) => !generic.has(k)));
  const idKey = (r: Raw) => { for (const u of [r.settlement_website, r.admin_claim_url]) { const a = adminKey(u ?? null); if (a && !generic.has("a:" + a)) return "admin:" + a; } return "title:" + normTitle(r.title); };
  // TCA first so its richer record leads each group.
  const ordered = [...raws].sort((a, b) => (a.source === b.source ? 0 : a.source === "topclassactions.com" ? -1 : 1));
  for (const r of ordered) {
    const ks = keysOf(r);
    let g: G | undefined;
    for (const k of ks) { const hit = index.get(k); if (hit && !hit.raws.some((x) => x.source === r.source)) { g = hit; break; } }
    if (!g) { g = { raws: [], keys: new Set() }; groups.push(g); }
    g.raws.push(r);
    for (const k of ks) { g.keys.add(k); if (!index.has(k)) index.set(k, g); }
  }
  const out: Settlement[] = [];
  for (const g of groups) {
    const [p, ...rest] = g.raws;
    const all = g.raws;
    const pick = <K extends keyof Raw>(k: K) => all.reduce<Raw[K] | null>((acc, r) => better(acc, r[k]) as Raw[K] | null, null);
    // Prefer the proof answer that is not "unknown".
    const ex = all.map((r) => ({ r, ...proofInfo(r.proof_note ?? null) }));
    const best = ex.find((x) => x.explicit && x.v !== "unknown") ?? ex.find((x) => x.v !== "unknown");
    const proof = best?.v ?? "unknown";
    // Keep the claim link from the source post; fall back to other links.
    const admin = pick("admin_claim_url") as string | null;
    const deadline = pick("claim_deadline") as string | null;
    const who = all.map((r) => r.who_qualifies).filter(Boolean).sort((a, b) => b!.length - a!.length)[0] ?? null;
    const states = [...new Set(all.flatMap((r) => r.states))].sort();
    const id = "ca-" + (await sha(idKey(p)));
    const past = deadline ? deadline < todayIso : all.every((r) => r.past);
    out.push({
      id,
      title: p.title,
      claim_deadline: deadline,
      admin_claim_url: admin,
      settlement_website: pick("settlement_website") as string | null,
      article_urls: all.map((r) => r.article_url),
      who_qualifies: who,
      states,
      payout_estimate: (all.map((r) => r.payout_estimate).find((x) => x && !/^(tbd|varies)$/i.test(x)) ?? pick("payout_estimate")) as string | null,
      proof_required: proof,
      proof_note: all.map((r) => r.proof_note).filter(Boolean).join(" / ") || null,
      no_proof: proof === "no",
      ...(best && !best.explicit ? { proof_inferred: true } : {}),
      status: past ? "closed" : "open",
      posted_or_updated: pick("posted_or_updated") as string | null,
      case_name: pick("case_name") as string | null,
      sources: [...new Set(all.map((r) => r.source))],
    });
    void rest;
  }
  // Rare: two different settlements hashing to the same admin key -> disambiguate with title.
  const seen = new Map<string, number>();
  for (const s of out) { const n = seen.get(s.id) ?? 0; seen.set(s.id, n + 1); if (n) s.id = s.id + "-" + (await sha(normTitle(s.title))).slice(0, 4); }
  return out;
}
