import test from "node:test";
import assert from "node:assert/strict";
import { value } from "../lib/data.js";
import type { Pool } from "../lib/types.js";
import type { ChainPosition } from "../lib/wallet.js";

const near = (a: number, b: number, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} is not within ${tol} of ${b}`);
// SOL (9 decimals) / USDC (6 decimals) at 100 USDC per SOL, $1M a day at a 0.04% fee with 87% to LPs.
const pool = {
  address: "P", name: "SOL / USDC", base: { mint: "SOL", symbol: "SOL", decimals: 9 }, quote: { mint: "USDC", symbol: "USDC", decimals: 6 },
  baseUsd: 100, quoteUsd: 1, volumeUsd: { h24: 1e6 }, chain: { kind: "clmm", feeRate: 0.0004, lpShare: 0.87 },
} as unknown as Pool;
const raw = 100 * 1e6 / 1e9; // raw price: USDC units per SOL unit

test("a ticks position is valued in the pool's own terms, whichever way the mints are ordered", () => {
  // Liquidity 1e9 raw = 1e9 / 10^7.5 whole-token liquidity; range 80 to 125.
  const f: ChainPosition = { id: "x", venue: "Orca Whirlpool", pool: "P", mintA: "SOL", mintB: "USDC", lower: 80e-3, upper: 125e-3, price: raw, liquidity: 1e9, poolLiquidity: 1e10 };
  const v = value(f, pool, 0.8)!;
  const L = 1e9 / 10 ** 7.5, sp = 10, sa = Math.sqrt(80), sb = Math.sqrt(125);
  near(v.price, 100); near(v.lower!, 80); near(v.upper!, 125);
  near(v.base, L * (1 / sp - 1 / sb)); near(v.quote, L * (sp - sa));
  near(v.valueUsd, v.base * 100 + v.quote);
  near(v.share!, 0.1);
  near(v.feesPerDayUsd!, 0.1 * 1e6 * 0.0004 * 0.87);
  assert.ok(v.inRange && v.stay7d! > 0 && v.stay7d! < 1);
  // The same position in a pool whose mints are stored the other way round: B per A is SOL per USDC.
  const r = value({ ...f, mintA: "USDC", mintB: "SOL", lower: 1 / 125e-3, upper: 1 / 80e-3, price: 1 / raw }, pool, 0.8)!;
  near(r.lower!, 80); near(r.upper!, 125); near(r.base, v.base); near(r.quote, v.quote);
});

test("out of range earns nothing and holds one token", () => {
  const v = value({ id: "x", venue: "Orca Whirlpool", pool: "P", mintA: "SOL", mintB: "USDC", lower: 110e-3, upper: 125e-3, price: raw, liquidity: 1e9, poolLiquidity: 1e10 }, pool, 0.8)!;
  assert.equal(v.inRange, false);
  assert.equal(v.feesPerDayUsd, 0);
  assert.equal(v.lvrPerDayUsd, 0);
  assert.equal(v.quote, 0);
});

test("exact amounts, as DLMM bins give them, are taken as they are", () => {
  const v = value({ id: "x", venue: "Meteora DLMM", pool: "P", mintA: "SOL", mintB: "USDC", lower: 90e-3, upper: 110e-3, price: raw, amounts: [2_000_000_000n, 300_000_000n], share: 0.5 }, pool, null)!;
  near(v.base, 2); near(v.quote, 300); near(v.valueUsd, 500);
  near(v.feesPerDayUsd!, 0.5 * 1e6 * 0.0004 * 0.87);
  assert.equal(v.stay7d, null);
});
