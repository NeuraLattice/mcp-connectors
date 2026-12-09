import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const UA = "PublicMcpINaturalist/1.0 (Cloudflare Worker; public biodiversity tools)";

async function inat(path: string): Promise<unknown> {
  const res = await fetch(`https://api.inaturalist.org/v1${path}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`iNaturalist ${res.status}: ${(await res.text()).slice(0, 400)}`);
  }
  return res.json();
}

function createServer() {
  const server = new McpServer({ name: "inaturalist", version: "1.0.0" });

  server.registerTool(
    "search_taxa",
    {
      description: "Search iNaturalist taxa by name.",
      inputSchema: {
        q: z.string().describe("Taxon name query"),
        per_page: z.number().int().positive().max(50).optional(),
      },
    },
    async ({ q, per_page }) => {
      const params = new URLSearchParams({ q, per_page: String(per_page ?? 10) });
      const data = await inat(`/taxa?${params}`);
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.registerTool(
    "search_observations",
    {
      description: "Search public iNaturalist observations. Optional lat/lng/radius (km), taxon_id, or taxon_name (species name, resolved to the best-matching taxon in the same call).",
      inputSchema: {
        q: z.string().optional(),
        taxon_id: z.number().int().optional(),
        taxon_name: z.string().min(2).max(100).optional().describe("Species or taxon name, e.g. 'monarch butterfly'"),
        lat: z.number().optional(),
        lng: z.number().optional(),
        radius: z.number().optional().describe("Search radius in km when lat/lng set"),
        per_page: z.number().int().positive().max(50).optional(),
      },
    },
    async ({ q, taxon_id, taxon_name, lat, lng, radius, per_page }) => {
      let taxon: any;
      if (taxon_name && taxon_id == null) {
        const t: any = await inat(`/taxa/autocomplete?${new URLSearchParams({ q: taxon_name, per_page: "1" })}`);
        const hit = t?.results?.[0];
        if (!hit) throw new Error(`No taxon found for "${taxon_name}"`);
        taxon_id = hit.id; taxon = { id: hit.id, name: hit.name, common_name: hit.preferred_common_name ?? null, rank: hit.rank };
      }
      const params = new URLSearchParams({ per_page: String(per_page ?? 10) });
      if (q) params.set("q", q);
      if (taxon_id != null) params.set("taxon_id", String(taxon_id));
      if (lat != null) params.set("lat", String(lat));
      if (lng != null) params.set("lng", String(lng));
      if (radius != null) params.set("radius", String(radius));
      const data: any = await inat(`/observations?${params}`);
      if (taxon) data.resolved_taxon = taxon;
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
      return new Response("iNaturalist MCP. Connect at /mcp", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  },
};
