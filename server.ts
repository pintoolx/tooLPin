// HTTP server: static UI from web/ and a small JSON API. The CoinGecko key stays here.
import { gzipSync } from "node:zlib";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyse, enabled, type AgentEvent, type Goal } from "./lib/agent.js";
import { HttpError } from "./lib/cg.js";
import * as data from "./lib/data.js";
import { rpc } from "./lib/chain.js";
import { prepareMove } from "./lib/move.js";
import { actionGet, actionPost, shareImage, sharePage } from "./lib/share.js";
import { talk } from "./lib/talk.js";
import * as inc from "./lib/incentives.js";

// This file runs from dist/. Static assets come from web/, compiled browser modules from dist/web/.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WEB = resolve(ROOT, "web"), BUILT = resolve(ROOT, "dist", "web"), LIB = resolve(ROOT, "dist", "lib");
// The pure modules the browser shares with the server and the tests: the maths, the rating scales, the protocol facts.
const SHARED = new Set(["/lib/engine.js", "/lib/rating.js", "/lib/protocols.js"]);
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json" };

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

// What the Solana Actions specification asks of every action endpoint and of actions.json, so a client on any origin may call them.
const ACTION_HEADERS = {
  "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,PUT,OPTIONS", "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding",
  "access-control-expose-headers": "X-Action-Version, X-Blockchain-Ids", "x-action-version": "2.4", "x-blockchain-ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};
/** A small JSON request body. */
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of req) if ((text += chunk).length > 8192) throw new HttpError(413, "The request is too large.");
  try { const v = JSON.parse(text || "{}"); return v && typeof v === "object" ? v : {}; } catch { throw new HttpError(400, "The request body is not JSON."); }
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const action = url.pathname.match(/^\/api\/actions\/open\/([^/]+)$/), open = action || url.pathname === "/actions.json";
  const send = (status: number, type: string, body: string | Buffer, cache = "no-store") => {
    const zip = body.length > 1024 && !type.startsWith("font/") && !type.startsWith("image/png") && /\bgzip\b/.test(String(req.headers["accept-encoding"]));
    res.writeHead(status, { "content-type": type, "cache-control": cache, ...(zip ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}), ...(open ? ACTION_HEADERS : {}) });
    res.end(zip ? gzipSync(body) : body);
  };
  try {
    const q = Object.fromEntries(url.searchParams), origin = `${req.headers["x-forwarded-proto"] ?? "http"}://${req.headers.host}`;
    if (open && req.method === "OPTIONS") return send(204, "text/plain", "");
    if (url.pathname === "/actions.json") return send(200, "application/json", JSON.stringify({ rules: [{ pathPattern: "/p/*", apiPath: "/api/actions/open/*" }] }), "public, max-age=300");
    if (action) {
      if (!data.isAddress(action[1])) throw new HttpError(400, "Not a Solana address.");
      if (req.method === "GET") return send(200, "application/json", JSON.stringify(await actionGet(action[1], q, origin)), "public, max-age=20");
      if (req.method === "POST") return send(200, "application/json", JSON.stringify(await actionPost(action[1], q, (await body(req)).account)));
    }
    // A transaction the visitor's wallet has signed, passed on to the cluster as it is. Nothing here can change or sign it.
    if (url.pathname === "/api/send" && req.method === "POST") {
      const { transaction } = await body(req);
      if (typeof transaction !== "string" || !/^[A-Za-z0-9+/=]{100,1700}$/.test(transaction)) throw new HttpError(400, "Send one signed transaction, base64.");
      const signature = await rpc("sendTransaction", [transaction, { encoding: "base64", preflightCommitment: "confirmed" }], 2).catch((e: Error) => { throw new HttpError(400, `The cluster did not take the transaction: ${e.message.slice(0, 300)}`); });
      return send(200, "application/json", JSON.stringify({ signature }));
    }
    if (url.pathname === "/api/talk" || url.pathname.startsWith("/api/talk/")) {
      const r = await talk(req, url.pathname, q, origin, () => body(req));
      if (r.cookie) res.setHeader("set-cookie", r.cookie);
      return send(200, "application/json", JSON.stringify(r.json));
    }
    // LP incentives. The POST routes only prepare transactions for the visitor's wallet to sign, or read a new campaign
    // from Solana: none of them moves anything by itself.
    const camp = url.pathname.match(/^\/api\/incentives(?:\/([^/]+))?(?:\/([a-z-]+))?$/);
    if (camp) {
      const [, id, act] = camp, json = (v: unknown) => send(200, "application/json", JSON.stringify(v));
      if (req.method === "GET" && !id) return json(q.live ? inc.livePools() : await inc.list(q.pool, q.owner));
      if (req.method === "GET" && id === "quote") return json(await inc.quote(q.pool, q.mint, Number(q.days)));
      if (req.method === "GET" && id && !act) { if (!data.isAddress(id)) throw new HttpError(400, "Not a Solana address."); return json(await inc.detail(id)); }
      if (req.method === "POST") {
        const b = await body(req), s = (k: string) => String(b[k] ?? "");
        if (id === "farm") return json(await inc.prepareFarm(s("sponsor"), s("farm"), s("config"), b as unknown as inc.Plan));
        if (id === "reward") return json(await inc.prepareReward(s("sponsor"), s("farm"), b as unknown as inc.Plan));
        if (id && data.isAddress(id)) {
          if (act === "register") return json(await inc.register(id));
          if (act === "claim" && data.isAddress(b.owner)) return json(await inc.claim(id, b.owner));
          if (act === "claim-all" && data.isAddress(b.payer)) return json(await inc.claimAll(id, b.payer));
          if (act === "stop" && data.isAddress(b.owner)) return json(await inc.stop(id, b.owner));
          if (act === "delegate" && data.isAddress(b.owner)) return json(await inc.replaceDelegate(id, b.owner, s("to")));
        }
      }
      throw new HttpError(400, "Not an incentive request this server knows.");
    }
    if (req.method !== "GET") return send(405, "text/plain", "Method not allowed");
    const card = url.pathname.match(/^\/og\/([^/]+)\.png$/);
    if (card) {
      if (!data.isAddress(card[1])) throw new HttpError(400, "Not a Solana address.");
      return send(200, "image/png", await shareImage(card[1]), "public, max-age=600");
    }
    const link = url.pathname.match(/^\/p\/([^/]+)$/);
    if (link) {
      if (!data.isAddress(link[1])) throw new HttpError(400, "Not a Solana address.");
      return send(200, "text/html; charset=utf-8", await sharePage(link[1], q, origin), "public, max-age=300");
    }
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
    // `message` is the name the Actions specification gives an error's text.
    send(status, "application/json", JSON.stringify({ error: e.message, ...(open ? { message: e.message } : {}) }));
  }
}).listen(Number(process.env.PORT) || 8787, () => console.log(`http://localhost:${Number(process.env.PORT) || 8787}`));

// LP incentive rounds: measure each campaign's pool and set stakes, every 10 minutes, when this server has the key.
if (inc.DELEGATE && process.env.INCENTIVES !== "off") setInterval(() => inc.rounds10().catch((e) => console.error("incentive round:", e)), 600000);
