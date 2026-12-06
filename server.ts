// HTTP server: static UI from web/ and a small JSON API. The CoinGecko key stays here.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HttpError } from "./lib/cg.js";
import * as data from "./lib/data.js";

// This file runs from dist/. Static assets come from web/, compiled browser modules from dist/web/.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WEB = resolve(ROOT, "web"), BUILT = resolve(ROOT, "dist", "web"), ENGINE = resolve(ROOT, "dist", "lib", "engine.js");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json" };

async function api(path: string, q: Record<string, string>) {
  if (path === "/api/top") return data.top();
  if (path === "/api/pools") return data.screener(q);
  if (path === "/api/stocks") return data.stocks();
  if (path === "/api/status") return data.status();
  const m = path.match(/^\/api\/pool\/([^/]+)(?:\/(candles|liquidity|peers))?$/);
  if (!m) throw new HttpError(404, "Unknown API route.");
  if (!data.isAddress(m[1])) throw new HttpError(400, "Not a Solana address.");
  if (m[2] === "candles") return data.candles(m[1], q.tf, q.agg, q.days);
  if (m[2] === "liquidity") return data.liquidityHistory(m[1], q.days, q.fee);
  if (m[2] === "peers") return data.peers(m[1]);
  return data.pool(m[1]);
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const send = (status: number, type: string, body: string | Buffer, cache = "no-store") => { res.writeHead(status, { "content-type": type, "cache-control": cache }); res.end(body); };
  try {
    if (req.method !== "GET") return send(405, "text/plain", "Method not allowed");
    if (url.pathname.startsWith("/api/")) {
      return send(200, "application/json", JSON.stringify(await api(url.pathname, Object.fromEntries(url.searchParams))), "public, max-age=20");
    }
    const path = normalize(url.pathname === "/" ? "/index.html" : url.pathname);
    // Browser modules are compiled TypeScript; the engine is the very module the server and the tests use.
    const base = path.endsWith(".js") && !path.startsWith("/vendor/") ? BUILT : WEB;
    const file = path === "/lib/engine.js" ? ENGINE : resolve(base, "." + path);
    if (file !== ENGINE && !file.startsWith(base + "/")) return send(403, "text/plain", "Forbidden");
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
