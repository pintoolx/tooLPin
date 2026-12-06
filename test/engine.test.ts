import test from "node:test";
import assert from "node:assert/strict";
import { backtest, baseShareAt, cleanVol, feesPerLoss, forecast, gbmInRangeProb, impliedLiquidity, inRangeShare, lvrRate, positionFor, positionValue, rangeAround, realizedVol, robustVol, scan, smoothed, tidy, type Candle, type Trade } from "../lib/engine.js";

const near = (a: number, b: number, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} != ${b}`);
const candle = (t: number, o: number, h: number, l: number, c: number, vol = 0, q = 1): Candle => [t, o, h, l, c, vol, q];

test("full range reproduces the constant-product impermanent loss", () => {
  const r = backtest({ candles: [candle(0, 100, 100, 100, 100), candle(3600, 100, 200, 100, 200)], depositUsd: 1000, Pa: 0, Pb: Infinity, feeRate: 0, poolL: 1 });
  near(r.positionUsd / r.hodlUsd - 1, (2 * Math.sqrt(2)) / 3 - 1);
  near(r.hodlUsd, 1500);
});

test("fees follow the liquidity share while in range", () => {
  const { L } = positionFor(1000, 100, 50, 200);
  const r = backtest({ candles: [candle(0, 100, 101, 99, 100, 1e6)], depositUsd: 1000, Pa: 50, Pb: 200, feeRate: 0.003, lpShare: 0.8, poolL: 9 * L });
  near(r.feesUsd, 1e6 * 0.003 * 0.8 * 0.1);
  near(r.timeInRange, 1);
});

test("out of range earns nothing and holds one token", () => {
  const r = backtest({ candles: [candle(0, 100, 100, 100, 100, 5), candle(3600, 300, 320, 300, 310, 1e9)], depositUsd: 1000, Pa: 90, Pb: 110, feeRate: 0.01, poolL: 1 });
  near(r.feesUsd, 5 * 0.01 * (r.L / (1 + r.L)));
  // Above the range the position is all quote: value stops changing with price.
  near(r.positionUsd, positionValue(r.L, 110, 90, 110));
  assert.ok(r.ilUsd < 0);
});

test("partial candles are weighted by log-price overlap", () => {
  near(inRangeShare(90, 110, 100, 200), Math.log(1.1) / Math.log(110 / 90));
  assert.equal(inRangeShare(100, 100, 90, 110), 1);
  assert.equal(inRangeShare(80, 85, 90, 110), 0);
});

test("pool liquidity may be given as dated samples", () => {
  const { L } = positionFor(1000, 100, 50, 200);
  const candles = [candle(0, 100, 101, 99, 100, 1e6), candle(3600, 100, 101, 99, 100, 1e6)];
  const r = backtest({ candles, depositUsd: 1000, Pa: 50, Pb: 200, feeRate: 0.003, poolL: [[0, 9 * L], [3600, 99 * L]] });
  near(r.feesUsd, 1e6 * 0.003 * (0.1 + 0.01));
});

test("implied liquidity recovers a synthetic pool's liquidity", () => {
  // Constant-liquidity pool: a quote inflow dy moves sqrt price by dy / L.
  const L = 5e6, fee = 0.003;
  let sp = Math.sqrt(100), seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const trades: Trade[] = [];
  for (let i = 0; i < 3000; i++) {
    const buy = rnd() < 0.5 + 0.2 * Math.sin(i / 200); // slow drift so windows move
    const size = 500 + 20000 * rnd();
    if (buy) {
      const dy = size * (1 - fee), next = sp + dy / L, dx = L * (1 / sp - 1 / next);
      trades.push({ side: 1, y: size, p: size / dx }); sp = next;
    } else {
      const dxIn = (size / 100) * (1 - fee), next = 1 / (1 / sp + dxIn / L), dy = L * (sp - next);
      trades.push({ side: -1, y: dy, p: dy / (size / 100) }); sp = next;
    }
  }
  const est = impliedLiquidity(trades, { feeRate: fee, per: 300 });
  assert.ok(est && est.windows >= 5);
  near(est.L, L, 0.02);
});

test("volatility, range probability and LVR match closed forms", () => {
  near(lvrRate(100, 0, Infinity, 0.8), 0.8 ** 2 / 8);
  assert.ok(lvrRate(100, 90, 110, 0.8) > 0.8 ** 2 / 8); // concentration raises the rate
  near(gbmInRangeProb(100, 0, Infinity, 0.8, 1), 1);
  assert.ok(gbmInRangeProb(100, 90, 110, 0.8, 30 / 365) < gbmInRangeProb(100, 90, 110, 0.8, 1 / 365));
  const candles = Array.from({ length: 200 }, (_, i) => candle(i * 3600, 0, 0, 0, 100 * Math.exp(0.01 * (i % 2))));
  near(realizedVol(candles)!, Math.sqrt((0.0001 * 199 / 198) * (31557600 / 3600)), 1e-3);
});

test("forecast is reproducible and reduces to fees when price never moves", () => {
  const flat = Array.from({ length: 100 }, (_, i) => candle(i * 3600, 100, 100, 100, 100, 1000));
  const args = { candles: flat, depositUsd: 1000, Pa: 90, Pb: 110, feeRate: 0.01, poolL: positionFor(1000, 100, 90, 110).L, steps: 48, paths: 50 };
  const f = forecast(args);
  near(f.netVsHodl.p50, (48 * 1000 * 0.01 * 0.5) / 1000);
  assert.equal(f.pEndInRange, 1);
  assert.equal(f.pExit, 0);
  const moving = Array.from({ length: 300 }, (_, i) => { const c = 100 * Math.exp(0.05 * Math.sin(i / 7)); return candle(i * 3600, c, c * 1.01, c * 0.99, c, 1000); });
  const a = forecast({ ...args, candles: moving, seed: 3 }), b = forecast({ ...args, candles: moving, seed: 3 });
  assert.deepEqual(a.netVsHodl, b.netVsHodl);
  assert.equal(a.fan.length, 48);
  assert.ok(a.fan.at(-1)!.p5 <= a.fan.at(-1)!.p95);
});

// A price that sits at 100, jumps out of a 10% range to 130 and stays there.
const jump = [100, 100, 100, 130, 130, 130, 130].map((p, i) => candle(i * 3600, p, p, p, p, 1e6));
const ranged = { candles: jump, depositUsd: 1000, Pa: 100 / 1.1, Pb: 110, feeRate: 0.003 };

test("a range can be placed for any asset split", () => {
  const W = Math.log(1.21);
  for (const r of [0, 0.25, 0.5, 0.75, 1]) {
    const [Pa, Pb] = rangeAround(130, W, r);
    near(baseShareAt(130, Pa, Pb), r);
    near(Math.log(Pb / Pa), W);
  }
  near(rangeAround(130, W, 0.5)[0], 130 / 1.1); // an even split centres the range in log price
});

test("rebalancing on exit moves the range, keeps the value and earns again", () => {
  const poolL = 9 * positionFor(1000, 100, ranged.Pa, ranged.Pb).L;
  const passive = backtest({ ...ranged, poolL });
  const moved = backtest({ ...ranged, poolL, strategy: { trigger: "exit" } });
  assert.equal(passive.rebalances, 0);
  assert.equal(moved.rebalances, 1);
  near(moved.ranges[1][1], 130 / 1.1); near(moved.ranges[1][2], 130 * 1.1);
  // The move neither creates nor destroys value: what is missing is the price impact of the swap.
  near(moved.series[3][1] + moved.costsUsd, passive.series[3][1]);
  assert.ok(moved.costsUsd > 0 && moved.costsUsd < 5);
  near(passive.feesUsd, 3 * 1e6 * 0.003 * 0.1); // three candles in range, then nothing
  assert.ok(moved.feesUsd > passive.feesUsd + 3 * 250);
  // Waiting two hours outside the range delays the move by two candles.
  assert.equal(backtest({ ...ranged, poolL, strategy: { trigger: "exit", waitHours: 2 } }).ranges[1][0], 5 * 3600);
});

test("a rebalance pays for what it swaps, and nothing when it keeps its tokens", () => {
  const deep = { ...ranged, poolL: 1e15 }; // deep enough that price impact vanishes
  const before = backtest(deep).series[3][1]; // out above the range: all in the quote token
  const swapped = backtest({ ...deep, strategy: { trigger: "exit", swapCost: 0.01 } });
  near(swapped.costsUsd, before * 0.5 * 0.01, 1e-6); // half the value is swapped back into the base token
  const kept = backtest({ ...deep, strategy: { trigger: "exit", baseShare: "keep", swapCost: 0.01 } });
  assert.equal(kept.costsUsd, 0);
  near(kept.ranges[1][2], 130); // all quote, so the new range sits just below the price
  const thin = backtest({ ...ranged, poolL: 100, strategy: { trigger: "exit" } });
  assert.ok(thin.costsUsd > 0); // against a shallow pool the swap itself moves the price
});

test("reinvested fees earn fees, and value is conserved", () => {
  const flat = Array.from({ length: 200 }, (_, i) => candle(i * 3600, 100, 100, 100, 100, 1e6));
  const args = { candles: flat, depositUsd: 1000, Pa: 100 / 1.1, Pb: 110, feeRate: 0.003, poolL: 99 * positionFor(1000, 100, 100 / 1.1, 110).L };
  const held = backtest(args), folded = backtest({ ...args, strategy: { compoundHours: 24, swapCost: 0.01 } });
  near(held.feesUsd, 200 * 1e6 * 0.003 * 0.01);
  assert.ok(folded.feesUsd > held.feesUsd * 1.5);
  assert.equal(folded.reinvestments, 8);
  near(folded.costsUsd, 0); // an even split needs no swap
  near(folded.netPnlUsd, folded.feesUsd, 1e-9 * folded.feesUsd + 1e-6);
  near(folded.ilUsd, 0, 1e-6);
});

test("the strategy scan ranks on one period and reports the other", () => {
  const wave = Array.from({ length: 300 }, (_, i) => { const c = 100 * Math.exp(0.08 * Math.sin(i / 9)); return candle(i * 3600, c, c * 1.005, c * 0.995, c, 1e5); });
  const rows = scan({ candles: wave, depositUsd: 1000, feeRate: 0.003, poolL: 1e6 }, [{ width: 0.02, strategy: {} }, { width: 0.02, strategy: { trigger: "exit" } }, { width: Infinity, strategy: {} }]);
  assert.equal(rows.length, 3);
  assert.ok(rows[0].seen.netVsHodl >= rows[1].seen.netVsHodl && rows[1].seen.netVsHodl >= rows[2].seen.netVsHodl);
  near(rows[0].seen.days + rows[0].unseen.days, 300 / 24, 1e-9);
  assert.ok(rows.find((r) => r.strategy.trigger === "exit")!.unseen.rebalances > 0);
});

test("fees per dollar of arbitrage loss: closed form, and liquidity samples are smoothed by their neighbours", () => {
  // One candle: price 100 -> 104, $50,000 traded, 0.2% to LPs, pool liquidity 1,000, quote worth $1.
  const candles: Candle[] = [[0, 100, 100, 100, 100, 0, 1], [3600, 100, 104, 100, 104, 50000, 1]];
  const fees = (50000 * 0.002) / 1000, loss = (Math.log(1.04) ** 2 * Math.sqrt(104)) / 4;
  near(feesPerLoss(candles, 1000, 0.002)!, fees / loss);
  near(feesPerLoss(candles, 2000, 0.002)!, fees / loss / 2); // twice the liquidity shares the same fees
  assert.equal(feesPerLoss([candles[0], [3600, 100, 100, 100, 100, 50000, 1]], 1000, 0.002), null); // no move, no loss
  assert.deepEqual(smoothed([[1, 10], [2, 90], [3, 12], [4, 11]]), [[1, 90], [2, 12], [3, 12], [4, 12]]);
});

test("robust volatility ignores a bad print that doubles the classic figure", () => {
  // Hourly closes stepping 1% up and down, with one wild candle.
  const closes = Array.from({ length: 200 }, (_, i) => (i % 2 ? 101 : 100));
  const plain = closes.map((c, i): Candle => [i * 3600, c, c, c, c, 0, 1]);
  const spiked = plain.map((k, i): Candle => (i === 100 ? [k[0], 150, 150, 150, 150, 0, 1] : k));
  near(robustVol(spiked)!, robustVol(plain)!);
  assert.ok(realizedVol(spiked)! > 2 * realizedVol(plain)!);
  near(robustVol(plain)!, 1.4826 * Math.log(1.01) * Math.sqrt(31557600 / 3600));
});

test("clean volatility drops a print that is taken straight back, and keeps a move that stays", () => {
  const closes = Array.from({ length: 400 }, (_, i) => 100 * Math.exp(0.004 * Math.sin(i * 1.7)));
  const candles = (c: number[]): Candle[] => c.map((v, i) => [i * 3600, v, v, v, v, 1000, 1]);
  const base = cleanVol(candles(closes))!;
  const print = [...closes]; print[200] = 60;
  assert.ok(Math.abs(cleanVol(candles(print))! / base - 1) < 0.02);
  assert.ok(realizedVol(candles(print))! > 3 * base); // the plain figure is ruined by the same print
  const shift = closes.map((v, i) => (i >= 200 ? v * 0.6 : v));
  assert.ok(cleanVol(candles(shift))! > 2 * base); // a fall that is not reversed is real risk
});

test("candles lose the prints a dust trade leaves and keep a move that stays", () => {
  const n = 70, tok: number[][] = [], usd: number[][] = [];
  for (let i = 0; i < n; i++) { // a dollar pair that sits at 1.000, quote token worth $1
    const c = 1 + 0.00005 * Math.sin(i), o = 1 + 0.00005 * Math.sin(i - 1);
    tok.push([i * 3600, o, Math.max(o, c) * 1.00002, Math.min(o, c) * 0.99998, c, 0]);
    usd.push([i * 3600, o, Math.max(o, c) * 1.0002, Math.min(o, c) * 0.9998, c, 5000]);
  }
  // 10: thirty cents traded and printed 1.037; two empty candles carried it on
  for (const i of [10, 11, 12]) { tok[i][2] = tok[i][4] = 1.037; if (i > 10) tok[i][1] = tok[i][3] = 1.037; usd[i][5] = i === 10 ? 0.3 : 0; }
  tok[20][4] = tok[20][3] = 0.983; // the last trade of a candle was dust
  tok[24][4] = tok[24][3] = 0.9936; tok[25][4] = tok[25][2] = 1.0101; // twice in a row, either way
  tok[30][2] = 1.0476; // a dust trade inside a candle set its high
  usd[45][4] = usd[45][2] = 1.0675; // the dollar series misprints
  tok[55][4] = tok[55][3] = usd[55][4] = usd[55][3] = 0.995; usd[55][5] = 2e6; // a dip and return on 400 times the volume is a move
  for (let i = 60; i < n; i++) for (const k of [1, 2, 3, 4]) if (i > 60 || k !== 1) { tok[i][k] *= 0.97; usd[i][k] *= 0.97; } // a fall that stays
  const out = tidy(tok, usd);
  for (const i of [10, 11, 12, 20, 24, 25, 30]) assert.ok(out[i][2] < 1.002 && out[i][3] > 0.998 && Math.abs(out[i][4] - 1) < 0.001, `candle ${i}: ${out[i]}`);
  assert.deepEqual(out[5].slice(2, 5), tok[5].slice(2, 5)); // a quiet candle is left as it was
  assert.equal(out[55][4], 0.995);
  assert.ok(out[60][3] < 0.971 && Math.abs(out[65][4] / 0.97 - 1) < 0.001);
  assert.ok(out.every((c) => Math.abs(c[6] - 1) < 0.001 && c[2] >= Math.max(c[1], c[4]) && c[3] <= Math.min(c[1], c[4])));
  assert.equal(out[21][1], out[20][4]); // each open is the close before it
});
