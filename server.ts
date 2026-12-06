// HTTP server: static UI from web/ and a small JSON API. The CoinGecko key stays here.
import { gzipSync } from "node:zlib";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyse, enabled, type AgentEvent, type Goal } from "./lib/agent.js";
import { HttpError } from "./lib/cg.js";
import * as data from "./lib/data.js";
import { prepareMove } from "./lib/move.js";

// This file runs from dist/. Static assets come from web/, compiled browser modules from dist/web/.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WEB = resolve(ROOT, "web"), BUILT = resolve(ROOT, "dist", "web"), LIB = resolve(ROOT, "dist", "lib");
// The pure modules the browser shares with the server and the tests: the maths, the rating scales, the protocol facts.
const SHARED = new Set(["/lib/engine.js", "/lib/rating.js", "/lib/protocols.js"]);
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json" };

async function api(path: string, q: Record<string, string>) {
  if (path === "/api/top") return data.top();
  if (path === "/api/pools") return data.screener(q);
  if (path === "/api/stocks") return data.stocks();
  if (path === "/api/status") return { ...(await data.status()), analyst: enabled() };
  if (path === "/api/protocols") return data.venueVolumes();
  const w = path.match(/^\/api\/wallet\/([^/]+)(\/move)?$/);
  if (w) {
    if (!data.isAddress(w[1])) throw new HttpError(400, "Not a Solana address.");
    if (!w[2]) return data.wallet(w[1]);
    // The move is prepared and simulated here; only the wallet's owner can sign it, in their own wallet.
    if (!data.isAddress(q.position)) throw new HttpError(400, "Name the position to move.");
    return prepareMove(w[1], q.position, q.width ? Number(q.width) : undefined);
  }
  const m = path.match(/^\/api\/pool\/([^/]+)(?:\/(candles|liquidity|peers|risk|compare))?$/);
  if (!m) throw new HttpError(404, "Unknown API route.");
  if (!data.isAddress(m[1])) throw new HttpError(400, "Not a Solana address.");
  if (m[2] === "candles") return data.candles(m[1], q.tf, q.agg, q.days);
  if (m[2] === "liquidity") return data.liquidityHistory(m[1], q.days, q.fee);
  if (m[2] === "peers") return data.peers(m[1]);
  if (m[2] === "risk") return data.rated(m[1]);
  if (m[2] === "compare") {
    const n = (k: string, d: number) => (q[k] === undefined || q[k] === "" ? d : Number(q[k]));
    const depositUsd = n("deposit", 10000), days = n("days", 30), lower = n("lower", 0.9), upper = n("upper", 1.1), trigger = q.trigger ?? "never";
    if (!(depositUsd >= 10 && depositUsd <= 1e8)) throw new HttpError(400, "Deposit must be between $10 and $100M.");
    if (!(days >= 1 && days <= 180)) throw new HttpError(400, "Days must be between 1 and 180.");
    if (!(lower > 0 && lower < 1 && upper > 1 && upper < 100)) throw new HttpError(400, "The range must straddle the entry price.");
    if (trigger !== "never" && trigger !== "exit" && trigger !== "schedule") throw new HttpError(400, "Unknown rebalancing rule.");
    const share = q.share === "keep" ? "keep" : n("share", 0.5), compoundHours = n("compound", 0);
    if (share !== "keep" && !(share >= 0 && share <= 1)) throw new HttpError(400, "Base share must be between 0 and 1.");
    if (!(n("wait", 0) >= 0 && n("every", 24) >= 1 && compoundHours >= 0 && n("tx", 0.01) >= 0 && n("tx", 0.01) < 1000)) throw new HttpError(400, "Strategy settings are out of range.");
    return data.compare(m[1], { depositUsd, days, lower, upper, strategy: { trigger, waitHours: n("wait", 0), everyHours: n("every", 24), baseShare: share, compoundHours, txCostUsd: n("tx", 0.01) } });
  }
  return data.pool(m[1]);
}

// The analyst spends the operator's Anthropic credit, so runs are rationed: two at a time and a set number an hour.
const RUNS_PER_HOUR = Number(process.env.AGENT_RUNS_PER_HOUR) || 20;
const runs: number[] = [];
let running = 0;

function goalFrom(q: Record<string, string>): Goal {
  const depositUsd = Number(q.deposit), days = Number(q.days), { assets, appetite } = q;
  if (!(depositUsd >= 10 && depositUsd <= 1e8)) throw new HttpError(400, "Deposit must be between $10 and $100M.");
  if (days !== 7 && days !== 30 && days !== 90) throw new HttpError(400, "Horizon must be 7, 30 or 90 days.");
  if (assets !== "any" && assets !== "major" && assets !== "dollar" && assets !== "stock") throw new HttpError(400, "Unknown asset choice.");
  if (appetite !== "low" && appetite !== "medium" && appetite !== "high") throw new HttpError(400, "Unknown risk appetite.");
  if (q.wallet && !data.isAddress(q.wallet)) throw new HttpError(400, "The wallet is not a Solana address.");
  // The note is free text from the visitor: plain characters only, capped in length.
  return { depositUsd, days, assets, appetite, wallet: q.wallet || null, note: (q.note ?? "").replace(/[^\p{L}\p{N} .,;:!?'()%$/+-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 300) };
}

/** Streams one analyst run as lines of JSON, one event per line. */
async function analyst(req: IncomingMessage, res: ServerResponse, q: Record<string, string>) {
  if (!enabled()) throw new HttpError(503, "The analyst is not set up on this server: ANTHROPIC_API_KEY is missing.");
  // A page on another site must not be able to start a run from a visitor's browser.
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") throw new HttpError(403, "Cross-site requests are not accepted.");
  const goal = goalFrom(q), now = Date.now();
  while (runs.length && now - runs[0] > 3600e3) runs.shift();
  if (running >= 2) throw new HttpError(429, "The analyst is busy with other runs. Try again in a minute.");
  if (runs.length >= RUNS_PER_HOUR) throw new HttpError(429, "The analyst has reached its hourly limit on this server. Try again later.");
  runs.push(now); running++;
  const stop = new AbortController();
  res.on("close", () => stop.abort());
  res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
  try { await analyse(goal, (e: AgentEvent) => { res.write(JSON.stringify(e) + "\n"); }, stop.signal); }
  finally { running--; res.end(); }
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const send = (status: number, type: string, body: string | Buffer, cache = "no-store") => {
    const zip = body.length > 1024 && !type.startsWith("font/") && /\bgzip\b/.test(String(req.headers["accept-encoding"]));
    res.writeHead(status, { "content-type": type, "cache-control": cache, ...(zip ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}) });
    res.end(zip ? gzipSync(body) : body);
  };
  try {
    if (req.method !== "GET") return send(405, "text/plain", "Method not allowed");
    if (url.pathname === "/api/analyst") return await analyst(req, res, Object.fromEntries(url.searchParams));
    if (url.pathname.startsWith("/api/")) {
      return send(200, "application/json", JSON.stringify(await api(url.pathname, Object.fromEntries(url.searchParams))), "public, max-age=20");
    }
    const path = normalize(url.pathname === "/" ? "/index.html" : url.pathname);
    // Browser modules are compiled TypeScript; the engine is the very module the server and the tests use.
    const base = path.endsWith(".js") && !path.startsWith("/vendor/") ? BUILT : WEB;
    const shared = SHARED.has(path), file = shared ? resolve(LIB, path.slice(5)) : resolve(base, "." + path);
    if (!shared && !file.startsWith(base + "/")) return send(403, "text/plain", "Forbidden");
    // Only known asset types are served, which also keeps the .ts sources in web/ out.
    const type = TYPES[extname(file)];
    if (!type) return send(404, "text/plain", "Not found");
    send(200, type, await readFile(file));
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT" || e.code === "EISDIR") return send(404, "text/plain", "Not found");
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    send(status, "application/json", JSON.stringify({ error: e.message }));
  }
}).listen(Number(process.env.PORT) || 8787, () => console.log(`http://localhost:${Number(process.env.PORT) || 8787}`));
