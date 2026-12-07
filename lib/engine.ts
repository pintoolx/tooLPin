// LP maths shared by the server, the browser and the tests. No dependencies.
//
// Conventions: price P is "quote token per base token" in human units; a position is
// a Uniswap-v3 style range [Pa, Pb] with liquidity L. Full range is Pa = 0, Pb = Infinity.
// A candle is [t, open, high, low, close, volumeUsd, quoteUsd] where prices are P and
// quoteUsd is the USD price of one quote token at the close.
//
// ponytail: one range model for every venue. Exact for Orca / Raydium CLMM and for
// full-range pools; Meteora DLMM "spot" shape is approximated by it (the shapes differ
// by the sqrt-price weighting across the range, small for narrow ranges). Add a per-bin
// model if DLMM curve / bid-ask shapes need to be exact.

export const YEAR = 31557600;

/** [t, open, high, low, close, volumeUsd, quoteUsd] */
export type Candle = [t: number, open: number, high: number, low: number, close: number, volumeUsd: number, quoteUsd: number];
/** Pool liquidity: one figure, one per candle, or dated [t, L] samples. */
export type PoolL = number | number[] | [t: number, L: number][];
export interface Trade { side: number; y: number; p: number }
export interface Bands { p5: number; p25: number; p50: number; p75: number; p95: number }
interface PositionInput { candles: Candle[]; depositUsd: number; Pa: number; Pb: number; feeRate: number; lpShare?: number; poolL: PoolL }

/** Token amounts held per unit of liquidity at price P. */
export function unitAmounts(P: number, Pa: number, Pb: number) {
  const sa = Math.sqrt(Pa);
  const sb = Pb === Infinity ? Infinity : Math.sqrt(Pb);
  const sp = Math.min(Math.max(Math.sqrt(P), sa), sb);
  return { x: 1 / sp - (sb === Infinity ? 0 : 1 / sb), y: sp - sa };
}

/** Liquidity and entry amounts for a deposit worth `valueQuote` (in quote tokens) at P0. */
export function positionFor(valueQuote: number, P0: number, Pa: number, Pb: number) {
  if (!(P0 > 0) || !(Pa >= 0) || !(Pb > Pa)) throw new Error("Range must satisfy 0 <= lower < upper and price > 0.");
  const u = unitAmounts(P0, Pa, Pb);
  const L = valueQuote / (u.x * P0 + u.y);
  return { L, x0: L * u.x, y0: L * u.y };
}

/** Position value in quote tokens at price P. */
export function positionValue(L: number, P: number, Pa: number, Pb: number) {
  const u = unitAmounts(P, Pa, Pb);
  return L * (u.x * P + u.y);
}

/** Fraction of a candle's low-high span (in log price) that lies inside [Pa, Pb]. */
export function inRangeShare(lo: number, hi: number, Pa: number, Pb: number) {
  if (!(hi > lo)) return lo >= Pa && lo <= Pb ? 1 : 0;
  const a = Math.max(lo, Pa), b = Math.min(hi, Pb);
  return b > a ? Math.log(b / a) / Math.log(hi / lo) : 0;
}

/** Pool liquidity at candle i from a number, an array aligned with candles, or [[t, L]] samples. */
export function poolLAt(poolL: PoolL, candles: Candle[], i: number): number {
  if (typeof poolL === "number") return poolL;
  if (typeof poolL[0] === "number") return (poolL as number[])[i];
  // [[t, L]] samples: last sample at or before the candle, else the first one.
  const samples = poolL as [number, number][], t = candles[i][0];
  let v = samples[0][1];
  for (const [ts, l] of samples) { if (ts > t) break; v = l; }
  return v;
}

/** How a position is managed after entry. Leave it out for a passive position. */
export interface Strategy {
  /** When the range is moved: never, once the price has closed outside it for `waitHours`, or every `everyHours`. */
  trigger?: "never" | "exit" | "schedule";
  waitHours?: number;
  everyHours?: number;
  /**
   * Share of the position's value held in the base token right after a move. The range keeps its
   * width and is placed to match: 0.5 centres it on the price. "keep" places it around what the
   * position already holds, so nothing is swapped.
   */
  baseShare?: number | "keep";
  /** Earned fees are added to the position every this many hours and at every move. 0 holds them aside in USD. */
  compoundHours?: number;
  /** Cost of a swap as a fraction of the amount swapped (fee plus slippage). Price impact against the pool's own liquidity is added on top. */
  swapCost?: number;
  /** Network cost of one rebalance or one reinvestment, in USD. */
  txCostUsd?: number;
}

/** Share of a position's value held in the base token at price P. */
export function baseShareAt(P: number, Pa: number, Pb: number) {
  const u = unitAmounts(P, Pa, Pb);
  return (u.x * P) / (u.x * P + u.y);
}

/** The range of log-width W around price P whose value is share `r` in the base token. */
export function rangeAround(P: number, W: number, r: number): [Pa: number, Pb: number] {
  const k = Math.exp(-W / 2);
  // With u = sqrt(Pa / P), base value is proportional to 1 - k / u and quote value to 1 - u; solve the share for u.
  const u = r <= 0 ? k : r >= 1 ? 1 : (2 * r - 1 + Math.sqrt((1 - 2 * r) ** 2 + 4 * r * (1 - r) * k)) / (2 * r);
  return [P * u * u, P * u * u * Math.exp(W)];
}

/**
 * Replays a range position over candles, passive unless a strategy is given.
 * Fees per candle = pool volume x feeRate x lpShare x in-range share x L / (poolL + L), in USD.
 * A strategy acts at each candle's close: it may move the range, swapping to the chosen asset
 * split, and may add the fees to the position. Fees are assumed to arrive half in each token.
 */
export function backtest({ candles, depositUsd, Pa, Pb, feeRate, lpShare = 1, poolL, entryIndex = 0, strategy = {} }: PositionInput & { entryIndex?: number; strategy?: Strategy }) {
  if (!(depositUsd > 0)) throw new Error("Deposit must be greater than zero.");
  if (!(feeRate >= 0 && feeRate < 1)) throw new Error("Fee rate must be between 0 and 1.");
  const { trigger = "never", waitHours = 0, everyHours = 0, baseShare = 0.5, compoundHours = 0, swapCost = 0, txCostUsd = 0 } = strategy;
  if (trigger === "schedule" && !(everyHours > 0)) throw new Error("A scheduled rebalance needs an interval greater than zero.");
  if (!(waitHours >= 0) || !(compoundHours >= 0)) throw new Error("Hours must not be negative.");
  if (baseShare !== "keep" && !(baseShare >= 0 && baseShare <= 1)) throw new Error("The base token's share must be between 0 and 1.");
  if (!(swapCost >= 0 && swapCost < 1) || !(txCostUsd >= 0)) throw new Error("Costs must not be negative.");
  const first = candles[entryIndex];
  if (!first) throw new Error("No candle at the chosen start.");
  const P0 = first[1], q0 = first[6];
  const entry = positionFor(depositUsd / q0, P0, Pa, Pb), { x0, y0 } = entry;
  // A range with a bound at zero or infinity has no width to carry over, so it is never moved.
  const W = Math.log(Pb / Pa), movable = trigger !== "never" && Number.isFinite(W);
  const series: [t: number, positionUsd: number, hodlUsd: number, unclaimedFeesUsd: number, close: number][] = [];
  const ranges: [t: number, Pa: number, Pb: number][] = [[first[0], Pa, Pb]];
  let L = entry.L, earned = 0, pending = 0, costs = 0, rebalances = 0, reinvestments = 0;
  let lastMove = first[0], lastFold = first[0], outSince: number | null = null;
  let inRange = 0, peak = depositUsd, maxDrawdown = 0, n = 0;
  for (let i = entryIndex; i < candles.length; i++) {
    const [t, , h, l, c, vol, q] = candles[i];
    const Lp = poolLAt(poolL, candles, i);
    if (!(Lp > 0)) throw new Error("Pool liquidity must be greater than zero.");
    const share = inRangeShare(l, h, Pa, Pb);
    const fee = vol * feeRate * lpShare * share * (L / (Lp + L));
    earned += fee; pending += fee;
    inRange += share; n++;

    outSince = c < Pa || c > Pb ? outSince ?? t : null;
    const move = movable && (trigger === "exit" ? outSince !== null && t - outSince >= waitHours * 3600 : t - lastMove >= everyHours * 3600);
    const fold = compoundHours > 0 && (move || t - lastFold >= compoundHours * 3600);
    if ((move || fold) && L > 0) {
      const V = positionValue(L, c, Pa, Pb), add = fold ? pending / q : 0;
      const held = baseShareAt(c, Pa, Pb), have = (held * V + 0.5 * add) / (V + add);
      const want = !move ? held : baseShare === "keep" ? have : baseShare;
      const swap = Math.abs(want - have) * (V + add);
      // Price impact of a swap of `swap` quote tokens against liquidity Lp: swap / (Lp * sqrt(P)).
      const cost = swap * Math.min(1, swapCost + swap / (Lp * Math.sqrt(c))) + txCostUsd / q;
      // A reinvestment that would cost more than it adds waits for more fees.
      if (move || add > cost) {
        if (move) { [Pa, Pb] = rangeAround(c, W, want); ranges.push([t, Pa, Pb]); rebalances++; lastMove = t; outSince = null; }
        if (fold) { pending = 0; lastFold = t; if (!move) reinvestments++; }
        L = positionFor(Math.max(0, V + add - cost), c, Pa, Pb).L;
        costs += cost * q;
      }
    }

    const pos = positionValue(L, c, Pa, Pb) * q;
    const hodl = (x0 * c + y0) * q;
    const equity = pos + pending;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, 1 - equity / peak);
    series.push([t, pos, hodl, pending, c]);
  }
  const last = series[series.length - 1];
  const seconds = Math.max(candles[candles.length - 1][0] - first[0], 1) + (candles[1] ? candles[1][0] - candles[0][0] : 0);
  return {
    L: entry.L, x0, y0, P0, series, ranges, rebalances, reinvestments,
    /** All fees earned, whether still held aside or already added to the position. */
    feesUsd: earned,
    costsUsd: costs,
    positionUsd: last[1],
    hodlUsd: last[2],
    /** Everything that is neither fees nor costs: the price effect, realised wherever the range was moved. */
    ilUsd: last[1] - last[2] - (earned - pending) + costs,
    netVsHodlUsd: last[1] + pending - last[2],
    netPnlUsd: last[1] + pending - depositUsd,
    timeInRange: inRange / n,
    feeApr: (earned / depositUsd) * (YEAR / seconds),
    maxDrawdown,
    days: seconds / 86400,
  };
}

export interface Candidate { /** Distance to each bound as a fraction of the entry price; Infinity is full range. */ width: number; strategy: Strategy }

/** The setups the suggestions try: five widths (or full range), seven ways of managing the range, fees held aside or reinvested daily. */
export function candidates(full: boolean, costs: Pick<Strategy, "swapCost" | "txCostUsd">): Candidate[] {
  const manage: Strategy[] = full ? [{}] : [{}, { trigger: "exit" }, { trigger: "exit", baseShare: "keep" }, { trigger: "exit", waitHours: 4 }, { trigger: "exit", waitHours: 24 }, { trigger: "schedule", everyHours: 24 }, { trigger: "schedule", everyHours: 168 }];
  return (full ? [Infinity] : [0.02, 0.05, 0.1, 0.2, 0.5]).flatMap((width) => manage.flatMap((m) => [0, 24].map((compoundHours) => (
    { width, strategy: { trigger: "never", waitHours: 0, everyHours: 24, baseShare: 0.5, ...m, compoundHours, ...costs } satisfies Strategy }))));
}

/**
 * Ranks candidate setups on the first `split` share of the candles and reports how each did on
 * the rest, which played no part in the ranking: the second figure is the honest one.
 * Results are fractions of the deposit. Each period starts a fresh position at its own first price.
 */
export function scan(input: Omit<PositionInput, "Pa" | "Pb">, candidates: Candidate[], split = 2 / 3) {
  const cut = Math.floor(input.candles.length * split);
  if (cut < 2 || input.candles.length - cut < 2) throw new Error("Not enough candles to split into two periods.");
  const { poolL } = input, perCandle = Array.isArray(poolL) && typeof poolL[0] === "number";
  const part = (from: number, to?: number) => ({ ...input, candles: input.candles.slice(from, to), poolL: perCandle ? (poolL as number[]).slice(from, to) : poolL });
  const run = (period: ReturnType<typeof part>, { width, strategy }: Candidate) => {
    const P0 = period.candles[0][1], full = width === Infinity;
    const r = backtest({ ...period, Pa: full ? 0 : P0 / (1 + width), Pb: full ? Infinity : P0 * (1 + width), strategy });
    return { netVsHodl: r.netVsHodlUsd / input.depositUsd, fees: r.feesUsd / input.depositUsd, costs: r.costsUsd / input.depositUsd, rebalances: r.rebalances, timeInRange: r.timeInRange, days: r.days };
  };
  const seen = part(0, cut), unseen = part(cut);
  return candidates.map((c) => ({ ...c, seen: run(seen, c), unseen: run(unseen, c) })).sort((a, b) => b.seen.netVsHodl - a.seen.netVsHodl);
}

/**
 * Effective pool liquidity implied by swaps: net quote flow into the curve divided by the
 * change in sqrt price. Trades are chronological {side: +1 buy base / -1 sell base,
 * y: quote amount, p: execution price}. Uses net (not gross) flow, so back-and-forth
 * trading does not inflate the path length. Returns the median over windows.
 */
export function impliedLiquidity(trades: Trade[], { feeRate = 0, per = 300, minMove = 0.001 } = {}) {
  const est: number[] = [];
  for (let s = 0; s + per <= trades.length; s += per) {
    const w = trades.slice(s, s + per);
    // Execution price includes the fee; strip it to get a point on the curve.
    const curve = (t: Trade) => Math.sqrt(t.side > 0 ? t.p * (1 - feeRate) : t.p / (1 - feeRate));
    const flow = (t: Trade) => t.side * t.y * (t.side > 0 ? 1 - feeRate : 1);
    // An execution price sits mid-way through its own trade, so the end trades count half.
    let net = 0.5 * flow(w[0]) + 0.5 * flow(w[per - 1]);
    for (let i = 1; i < per - 1; i++) net += flow(w[i]);
    const d = curve(w[per - 1]) - curve(w[0]);
    if (Math.abs(d) / curve(w[0]) < minMove / 2 || net / d <= 0) continue; // too little movement, or liquidity changed
    est.push(net / d);
  }
  if (!est.length) return null;
  est.sort((a, b) => a - b);
  const q = (f: number) => est[Math.min(est.length - 1, Math.floor(f * est.length))];
  return { L: q(0.5), low: q(0.25), high: q(0.75), windows: est.length };
}

/** Annualised volatility of close-to-close log returns. */
/** [t, L] samples with each value replaced by the median of itself and its neighbours: one estimate alone is noisy. */
export function smoothed(samples: [t: number, L: number][]): [t: number, L: number][] {
  const mid = (a: number[]) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
  return samples.map(([t], i) => [t, mid(samples.slice(Math.max(0, i - 1), i + 2).map((s) => s[1]))]);
}

/**
 * Dollars of fees earned per dollar lost to arbitrage (loss-versus-rebalancing) by liquidity at the price.
 * Each candle uses its own pool liquidity, so TVL never enters. `lpTake` is the fraction of volume paid to LPs.
 * Null when the price never moved.
 */
export function feesPerLoss(candles: Candle[], poolL: PoolL, lpTake: number): number | null {
  let fees = 0, loss = 0;
  for (let i = 1; i < candles.length; i++) {
    const [, , , , close, volume, quoteUsd] = candles[i], r = Math.log(close / candles[i - 1][4]);
    fees += (volume * lpTake) / poolLAt(poolL, candles, i);
    loss += (r * r * Math.sqrt(close) * quoteUsd) / 4; // LVR of one unit of liquidity over the candle
  }
  return loss > 0 ? fees / loss : null;
}

const middle = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0;
/**
 * Closes with bad prints taken out, and each candle's band, beyond which a move is looked at: eight typical moves,
 * times the square root of how many times the usual volume the candle traded (trading is what moves a pool, and
 * price impact grows with about the root of size, so a crash on sixteen times the volume may go four times as
 * far), and at least 0.1%. `volume` is in dollars per candle.
 */
function cleanCloses(raw: number[], volume: number[]): { closes: number[]; band: number[] } {
  const c = [...raw], live = c.flatMap((_, i) => (volume[i] >= 1 ? [i] : []));
  if (!live.length) return { closes: c, band: c.map(() => Infinity) };
  // Under a dollar of trading cannot move a pool, so such a candle carries the price before it.
  for (let i = 0; i < c.length; i++) if (volume[i] < 1) c[i] = i < live[0] ? raw[live[0]] : c[i - 1];
  const typical = 1.4826 * middle(live.slice(1).map((i, k) => Math.abs(Math.log(raw[i] / raw[live[k]])))), usual = middle(live.map((i) => volume[i]));
  const band = volume.map((v) => Math.max(8 * typical * Math.sqrt(Math.max(1, v / usual)), 0.001));
  // A jump past the band that is taken back within three traded candles was a bad last trade, not a move.
  for (let k = 1; k < live.length; k++) {
    const i = live[k], before = c[i - 1], jump = Math.abs(Math.log(c[i] / before));
    const back = jump > band[i] ? live.slice(k + 1, k + 4).find((j) => Math.abs(Math.log(raw[j] / before)) < 0.25 * jump) : undefined;
    if (back !== undefined) for (let j = i; j < back; j++) c[j] = before;
  }
  return { closes: c, band };
}

/**
 * Candles from CoinGecko's two series for one pool, priced in the quote token (`tok`) and in dollars (`usd`), rows
 * of [t, open, high, low, close, volume] at the same times in time order. CoinGecko prices each trade by its own
 * ratio, so a trade of a few base units prints whatever rounding left: 29/31 for a pair that trades at 1.000.
 * A range position reads such a print as time out of range and a rebalance rule acts on it, so they are taken out:
 * closes as cleanCloses does, each open is the close before it, and a high or low reaches at most the candle's
 * band past its open and close. The quote token's dollar price is the median of five candles: one pool's trades
 * do not move it.
 * ponytail: a real spike and return inside three candles on ordinary volume is flattened with the bad prints, and
 * a real wick past the band is cut to it. Neither CoinGecko series tells them apart (the dollar one follows
 * outside prices, not this pool); rebuilding candles from trades above a minimum size would, at some hundred
 * times the API calls.
 */
export function tidy(tok: number[][], usd: number[][]): Candle[] {
  const volume = usd.map((u) => u[5]);
  const { closes: c, band } = cleanCloses(tok.map((x) => x[4]), volume), usdClose = cleanCloses(usd.map((x) => x[4]), volume).closes;
  const q = c.map((v, i) => usdClose[i] / v);
  return tok.map((x, i): Candle => {
    const open = i ? c[i - 1] : Math.abs(Math.log(x[1] / c[0])) > band[0] ? c[0] : x[1];
    const top = Math.max(open, c[i]), bottom = Math.min(open, c[i]), reach = volume[i] < 1 ? 1 : Math.exp(band[i]);
    return [x[0], open, Math.max(top, Math.min(x[2], top * reach)), Math.min(bottom, Math.max(x[3], bottom / reach)), c[i], volume[i], middle(q.slice(Math.max(0, i - 2), i + 3))];
  });
}

export function realizedVol(candles: Candle[]): number | null {
  const r: number[] = [];
  for (let i = 1; i < candles.length; i++) if (candles[i][4] > 0 && candles[i - 1][4] > 0) r.push(Math.log(candles[i][4] / candles[i - 1][4]));
  if (r.length < 2) return null;
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const variance = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(variance * (YEAR / (candles[1][0] - candles[0][0])));
}

/** Yearly volatility from the median move between closes. Unlike the standard deviation, a few bad prints do not move it. */
export function robustVol(candles: Candle[]): number | null {
  const r: number[] = [];
  for (let i = 1; i < candles.length; i++) if (candles[i][4] > 0 && candles[i - 1][4] > 0) r.push(Math.abs(Math.log(candles[i][4] / candles[i - 1][4])));
  if (r.length < 2) return null;
  r.sort((a, b) => a - b);
  // 1.4826 scales a median absolute deviation to a standard deviation for normally distributed moves.
  return 1.4826 * r[Math.floor(r.length / 2)] * Math.sqrt(YEAR / (candles[1][0] - candles[0][0]));
}

/**
 * Yearly volatility by the standard deviation, as arbitrage loss follows it, after removing bad prints:
 * a move of more than eight typical moves that the very next close takes back.
 */
export function cleanVol(candles: Candle[]): number | null {
  const r: number[] = [];
  for (let i = 1; i < candles.length; i++) if (candles[i][4] > 0 && candles[i - 1][4] > 0) r.push(Math.log(candles[i][4] / candles[i - 1][4]));
  if (r.length < 3) return null;
  const typical = 1.4826 * r.map(Math.abs).sort((a, b) => a - b)[Math.floor(r.length / 2)];
  for (let i = 0; i + 1 < r.length; i++) if (Math.abs(r[i]) > 8 * typical && Math.abs(r[i] + r[i + 1]) < 0.25 * Math.abs(r[i])) r[i] = r[i + 1] = 0;
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.sqrt((r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1)) * (YEAR / (candles[1][0] - candles[0][0])));
}

function normCdf(z: number) {
  if (z === Infinity) return 1;
  if (z === -Infinity) return 0;
  // Abramowitz & Stegun 7.1.26, absolute error below 1.5e-7.
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** P(Pa <= price <= Pb at time t) for driftless geometric Brownian motion. */
export function gbmInRangeProb(P0: number, Pa: number, Pb: number, sigma: number, years: number) {
  const s = sigma * Math.sqrt(years);
  if (!(s > 0)) return P0 >= Pa && P0 <= Pb ? 1 : 0;
  const d = (u: number) => (u === 0 ? -Infinity : u === Infinity ? Infinity : (Math.log(u / P0) + (s * s) / 2) / s);
  return normCdf(d(Pb)) - normCdf(d(Pa));
}

/**
 * Loss-versus-rebalancing as an annual rate on position value while in range:
 * L sigma^2 sqrt(P) / 4 divided by position value. Equals sigma^2 / 8 for full range.
 */
export function lvrRate(P: number, Pa: number, Pb: number, sigma: number) {
  if (P <= Pa || P >= Pb) return 0;
  return (sigma * sigma * Math.sqrt(P)) / 4 / positionValue(1, P, Pa, Pb);
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pct = (sorted: number[], f: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(f * sorted.length)))];

/**
 * Forward simulation by block bootstrap of the candle history: each simulated step reuses
 * a historical candle's return, high/low shape and fee income per unit of liquidity together,
 * in blocks, so volatility clustering and the volume-volatility link survive. The window's
 * average drift is removed, so the result has no view on direction.
 */
export function forecast({ candles, depositUsd, Pa, Pb, feeRate, lpShare = 1, poolL, steps, paths = 400, block = 24, seed = 1, P0 }: PositionInput & { steps: number; paths?: number; block?: number; seed?: number; P0?: number }) {
  const n = candles.length;
  if (n < block + 2) throw new Error("Not enough history to simulate.");
  const start = P0 ?? candles[n - 1][4];
  const q = candles[n - 1][6];
  const { L, x0, y0 } = positionFor(depositUsd / q, start, Pa, Pb);
  // Each historical hour keeps the pool liquidity it had, so what is resampled is fee income per unit of liquidity.
  const shares = candles.map((_, i) => L / (poolLAt(poolL, candles, i) + L));
  const rand = mulberry32(seed);
  // Direction-neutral: the window's average return is taken out, so paths carry its volatility, not its trend.
  const undrift = Math.exp(-Math.log(candles[n - 1][4] / candles[0][4]) / (n - 1));
  const marks = Math.min(steps, 48);
  const fan: number[][] = Array.from({ length: marks }, () => []);
  const out: Record<"netVsHodl" | "netPnl" | "fees" | "il" | "timeInRange" | "exit", number[]> = { netVsHodl: [], netPnl: [], fees: [], il: [], timeInRange: [], exit: [] };
  let endIn = 0;
  for (let p = 0; p < paths; p++) {
    let S = start, fees = 0, tin = 0, exit: number | null = null, j = 1;
    for (let s = 0; s < steps; s++) {
      if (s % block === 0) j = 1 + Math.floor(rand() * (n - block - 1));
      const k = j + (s % block), prev = candles[k - 1][4];
      const [, , h, l, c, vol] = candles[k];
      const hi = S * (h / prev), lo = S * (l / prev);
      S *= (c / prev) * undrift;
      const f = inRangeShare(lo, hi, Pa, Pb);
      fees += vol * feeRate * lpShare * f * shares[k];
      tin += f;
      if (exit === null && (S < Pa || S > Pb)) exit = s + 1;
      const m = Math.floor(((s + 1) * marks) / steps) - 1;
      if (m >= 0 && Math.floor((s * marks) / steps) - 1 !== m) fan[m].push(S);
    }
    const pos = positionValue(L, S, Pa, Pb) * q, hodl = (x0 * S + y0) * q;
    out.netVsHodl.push((pos + fees - hodl) / depositUsd);
    out.netPnl.push((pos + fees - depositUsd) / depositUsd);
    out.fees.push(fees / depositUsd);
    out.il.push((pos - hodl) / depositUsd);
    out.timeInRange.push(tin / steps);
    if (exit !== null) out.exit.push(exit);
    if (S >= Pa && S <= Pb) endIn++;
  }
  const bands = (a: number[]): Bands => { const s = [...a].sort((x, y) => x - y); return { p5: pct(s, 0.05), p25: pct(s, 0.25), p50: pct(s, 0.5), p75: pct(s, 0.75), p95: pct(s, 0.95) }; };
  const stepSec = candles[1][0] - candles[0][0];
  const sigma = realizedVol(candles) ?? 0;
  const years = (steps * stepSec) / YEAR;
  return {
    paths, steps, stepSec, P0: start, sigma,
    netVsHodl: bands(out.netVsHodl), netPnl: bands(out.netPnl), fees: bands(out.fees), il: bands(out.il),
    timeInRange: bands(out.timeInRange),
    pEndInRange: endIn / paths,
    pExit: out.exit.length / paths,
    medianExitStep: out.exit.length ? pct([...out.exit].sort((a, b) => a - b), 0.5) : null,
    pLoseVsHodl: out.netVsHodl.filter((v) => v < 0).length / paths,
    fan: fan.map((a, i) => ({ step: Math.round(((i + 1) * steps) / marks), ...bands(a) })),
    gbmEndInRange: gbmInRangeProb(start, Pa, Pb, sigma, years),
    lvrRate: lvrRate(start, Pa, Pb, sigma),
  };
}
