# mcp-connectors

Eleven free, **read-only** [Model Context Protocol](https://modelcontextprotocol.io) servers for public data. Each one is a small TypeScript Cloudflare Worker that works with any MCP client (Grok, Claude, Cursor, and others). No API keys, no secrets, no database.

Live status page and copy-paste addresses: https://mcp-dash.pages.dev

| Server | Tools | What it does | Data source |
|---|---|---|---|
| `openmeteo` | `current_weather`, `hourly_forecast`, `daily_forecast` | Forecasts by place name or lat/lon (7-day hourly, 16-day daily) | [Open-Meteo](https://open-meteo.com) |
| `noaa` | `get_point`, `get_forecast`, `get_alerts` | US forecasts and active weather alerts | [NWS API](https://www.weather.gov/documentation/services-web-api) |
| `fda` | `food_enforcement`, `drug_enforcement` | Food and drug recall reports | [openFDA](https://open.fda.gov) |
| `arcourts` | `lookup`, `search_party`, `get_case`, `jail_roster_links` | Arkansas court case and party search; links to county jail rosters | [ARCourts](https://caseinfo.arcourts.gov) |
| `artraffic` | `incidents`, `closures` | Live Arkansas incidents and road closures, by region, county, or route | ARDOT / IDrive Arkansas |
| `netlookup` | `profile`, `dns_lookup`, `reverse_dns`, `whois_domain`, `whois_ip`, `ip_info` | DNS, reverse DNS, domain and IP WHOIS (RDAP), IP owner and location | DNS-over-HTTPS, RDAP |
| `osm` | `geocode`, `nearby`, `route` | Address to coordinates, nearby places by category, driving distance and time | Nominatim, Overpass, OSRM |
| `news` | `local_news`, `world_news` | Latest headlines from public RSS feeds (NW Arkansas and world) | Publisher RSS |
| `classactions` | `list_settlements`, `get_settlement` | Open class-action settlements: deadline, claim site, who qualifies, payout | [Top Class Actions](https://topclassactions.com) |
| `inaturalist` | `search_taxa`, `search_observations` | Species search and nearby wildlife observations | [iNaturalist](https://www.inaturalist.org) |
| `openfoodfacts` | `get_product`, `search_products` | Food products by barcode or name: ingredients, nutrition, scores | [Open Food Facts](https://world.openfoodfacts.org) |

## Install and run

Requires Node 20+.

```bash
git clone https://github.com/NeuraLattice/mcp-connectors.git
cd mcp-connectors
npm install
npx wrangler dev --config servers/noaa/wrangler.jsonc   # any folder under servers/
```

The server listens at `http://localhost:8787/mcp` (Streamable HTTP). Point an MCP client at that URL.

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
- `arcourts` is for non-commercial, case-by-case lookups under Arkansas court rules. Don't mass-query it.
- Be kind to upstream services. Results are cached briefly where the source allows it.
- Respect each data source's terms of use.

## License

MIT. See [LICENSE](LICENSE).
