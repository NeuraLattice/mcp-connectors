import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const UA = "PublicMcpNOAA/1.0 (Cloudflare Worker; public forecast tools)";

async function nws(path: string): Promise<unknown> {
  const res = await fetch(`https://api.weather.gov${path}`, {
    headers: {
      "User-Agent": UA,
      Accept: "application/geo+json",
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`NWS ${res.status}: ${body.slice(0, 400)}`);
  }
  return res.json();
}

function createServer() {
  const server = new McpServer({ name: "noaa-weather", version: "1.0.0" });

  server.registerTool(
    "get_point",
    {
      description: "Resolve lat/lon to NWS grid point metadata (forecast office, grid X/Y, forecast URLs).",
      inputSchema: {
        lat: z.number().describe("Latitude"),
        lon: z.number().describe("Longitude"),
      },
    },
    async ({ lat, lon }) => {
      const data = await nws(`/points/${lat.toFixed(4)},${lon.toFixed(4)}`);
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.registerTool(
    "get_forecast",
    {
      description: "Get the NWS public forecast for a lat/lon (hourly=false for 12-hour periods).",
      inputSchema: {
        lat: z.number(),
        lon: z.number(),
        hourly: z.boolean().optional().describe("If true, use hourly forecast endpoint"),
      },
    },
    async ({ lat, lon, hourly }) => {
      const point = (await nws(`/points/${lat.toFixed(4)},${lon.toFixed(4)}`)) as {
        properties?: { forecast?: string; forecastHourly?: string };
      };
      const url = hourly ? point.properties?.forecastHourly : point.properties?.forecast;
      if (!url) throw new Error("No forecast URL on point response");
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "application/geo+json" },
      });
      if (!res.ok) throw new Error(`Forecast ${res.status}: ${(await res.text()).slice(0, 400)}`);
      const data = await res.json();
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
  );

  server.registerTool(
    "get_alerts",
    {
      description: "Active NWS weather alerts. Pass a US state/territory two-letter code (area), or lat/lon for point alerts.",
      inputSchema: {
        area: z.string().optional().describe("Two-letter state/territory code, e.g. AR"),
        lat: z.number().optional(),
        lon: z.number().optional(),
      },
    },
    async ({ area, lat, lon }) => {
      let path = "/alerts/active";
      if (area) path = `/alerts/active?area=${encodeURIComponent(area.toUpperCase())}`;
      else if (lat != null && lon != null) {
        path = `/alerts/active?point=${lat.toFixed(4)},${lon.toFixed(4)}`;
      }
      const data = await nws(path);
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
      return new Response("NOAA MCP. Connect at /mcp", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  },
};
