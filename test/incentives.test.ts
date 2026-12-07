import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b58, pda } from "../lib/chain.js";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "incentives-"));
delete process.env.INCENTIVE_KEY;
const { onCurve, rate } = await import("../lib/incentives.js");

test("wallets earn, program addresses do not: a key on the curve is one someone can sign for", () => {
  for (let i = 0; i < 20; i++) assert.ok(onCurve(b58(generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(12))));
  for (let i = 0; i < 20; i++) assert.ok(!onCurve(pda(["vault", String(i)], "FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr")));
});

test("the rate never streams more than the deposit; what rounding keeps back is tiny and stays the sponsor's", () => {
  for (const [amount, seconds] of [[700_000_000n, 604800], [1n, 86400], [10n ** 18n, 90 * 86400], [123_456_789_012n, 3 * 86400 + 7]] as const) {
    const { rps, dec } = rate(amount, seconds), streamed = (rps * BigInt(seconds)) / 10n ** BigInt(dec);
    assert.ok(streamed <= amount && amount - streamed <= BigInt(seconds) / 10n ** BigInt(dec) + 1n, `${amount} over ${seconds}s streams ${streamed}`);
    assert.ok(Number(amount - streamed) / Number(amount) < 1e-5 || amount < 10n ** 6n); // under 0.001% of any real deposit
    assert.ok(amount * 10n ** BigInt(dec) < 2n ** 62n || dec === 0); // a whole run fits the farm's u64 sums
  }
});
