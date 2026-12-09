import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const UA = "public-mcp/1.0";

type EnforcementKind = "food" | "drug";

type RecallRow = {
  class: string;
  status: string;
  product: string;
  reason: string;
  firm: string;
  report_date: string;
  link: string;
};

const inputSchema = {
  brand: z.string().optional().describe("Brand or product text matched against product_description"),
  upc: z.string().optional().describe("UPC or code matched against code_info"),
  date_from: z
    .string()
    .regex(/^\d{8}$/)
    .optional()
    .describe("Report date lower bound YYYYMMDD"),
  date_to: z
    .string()
    .regex(/^\d{8}$/)
    .optional()
    .describe("Report date upper bound YYYYMMDD"),
};

function escapeQuotes(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildSearch(args: {
  brand?: string;
  upc?: string;
  date_from?: string;
  date_to?: string;
}): string {
  const { brand, upc, date_from, date_to } = args;
  if (!brand && !upc && !date_from && !date_to) {
    throw new Error("Provide at least one of brand, upc, date_from, or date_to");
  }
  const parts: string[] = [];
  if (brand) parts.push(`product_description:"${escapeQuotes(brand)}"`);
  if (upc) parts.push(`code_info:"${escapeQuotes(upc)}"`);
  if (date_from || date_to) {
    const from = date_from ?? date_to!;
    const to = date_to ?? date_from!;
    parts.push(`report_date:[${from} TO ${to}]`);
  }
  return parts.join(" AND ");
}

function mapRow(kind: EnforcementKind, r: Record<string, unknown>): RecallRow {
  const recallNumber = String(r.recall_number ?? "");
  const base =
    kind === "food"
      ? "https://api.fda.gov/food/enforcement.json"
      : "https://api.fda.gov/drug/enforcement.json";
  return {
    class: String(r.classification ?? ""),
    status: String(r.status ?? ""),
    product: String(r.product_description ?? ""),
    reason: String(r.reason_for_recall ?? ""),
    firm: String(r.recalling_firm ?? ""),
    report_date: String(r.report_date ?? ""),
    link: `${base}?search=recall_number:"${escapeQuotes(recallNumber)}"`,
  };
}

async function fetchClass(
  kind: EnforcementKind,
  baseSearch: string,
  classification: string,
  limit: number
): Promise<RecallRow[]> {
  if (limit <= 0) return [];
  const search = `${baseSearch} AND classification:"${classification}"`;
  const url = new URL(`https://api.fda.gov/${kind}/enforcement.json`);
  url.searchParams.set("search", search);
  url.searchParams.set("limit", String(limit));
  const res = await fetch(url.toString(), {
    headers: { "User-Agent": UA, Accept: "application/json" },
  });
  if (res.status === 404) return [];
  if (!res.ok) {
    throw new Error(`openFDA ${res.status}: ${(await res.text()).slice(0, 400)}`);
  }
  const data = (await res.json()) as { results?: Record<string, unknown>[] };
  return (data.results ?? []).map((r) => mapRow(kind, r));
}

async function searchEnforcement(
  kind: EnforcementKind,
  args: { brand?: string; upc?: string; date_from?: string; date_to?: string }
): Promise<RecallRow[]> {
  const baseSearch = buildSearch(args);
  const cap = 10;
  const classes = ["Class I", "Class II", "Class III"];
  const out: RecallRow[] = [];
  for (const cls of classes) {
    const need = cap - out.length;
    if (need <= 0) break;
    const rows = await fetchClass(kind, baseSearch, cls, need);
    out.push(...rows);
  }
  return out.slice(0, cap);
}

function createServer() {
  const server = new McpServer({ name: "fda", version: "1.0.0" });

  server.registerTool(
    "food_enforcement",
    {
      description:
        "Search FDA food enforcement (recall) records. Requires brand, upc, and/or report date range. Returns Class I first, then II, then III (max 10).",
      inputSchema,
    },
    async (args) => {
      const rows = await searchEnforcement("food", args);
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
    }
  );

  server.registerTool(
    "drug_enforcement",
    {
      description:
        "Search FDA drug enforcement (recall) records. Requires brand, upc, and/or report date range. Returns Class I first, then II, then III (max 10).",
      inputSchema,
    },
    async (args) => {
      const rows = await searchEnforcement("drug", args);
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
    }
  );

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
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return mcp(request, env, ctx);
    }
    if (url.pathname === "/" || url.pathname === "") {
      return new Response("FDA MCP. Connect at /mcp", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  },
};
