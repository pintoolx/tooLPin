// Everything the UI asks for, assembled from CoinGecko plus on-chain pool accounts.
// CoinGecko responses are untyped JSON:API documents; they become typed shapes (lib/types.ts) here.
import { mkdir, readdir, readFile, statfs, writeFile } from "node:fs/promises";
import { cg, DIR, HttpError, usage } from "./cg.js";
import { chainInfo } from "./chain.js";
import { backtest, cleanVol, feesPerLoss, gbmInRangeProb, impliedLiquidity, lvrRate, robustVol, smoothed, tidy, unitAmounts, type Candle, type PoolL, type Strategy, type Trade } from "./engine.js";
import { openable } from "./open.js";
import { compoundsItself } from "./protocols.js";
import type { Stamp } from "./types.js";
import type { CandlesResponse, ChainInfo, CompareRow, Flag, LiquidityHistory, Peers, Perp, Pool, PoolDetail, PoolMarket, PoolRisk, Before, Status, StockAsset, StockPool, StockRef, Tag, Token, TokenHealth, TopPool, VenueSeries, VenueStats, WalletPosition, WalletView } from "./types.js";
import { busiestTenth, dailyVolume, grade, heldRange, IDLE_YIELD, markout, offPeg, overall, profitMeasure, regrade, type Check, type Dimension } from "./rating.js";
import { venueStats } from "./venue.js";
import { positions, READ_VENUES, type ChainPosition } from "./wallet.js";

const NET = "/onchain/networks/solana";
const DAY = 86400;
const num = (v: unknown): number | null => (v == null || v === "" ? null : Number(v));
const num0 = (v: unknown): number => num(v) ?? 0;
export const isAddress = (s: unknown): s is string => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

// CoinGecko DEX id -> /exchanges id, where the two differ or exist.
const EXCHANGE: Record<string, string> = { orca: "orca", "raydium-clmm": "raydium-clmm", raydium: "raydium2", meteora: "meteora", "meteora-damm-v2": "meteora-damm-v2", pumpswap: "pumpswap" };

type Included = Map<string, any>;
const index = (json: any): Included => new Map((json.included ?? []).map((i: any) => [i.id, i]));

function token(included: Included, rel: any): Token {
  const a = included.get(rel?.data?.id)?.attributes;
  const mint: string = rel?.data?.id?.replace(/^solana_/, "") ?? "";
  return { mint, symbol: a?.symbol ?? mint.slice(0, 4), name: a?.name ?? null, decimals: a?.decimals ?? null, coinId: a?.coingecko_coin_id ?? null, image: a?.image_url ?? null };
}

function mapPool(item: any, included: Included): PoolMarket {
  const a = item.attributes, r = item.relationships;
  const dexId: string = r.dex?.data?.id;
  const tvl = num0(a.reserve_in_usd), vol = num0(a.volume_usd?.h24);
  const created: string | null = a.pool_created_at ?? null;
  const flags: Flag[] = [];
  // CoinGecko re-indexed the busiest Solana pools on 2026-05-01: their creation date and history start there.
  if (/^2026-05-01T00:0/.test(created ?? "")) flags.push({ id: "history", text: "CoinGecko history for this pool starts on 2026-04-30; the creation date shown is a placeholder." });
  else if (created && Date.now() - Date.parse(created) < 3 * DAY * 1000) flags.push({ id: "new", text: "Pool is under 72 hours old: every statistic rests on very little history." });
  if (tvl > 1e6 && vol / tvl < 1e-4) flags.push({ id: "tvl", text: "TVL looks unreliable: almost no volume against a large reported reserve. Dead and spoofed pools show inflated TVL." });
  const h24 = a.transactions?.h24;
  return {
    address: a.address, name: a.name,
    dex: { id: dexId, name: included.get(dexId)?.attributes?.name ?? dexId },
    base: token(included, r.base_token), quote: token(included, r.quote_token),
    price: num0(a.base_token_price_quote_token), baseUsd: num0(a.base_token_price_usd), quoteUsd: num0(a.quote_token_price_usd),
    tvlUsd: tvl, volumeUsd: Object.fromEntries(Object.entries(a.volume_usd ?? {}).map(([k, v]) => [k, num0(v)])),
    change: { h1: num(a.price_change_percentage?.h1), h24: num(a.price_change_percentage?.h24) },
    tx24: h24 ? h24.buys + h24.sells : null,
    traders24: h24 ? (h24.buyers ?? 0) + (h24.sellers ?? 0) : null,
    createdAt: created, fdvUsd: num(a.fdv_usd), lockedPct: num(a.locked_liquidity_percentage),
    composition: a.base_token_balance == null ? null : { base: num0(a.base_token_balance), quote: num0(a.quote_token_balance), baseUsd: num0(a.base_token_liquidity_usd), quoteUsd: num0(a.quote_token_liquidity_usd) },
    flow: a.buy_volume_usd ? Object.fromEntries(Object.keys(a.buy_volume_usd).map((k) => [k, { buy: num0(a.buy_volume_usd[k]), sell: num0(a.sell_volume_usd[k]) }])) : null,
    flags,
  };
}

/** Pool-average fee APR over the last 24 hours; null without a fee tier or a trusted TVL. */
const feeApr = (p: PoolMarket, c: ChainInfo): number | null => (c.feeRate != null && p.tvlUsd > 0 && !p.flags.some((f) => f.id === "tvl")
  ? ((p.volumeUsd.h24 ?? 0) * c.feeRate * (c.lpShare ?? 1)) / p.tvlUsd * 365 : null);

/** Adds fee tier, LP share, pool model and a pool-average fee APR from on-chain accounts. */
async function withChain<T extends PoolMarket>(pools: T[]): Promise<(T & Pool)[]> {
  let info: (ChainInfo | null)[];
  try { info = await chainInfo(pools); } catch (e) { info = pools.map(() => ({ kind: "unknown", note: `Solana RPC unavailable (${(e as Error).message}); fee tier not loaded.` })); }
  return pools.map((p, i) => {
    const c: ChainInfo = info[i] ?? { kind: "unknown", note: "Pool account not found on chain." };
    return { ...p, chain: c, feeApr24h: feeApr(p, c) };
  });
}

const SORTS = new Set(["h24_volume_usd_desc", "reserve_in_usd_desc", "h24_tx_count_desc", "pool_created_at_desc", "h6_trending", "h24_trending", "h24_price_change_percentage_desc", "h24_price_change_percentage_asc"]);

/** Pool screener across every Solana DEX CoinGecko tracks; `q.q` switches to search. */
export async function screener(q: Record<string, string | undefined>): Promise<{ pools: Pool[]; risk: Record<string, PoolRisk> }> {
  let json;
  if (q.q) {
    json = await cg(`/onchain/search/pools?query=${encodeURIComponent(q.q.slice(0, 80))}&network=solana&include=base_token,quote_token,dex`, 120);
  } else {
    const p = new URLSearchParams({ networks: "solana", include: "base_token,quote_token,dex", sort: SORTS.has(q.sort ?? "") ? q.sort! : "h24_volume_usd_desc", page: String(Math.min(Math.max(parseInt(q.page ?? "") || 1, 1), 50)) });
    if (/^[a-z0-9-]+(,[a-z0-9-]+)*$/.test(q.dexes ?? "")) p.set("dexes", q.dexes!);
    for (const [from, to] of [["minTvl", "reserve_in_usd_min"], ["minVol", "h24_volume_usd_min"], ["minAgeH", "pool_created_hour_min"], ["maxAgeH", "pool_created_hour_max"]]) {
      if (Number(q[from]) > 0) p.set(to, String(Number(q[from])));
    }
    // Spoofed-symbol pools pass every numeric filter; requiring a CoinGecko listing removes them.
    if (q.listed !== "0") p.set("checks", "on_coingecko");
    if (q.stocks === "1") p.set("quote_token_preset", "rwa_stock");
    json = await cg(`/onchain/pools/megafilter?${p}`, 60);
  }
  const included = index(json);
  const pools = await withChain((json.data ?? []).map((d: any) => mapPool(d, included)));
  return { pools, risk: known(pools) };
}

function community(info: any): PoolDetail["community"] {
  const a = (info.included ?? []).find((x: any) => x.type === "pool")?.attributes;
  const [positive, negative, reports] = [a?.sentiment_vote_positive_percentage, a?.sentiment_vote_negative_percentage, a?.community_sus_report].map((v) => Number(v) || 0);
  return positive + negative + reports > 0 ? { positive, negative, reports } : null;
}

function tokenHealth(item: any): TokenHealth {
  const a = item.attributes;
  return {
    mint: a.address, symbol: a.symbol, name: a.name, coinId: a.coingecko_coin_id ?? null, image: a.image_url ?? null,
    gtScore: a.gt_score ?? null, verified: a.gt_verified ?? null,
    holders: a.holders?.count ?? null, top10Pct: num(a.holders?.distribution_percentage?.top_10),
    mintAuthority: a.mint_authority ?? null, freezeAuthority: a.freeze_authority ?? null,
    devHoldingPct: num(a.developer_holding_percentage), twitter: a.twitter_handle ?? null, website: a.websites?.[0] ?? null,
  };
}

interface PoolTrade extends Trade { t: number; usd: number; from: string; tx: string }

/** Chronological trades; side is +1 when quote flows in (base bought). */
function toTrades(list: any[], quoteMint: string): PoolTrade[] {
  return list.map((t) => {
    const a = t.attributes, buy = a.from_token_address === quoteMint;
    const y = Number(buy ? a.from_token_amount : a.to_token_amount), x = Number(buy ? a.to_token_amount : a.from_token_amount);
    return { t: Date.parse(a.block_timestamp) / 1000, side: buy ? 1 : -1, y, p: y / x, usd: Number(a.volume_in_usd), from: a.tx_from_address as string, tx: a.tx_hash as string };
  }).filter((t) => t.p > 0 && Number.isFinite(t.p)).reverse();
}

async function tradePages(first: string, pages: number, firstTtl: number): Promise<any[]> {
  const out: any[] = [];
  let path = first, ttl = firstTtl;
  for (let i = 0; i < pages; i++) {
    const json = await cg(path, ttl);
    out.push(...(json.data ?? []));
    const cursor = json.meta?.next_cursor;
    if (!cursor || !json.data?.length) break;
    path = first + `&cursor=${encodeURIComponent(cursor)}`;
    ttl = Infinity; // a cursor names a fixed page
  }
  return out;
}

const implied = (trades: Trade[], feeRate: number) => impliedLiquidity(trades, { feeRate, per: trades.length >= 900 ? 300 : 150, minMove: Math.max(0.0005, 4 * feeRate) });

async function depth(pool: PoolMarket): Promise<PoolDetail["liquidity"]["depth"]> {
  const ex = EXCHANGE[pool.dex.id];
  if (!ex || !pool.base.coinId || !(pool.price > 0) || !(pool.quoteUsd > 0)) return null;
  const json = await cg(`/exchanges/${ex}/tickers?coin_ids=${pool.base.coinId}&depth=true&dex_pair_format=contract_address&order=volume_desc`, 300);
  const pair = new Set([pool.base.mint.toUpperCase(), pool.quote.mint.toUpperCase()]);
  // Tickers are per pool but carry no pool address: match the pair, then the closest 24h volume.
  const match = (json.tickers ?? []).filter((t: any) => pair.has(t.base) && pair.has(t.target) && t.cost_to_move_up_usd > 0)
    .map((t: any) => ({ t, miss: Math.abs(t.converted_volume.usd / pool.volumeUsd.h24 - 1) })).sort((a: any, b: any) => a.miss - b.miss)[0];
  if (!match || match.miss > 0.15) return null;
  const usd = (match.t.cost_to_move_up_usd + match.t.cost_to_move_down_usd) / 2;
  // Quote needed to move price 2% on a constant-liquidity curve: L * sqrt(P) * (sqrt(1.02) - 1).
  return { upUsd: match.t.cost_to_move_up_usd, downUsd: match.t.cost_to_move_down_usd, liquidity: usd / pool.quoteUsd / (Math.sqrt(pool.price) * (Math.sqrt(1.02) - 1)) };
}

/** Where the fee is not readable from the pool account (a DAMM v2 fee schedule, DLMM Pro), take the venue's current figure. */
function venueFee<T extends Pool>(p: T, venue: VenueStats | null): T {
  if (p.chain.feeRate != null || p.chain.kind === "closed" || !venue?.feeRate) return p;
  const chain: ChainInfo = { ...p.chain, feeRate: venue.feeRate, lpShare: p.chain.lpShare ?? venue.lpShare ?? 1, verified: false, note: `Fee tier taken from ${venue.source}, not from the chain${venue.scheduleActive ? "; this pool's fee schedule is still decaying, so it will fall further" : ""}.` };
  return { ...p, chain, feeApr24h: feeApr(p, chain) };
}

/** Fee calibration: where the venue's own figures show the plain model is off, start from the venue's ratio. */
function feeModel(c: ChainInfo, v: VenueStats | null): PoolDetail["feeModel"] {
  const lpTake = c.feeRate != null ? c.feeRate * (c.lpShare ?? 1) : 0;
  const k = c.kind === "dlmm" && v?.lifetimeLpTake && lpTake > 0 ? +(v.lifetimeLpTake / lpTake).toFixed(3) : 1;
  if (k === 1 || !(k > 0.2 && k < 5)) return { k: 1, why: "" };
  const recentK = v?.recentLpTake ? +(v.recentLpTake / lpTake).toFixed(3) : undefined;
  return { k, ...(recentK && recentK > 0.2 && recentK < 5 ? { recentK } : {}), why: `Meteora reports that LPs in this pool have earned ${(v!.lifetimeLpTake! * 100).toFixed(4)}% of volume over its life, against a base fee of ${(lpTake * 100).toFixed(4)}%: the variable fee makes up the difference.${v!.recentLpTake ? ` Over the last 24 hours it was ${(v!.recentLpTake * 100).toFixed(4)}%.` : ""}` };
}

/** Pool page: market data, on-chain fee tier, liquidity estimates, token health, recent flow. */
export async function pool(address: string): Promise<PoolDetail> {
  const json = await cg(`${NET}/pools/${address}?include=base_token,quote_token,dex&include_volume_breakdown=true&include_composition=true`, 30);
  const [onChain] = await withChain([mapPool(json.data, index(json))]);
  const [info, recent, stockMints, depthNow, venue] = await Promise.all([
    cg(`${NET}/pools/${address}/info?include=pool`, 3600).catch(() => ({ data: [] })),
    tradePages(`${NET}/pools/${address}/trades?per_page=300`, 3, 60).catch(() => []),
    rwaMints().catch(() => new Map<string, StockRef>()),
    depth(onChain).catch(() => null),
    venueStats(address, onChain.chain),
  ]);
  const p = venueFee(onChain, venue);
  const trades = toTrades(recent, p.quote.mint);
  const feeRate = p.chain.feeRate ?? 0;
  const c = p.composition;
  const byAddress = new Map<string, number>();
  for (const t of trades) byAddress.set(t.from, (byAddress.get(t.from) ?? 0) + t.usd);
  const total = trades.reduce((s, t) => s + t.usd, 0);
  const top = [...byAddress.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  return {
    ...p,
    opens: !!p.chain.program && openable(p.chain.program),
    tokens: (info.data ?? []).map(tokenHealth),
    community: community(info),
    stock: stockMints.get(p.base.mint) ?? stockMints.get(p.quote.mint) ?? null,
    stockSide: stockMints.has(p.base.mint) ? "base" : stockMints.has(p.quote.mint) ? "quote" : null,
    // Model check: what the venue itself reports for the same 24 hours.
    venue: venue && { ...venue, modelLpFees24h: p.chain.feeRate != null ? p.volumeUsd.h24 * p.chain.feeRate * (p.chain.lpShare ?? 1) : null },
    feeModel: feeModel(p.chain, venue),
    liquidity: {
      onchain: p.chain.liquidity ?? null,
      // Constant-product pools: L = sqrt(x * y), exact from CoinGecko's pool composition.
      // Not valid when the venue confines the pool to a price range (some DAMM v2 pools).
      reserves: p.chain.kind === "full" && !venue?.range && c && c.base > 0 && c.quote > 0 ? Math.sqrt(c.base * c.quote) : null,
      implied: trades.length >= 150 ? implied(trades, feeRate) : null,
      depth: depthNow,
    },
    recent: {
      trades: trades.length, seconds: trades.length ? trades.at(-1)!.t - trades[0].t : 0, volumeUsd: total,
      top5Share: total > 0 ? top.reduce((s, [, v]) => s + v, 0) / total : null,
      top: top.map(([address, usd]) => ({ address, share: usd / total })),
      tape: trades.slice(-40).reverse().map(({ t, side, usd, p: price, from, tx }) => ({ t, side, usd, price, from, tx })),
    },
  };
}

/** [candle seconds, most days served] per supported timeframe. */
const TIMEFRAMES: Record<string, [number, number]> = { "minute:1": [60, 14], "minute:5": [300, 60], "minute:15": [900, 180], "hour:1": [3600, 730], "hour:4": [14400, 1500], "day:1": [DAY, 2500] };

/**
 * Candles, oldest first, with gaps filled.
 * Requests are aligned to a fixed grid so closed chunks are fetched once and cached for good.
 */
export async function candles(address: string, tf = "hour", agg = "1", days: string | number = 30): Promise<CandlesResponse> {
  const spec = TIMEFRAMES[`${tf}:${agg}`];
  if (!spec) throw new HttpError(400, `Unsupported timeframe ${tf}:${agg}.`);
  const [step, maxDays] = spec;
  const span = Math.min(Math.max(Number(days) || 30, 1), maxDays);
  const now = Math.floor(Date.now() / 1000), from = now - span * DAY;
  const perChunk = Math.min(1000, Math.floor((180 * DAY) / step)); // 1000 candles and 6 months are both hard API caps
  const chunk = perChunk * step;
  const rows = new Map<number, [tok: number[], usd: number[]]>();
  for (let end = (Math.floor(now / chunk) + 1) * chunk; end > from; end -= chunk) {
    const ttl = end <= now - step ? Infinity : 60;
    // before_timestamp is inclusive, so ask for one step earlier than the chunk's end.
    const path = (currency: string) => `${NET}/pools/${address}/ohlcv/${tf}?aggregate=${agg}&limit=${perChunk}&before_timestamp=${end - step}&currency=${currency}&include_empty_intervals=true`;
    const [tok, usd] = await Promise.all([cg(path("token"), ttl), cg(path("usd"), ttl)]);
    const usdByT = new Map<number, number[]>(usd.data.attributes.ohlcv_list.map((c: number[]) => [c[0], c]));
    const list: number[][] = tok.data.attributes.ohlcv_list;
    if (!list.length) break; // before the pool's first tracked trade
    for (const c of list) {
      const t = c[0], u = usdByT.get(t);
      if (u && c[4] > 0 && t >= from && t <= now) rows.set(t, [c, u]);
    }
  }
  const pairs = [...rows.values()].sort((a, b) => a[0][0] - b[0][0]);
  const out = tidy(pairs.map((p) => p[0]), pairs.map((p) => p[1]));
  return { step, candles: out, requestedFrom: from, firstTs: out[0]?.[0] ?? null };
}

/** Up to 900 trades around midnight UTC on up to 30 evenly spaced days in the past `days`. Past windows are cached for good. */
async function tradeSamples(address: string, days: number, quoteMint: string): Promise<{ t: number; trades: PoolTrade[] }[]> {
  const span = Math.min(Math.max(days || 30, 1), 180);
  const every = Math.ceil(span / 30) * DAY;
  const today = Math.floor(Date.now() / 1000 / DAY) * DAY;
  const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 16);
  const stamps: number[] = [];
  // A fixed grid of days, so tomorrow's request reuses today's samples instead of shifting them all.
  for (let t = Math.ceil((today - span * DAY) / every) * every; t < today; t += every) stamps.push(t);
  return Promise.all(stamps.map(async (t) => ({ t, trades: toTrades(await tradePages(`${NET}/pools/${address}/trades/range?from=${iso(t - DAY / 2)}&to=${iso(t + DAY / 2)}&per_page=300`, 3, Infinity).catch(() => []), quoteMint) })));
}
const liquidityFrom = (sampled: { t: number; trades: PoolTrade[] }[], feeRate: number) =>
  sampled.flatMap(({ t, trades }): [number, number][] => { const est = trades.length >= 150 ? implied(trades, feeRate) : null; return est ? [[t, est.L]] : []; });

/** Pool liquidity implied by trades at up to 30 evenly spaced moments in the past `days`. */
export async function liquidityHistory(address: string, days: string | number = 30, feeRate: string | number = 0, quote?: string): Promise<LiquidityHistory> {
  const quoteMint: string = quote ?? (await cg(`${NET}/pools/${address}?include=base_token,quote_token,dex`, 300)).data.relationships.quote_token.data.id.replace(/^solana_/, "");
  const sampled = await tradeSamples(address, Number(days), quoteMint);
  return { samples: liquidityFrom(sampled, Number(feeRate) || 0), requested: sampled.length };
}

/**
 * Flow quality from the sampled trades: each is marked against the pool's own price five minutes later, read from
 * one-minute candles (the median of three closes, so one bad print cannot set the reference).
 */
async function flow(address: string, sampled: { t: number; trades: PoolTrade[] }[]) {
  const closes = new Map<number, number>(), marked: PoolTrade[] = [], top5: number[] = [];
  await Promise.all(sampled.filter((s) => s.trades.length >= 50).map(async ({ trades }) => {
    const last = Math.floor(trades.at(-1)!.t / 60) * 60 + 360, first = Math.max(Math.floor(trades[0].t / 60) * 60, last - 999 * 60);
    const json = await cg(`${NET}/pools/${address}/ohlcv/minute?aggregate=1&limit=${(last - first) / 60 + 1}&before_timestamp=${last}&currency=token&include_empty_intervals=true`, Infinity).catch(() => null);
    for (const [t, , , , c] of (json?.data?.attributes?.ohlcv_list ?? []) as number[][]) if (c > 0) closes.set(t, c);
    const used = trades.filter((x) => x.t >= first), by = new Map<string, number>();
    for (const x of used) by.set(x.from, (by.get(x.from) ?? 0) + x.usd);
    const total = used.reduce((s, x) => s + x.usd, 0);
    if (total > 0) top5.push([...by.values()].sort((a, b) => b - a).slice(0, 5).reduce((a, b) => a + b, 0) / total);
    marked.push(...used);
  }));
  const later = (t: number) => {
    const m = Math.floor(t / 60) * 60, v = [240, 300, 360].flatMap((s) => closes.get(m + s) ?? []);
    return v.length ? v.sort((a, b) => a - b)[Math.floor(v.length / 2)] : null;
  };
  return { marked: markout(marked, later), top5: top5.length ? top5.sort((a, b) => a - b)[Math.floor(top5.length / 2)] : null };
}

/** Yearly volatility of hourly closes, by the median move, below which a pair counts as pegged. Measured pools fall under 4% or over 20%. */
const STABLE_VOL = 0.05;

const pc = (v: number, digits = 0) => `${(v * 100).toFixed(digits)}%`;
const money = (v: number) => `$${new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(v)}`;

/** The safety gate: things that make a pool unsafe to hold whatever it earns. */
function gateChecks(p: Pool, tokens: TokenHealth[], venue: VenueStats | null, premium: number | null): Check[] {
  const out: Check[] = [];
  for (const t of tokens) {
    // CoinGecko reports each authority as "yes" or "no".
    const listed = !!t.coinId, freeze = t.freezeAuthority === "yes", mint = t.mintAuthority === "yes";
    if (listed && (freeze || mint)) out.push({ level: "note", text: `${t.symbol} can be ${[mint ? "minted" : "", freeze ? "frozen" : ""].filter(Boolean).join(" and ")} by its issuer, as issued assets usually can.` });
    if (!listed && freeze) out.push({ level: "fail", text: `${t.symbol} is not listed on CoinGecko and an authority can freeze it in your wallet.` });
    if (!listed && mint) out.push({ level: "caution", text: `${t.symbol} is not listed on CoinGecko and its supply can still be increased.` });
    if (!listed && (t.top10Pct ?? 0) > 70) out.push({ level: "caution", text: `${t.symbol}: the ten largest holders own ${t.top10Pct!.toFixed(0)}% of the supply.` });
  }
  if (!tokens.length) out.push({ level: "caution", text: "Token authorities and holders could not be read for this pool." });
  else if (tokens.every((t) => t.coinId && t.freezeAuthority !== "yes" && t.mintAuthority !== "yes")) out.push({ level: "ok", text: "Both tokens are listed on CoinGecko and neither can be minted or frozen." });
  if (p.flags.some((f) => f.id === "tvl")) out.push({ level: "fail", text: "TVL looks unreliable: almost no volume against a large reported reserve." });
  else if (p.tvlUsd < 50000) out.push({ level: "caution", text: `Thin pool: ${money(p.tvlUsd)} of liquidity, so one large LP or trade changes every figure here.` });
  if (p.flags.some((f) => f.id === "new")) out.push({ level: "caution", text: "Pool is under 72 hours old." });
  out.push(p.chain.verified === false ? { level: "caution", text: "The fee tier is assumed or taken from the venue's API, not read from the pool's account." } : { level: "ok", text: "Fee tier and LP share read from the pool's Solana account." });
  if (venue && venue.volume24h > 0 && p.volumeUsd.h24 > 0) {
    const ratio = p.volumeUsd.h24 / venue.volume24h;
    out.push(ratio > 1.5 || ratio < 0.67 ? { level: "caution", text: `24h volume disagrees between sources: CoinGecko ${money(p.volumeUsd.h24)}, ${venue.source} ${money(venue.volume24h)}.` } : { level: "ok", text: `24h volume agrees with the ${venue.source} to within ${Math.abs(ratio - 1) < 0.1 ? "10%" : "50%"}.` });
  }
  if (premium != null && Math.abs(premium) > 0.03) out.push({ level: "caution", text: `The tokenized stock trades ${pc(Math.abs(premium), 1)} ${premium > 0 ? "above" : "below"} its reference price.` });
  return out;
}

/**
 * Fees per dollar of arbitrage loss over the last 90 days of hourly candles, and the pool's rating from the same data.
 * The overview passes the pool it already holds.
 */
export async function risk(address: string, known?: Pool): Promise<PoolRisk> {
  const none = (why: string, days = 0, samples = 0): PoolRisk => ({ feesPerLoss: null, days, samples, why });
  const onChain = known ?? (await withChain([await cg(`${NET}/pools/${address}?include=base_token,quote_token,dex`, 300).then((j) => mapPool(j.data, index(j)))]))[0];
  if (onChain.chain.kind === "closed") return none("not open to LPs");
  const venue = await venueStats(address, onChain.chain);
  const p = venueFee(onChain, venue), { chain, quote } = p;
  if (chain.feeRate == null) return none("needs a fee tier");
  const [{ candles: hourly }, sampled, info, stockMints] = await Promise.all([
    candles(address, "hour", "1", 90), tradeSamples(address, 90, quote.mint),
    cg(`${NET}/pools/${address}/info?include=pool`, 3600).catch(() => ({ data: [] })), rwaMints().catch(() => new Map<string, StockRef>()),
  ]);
  const history = liquidityFrom(sampled, chain.feeRate);
  const days = Math.round(hourly.length / 24), samples = history.length;
  if (hourly.length < 48) return none("under two days of history", days, samples);
  // Two dollar tokens, or a staked token against its base, barely move: what the candles show is the bounce
  // between ticks, not arbitrage loss, so the ratio would be noise. Those pairs are rated on their own measures.
  const typical = robustVol(hourly) ?? 0, pegged = typical < STABLE_VOL, vol = cleanVol(hourly) ?? typical;
  // Too few trades to sample the past: fall back to today's liquidity, read on chain or, for a constant-product
  // pool, worked out exactly from its reserves as sqrt(x * y).
  const poolL: PoolL | undefined = samples >= 3 ? smoothed(history) : chain.liquidity ?? (chain.kind === "full" && !venue?.range ? await reservesL(address) : undefined);
  const k = feeModel(chain, venue).k, lpShare = chain.lpShare ?? 1, lpTake = chain.feeRate * lpShare * k;
  const ratio = pegged || !poolL ? null : feesPerLoss(hourly, poolL, lpTake);
  const why = pegged ? "price too stable to measure" : !poolL ? "no liquidity estimate" : ratio == null ? "price did not move" : undefined;

  // Fee yield on today's TVL over the last `n` days of candles, as a yearly rate.
  const tvlOk = p.tvlUsd > 0 && !p.flags.some((f) => f.id === "tvl");
  const yieldOver = (n: number) => { const rows = hourly.slice(-n * 24); return tvlOk && rows.length >= 24 ? (rows.reduce((s, c) => s + c[5], 0) * lpTake / p.tvlUsd) * (365 * 24 / rows.length) : null; };
  const y7 = yieldOver(7), y30 = yieldOver(30);
  const yields: [string, string][] = [["Fee yield on today's TVL, 7 days", y7 == null ? "n/a" : pc(y7, 1)], ["Fee yield on today's TVL, 30 days", y30 == null ? "n/a" : pc(y30, 1)]];
  const profit: Dimension = pegged
    ? { id: "profit", scale: "feeYield", value: y30, grade: y30 == null ? null : grade(y30, "feeYield"), facts: [yields[0], ["Why this measure", "The price barely moves, so loss to arbitrage is too small to measure. What is left to judge is the yield."]], ...(y30 == null ? { why: "TVL is not reliable enough to work out a yield." } : {}) }
    : (() => {
      const m = profitMeasure(ratio, y30), used: [string, string] = ["Pool liquidity used", samples >= 3 ? `${samples} trade-implied samples over ${days} days` : "today's liquidity, held throughout"];
      return { id: "profit" as const, ...m, grade: m.value == null ? null : grade(m.value, m.scale), ...(ratio == null ? { why } : {}), facts: m.scale === "feeYield"
        ? [["Fees earned per $1 lost to arbitrage, 90 days", `$${ratio!.toFixed(2)}`], ["Why this measure", "The yield grades lower than the ratio, and the weaker of the two counts: a fine ratio on few fees does not pay for the capital."], yields[0], used] as [string, string][]
        : [...yields, used] };
    })();

  const daily = dailyVolume(hourly), burst = busiestTenth(daily), Ls = history.map((s) => s[1]);
  const income: Dimension = { id: "income", scale: "busiestTenth", value: burst, grade: burst == null ? null : grade(burst, "busiestTenth"), ...(burst == null ? { why: "Needs at least ten whole days of trading." } : {}), facts: burst == null ? [] : [
    ["Whole days measured", String(daily.length)],
    ["A typical day against the average day", pc([...daily].sort((a, b) => a - b)[Math.floor(daily.length / 2)] / (daily.reduce((a, b) => a + b, 0) / daily.length))],
    ...(samples >= 3 ? [["Liquidity at the price, highest against lowest sample", `${(Math.max(...Ls) / Math.min(...Ls)).toFixed(1)}x`] as [string, string]] : []),
  ] };

  const stock = stockMints.has(p.base.mint) || stockMints.has(p.quote.mint);
  const premium = stock ? (await stocks().catch(() => null))?.assets.flatMap((a) => a.pools).find((x) => x.address === address)?.premium ?? null : null;
  const peg = pegged ? offPeg(hourly) : null, held = pegged ? null : heldRange(hourly);
  const price: Dimension = pegged
    ? { id: "price", scale: "offPeg", value: peg?.worst ?? null, grade: peg ? grade(peg.worst, "offPeg") : null, facts: peg ? [["Hours more than 0.5% from that norm", pc(peg.share, 1)], ["Typical hourly move, yearly rate", pc(typical, 1)]] : [], ...(peg ? {} : { why: "Needs four days of hourly prices." }) }
    : { id: "price", scale: "volatility", value: vol, grade: grade(vol, "volatility"), facts: [
      ["Typical hourly move alone, yearly rate", pc(typical)],
      ...(held ? [["A range 10% either side, left within 7 days", `${pc(held.left)} of ${held.windows} daily starts`], ["Impermanent loss of that range after 7 days, typical", pc(held.medianIl, 2)], ["Impermanent loss of that range after 7 days, worst", pc(held.worstIl, 2)]] as [string, string][] : []),
      ...(premium != null ? [["Gap to the stock's reference price now", `${premium > 0 ? "+" : ""}${pc(premium, 2)}`] as [string, string]] : []),
    ] };

  const f = await flow(address, sampled), m = f.marked;
  const net = m ? m.rate - chain.feeRate * k * (1 - lpShare) : null; // the protocol's cut never reaches LPs
  const flowDim: Dimension = { id: "flow", scale: "feeKept", value: m && m.trades >= 300 ? net! / lpTake : null, grade: m && m.trades >= 300 ? grade(net! / lpTake, "feeKept") : null, ...(m && m.trades >= 300 ? {} : { why: "Too few trades with a price five minutes later." }), facts: m ? [
    ["Liquidity's result per $10,000 traded, fee included", `${net! < 0 ? "-" : ""}$${Math.abs(net! * 1e4).toFixed(2)}`], ["LP fee per $10,000 traded", `$${(lpTake * 1e4).toFixed(2)}`],
    ["Trades measured", `${m.trades.toLocaleString("en")} worth ${money(m.usd)}, on ${sampled.filter((s) => s.trades.length >= 50).length} days`],
    ...(f.top5 != null ? [["Five largest traders' share of volume, typical sample", pc(f.top5)] as [string, string]] : []),
  ] : [] };

  const checks = gateChecks(p, (info.data ?? []).map(tokenHealth), venue, premium);
  if (y30 != null && y30 < IDLE_YIELD) checks.push({ level: "fail", text: `Idle: fees over the last 30 days come to ${pc(y30, 2)} a year on today's TVL. Whatever else is true, the pool does not pay for the capital in it.` });
  const gate = checks.some((c) => c.level === "fail") ? "fail" : checks.some((c) => c.level === "caution") ? "caution" : "pass";
  const dims = [profit, income, price, flowDim];
  return { feesPerLoss: ratio, days, samples, ...(why ? { why } : {}), rating: { ...overall(dims, gate, days), days, gate, checks, dims } };
}

/**
 * What a server-side backtest of a pool needs: candles for the period, pool liquidity through it and the fee LPs earn.
 * It reads the same candles and samples the pool page does, so both arrive at the same result.
 */
/** A constant-product pool's liquidity today, exactly, from its reserves: sqrt(x * y). */
async function reservesL(address: string): Promise<number | undefined> {
  const c = mapPool((await cg(`${NET}/pools/${address}?include=base_token,quote_token,dex&include_volume_breakdown=true&include_composition=true`, 300)).data, new Map()).composition;
  return c && c.base > 0 && c.quote > 0 ? Math.sqrt(c.base * c.quote) : undefined;
}

export async function modelInputs(address: string, days: number, hourly = false) {
  const [onChain] = await withChain([await cg(`${NET}/pools/${address}?include=base_token,quote_token,dex`, 300).then((j) => mapPool(j.data, index(j)))]);
  const venue = await venueStats(address, onChain.chain);
  const pool = venueFee(onChain, venue), c = pool.chain;
  if (c.kind === "closed") throw new HttpError(400, "This pool is not open to LPs.");
  if (c.feeRate == null) throw new HttpError(400, "This pool's fee tier could not be read.");
  const [tf, agg] = hourly ? ["hour", "1"] : days <= 30 ? ["minute", "5"] : days <= 90 ? ["minute", "15"] : ["hour", "1"];
  const [{ candles: rows }, history] = await Promise.all([candles(address, tf, agg, days), liquidityHistory(address, days, c.feeRate, pool.quote.mint)]);
  if (rows.length < 10) throw new HttpError(400, "Not enough trading history in this period.");
  const poolL = history.samples.length >= 3 ? smoothed(history.samples) : c.liquidity ?? (c.kind === "full" && !venue?.range ? await reservesL(address) : undefined);
  if (!poolL) throw new HttpError(400, "No liquidity estimate is available for this pool.");
  return { pool, candles: rows, poolL, feeRate: c.feeRate * feeModel(c, venue).k, lpShare: c.lpShare ?? 1, full: c.kind === "full" || c.kind === "unknown" };
}

// Ratings are kept beside the cache, so a restart shows the last ones while the next run works through the list.
// ponytail: one JSON file; a table in a database once the history of a rating is wanted, or a second instance runs.
const RATINGS = new URL("ratings.json", DIR);
/** Raised when the way a rating is worked out changes, so kept ratings from before are worked out again. */
const RULES = 3;
type Kept = PoolRisk & { at: number; rules?: number };
const riskDone = new Map<string, Kept>(await readFile(RATINGS, "utf8")
  .then((text) => (JSON.parse(text) as [string, Kept][]).map(([k, r]): [string, Kept] => [k, r.rating ? { ...r, rating: regrade(r.rating), at: r.rules === RULES ? r.at : 0 } : { ...r, at: 0 }])).catch(() => []));
/** A table needs the grades, not the reasoning behind them: that is loaded with the pool page. */
const brief = (r: PoolRisk): PoolRisk => (r.rating ? { ...r, rating: { ...r.rating, checks: [], dims: r.rating.dims.map((x) => ({ ...x, facts: [] })) } } : r);
/** The ratings already worked out for these pools, for a table. */
const known = (pools: { address: string }[]): Record<string, PoolRisk> => Object.fromEntries(pools.flatMap((p) => { const r = riskDone.get(p.address); return r ? [[p.address, brief(r)]] : []; }));
let riskRun: Promise<void> | null = null, saving: Promise<void> = Promise.resolve();
const queue = new Map<string, Pool>(), busy = new Set<string>();
const keep = (address: string, r: PoolRisk, at = Date.now()) => {
  riskDone.set(address, { ...r, at, rules: RULES });
  return (saving = saving.then(() => writeFile(RATINGS, JSON.stringify([...riskDone]))).catch(() => {}));
};
/**
 * Rates pools in the background, three at a time, in the order they were asked for; each is rated again a day
 * later, which is often enough for grades that describe 90 days. A pool's first run reads about 100 pages; the
 * pause after it keeps the run's average near 400 calls a minute. RATINGS=off skips the run.
 */
function refreshRisk(pools: Pool[]) {
  if (process.env.RATINGS === "off") return;
  for (const p of pools) if (p.chain.kind !== "closed" && !busy.has(p.address) && Date.now() - (riskDone.get(p.address)?.at ?? 0) > DAY * 1000) queue.set(p.address, p);
  if (riskRun || !queue.size) return;
  const calls = usage.calls, started = Date.now();
  riskRun = Promise.all([0, 1, 2].map(async () => {
    for (let next; (next = queue.entries().next().value); ) {
      const [address, p] = next;
      queue.delete(address); busy.add(address);
      // A run that fails (throttled, the day's allowance spent, CoinGecko down) keeps the rating the pool already had
      // and is tried again half an hour later.
      await risk(address, p).then((r) => keep(address, r),
        (e) => keep(address, riskDone.get(address) ?? { feesPerLoss: null, days: 0, samples: 0, why: (e as Error).message.slice(0, 80) }, Date.now() - (DAY - 1800) * 1000));
      busy.delete(address);
      await new Promise((done) => setTimeout(done, Math.max(0, (usage.calls - calls) * 150 - (Date.now() - started))));
    }
  })).then(() => {}).finally(() => { riskRun = null; });
}

/** A pool's rating: the kept one while it is under a day old, otherwise worked out now and kept, whatever the pool. */
export async function rated(address: string): Promise<PoolRisk> {
  const kept = riskDone.get(address);
  if (kept?.rating && Date.now() - kept.at < DAY * 1000) return kept;
  const r = await risk(address);
  await keep(address, r);
  return r;
}

// Wrapped and bridged tokens are hedged with perpetuals on the asset they track. Add ids as they come up.
const UNDERLYING: Record<string, string> = { "wrapped-solana": "solana", "ethereum-wormhole": "ethereum", weth: "ethereum", "coinbase-wrapped-btc": "bitcoin", "wrapped-btc-wormhole": "bitcoin", "wrapped-bitcoin": "bitcoin", "omnibridge-bridged-zcash-solana": "zcash" };

/** Serves the last result at once and loads a new one in the background once it is over `ttl` seconds old. */
function stale<T>(ttl: number, load: () => Promise<T>): () => Promise<T> {
  let value: T | undefined, at = 0, run: Promise<T> | null = null;
  return () => {
    if (!run && Date.now() - at > ttl * 1000) run = load().then((v) => { value = v; at = Date.now(); return v; }).finally(() => { run = null; });
    if (value === undefined) return run!;
    run?.catch(() => {}); // a failed refresh keeps the last list
    return Promise.resolve(value);
  };
}

/** Every listed pool holding at least $100K, busiest first, tagged by category, for the overview page. */
export async function top(): Promise<{ pools: TopPool[]; risk: Record<string, PoolRisk>; before: Before | null }> {
  const pools = await topPools();
  return { pools, risk: known(pools), before: await before() };
}

// One file a day of every overview pool's grade and figures, kept with the cache. Read back for what changed.
const SNAPS = new URL("snapshots/", DIR);
let snapAt = 0, beforeDay = "", beforeValue: Promise<Before | null> = Promise.resolve(null);
const today = () => new Date().toISOString().slice(0, 10);
/** Today's snapshot, rewritten at most every quarter hour so it ends the day with the day's last grades. */
function snapshot(pools: Pool[]) {
  if (Date.now() - snapAt < 900e3) return;
  snapAt = Date.now();
  const rows = Object.fromEntries(pools.map((p) => { const r = riskDone.get(p.address); return [p.address, { g: r?.rating?.overall ?? null, fpl: r?.feesPerLoss ?? null, apr: p.feeApr24h, tvl: Math.round(p.tvlUsd), vol: Math.round(p.volumeUsd.h24 ?? 0) }]; }));
  mkdir(SNAPS, { recursive: true }).then(() => writeFile(new URL(`${today()}.json`, SNAPS), JSON.stringify({ at: Date.now(), rules: RULES, pools: rows }))).catch(() => {});
}
/** Grades on the latest day before today that has a snapshot; read once a day. */
function before(): Promise<Before | null> {
  if (beforeDay !== today()) {
    beforeDay = today();
    beforeValue = readdir(SNAPS).then(async (files) => {
      const day = files.filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) < beforeDay).sort().at(-1);
      if (!day) return null;
      const s = JSON.parse(await readFile(new URL(day, SNAPS), "utf8"));
      if (s.rules !== RULES) return null; // grades worked out another way would show as moves that never happened
      return { day: day.slice(0, 10), grades: Object.fromEntries(Object.entries(s.pools).map(([a, r]: [string, any]) => [a, r.g])) };
    }).catch(() => null);
  }
  return beforeValue;
}
// Some 36 list pages and an on-chain lookup take several seconds, so only the first visitor after a start waits for them.
const topPools = stale(60, async (): Promise<TopPool[]> => {
  const [stockMints, pages] = await Promise.all([rwaMints().catch(() => new Map<string, StockRef>()), (async () => {
    // About 35 pages in December 2026. ponytail: stops at 60 pages (1,200 pools); the list is a quarter of an hour old at most.
    const all: any[] = [];
    for (let n = 1; n <= 60; n += 6) {
      const batch = await Promise.all(Array.from({ length: 6 }, (_, i) => cg(`/onchain/pools/megafilter?networks=solana&include=base_token,quote_token,dex&sort=h24_volume_usd_desc&reserve_in_usd_min=100000&checks=on_coingecko&page=${n + i}`, 900)));
      all.push(...batch);
      if (batch.some((json) => (json.data ?? []).length < 20)) break;
    }
    return all;
  })()]);
  // Ranks shift between the page requests, so a pool can come back twice.
  const seen = new Set<string>();
  const pools = pages.flatMap((json) => { const included = index(json); return (json.data ?? []).map((d: any) => mapPool(d, included)); })
    .filter((p: PoolMarket) => !seen.has(p.address) && seen.add(p.address));
  const major = (t: Token) => ["solana", "ethereum", "bitcoin"].includes(UNDERLYING[t.coinId ?? ""]);
  const dollar = (usd: number) => Math.abs(usd - 1) < 0.01;
  const weekAgo = Date.now() - 7 * DAY * 1000;
  // One on-chain lookup for all of them: public RPC endpoints reject bursts of parallel calls.
  const withFees = await withChain(pools);
  refreshRisk(withFees);
  snapshot(withFees);
  return withFees.map((p) => {
    const tags: Tag[] = [];
    if (stockMints.has(p.base.mint) || stockMints.has(p.quote.mint)) tags.push("stock");
    else if (dollar(p.baseUsd) && dollar(p.quoteUsd)) tags.push("dollar");
    else if ((major(p.base) || dollar(p.baseUsd)) && (major(p.quote) || dollar(p.quoteUsd))) tags.push("major");
    if (p.createdAt && Date.parse(p.createdAt) > weekAgo) tags.push("new");
    return { ...p, tags };
  });
});

const perpOf = (d: any): Perp => ({ market: d.market, symbol: d.symbol, index: d.index, price: num(d.price), fundingPct: d.funding_rate ?? null, openInterestUsd: d.open_interest, volumeUsd: num(d.volume_24h), basisPct: d.basis ?? null });

/** Where else this pair can be LPed, and the perpetuals an LP could hedge the base token with. */
export async function peers(address: string): Promise<Peers> {
  const json = await cg(`${NET}/pools/${address}?include=base_token,quote_token,dex`, 300);
  const p = mapPool(json.data, index(json));
  const hedgeId = p.base.coinId ? UNDERLYING[p.base.coinId] ?? p.base.coinId : null;
  const [perps, ...pages] = await Promise.all([
    hedgeId ? cg(`/derivatives?coin_ids=${hedgeId}&contract_type=perpetual&order=open_interest_desc&per_page=100`, 300).catch(() => []) : [],
    // ponytail: the base token's 60 busiest pools; a hub token like SOL has more, so thin venues for a pair can be missed.
    ...[1, 2, 3].map((n) => cg(`${NET}/tokens/${p.base.mint}/pools?include=base_token,quote_token,dex&sort=h24_volume_usd_desc&page=${n}`, 300).catch(() => ({ data: [] }))),
  ]);
  const pair = new Set([p.base.mint, p.quote.mint]);
  const same = pages.flatMap((list) => { const included = index(list); return (list.data ?? []).map((d: any) => mapPool(d, included)); })
    .filter((x: PoolMarket) => pair.has(x.base.mint) && pair.has(x.quote.mint) && x.tvlUsd >= 10000);
  const pools = await withChain(same);
  return {
    base: p.base.symbol, hedgeId, pools,
    risk: known(pools),
    perps: (perps as any[]).filter((d) => d.open_interest > 0 && d.funding_rate != null).slice(0, 5).map(perpOf),
  };
}

type RwaAsset = Omit<StockAsset, "perp" | "reference" | "referenceSource" | "pools">;

let rwaMemo: { at: number; map: Map<string, StockRef> } | null = null;
/** Solana mint -> tokenized stock / ETF / commodity it represents (refreshed daily). */
export async function rwaMints(): Promise<Map<string, StockRef>> {
  if (rwaMemo && Date.now() - rwaMemo.at < DAY * 1000) return rwaMemo.map;
  const map = new Map<string, StockRef>();
  for (const a of await rwaAssets()) for (const tk of a.solana) map.set(tk.mint, { id: a.id, symbol: a.symbol, name: a.name, type: a.type, issuer: tk.issuer });
  rwaMemo = { at: Date.now(), map };
  return map;
}

async function rwaAssets(): Promise<RwaAsset[]> {
  const lists = await Promise.all(([["stock", 40], ["etf", 10], ["commodity", 5]] as const).map(([type, n]) => cg(`/rwas/markets?asset_type=${type}&per_page=${n}&order=volume_desc`, 600)));
  const markets: any[] = lists.flat();
  const details = await Promise.all(markets.map((m) => cg(`/rwas/${m.id}?tokens=true`, DAY).catch(() => null)));
  return markets.map((m, i) => ({
    id: m.id, symbol: m.symbol.toUpperCase(), name: m.name, type: m.asset_type, image: m.image ?? null,
    priceUsd: m.tokenized_market_data?.current_price ?? null, volumeUsd: m.tokenized_market_data?.total_volume ?? null,
    mcapUsd: m.tokenized_market_data?.market_cap ?? null, change24h: m.tokenized_market_data?.price_change_percentage_24h ?? null,
    solana: (details[i]?.tokens ?? []).filter((t: any) => t.platforms?.solana).map((t: any) => ({ mint: t.platforms.solana, symbol: t.symbol.toUpperCase(), name: t.name, issuer: t.issuer_details?.name ?? null })),
  }));
}

/** Tokenized stocks, ETFs and commodities with LP-able Solana pools, priced against their perp index. */
export async function stocks(): Promise<{ assets: StockAsset[]; risk: Record<string, PoolRisk> }> {
  const assets = (await rwaAssets()).filter((a) => a.solana.length);
  const ids = assets.map((a) => a.id);
  const perps = new Map<string, Perp>();
  for (let i = 0; i < ids.length; i += 25) {
    const list: any[] = await cg(`/derivatives?rwa_ids=${ids.slice(i, i + 25).join(",")}&per_page=250&order=open_interest_desc`, 300).catch(() => []);
    // Keep the deepest perp per asset: its index price is the reference, its funding the hedge cost.
    for (const d of list) if (d.contract_type === "perpetual" && d.index > 0 && !perps.has(d.rwa_id)) perps.set(d.rwa_id, perpOf(d));
  }
  const out = await Promise.all(assets.map(async (a) => {
    const perp = perps.get(a.id) ?? null;
    const reference = perp?.index ?? a.priceUsd;
    const seen = new Set<string>();
    const pools = (await Promise.all(a.solana.map(async (tk) => {
      const json = await cg(`${NET}/tokens/${tk.mint}/pools?include=base_token,quote_token,dex&sort=h24_volume_usd_desc`, 300).catch(() => ({ data: [] }));
      const included = index(json);
      return (json.data ?? []).map((d: any) => {
        const p = mapPool(d, included);
        const tokenUsd = p.base.mint === tk.mint ? p.baseUsd : p.quoteUsd;
        // A token priced at more than twice or under half the reference does not stand for one share at that price
        // (a split the token did not follow, or a different unit): a premium read from it would be meaningless.
        const ratio = reference && reference > 0 && tokenUsd > 0 ? tokenUsd / reference : null;
        return { ...p, stockToken: tk.symbol, issuer: tk.issuer, tokenUsd, premium: ratio && ratio > 0.5 && ratio < 2 ? ratio - 1 : null };
      }) as (PoolMarket & Omit<StockPool, keyof Pool>)[];
    }))).flat().filter((p) => p.tvlUsd >= 10000 && !seen.has(p.address) && seen.add(p.address))
      .sort((x, y) => y.volumeUsd.h24 - x.volumeUsd.h24).slice(0, 8);
    return { ...a, perp, reference, referenceSource: perp ? `${perp.market} ${perp.symbol} index` : "CoinGecko tokenized price", pools };
  }));
  // One on-chain lookup for every pool: public RPC endpoints reject bursts of parallel calls.
  const enriched = await withChain(out.flatMap((a) => a.pools));
  refreshRisk(enriched);
  let at = 0;
  const done: StockAsset[] = out.map((a) => ({ ...a, pools: a.pools.map(() => enriched[at++]) }));
  const volume = (a: StockAsset) => a.pools.reduce((s, p) => s + p.volumeUsd.h24, 0);
  return { assets: done.filter((a) => a.pools.length).sort((x, y) => volume(y) - volume(x)), risk: known(enriched) };
}

/** API key usage, for the status line. */
export async function status(): Promise<Status> {
  const k = await cg("/key", 60);
  const disk = await statfs(DIR).catch(() => null);
  return { plan: k.plan, monthlyCredit: k.monthly_call_credit, used: k.current_total_monthly_calls, remaining: k.current_remaining_monthly_calls, session: usage, rated: riskDone.size, cacheFreeMb: disk ? Math.round((disk.bavail * disk.bsize) / 1e6) : null };
}

/**
 * The same position replayed on every venue that lists this pair: the six deepest pools, hourly candles.
 * `lower` and `upper` are the range bounds as multiples of the entry price; a full-range venue ignores them.
 */
export async function compare(address: string, o: { depositUsd: number; days: number; lower: number; upper: number; strategy: Strategy }): Promise<{ rows: CompareRow[] }> {
  const { pools } = await peers(address);
  const mine = pools.find((p) => p.address === address);
  const list = pools.filter((p) => p.chain.kind !== "closed").sort((a, b) => b.tvlUsd - a.tvlUsd).slice(0, 6);
  const rows: CompareRow[] = [];
  for (const p of list) {
    const row = { address: p.address, venue: p.chain.venue ?? p.dex.name, feeRate: p.chain.feeRate ?? null, lpShare: p.chain.lpShare ?? 1 };
    try {
      const m = await modelInputs(p.address, o.days, true), P0 = m.candles[0][1], compounds = compoundsItself(p.chain.venue);
      // A venue may quote the pair the other way round, which turns the range upside down.
      const [lo, hi] = mine && p.base.mint !== mine.base.mint ? [1 / o.upper, 1 / o.lower] : [o.lower, o.upper];
      const [Pa, Pb] = m.full ? [0, Infinity] : [P0 * lo, P0 * hi];
      const strategy: Strategy = m.full ? { trigger: "never", compoundHours: compounds ? 1e-6 : o.strategy.compoundHours === Infinity ? 0 : o.strategy.compoundHours ?? 0, txCostUsd: compounds ? 0 : o.strategy.txCostUsd ?? 0 } : { ...o.strategy, swapCost: p.chain.feeRate ?? 0 };
      const b = backtest({ candles: m.candles, depositUsd: o.depositUsd, Pa, Pb, feeRate: m.feeRate, lpShare: m.lpShare, poolL: m.poolL, strategy });
      rows.push({ ...row, feeRate: m.pool.chain.feeRate ?? null, lpShare: m.lpShare, full: m.full, compounds, days: b.days, netUsd: b.netVsHodlUsd, feesUsd: b.feesUsd, ilUsd: b.ilUsd, costsUsd: b.costsUsd, timeInRange: b.timeInRange, rebalances: b.rebalances });
    } catch (e) { rows.push({ ...row, error: (e as Error).message.slice(0, 120) }); }
  }
  return { rows };
}

let volumesMemo: { at: number; series: VenueSeries[] } | null = null;
/** Thirty days of daily volume per Solana venue. CoinGecko reports exchange volume in BTC; each day is converted at that day's BTC price. */
export async function venueVolumes(): Promise<{ series: VenueSeries[] }> {
  if (volumesMemo && Date.now() - volumesMemo.at < 3600e3) return { series: volumesMemo.series };
  const ids = [...new Set(Object.values(EXCHANGE))];
  const [btc, ...rest] = await Promise.all([
    cg(`/coins/bitcoin/market_chart?vs_currency=usd&days=31&interval=daily`, 3600),
    ...ids.map((id) => Promise.all([cg(`/exchanges/${id}`, 86400), cg(`/exchanges/${id}/volume_chart?days=30`, 3600)]).catch(() => null)),
  ]);
  const price = new Map<number, number>((btc.prices as [number, number][]).map(([t, v]) => [Math.floor(t / 86400e3), v]));
  const last = (btc.prices as [number, number][]).at(-1)?.[1] ?? 0;
  const series = rest.flatMap((r, i): VenueSeries[] => (r ? [{ id: ids[i], name: String(r[0].name), points: (r[1] as [number, string][]).map(([t, v]) => [t / 1000, Number(v) * (price.get(Math.floor(t / 86400e3)) ?? last)]) }] : []));
  volumesMemo = { at: Date.now(), series };
  return { series };
}

const RANK = "SABCDF";
/**
 * A wallet's LP positions, valued with CoinGecko's token prices, with what each earns and risks at today's volume
 * and the pool's 30-day volatility. Pools without a rating are queued for one.
 */
/** The pool's current overall grade, where it has been rated. */
export const gradeOf = (address: string) => riskDone.get(address)?.rating?.overall ?? null;

/**
 * What a thread post says about its author: the wallet's position in the pool, read from Solana now. A size band,
 * not the amount. On a venue whose positions tooLPin does not read, or when the read fails, it says it did not check.
 */
export async function stamp(owner: string, address: string): Promise<{ name: string; venue: string; stamp: Stamp }> {
  const json = await cg(`${NET}/pools/multi/${address}?include=base_token,quote_token,dex`, 60);
  const [p] = await withChain((json.data ?? []).map((d: any) => mapPool(d, index(json))));
  if (!p) throw new HttpError(404, "CoinGecko does not list this pool.");
  const venue = p.chain.venue ?? p.dex.name, unchecked = { name: p.name, venue, stamp: { checked: false } as Stamp };
  if (!READ_VENUES.has(venue)) return unchecked;
  const { found, skipped } = await positions(owner);
  const mine = found.filter((f) => f.pool === address).map((f) => value(f, p, null)).filter((v) => v && v.valueUsd >= 0.01);
  if (!mine.length) return skipped.length ? unchecked : { name: p.name, venue, stamp: { checked: true, held: false } };
  const usd = mine.reduce((s, v) => s + v!.valueUsd, 0);
  const band = usd < 100 ? "under $100" : usd < 1000 ? "$100 to $1K" : usd < 10000 ? "$1K to $10K" : "over $10K";
  return { name: p.name, venue, stamp: { checked: true, held: true, band, range: p.chain.kind === "full" ? "full" : mine.some((v) => v!.inRange) ? "in" : "out" } };
}

export async function wallet(owner: string): Promise<WalletView> {
  const { found, skipped } = await positions(owner);
  const ids = [...new Set(found.map((f) => f.pool))], pools = new Map<string, Pool>();
  for (let i = 0; i < ids.length; i += 30) {
    const json = await cg(`${NET}/pools/multi/${ids.slice(i, i + 30).join(",")}?include=base_token,quote_token,dex`, 60);
    const included = index(json);
    for (const p of await withChain((json.data ?? []).map((d: any) => mapPool(d, included)))) pools.set(p.address, p);
  }
  refreshRisk([...pools.values()]);
  const listed = await topPools().catch(() => [] as TopPool[]);
  const vols = new Map(await Promise.all([...pools.keys()].map(async (a) => [a, await candles(a, "hour", "1", 30).then((c) => cleanVol(c.candles), () => null)] as const)));
  const out: WalletPosition[] = [];
  let empty = 0;
  for (const f of found) {
    const p = pools.get(f.pool);
    if (!p) { skipped.push(`A ${f.venue} position in a pool CoinGecko does not list (${f.pool}).`); continue; }
    const v = value(f, p, vols.get(p.address) ?? null);
    if (!v) { skipped.push(`A ${f.venue} position in ${p.name}: its tokens do not match CoinGecko's.`); continue; }
    if (v.valueUsd < 0.01) { empty++; continue; }
    const risk = riskDone.get(p.address) ?? null, grade = risk?.rating?.overall;
    const same = (q: Pool) => q.address !== p.address && new Set([q.base.mint, q.quote.mint, p.base.mint, p.quote.mint]).size === 2;
    const best = listed.filter(same).map((q) => ({ q, g: riskDone.get(q.address)?.rating?.overall })).filter((x) => x.g && (!grade || RANK.indexOf(x.g) < RANK.indexOf(grade)))
      .sort((a, b) => RANK.indexOf(a.g!) - RANK.indexOf(b.g!) || b.q.tvlUsd - a.q.tvlUsd)[0];
    const was = (await before())?.grades[p.address];
    out.push({ ...v, risk: risk && brief(risk), was: was && grade && was !== grade ? { grade: was, day: (await before())!.day } : null, better: best && grade ? { address: best.q.address, name: best.q.name, venue: best.q.chain.venue ?? best.q.dex.name, grade: best.g! } : null });
  }
  if (empty) skipped.push(`${empty} empty position${empty > 1 ? "s" : ""} (no liquidity left).`);
  return { owner, positions: out, skipped };
}

/** One position in the pool's own terms (quote per base, as CoinGecko lists it), valued and costed. */
export function value(f: ChainPosition, p: Pool, vol: number | null): Omit<WalletPosition, "risk" | "better" | "was"> | null {
  const forward = f.mintA === p.base.mint && f.mintB === p.quote.mint;
  if (!forward && !(f.mintA === p.quote.mint && f.mintB === p.base.mint)) return null;
  const [decA, decB] = forward ? [p.base.decimals, p.quote.decimals] : [p.quote.decimals, p.base.decimals];
  if (decA == null || decB == null) return null;
  const scale = 10 ** (decA - decB), turn = (x: number) => (forward ? x * scale : 1 / (x * scale));
  const price = turn(f.price);
  const [lower, upper] = f.lower == null || f.upper == null ? [null, null] : forward ? [turn(f.lower), turn(f.upper)] : [turn(f.upper), turn(f.lower)];
  const Pa = lower ?? 0, Pb = upper ?? Infinity, inRange = price >= Pa && price <= Pb;
  let base: number, quote: number;
  if (f.amounts) {
    const a = Number(f.amounts[0]) / 10 ** decA, b = Number(f.amounts[1]) / 10 ** decB;
    [base, quote] = forward ? [a, b] : [b, a];
  } else {
    // Raw liquidity becomes liquidity in whole tokens by the mean of the two decimal shifts, whichever way the pair is read.
    const L = (f.liquidity ?? 0) / 10 ** ((decA + decB) / 2), u = unitAmounts(price, Pa, Pb);
    [base, quote] = [L * u.x, L * u.y];
  }
  const valueUsd = base * p.baseUsd + quote * p.quoteUsd;
  const share = !inRange ? 0 : f.share ?? (f.poolLiquidity ? Math.min(1, (f.liquidity ?? 0) / f.poolLiquidity) : null);
  const feesPerDayUsd = !inRange ? 0 : share == null || p.chain.feeRate == null ? null : share * (p.volumeUsd.h24 ?? 0) * p.chain.feeRate * (p.chain.lpShare ?? 1);
  return {
    id: f.id, venue: f.venue, kind: p.chain.kind, pool: p, lower, upper, price, base, quote, valueUsd, inRange, share, feesPerDayUsd,
    lvrPerDayUsd: vol == null ? null : (lvrRate(price, Pa, Pb, vol) * valueUsd) / 365,
    stay7d: vol == null ? null : gbmInRangeProb(price, Pa, Pb, vol, 7 / 365), vol,
  };
}
