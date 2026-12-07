import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b58 } from "../lib/chain.js";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "talk-")); // the module keeps its file there
const { checkSignature, clean } = await import("../lib/talk.js");

test("posts are plain text: links, and look-alikes of them, are refused", () => {
  assert.equal(clean("  Fees dropped 40% since\r\n\r\n\r\n\r\nthe 0.05% tier came in. e.g. SOL at $180.  "), "Fees dropped 40% since\n\nthe 0.05% tier came in. e.g. SOL at $180.");
  for (const bad of ["see https://x.co", "www.scam", "claim at raydium.io", "claim at ｒａｙｄｉｕｍ．ｉｏ", "claim at raydium​.io", "pool.tools"]) assert.throws(() => clean(bad), /links/, bad);
  assert.throws(() => clean(" ​ "), /Write something/);
  assert.throws(() => clean("x".repeat(501)), /500/);
});

test("a sign-in signature is accepted from the wallet's address alone, and only over the very text", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const wallet = b58(publicKey.export({ format: "der", type: "spki" }).subarray(12));
  const text = "tooLPin: sign in to post in pool threads.\nNonce: 1", sig = sign(null, Buffer.from(text), privateKey);
  assert.ok(checkSignature(wallet, text, sig));
  assert.ok(!checkSignature(wallet, text + " ", sig));
  assert.ok(!checkSignature(wallet, text, Buffer.from(sig.map((x, i) => (i ? x : x ^ 1)))));
  assert.ok(!checkSignature("11111111111111111111111111111111", text, sig));
});
