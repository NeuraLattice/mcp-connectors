// Smoke test: start each server with `wrangler dev`, run MCP initialize + tools/list, report tool names.
// Offline-safe: it never calls an upstream API. Usage: node scripts/smoke.mjs [server ...]
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";

const all = readdirSync("servers", { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const names = process.argv.slice(2).length ? process.argv.slice(2) : all;
const H = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

async function rpc(url, body, extra = {}) {
  const r = await fetch(url, { method: "POST", headers: { ...H, ...extra }, body: JSON.stringify(body) });
  const t = await r.text();
  const m = t.match(/^data: (.*)$/m);
  return JSON.parse(m ? m[1] : t);
}

async function check(name, port) {
  const p = spawn("npx", ["wrangler", "dev", "--config", `servers/${name}/wrangler.jsonc`, "--port", String(port), "--inspector-port", String(port + 1000), "--local"],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
  let log = "";
  p.stdout.on("data", (d) => (log += d)); p.stderr.on("data", (d) => (log += d));
  const url = `http://127.0.0.1:${port}/mcp`;
  try {
    for (let i = 0; i < 90; i++) { if (/Ready on/.test(log)) break; if (p.exitCode !== null) throw new Error("wrangler exited: " + log.slice(-400)); await new Promise((r) => setTimeout(r, 500)); }
    const init = await rpc(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } });
    if (!init.result) throw new Error("initialize failed: " + JSON.stringify(init));
    const list = await rpc(url, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = list.result?.tools?.map((t) => t.name) ?? [];
    if (!tools.length) throw new Error("no tools: " + JSON.stringify(list));
    return { name, ok: true, tools };
  } catch (e) { return { name, ok: false, error: String(e.message ?? e) }; }
  finally { p.kill("SIGTERM"); }
}

const results = [];
await Promise.all(names.map(async (n, i) => { results[i] = await check(n, 8800 + i); }));
for (const r of results) console.log(r.ok ? `PASS ${r.name}: ${r.tools.join(", ")}` : `FAIL ${r.name}: ${r.error}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
