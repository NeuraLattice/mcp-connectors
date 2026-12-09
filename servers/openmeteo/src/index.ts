import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const UA = "PublicMcpOpenMeteo/1.0 (Cloudflare Worker; public weather tools)";

const WMO: Record<number, string> = {
  0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast",
  45: "Fog", 48: "Rime fog",
  51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle",
  56: "Light freezing drizzle", 57: "Freezing drizzle",
  61: "Light rain", 63: "Rain", 65: "Heavy rain",
  66: "Light freezing rain", 67: "Freezing rain",
  71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains",
  80: "Light showers", 81: "Showers", 82: "Heavy showers",
  85: "Light snow showers", 86: "Snow showers",
  95: "Thunderstorm", 96: "Thunderstorm, small hail", 99: "Thunderstorm, hail",
};
const desc = (c: unknown) => (typeof c === "number" ? WMO[c] ?? `Code ${c}` : null);

const DIRS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const compass = (d: unknown) => (typeof d === "number" ? DIRS[Math.round(d / 22.5) % 16] : null);

const locArgs = {
  location: z.string().min(1).max(120).optional().describe("Place name, e.g. 'Little Rock, Arkansas'. Used if lat/lon not given."),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  units: z.enum(["imperial", "metric"]).optional().describe("Default imperial (°F, mph, inch)"),
  timezone: z.string().min(1).max(64).optional().describe("IANA zone or 'auto' (default)"),
};
type LocInput = { location?: string; latitude?: number; longitude?: number; units?: "imperial" | "metric"; timezone?: string };

class UserError extends Error {}

async function getJson(url: string, label: string): Promise<any> {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = null; }
  if (!res.ok || body?.error) {
    const reason = body?.reason ?? text.slice(0, 200);
    throw new UserError(`${label} error ${res.status}: ${reason}`);
  }
  return body;
}

const US_STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
  DE: "Delaware", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa",
  KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan",
  MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire",
  NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio",
  OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota",
  TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia",
  WI: "Wisconsin", WY: "Wyoming", DC: "District of Columbia",
};

// Geocoding API matches only on the place name; a trailing ", Region" is used to filter candidates.
async function geocode(q: string) {
  const parts = q.split(",").map((s) => s.trim()).filter(Boolean);
  const name = parts[0];
  if (!name || name.length < 2) throw new UserError("location must be at least 2 characters");
  const qual = parts.slice(1).map((p) => (US_STATES[p.toUpperCase()] ?? p).toLowerCase());
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=${qual.length ? 20 : 1}&language=en&format=json`;
  const data = await getJson(url, "Geocoding");
  const results: any[] = data?.results ?? [];
  let hit = results[0];
  if (qual.length) {
    hit = results.find((r) => qual.every((qv) =>
      [r.admin1, r.admin2, r.country, r.country_code].some((f) => typeof f === "string" && f.toLowerCase().startsWith(qv))
    ));
    if (!hit) throw new UserError(`No match for "${q}". Try a different spelling or pass latitude/longitude.`);
  }
  if (!hit) throw new UserError(`No match for "${q}". Try a different spelling or pass latitude/longitude.`);
  return { name: hit.name, admin1: hit.admin1 ?? null, country: hit.country ?? null, lat: hit.latitude, lon: hit.longitude };
}

async function resolve(a: LocInput) {
  const hasLat = a.latitude != null, hasLon = a.longitude != null;
  if (hasLat !== hasLon) throw new UserError("Provide both latitude and longitude, or a location name.");
  if (hasLat && hasLon) return { name: null, admin1: null, country: null, lat: a.latitude!, lon: a.longitude! };
  if (a.location) return geocode(a.location);
  throw new UserError("Provide a location name or latitude + longitude.");
}

function unitParams(units: "imperial" | "metric") {
  return units === "metric"
    ? { q: "", out: { temp: "°C", wind: "km/h", precip: "mm" } }
    : { q: "&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch", out: { temp: "°F", wind: "mph", precip: "in" } };
}

async function forecast(a: LocInput, params: string) {
  const loc = await resolve(a);
  const units = a.units ?? "imperial";
  const tz = a.timezone ?? "auto";
  const u = unitParams(units);
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}&timezone=${encodeURIComponent(tz)}${u.q}&${params}`;
  const data = await getJson(url, "Forecast");
  const location: Record<string, unknown> = { lat: +Number(loc.lat).toFixed(4), lon: +Number(loc.lon).toFixed(4) };
  if (loc.name) Object.assign(location, { name: loc.name, admin1: loc.admin1, country: loc.country });
  return { data, head: { location, tz: data.timezone, units: u.out } };
}

const r1 = (v: unknown) => (typeof v === "number" ? Math.round(v * 10) / 10 : null);
const ok = (obj: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(obj) }] });
const fail = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) }],
});
const wrap = <A,>(fn: (a: A) => Promise<unknown>) => async (a: A) => { try { return ok(await fn(a)); } catch (e) { return fail(e); } };

function createServer() {
  const server = new McpServer({ name: "open-meteo-weather", version: "1.0.0" });

  server.registerTool(
    "current_weather",
    { description: "Current conditions for a place name or lat/lon (Open-Meteo). Compact JSON.", inputSchema: locArgs },
    wrap(async (a: LocInput) => {
      const { data, head } = await forecast(a,
        "current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,wind_gusts_10m,wind_direction_10m,is_day" +
        "&hourly=precipitation_probability&forecast_hours=1");
      const c = data.current ?? {};
      return {
        ...head,
        time: c.time,
        cond: desc(c.weather_code),
        temp: r1(c.temperature_2m),
        feels: r1(c.apparent_temperature),
        rh: c.relative_humidity_2m,
        precip: r1(c.precipitation),
        pop: data.hourly?.precipitation_probability?.[0] ?? null,
        wind: r1(c.wind_speed_10m),
        gust: r1(c.wind_gusts_10m),
        dir: compass(c.wind_direction_10m),
        day: c.is_day === 1,
      };
    })
  );

  server.registerTool(
    "hourly_forecast",
    {
      description: "Hourly forecast (1-168 h, default 24). Rows: [time, temp, feels, rh%, precip, pop%, wind, gust, dir, cond].",
      inputSchema: { ...locArgs, hours: z.number().int().min(1).max(168).optional().describe("1-168, default 24") },
    },
    wrap(async (a: LocInput & { hours?: number }) => {
      const hours = a.hours ?? 24;
      const { data, head } = await forecast(a,
        "hourly=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,precipitation_probability,wind_speed_10m,wind_gusts_10m,wind_direction_10m,weather_code" +
        `&forecast_hours=${hours}`);
      const h = data.hourly ?? {};
      const t: string[] = h.time ?? [];
      return {
        ...head,
        cols: ["time", "temp", "feels", "rh", "precip", "pop", "wind", "gust", "dir", "cond"],
        rows: t.map((time, i) => [
          time.slice(5), r1(h.temperature_2m?.[i]), r1(h.apparent_temperature?.[i]), h.relative_humidity_2m?.[i] ?? null,
          r1(h.precipitation?.[i]), h.precipitation_probability?.[i] ?? null, r1(h.wind_speed_10m?.[i]),
          r1(h.wind_gusts_10m?.[i]), compass(h.wind_direction_10m?.[i]), desc(h.weather_code?.[i]),
        ]),
      };
    })
  );

  server.registerTool(
    "daily_forecast",
    {
      description: "Daily forecast (1-16 days, default 7). Rows: [date, cond, hi, lo, feels_hi, feels_lo, rh_mean%, precip, pop_max%, wind_max, gust_max, dir, sunrise, sunset].",
      inputSchema: { ...locArgs, days: z.number().int().min(1).max(16).optional().describe("1-16, default 7") },
    },
    wrap(async (a: LocInput & { days?: number }) => {
      const days = a.days ?? 7;
      const { data, head } = await forecast(a,
        "daily=weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,relative_humidity_2m_mean," +
        "precipitation_sum,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,sunrise,sunset" +
        `&forecast_days=${days}`);
      const d = data.daily ?? {};
      const t: string[] = d.time ?? [];
      const hm = (s: unknown) => (typeof s === "string" ? s.slice(11, 16) : null);
      return {
        ...head,
        cols: ["date", "cond", "hi", "lo", "feels_hi", "feels_lo", "rh", "precip", "pop", "wind", "gust", "dir", "sunrise", "sunset"],
        rows: t.map((date, i) => [
          date, desc(d.weather_code?.[i]), r1(d.temperature_2m_max?.[i]), r1(d.temperature_2m_min?.[i]),
          r1(d.apparent_temperature_max?.[i]), r1(d.apparent_temperature_min?.[i]), d.relative_humidity_2m_mean?.[i] ?? null,
          r1(d.precipitation_sum?.[i]), d.precipitation_probability_max?.[i] ?? null, r1(d.wind_speed_10m_max?.[i]),
          r1(d.wind_gusts_10m_max?.[i]), compass(d.wind_direction_10m_dominant?.[i]), hm(d.sunrise?.[i]), hm(d.sunset?.[i]),
        ]),
      };
    })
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
      return new Response("Open-Meteo MCP. Connect at /mcp", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  },
};
