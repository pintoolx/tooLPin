import test from "node:test";
import assert from "node:assert/strict";
import { backtest, forecast, gbmInRangeProb, impliedLiquidity, inRangeShare, lvrRate, positionFor, positionValue, realizedVol, type Candle, type Trade } from "../lib/engine.js";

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
