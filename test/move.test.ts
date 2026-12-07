import test from "node:test";
import assert from "node:assert/strict";
import { b58 } from "../lib/chain.js";
import { compile, mix, planMove, planOpen } from "../lib/move.js";

const LN = Math.log(1.0001), sq = (t: number) => 1.0001 ** (t / 2);
// Orca SOL/USDC as it stood on 2026-12-06: raw price 0.0628 USDC units per lamport, tick spacing 4, 0.04% fee.
const tick = -27680, pool = { sqrt: BigInt(Math.floor(sq(tick + 0.5) * 2 ** 40)) << 24n, liquidity: 200_000_000_000_000n, tick, spacing: 4, fee: 0.0004 };

test("a move takes all of the old range, swaps to the new range's mix and asks for no more than it took out", () => {
  // Out of range above the price: the position is all token A.
  const pos = { liquidity: 7_657_674_990_654n, lower: -23028, upper: -22352 }, plan = planMove(pool, pos, (pos.upper - pos.lower) * LN);
  assert.equal(plan.upper - plan.lower, pos.upper - pos.lower);
  assert.ok(plan.lower % 4 === 0 && plan.lower <= tick && tick < plan.upper);
  assert.ok(plan.swap?.aToB && plan.out[1] === 0n);

  // Replay it with the pool's own arithmetic at the price it was planned on.
  const s = Number(pool.sqrt) / 2 ** 64, depth = Number(pool.liquidity), L0 = Number(pos.liquidity);
  const a = L0 * (1 / sq(pos.lower) - 1 / sq(pos.upper)), sold = Number(plan.swap!.amount);
  assert.ok(Number(plan.out[0]) <= a && Number(plan.out[0]) > 0.999 * a && sold < a);
  const after = 1 / (1 / s + (sold * (1 - pool.fee)) / depth), got = depth * (s - after);
  assert.ok(got >= Number(plan.swap!.minOut) && got < 1.004 * Number(plan.swap!.minOut));
  assert.ok(Number(plan.sqrtMin) / 2 ** 64 < after && after < Number(plan.sqrtMax) / 2 ** 64);
  const perA = 1 / after - 1 / sq(plan.upper), perB = after - sq(plan.lower), [maxA, maxB] = plan.max.map(Number);
  assert.ok(maxA <= a - sold && maxB <= got); // never more than the position paid out
  const L = Math.min(maxA / perA, maxB / perB), price = after * after, value = (a - sold) * price + got;
  const loose = ((a - sold - L * perA) * price + (got - L * perB)) / value;
  assert.ok(loose >= 0 && loose < 0.01, `loose ${loose}`); // under 1% stays in the wallet
  // The range is set around the price before the swap, which is where arbitrage brings the pool back to: half the value in each token there.
  assert.ok(Math.abs(((1 / s - 1 / sq(plan.upper)) * s * s) / (s - sq(plan.lower)) - 1) < 0.02);
  assert.ok(Number(plan.seed) > 0 && Number(plan.seed) < 0.002 * L);
});

test("a move to the range the position is already in is refused", () => {
  const first = planMove(pool, { liquidity: 10n ** 12n, lower: -23028, upper: -22352 }, 676 * LN);
  assert.throws(() => planMove(pool, { liquidity: 10n ** 12n, lower: first.lower, upper: first.upper }, 676 * LN), /already in that range/);
});

test("a transaction lists signer, writable and read-only accounts in the order its header counts", () => {
  const k = (n: number) => b58(Buffer.alloc(32, n)), [payer, a, b, program, hash] = [1, 2, 3, 4, 9].map(k);
  const tx = compile(payer, hash, [{ program, keys: [[b, false, false], [a, false, true], [payer, true, false]], data: Buffer.from([7, 8]) }, { program, keys: [[b, false, true]], data: Buffer.alloc(0) }]);
  assert.deepEqual([...tx.subarray(0, 65)], [1, ...Array(64).fill(0)]); // one empty signature slot
  const m = tx.subarray(65), keys = [0, 1, 2, 3].map((i) => b58(m.subarray(4 + 32 * i, 36 + 32 * i)));
  assert.deepEqual([...m.subarray(0, 4)], [1, 0, 1, 4]); // one signer, no read-only signer, one read-only account, four accounts
  assert.deepEqual(keys, [payer, b, a, program]); // b became writable in the second instruction
  assert.equal(b58(m.subarray(132, 164)), hash);
  assert.deepEqual([...m.subarray(164)], [2, 3, 3, 1, 2, 0, 2, 7, 8, 3, 1, 1, 0]);
});

test("a new position from one token swaps into the range's mix and asks for no more than was paid", () => {
  // 100 USDC, all token B, into a range 5% each side.
  const paid = 100e6, plan = planOpen(pool, 0, paid, 2 * Math.log(1.05));
  assert.ok(plan.lower % 4 === 0 && plan.lower <= tick && tick < plan.upper && plan.swap && !plan.swap.aToB);
  assert.ok(Math.abs((plan.upper - plan.lower) * LN - 2 * Math.log(1.05)) < 4 * LN);
  // Replay the swap with the pool's own arithmetic: B in, less the fee, moves the price up.
  const s = Number(pool.sqrt) / 2 ** 64, depth = Number(pool.liquidity), sold = Number(plan.swap.amount);
  const after = s + (sold * (1 - pool.fee)) / depth, got = depth * (1 / s - 1 / after), [maxA, maxB] = plan.max.map(Number);
  assert.ok(got >= Number(plan.swap.minOut) && maxA <= got && maxB <= paid - sold);
  const perA = 1 / after - 1 / sq(plan.upper), perB = after - sq(plan.lower), L = Math.min(maxA / perA, maxB / perB);
  const loose = ((got - L * perA) * after * after + (paid - sold - L * perB)) / paid;
  assert.ok(loose >= 0 && loose < 0.01, `loose ${loose}`);
  // Paying in the other token swaps the other way.
  assert.ok(planOpen(pool, 1e9, 0, 2 * Math.log(1.05)).swap?.aToB);
});

test("a transaction that a second key signs has a slot for it, after the payer's", () => {
  const k = (n: number) => b58(Buffer.alloc(32, n)), [payer, mint, program, hash] = [1, 2, 4, 9].map(k);
  const tx = compile(payer, hash, [{ program, keys: [[mint, true, true], [payer, true, true]], data: Buffer.alloc(0) }]);
  assert.deepEqual([...tx.subarray(0, 129)], [2, ...Array(128).fill(0)]);
  const m = tx.subarray(129);
  assert.deepEqual([...m.subarray(0, 4)], [2, 0, 1, 3]);
  assert.deepEqual([0, 1].map((i) => b58(m.subarray(4 + 32 * i, 36 + 32 * i))), [payer, mint]);
});

test("over every price, the swap leaves what is held in the pool's own ratio, whichever token is paid", () => {
  // A constant-product pool is one range over every price: 150 raw B per raw A, depth sqrt(reserve A * reserve B).
  for (const [a, b] of [[0, 1_000_000], [10_000, 0]]) {
    const { after, swap, have } = mix(Math.sqrt(150), 1e9, 0.003, a, b, 0, Infinity);
    assert.ok(swap && swap.aToB === a > 0, "the paid token is the one sold");
    assert.ok(Math.abs(have[1] / have[0] / (after * after) - 1) < 0.005, `held ${have} at ${after * after}`);
  }
});
