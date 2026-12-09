import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const UA = "PublicMcpOpenFoodFacts/1.0 (Cloudflare Worker; public product lookup)";

async function off(path: string): Promise<unknown> {
  const res = await fetch(`https://world.openfoodfacts.org${path}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`OpenFoodFacts ${res.status}: ${(await res.text()).slice(0, 400)}`);
  }
  return res.json();
}

function createServer() {
  const server = new McpServer({ name: "openfoodfacts", version: "1.0.0" });

  server.registerTool(
    "get_product",
    {
      description: "Fetch an Open Food Facts product by barcode (code).",
      inputSchema: { code: z.string().describe("Product barcode") },
    },
    async ({ code }) => {
      const data = await off(`/api/v2/product/${encodeURIComponent(code)}.json`);
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.registerTool(
    "search_products",
    {
      description: "Search Open Food Facts products by free-text query. Also returns top_product: the full record of the first match.",
      inputSchema: {
        query: z.string(),
        page: z.number().int().positive().optional(),
        page_size: z.number().int().positive().max(50).optional(),
      },
    },
    async ({ query, page, page_size }) => {
      const params = new URLSearchParams({
        search_terms: query,
        search_simple: "1",
        action: "process",
        json: "1",
        page: String(page ?? 1),
        page_size: String(page_size ?? 10),
      });
      const data: any = await off(`/cgi/search.pl?${params}`);
      // One call: attach the top match's full product record (additive field).
      const code = data?.products?.[0]?.code;
      if (code) { try { const full: any = await off(`/api/v2/product/${encodeURIComponent(code)}.json`); data.top_product = full?.product ?? full; } catch {} }
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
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
      return new Response("OpenFoodFacts MCP. Connect at /mcp", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  },
};
