// Pool rating: a safety gate and four graded questions an LP asks before depositing.
// Every scale is fixed in advance, never relative to the other pools on a page, so a grade means the same
// thing tomorrow. The overall grade is the average of the four, held to two letters above the weakest:
// strengths can make up for a soft spot, not for a serious one, because a strong fee yield does not pay
// back a price that leaves every range.

import type { Candle } from "./engine.js";
import { positionFor, positionValue } from "./engine.js";

export type Grade = "S" | "A" | "B" | "C" | "D" | "F";
export const GRADES: readonly Grade[] = ["S", "A", "B", "C", "D", "F"];

/**
 * One fixed scale per measure: the cut-offs for S, A, B, C and D. Anything past the last one is F.
 * Anchors: fees per $1 lost reaches A at break-even ($1.00); the busiest tenth of days is S at twice an even
 * share (20%); volatility is S where a +/-10% range is two typical weekly moves wide (35% a year); the fee
 * kept reaches B where the fee just covers what the next five minutes take back.
 * The cut-offs are judgements, set in December 2026 with the measured spread in view so that S is within reach
 * on every measure; they stay fixed after that.
 */
export const SCALES = {
  feesPerLoss: { name: "Fees earned per $1 lost to arbitrage, 90 days", cuts: [1.25, 1, 0.8, 0.65, 0.45], higher: true, unit: "usd" },
  feeYield: { name: "Fee yield over 30 days, yearly rate", cuts: [0.1, 0.05, 0.025, 0.01, 0.005], higher: true, unit: "pct" },
  busiestTenth: { name: "Share of 90-day volume traded on the busiest tenth of days", cuts: [0.2, 0.25, 0.3, 0.4, 0.55], higher: false, unit: "pct" },
  volatility: { name: "Price volatility over 90 days, yearly rate", cuts: [0.35, 0.6, 0.8, 1.1, 1.6], higher: false, unit: "pct" },
  offPeg: { name: "Furthest the price sat from its 3-day norm for 3 hours", cuts: [0.001, 0.0025, 0.005, 0.01, 0.02], higher: false, unit: "pct2" },
  feeKept: { name: "Share of the LP fee left 5 minutes after the trade", cuts: [0.4, 0.2, 0, -0.25, -0.5], higher: true, unit: "pct" },
} as const;
export type ScaleId = keyof typeof SCALES;

export function grade(value: number, scale: ScaleId): Grade {
  const { cuts, higher } = SCALES[scale];
  const i = cuts.findIndex((c) => (higher ? value >= c : value <= c));
  return GRADES[i < 0 ? 5 : i];
}

export type DimensionId = "profit" | "income" | "price" | "flow";
export const DIMENSIONS: Record<DimensionId, { name: string; asks: string }> = {
  profit: { name: "Profitability", asks: "Did fees pay for the risk?" },
  income: { name: "Income stability", asks: "Do fees arrive steadily, or in a few bursts?" },
  price: { name: "Price risk", asks: "How hard does the price work against a position?" },
  flow: { name: "Flow quality", asks: "Who trades here: people who need the swap, or people who know more?" },
};
export interface Dimension { id: DimensionId; grade: Grade | null; scale: ScaleId; value: number | null; facts: [label: string, value: string][]; why?: string }
export interface Check { level: "ok" | "note" | "caution" | "fail"; text: string }
export interface Rating {
  /** See `overall`. F when the gate fails. Null when the pool is not rated; `why` then says so. */
  overall: Grade | null;
  /** The weakest graded dimension: the one that holds the overall grade down. */
  weakest: DimensionId | null;
  /** Rated on 14 to 30 days of history. */
  provisional: boolean;
  days: number;
  gate: "pass" | "caution" | "fail";
  checks: Check[];
  dims: Dimension[];
  why?: string;
}

const DAY = 86400;
const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

/** Volume by UTC day, whole days only. With a fixed fee tier, a day's fees follow its volume. */
export function dailyVolume(candles: Candle[]): number[] {
  const byDay = new Map<number, number>();
  for (const c of candles) { const d = Math.floor(c[0] / DAY); byDay.set(d, (byDay.get(d) ?? 0) + c[5]); }
  return [...byDay.entries()].sort((a, b) => a[0] - b[0]).slice(1, -1).map(([, v]) => v); // the first and last day are partial
}

/** Share of the total that came on the busiest tenth of days: 0.1 when every day is alike, 1 when one burst paid everything. */
export function busiestTenth(daily: number[]): number | null {
  const total = daily.reduce((a, b) => a + b, 0);
  if (daily.length < 10 || !(total > 0)) return null;
  return [...daily].sort((a, b) => b - a).slice(0, Math.round(daily.length / 10)).reduce((a, b) => a + b, 0) / total;
}

/**
 * A position `width` either side of the price, opened once a day and held for `hours`: how often the price left the
 * range, and what the position was worth against holding its entry tokens when the period ended.
 * Two closes in a row must sit outside before it counts as left, so a single bad print does not.
 */
export function heldRange(candles: Candle[], width = 0.1, hours = 168) {
  const perHour = 3600 / (candles[1][0] - candles[0][0]), span = Math.round(hours * perHour), stride = Math.round(24 * perHour);
  const il: number[] = [];
  let left = 0;
  for (let s = 0; s + span < candles.length; s += stride) {
    const P0 = candles[s][4], Pa = P0 / (1 + width), Pb = P0 * (1 + width), out = (i: number) => candles[i][4] < Pa || candles[i][4] > Pb;
    let exited = false;
    for (let i = s + 1; i < s + span && !exited; i++) exited = out(i) && out(i + 1);
    if (exited) left++;
    const P1 = median([candles[s + span - 2][4], candles[s + span - 1][4], candles[s + span][4]]), p = positionFor(1, P0, Pa, Pb);
    il.push(positionValue(p.L, P1, Pa, Pb) / (p.x0 * P1 + p.y0) - 1);
  }
  return il.length ? { windows: il.length, left: left / il.length, medianIl: median(il), worstIl: Math.min(...il) } : null;
}

/**
 * For a pegged pair: how far each hourly close sits from the median of the 72 before it, counting only what
 * lasted three closes in a row. A staked token drifting up against its base stays near that moving norm.
 * Hours with almost no volume are skipped: their close is one small trade, often at a stale price.
 */
export function offPeg(candles: Candle[]) {
  const c = candles.map((x) => x[4]), quiet = 0.1 * median(candles.map((x) => x[5])), d: number[] = [];
  for (let t = 72; t < c.length; t++) d.push(candles[t][5] > quiet ? Math.abs(Math.log(c[t] / median(c.slice(t - 72, t)))) : 0);
  if (d.length < 24) return null;
  const held = d.slice(0, -2).map((v, i) => Math.min(v, d[i + 1], d[i + 2]));
  return { worst: Math.max(...held), share: held.filter((v) => v > 0.005).length / held.length };
}

export interface MarkedTrade { t: number; side: number; p: number; usd: number }
/**
 * Volume-weighted markout: what liquidity made on each trade when its inventory is valued at the price `later`.
 * A trader who buys the base token at p took it from the pool; if the price is lower afterwards the pool sold well.
 * The trade price already contains the whole swap fee, so this is fees and adverse selection together, as a
 * fraction of volume. One trade is capped at 20% either way so a bad reference price cannot swamp the rest.
 */
export function markout(trades: MarkedTrade[], later: (t: number) => number | null) {
  let sum = 0, usd = 0, n = 0;
  for (const t of trades) {
    const ref = later(t.t);
    if (!ref || !(t.usd > 0)) continue;
    sum += Math.max(-0.2, Math.min(0.2, t.side * (t.p / ref - 1))) * t.usd;
    usd += t.usd; n++;
  }
  return n ? { rate: sum / usd, trades: n, usd } : null;
}

/**
 * Profitability of a pair whose price moves is read off the weaker of two measures: fees per $1 lost to
 * arbitrage, and the 30-day fee yield. A fine ratio on almost no fees does not pay for the capital.
 */
export function profitMeasure(ratio: number | null, yield30: number | null): { scale: "feesPerLoss" | "feeYield"; value: number | null } {
  if (ratio == null) return { scale: "feesPerLoss", value: null };
  const weaker = yield30 != null && points(grade(yield30, "feeYield")) < points(grade(ratio, "feesPerLoss"));
  return weaker ? { scale: "feeYield", value: yield30 } : { scale: "feesPerLoss", value: ratio };
}
/** Below this 30-day fee yield a pool is idle: it fails the checks and is F whatever its other grades. */
export const IDLE_YIELD = 0.005;

/** Reads the grades again from the stored figures, so a rating worked out before a scale changed follows the scale. */
export function regrade(r: Rating): Rating {
  const dims = r.dims.map((d) => (d.grade && d.value != null ? { ...d, grade: grade(d.value, d.scale) } : d));
  return { ...r, why: undefined, dims, ...overall(dims, r.gate, r.days) };
}

/** A grade's points, S 5 down to F 0, and the average of them that earns each overall grade (17, 14, 11, 8 and 5 of 20). */
export const points = (g: Grade) => 5 - GRADES.indexOf(g);
export const OVERALL_CUTS = [4.25, 3.5, 2.75, 2, 1.25];

/**
 * Overall grade: the average of the graded dimensions' points read off OVERALL_CUTS, but never more than
 * two letters above the weakest, and S only when every graded dimension is A or better. At least three of
 * the four must be graded.
 */
export function overall(dims: Dimension[], gate: Rating["gate"], days: number): Pick<Rating, "overall" | "weakest" | "provisional" | "why"> {
  if (days < 14) return { overall: null, weakest: null, provisional: false, why: "Not rated: under 14 days of history." };
  const graded = dims.filter((d) => d.grade);
  if (graded.length < 3) return { overall: null, weakest: null, provisional: false, why: "Not rated: fewer than three of the four dimensions could be measured." };
  const worst = graded.reduce((a, b) => (points(b.grade!) < points(a.grade!) ? b : a));
  const average = graded.reduce((t, d) => t + points(d.grade!), 0) / graded.length, read = OVERALL_CUTS.findIndex((c) => average >= c);
  // S is kept for pools with no soft spot: every graded dimension at A or better.
  const lifted = GRADES[Math.max(read < 0 ? 5 : read, GRADES.indexOf(worst.grade!) - 2, points(worst.grade!) < 4 ? 1 : 0)];
  return { overall: gate === "fail" ? "F" : lifted, weakest: gate === "fail" ? null : worst.id, provisional: days < 30, ...(gate === "fail" ? { why: "F: the pool fails one of the checks." } : {}) };
}
