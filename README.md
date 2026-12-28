# mcp-connectors

Eleven free, **read-only** [Model Context Protocol](https://modelcontextprotocol.io) servers for public data. Each one is a lightweight TypeScript Cloudflare Worker using Streamable HTTP that works out of the box with **Cursor, Claude, Grok, and any MCP client** — no API keys, no signup, no database.

- **Live status & interactive tool inspector:** https://mcp-dash.pages.dev
- **Need a custom or private MCP server?** [Open a custom build inquiry](https://github.com/NeuraLattice/mcp-connectors/issues/new?title=Custom+MCP+Server+Inquiry&body=Data+source+or+API%3A%0ATarget+MCP+client%3A%0ATimeline+%26+budget+range%3A) (paid fixed-scope builds for internal APIs, private databases, and auth-gated Workers).

## Live Endpoints (Copy & Paste)

| Server | Live MCP Endpoint | Tools | What it does | Data source |
|---|---|---|---|---|
| `netlookup` | `https://mcp-netlookup.nyxonstash.workers.dev/mcp` | `profile`, `dns_lookup`, `reverse_dns`, `whois_domain`, `whois_ip`, `ip_info` | DNS, reverse DNS, domain/IP WHOIS (RDAP), IP owner & location | DNS-over-HTTPS, RDAP |
| `openmeteo` | `https://mcp-openmeteo.nyxonstash.workers.dev/mcp` | `current_weather`, `hourly_forecast`, `daily_forecast` | Forecasts by place name or lat/lon (7-day hourly, 16-day daily) | [Open-Meteo](https://open-meteo.com) |
| `noaa` | `https://mcp-noaa.nyxonstash.workers.dev/mcp` | `get_point`, `get_forecast`, `get_alerts` | US forecasts and active weather alerts | [NWS API](https://www.weather.gov/documentation/services-web-api) |
| `osm` | `https://mcp-osm.nyxonstash.workers.dev/mcp` | `geocode`, `nearby`, `route` | Address to coordinates, nearby places, driving distance & time | Nominatim, Overpass, OSRM |
| `fda` | `https://fda.nyxonstash.workers.dev/mcp` | `food_enforcement`, `drug_enforcement` | Food and drug recall reports | [openFDA](https://open.fda.gov) |
| `classactions` | `https://mcp-classactions.nyxonstash.workers.dev/mcp` | `list_settlements`, `get_settlement` | Open class-action settlements: deadline, claim site, eligibility, payout | [Top Class Actions](https://topclassactions.com) |
| `openfoodfacts` | `https://mcp-openfoodfacts.nyxonstash.workers.dev/mcp` | `get_product`, `search_products` | Food products by barcode or name: ingredients, nutrition, scores | [Open Food Facts](https://world.openfoodfacts.org) |
| `inaturalist` | `https://mcp-inaturalist.nyxonstash.workers.dev/mcp` | `search_taxa`, `search_observations` | Species search and nearby wildlife observations | [iNaturalist](https://www.inaturalist.org) |
| `news` | `https://mcp-news.nyxonstash.workers.dev/mcp` | `local_news`, `world_news` | Latest headlines from public RSS feeds (NW Arkansas and world) | Publisher RSS |
| `arcourts` | `https://mcp-arcourts.nyxonstash.workers.dev/mcp` | `lookup`, `search_party`, `get_case`, `jail_roster_links` | Arkansas court case and party search; county jail roster links | [ARCourts](https://caseinfo.arcourts.gov) |
| `artraffic` | `https://mcp-artraffic.nyxonstash.workers.dev/mcp` | `incidents`, `closures` | Live Arkansas incidents and road closures by region, county, or route | ARDOT / IDrive Arkansas |

## Quickstart (Use Live in 30 Seconds)

Add any endpoint to your MCP client config (Cursor `.cursor/mcp.json`, Claude Desktop, or any Streamable HTTP MCP client):

```json
{
  "mcpServers": {
    "noaa-weather": { "url": "https://mcp-noaa.nyxonstash.workers.dev/mcp" },
    "netlookup":    { "url": "https://mcp-netlookup.nyxonstash.workers.dev/mcp" },
    "fda-recalls":  { "url": "https://fda.nyxonstash.workers.dev/mcp" }
  }
}
```

### Test from the command line

```bash
curl -sS -X POST https://mcp-noaa.nyxonstash.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## Self-Host on Your Own Cloudflare Account

Requires Node 20+.

```bash
git clone https://github.com/NeuraLattice/mcp-connectors.git
cd mcp-connectors
npm install
npx wrangler dev --config servers/noaa/wrangler.jsonc   # any folder under servers/
```

The server listens at `http://localhost:8787/mcp` (Streamable HTTP).

Smoke test (starts all 11 servers locally, runs `initialize` and `tools/list`; no upstream calls):

```bash
npm run check
```

Deploy one to your own Cloudflare account (free plan is enough):

```bash
npx wrangler deploy --config servers/noaa/wrangler.jsonc
```

## Notes

- Every tool only reads public data and passes through the source's attribution. Don't present results as official.
- `arcourts` is for non-commercial, case-by-case lookups under Arkansas court rules (AO 19). Don't mass-query it.
- Be kind to upstream services. Results are cached briefly where the source allows it.
- Respect each data source's terms of use.

## License

MIT. See [LICENSE](LICENSE).
