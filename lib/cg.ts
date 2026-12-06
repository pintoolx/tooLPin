// CoinGecko Pro API client: one function, disk cache, bounded concurrency, 429 backoff.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, utimes, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gunzipSync, gzip, gzipSync } from "node:zlib";

const BASE = "https://pro-api.coingecko.com/api/v3";
// Compiled to dist/lib, so the cache sits at the repository root.
export const DIR = new URL("../../cache/", import.meta.url);
const inflight = new Map<string, Promise<any>>();
const waiters: (() => void)[] = [];
let active = 0;
export const usage = { calls: 0, cacheHits: 0 };
// A public deployment spends the operator's credits: once a day's allowance is gone, only cached data is served.
const DAILY_CALLS = Number(process.env.CG_DAILY_CALLS) || 40000;
let day = "", spent = 0;

// A trade as CoinGecko sends it is mostly ids and 60-digit prices the app never reads, and trade pages are nine
// tenths of the cache. Only these fields are kept; the transaction hash only where the trade tape links to it.
const TRADE_KEEP = ["block_timestamp", "tx_from_address", "from_token_address", "from_token_amount", "to_token_amount", "volume_in_usd"];
function slim(json: any, hash: boolean): any {
  if (json?.data?.[0]?.type !== "trade") return json;
  const keys = hash ? [...TRADE_KEEP, "tx_hash"] : TRADE_KEEP;
  return { ...json, data: json.data.map((d: any) => ({ attributes: Object.fromEntries(keys.map((k) => [k, d.attributes[k]])) })) };
}

// Copies written before the cache was slimmed and compressed are rewritten once, in the background.
(async () => {
  const done = new URL(".slim", DIR), pack = promisify(gzip);
  if (await stat(done).catch(() => null)) return;
  for (const name of await readdir(DIR).catch(() => [])) {
    if (!/^[0-9a-f]{40}\.json$/.test(name)) continue;
    const file = new URL(name, DIR), tmp = new URL(name + ".tmp", DIR);
    try {
      const [raw, s] = await Promise.all([readFile(file), stat(file)]);
      const json = JSON.parse((raw[0] === 0x1f ? gunzipSync(raw) : raw).toString());
      // A page over an hour old is a past sample or a spent cursor: nothing links to its transactions.
      const kept = slim(json, Date.now() - s.mtimeMs < 3600e3);
      if (kept === json && raw[0] === 0x1f) continue;
      await writeFile(tmp, await pack(JSON.stringify(kept)));
      await utimes(tmp, s.atime, s.mtime); // freshness is read from the file's time
      await rename(tmp, file);
    } catch { /* gone or unreadable: leave it */ }
  }
  await writeFile(done, "").catch(() => {});
})();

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
    if (ttl === Infinity || Date.now() - s.mtimeMs < ttl * 1000) {
      const raw = await readFile(file);
      usage.cacheHits++;
      return JSON.parse((raw[0] === 0x1f ? gunzipSync(raw) : raw).toString()); // copies written before the cache was compressed are plain text
    }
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
      // The limit is counted per minute, so the waits add up to 46 seconds before giving up.
      if (res.status === 429 && attempt < 5) { await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt)); continue; }
      const text = await res.text();
      if (!res.ok) {
        let message = text.slice(0, 200);
        try { const j = JSON.parse(text); message = j.status?.error_message || j.error || message; } catch { /* keep text */ }
        throw new HttpError(res.status === 404 ? 404 : 502, `CoinGecko ${res.status}: ${message}`);
      }
      const got = JSON.parse(text), json = slim(got, !path.includes("/trades/range"));
      // A full disk must not fail the request.
      await mkdir(DIR, { recursive: true }).then(() => writeFile(file, gzipSync(json === got ? text : JSON.stringify(json)))).catch(() => {});
      return json;
    }
  } finally {
    active--;
    waiters.shift()?.();
  }
}
