import test from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../lib/engine.js";
import { busiestTenth, grade, heldRange, markout, offPeg, overall, profitMeasure, regrade, type Dimension } from "../lib/rating.js";

const hourly = (closes: number[], volume = 1000): Candle[] => closes.map((c, i) => [i * 3600, c, c, c, c, volume, 1]);
const near = (a: number, b: number, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

test("a grade is read off a fixed scale, in the scale's own direction", () => {
  assert.deepEqual([2.4, 1.25, 1.24, 0.8, 0.79, 0.45, 0.44].map((v) => grade(v, "feesPerLoss")), ["S", "S", "A", "B", "C", "D", "F"]);
  assert.equal(grade(1, "feesPerLoss"), "A"); // fees equal to the loss is where A starts
  assert.deepEqual([0.05, 0.35, 0.36, 0.8, 0.81, 1.6, 1.7].map((v) => grade(v, "volatility")), ["S", "S", "A", "B", "C", "D", "F"]);
  assert.equal(grade(0, "feeKept"), "B"); // a fee that just covers the next five minutes is where B starts
});

test("busiest tenth: 10% when days are alike, most of it when one day paid", () => {
  near(busiestTenth(Array(30).fill(5))!, 0.1);
  near(busiestTenth([...Array(19).fill(1), 81])!, 0.82); // the two busiest of twenty days: 81 + 1 of 100
  assert.equal(busiestTenth([1, 2, 3]), null);
});

test("held range: a flat price never leaves; a 30% jump leaves and costs the position", () => {
  const flat = heldRange(hourly(Array(24 * 20).fill(100)))!;
  assert.equal(flat.left, 0);
  near(flat.worstIl, 0);
  const jump = heldRange(hourly([...Array(24 * 8).fill(100), ...Array(24 * 8).fill(130)]))!;
  assert.ok(jump.left > 0.4 && jump.left < 1);
  // Out of the top of a +/-10% range the position is all quote; holding kept half its value in a token that rose 30%.
  assert.ok(jump.worstIl < -0.05 && jump.worstIl > -0.15);
  // One bad print is not an exit.
  const print = Array(24 * 20).fill(100); print[200] = 60;
  assert.equal(heldRange(hourly(print))!.left, 0);
});

test("off peg: single bad prints and empty hours are ignored, a deviation that lasts is not", () => {
  const closes = Array(400).fill(1);
  closes[150] = 0.9; // one print
  assert.equal(offPeg(hourly(closes))!.worst, 0);
  for (let t = 300; t < 306; t++) closes[t] = 0.99;
  near(offPeg(hourly(closes))!.worst, Math.abs(Math.log(0.99)));
  const thin = hourly(closes); for (let t = 300; t < 306; t++) thin[t][5] = 1; // the same six hours with almost no volume
  assert.equal(offPeg(thin)!.worst, 0);
});

test("markout: liquidity gains when the price comes back after a trade and loses when it runs on", () => {
  const buy = { t: 0, side: 1, p: 101, usd: 1000 }, sell = { t: 0, side: -1, p: 99, usd: 1000 };
  near(markout([buy], () => 100)!.rate, 0.01);    // sold at 101, worth 100 later
  near(markout([sell], () => 100)!.rate, 1 / 100); // bought at 99, worth 100 later
  assert.ok(markout([buy], () => 104)!.rate < 0);  // sold at 101, worth 104 later
  assert.equal(markout([buy], () => null), null);
});

test("profitability: the weaker of the ratio and the yield", () => {
  assert.deepEqual(profitMeasure(3, 0.01), { scale: "feeYield", value: 0.01 }); // S on the ratio, C on a 1% yield
  assert.deepEqual(profitMeasure(0.7, 0.5), { scale: "feesPerLoss", value: 0.7 });
  assert.deepEqual(profitMeasure(1.3, 0.2), { scale: "feesPerLoss", value: 1.3 }); // both S: the ratio stays
  assert.deepEqual(profitMeasure(null, 0.2), { scale: "feesPerLoss", value: null });
});

test("overall: average of the grades' points, at most two letters above the weakest; F when the gate fails; none under 14 days", () => {
  const dim = (id: Dimension["id"], g: Dimension["grade"]): Dimension => ({ id, grade: g, scale: "feesPerLoss", value: 1, facts: [] });
  const of = (...g: Dimension["grade"][]) => overall(g.map((x, i) => dim((["profit", "income", "price", "flow"] as const)[i], x)), "pass", 90).overall;
  const dims = [dim("profit", "A"), dim("income", "S"), dim("price", "D"), dim("flow", null)];
  assert.deepEqual(overall(dims, "pass", 90), { overall: "B", weakest: "price", provisional: false }); // 10 of 15 points
  assert.equal(of("A", "A", "S", "A"), "S"); // 17 of 20
  assert.equal(of("S", "A", "B", "S"), "A"); // 17 of 20, but S needs every grade at A or better
  assert.equal(of("A", "B", "S", "A"), "A"); // 16 of 20
  assert.equal(of("B", "B", "C", "C"), "C"); // 10 of 20
  assert.equal(of("B", "C", "B", "A"), "B"); // 12 of 20: strengths make up for a soft spot
  assert.equal(of("S", "S", "S", "C"), "A"); // 17 of 20 reads S, but C holds it to A
  assert.equal(of("S", "S", "S", "F"), "C"); // a serious weakness is not made up for
  assert.equal(of("D", "D", "F", "F"), "F"); // 2 of 20
  // A stored rating follows the scale it is read against: $1.30 per $1 lost is S today whatever was stored.
  const stored = { overall: "C" as const, weakest: "profit" as const, provisional: false, days: 90, gate: "pass" as const, checks: [], dims: [{ ...dim("profit", "C"), value: 1.3 }, { ...dim("income", "S"), value: 2 }, { ...dim("price", "S"), value: 2 }, dim("flow", null)] };
  assert.deepEqual([regrade(stored).overall, regrade(stored).dims[0].grade, regrade(stored).dims[3].grade], ["S", "S", null]);
  assert.equal(overall(dims, "caution", 20).provisional, true);
  assert.equal(overall(dims, "fail", 90).overall, "F");
  assert.equal(overall(dims, "pass", 10).overall, null);
  assert.equal(overall([dims[0], dims[1], dim("price", null), dims[3]], "pass", 90).overall, null);
});
