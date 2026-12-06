import test from "node:test";
import assert from "node:assert/strict";
import { b58, pda, unb58 } from "../lib/chain.js";

test("program addresses match Solana's derivation", () => {
  // A live Orca position account and the NFT mint it was derived from, read on 2026-12-06.
  assert.equal(pda(["position", unb58("5LXJvDUk542LZkPa8bYrgbRyNwkv4CbrcBBkBW4NaT9o")], "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"), "13cxHNyRwqWnsxDB8HwXQMh1yNKe7bub71JiLWRG5EA");
  // Base58 round trip, leading-zero bytes included.
  for (const a of ["11111111111111111111111111111112", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]) {
    assert.equal(unb58(a).length, 32);
    assert.equal(b58(unb58(a)), a);
  }
});
