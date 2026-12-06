import test from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../lib/engine.js";
import { busiestTenth, grade, heldRange, markout, offPeg, overall, type Dimension } from "../lib/rating.js";

const hourly = (closes: number[], volume = 1000): Candle[] => closes.map((c, i) => [i * 3600, c, c, c, c, volume, 1]);
const near = (a: number, b: number, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

test("a grade is read off a fixed scale, in the scale's own direction", () => {
  assert.deepEqual([2.4, 2, 1.99, 1, 0.99, 0.4, 0.39].map((v) => grade(v, "feesPerLoss")), ["S", "S", "A", "B", "C", "D", "F"]);
  assert.deepEqual([0.05, 0.1, 0.11, 0.6, 0.61, 1.3, 1.4].map((v) => grade(v, "volatility")), ["S", "S", "A", "B", "C", "D", "F"]);
  assert.equal(grade(0, "feeKept"), "B"); // break-even is where B starts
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

test("overall: second-weakest, at most one letter above the weakest; F when the gate fails; none under 14 days", () => {
  const dim = (id: Dimension["id"], g: Dimension["grade"]): Dimension => ({ id, grade: g, scale: "feesPerLoss", value: 1, facts: [] });
  const dims = [dim("profit", "A"), dim("income", "S"), dim("price", "D"), dim("flow", null)];
  assert.deepEqual(overall(dims, "pass", 90), { overall: "C", weakest: "price", provisional: false }); // A is second-weakest, but D holds it to C
  assert.equal(overall([dim("profit", "B"), dim("income", "B"), dim("price", "C"), dim("flow", "C")], "pass", 90).overall, "C");
  assert.equal(overall([dim("profit", "B"), dim("income", "C"), dim("price", "B"), dim("flow", "A")], "pass", 90).overall, "B"); // one soft spot is forgiven
  assert.equal(overall([dim("profit", "F"), dim("income", "B"), dim("price", "B"), dim("flow", "B")], "pass", 90).overall, "D"); // a serious one is not
  assert.equal(overall(dims, "caution", 20).provisional, true);
  assert.equal(overall(dims, "fail", 90).overall, "F");
  assert.equal(overall(dims, "pass", 10).overall, null);
  assert.equal(overall([dims[0], dims[1], dim("price", null), dims[3]], "pass", 90).overall, null);
});
