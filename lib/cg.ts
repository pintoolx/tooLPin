// CoinGecko Pro API client: one function, disk cache, bounded concurrency, 429 backoff.
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";

const BASE = "https://pro-api.coingecko.com/api/v3";
// Compiled to dist/lib, so the cache sits at the repository root.
const DIR = new URL("../../cache/", import.meta.url);
const inflight = new Map<string, Promise<any>>();
const waiters: (() => void)[] = [];
let active = 0;
export const usage = { calls: 0, cacheHits: 0 };
// A public deployment spends the operator's credits: once a day's allowance is gone, only cached data is served.
const DAILY_CALLS = Number(process.env.CG_DAILY_CALLS) || 40000;
let day = "", spent = 0;

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/**
 * GET a CoinGecko path. `ttl` is seconds the cached copy stays fresh; Infinity for data
 * that can no longer change (closed candles, past trades).
 */
export function cg(path: string, ttl = 60): Promise<any> {
  let pending = inflight.get(path);
  if (!pending) { pending = load(path, ttl).finally(() => inflight.delete(path)); inflight.set(path, pending); }
  return pending;
}

async function load(path: string, ttl: number): Promise<any> {
  const file = new URL(createHash("sha1").update(path).digest("hex") + ".json", DIR);
  try {
    const s = await stat(file);
    if (ttl === Infinity || Date.now() - s.mtimeMs < ttl * 1000) { usage.cacheHits++; return JSON.parse(await readFile(file, "utf8")); }
  } catch { /* not cached */ }
  const key = process.env.COINGECKO_API_KEY;
  if (!key) throw new HttpError(500, "COINGECKO_API_KEY is not set. Copy .env.example to .env and add your key.");
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; spent = 0; }
  if (++spent > DAILY_CALLS) throw new HttpError(503, "This server has used today's CoinGecko allowance. Pages already loaded today still work; the rest return tomorrow (UTC).");
  if (active >= 8) await new Promise<void>((r) => waiters.push(r));
  active++;
  try {
    for (let attempt = 0; ; attempt++) {
      usage.calls++;
      const res = await fetch(BASE + path, { headers: { "x-cg-pro-api-key": key, accept: "application/json" }, signal: AbortSignal.timeout(30000) });
      if (res.status === 429 && attempt < 3) { await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt)); continue; }
      const text = await res.text();
      if (!res.ok) {
        let message = text.slice(0, 200);
        try { const j = JSON.parse(text); message = j.status?.error_message || j.error || message; } catch { /* keep text */ }
        throw new HttpError(res.status === 404 ? 404 : 502, `CoinGecko ${res.status}: ${message}`);
      }
      const json = JSON.parse(text);
      await mkdir(DIR, { recursive: true });
      await writeFile(file, text);
      return json;
    }
  } finally {
    active--;
    waiters.shift()?.();
  }
}
