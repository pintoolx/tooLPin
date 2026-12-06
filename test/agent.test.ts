import test from "node:test";
import assert from "node:assert/strict";
import { ungrounded } from "../lib/agent.js";

test("wording may only carry numbers that a cited result contains", () => {
  const results = [-9.71, 97.85, 22, 1234567, 0.74];
  assert.deepEqual(ungrounded("Fees did not cover the loss and the range held for under a quarter of the month.", results), []);
  assert.deepEqual(ungrounded("It trailed holding by 9.7% and earned $98 in fees, in range 22% of the time.", results), []); // rounding is fine
  assert.deepEqual(ungrounded("It trailed holding by 9.2%.", results), ["9.2"]);
  assert.deepEqual(ungrounded("TVL of $1.2M against $3.4M elsewhere.", results), ["3.4M"]); // suffixes scale the number
  assert.deepEqual(ungrounded("USD1 and cbBTC over 24h on a 0.04% tier.", [0.04]), []); // digits inside names and units are not figures
  assert.deepEqual(ungrounded("It made 45% a year.", results), ["45"]);
});
