// A whole LP incentive campaign on Kamino's farms program as deployed (its bytes are read from mainnet), run locally in
// LiteSVM with a clock that moves: create, fund, register, post stakes from a real pool's measured shares, accrue,
// claim, claim for every LP, stop and take back, close entries, replace the delegate. Each step goes through
// lib/incentives.ts as the site uses it. The pool is read from mainnet; the farm and its tokens live only in LiteSVM.
// Nothing is signed for or sent to mainnet. usage: npm run check:incentives [pool] (a pool with a few dozen LPs).
import { generateKeyPairSync, sign, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteSVM, Clock } from "litesvm";
import { b58, unb58 } from "../dist/lib/chain.js";

const POOL = process.argv[2] || "BFKBQT4yFZPtzyttHQayNmjDJYduvFaPXuytMgnaqexV", FARMS = "FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr", TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const keypair = () => { const { publicKey, privateKey } = generateKeyPairSync("ed25519"); return { address: b58(publicKey.export({ format: "der", type: "spki" }).subarray(12)), privateKey, seed: privateKey.export({ format: "der", type: "pkcs8" }).subarray(16) }; };
const K = keypair(), S = keypair(), Fk = keypair(), Gk = keypair(), P = keypair(), M = keypair();
process.env.INCENTIVE_KEY = b58(Buffer.concat([K.seed, unb58(K.address)]));
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "incentives-"));
const realFetch = globalThis.fetch, MAINNET = "https://api.mainnet-beta.solana.com";
const real = async (method, params) => (await (await realFetch(MAINNET, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;

// ---- LiteSVM with the farms program and a clock we move
const svm = new LiteSVM().withSigverify(false).withTransactionHistory(0n);
const prog = await real("getAccountInfo", [FARMS, { encoding: "base64" }]), pdAddr = b58(Buffer.from(prog.value.data[0], "base64").subarray(4, 36));
const pd = await real("getAccountInfo", [pdAddr, { encoding: "base64" }]);
svm.addProgram(FARMS, Buffer.from(pd.value.data[0], "base64").subarray(45));
let T = Math.floor(Date.now() / 1000);
const setTime = (t) => { T = t; const c = svm.getClock(); svm.setClock(new Clock(c.slot + 1000n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, BigInt(t))); svm.expireBlockhash(); };
setTime(T);
Date.now = () => T * 1000; // the module reads the time from here: it follows the simulated clock

// Reward mint (6 decimals, supply 1,000 tokens) and the sponsor's token account holding all of it.
const put = (address, owner, data, lamports) => svm.setAccount({ address, programAddress: owner, data: new Uint8Array(data), executable: false, lamports: lamports ?? svm.minimumBalanceForRentExemption(BigInt(data.length)), space: BigInt(data.length) });
const mintData = Buffer.alloc(82); mintData.writeUInt32LE(1, 0); unb58(S.address).copy(mintData, 4); mintData.writeBigUInt64LE(1_000_000_000n, 36); mintData[44] = 6; mintData[45] = 1;
put(M.address, TOKEN, mintData);
const tokenAcc = (owner, amount) => { const d = Buffer.alloc(165); unb58(M.address).copy(d, 0); unb58(owner).copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1; return d; };
svm.airdrop(S.address, 10_000_000_000n); svm.airdrop(P.address, 1_000_000_000n);

// ---- A JSON-RPC stand-in: the farm's accounts from LiteSVM, the pool's from mainnet
const sent = []; // { signature, keys, memo, pre, post, at }
const has = (a) => svm.getAccount(a).exists;
const enc = (a, slice) => { const x = svm.getAccount(a); if (!x.exists) return null; let d = Buffer.from(x.data); if (slice) d = d.subarray(slice.offset, slice.offset + slice.length);
  return { owner: x.programAddress, lamports: Number(x.lamports), data: [d.toString("base64"), "base64"], executable: x.executable, space: Number(x.space) }; };
const match = (x, filters = []) => filters.every((f) => f.dataSize ? x.data.length === f.dataSize : Buffer.from(x.data).subarray(f.memcmp.offset, f.memcmp.offset + unb58(f.memcmp.bytes).length).equals(unb58(f.memcmp.bytes)));
function parse(b64) {
  const tx = Buffer.from(b64, "base64"), n = tx[0], msg = tx.subarray(1 + 64 * n), nk = msg[3], keys = [...Array(nk).keys()].map((i) => b58(msg.subarray(4 + 32 * i, 36 + 32 * i)));
  return { tx, n, msg, keys };
}
const short = (b, o) => { let v = 0, sh = 0; for (;;) { const x = b[o++]; v |= (x & 0x7f) << sh; if (!(x & 0x80)) return [v, o]; sh += 7; } };
const memoOf = (msg, keys) => { // the memo program's instruction data, if any
  let [count, o] = short(msg, 4 + 32 * keys.length + 32);
  for (let i = 0; i < count; i++) { const p = msg[o++]; let na, dl; [na, o] = short(msg, o); o += na; [dl, o] = short(msg, o);
    if (keys[p] === "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr") return Buffer.from(msg.subarray(o, o + dl)).toString(); o += dl; }
  return null;
};
const SIGNERS = new Map([K, S, Fk, Gk, P].map((k) => [k.address, k.privateKey]));
function toKit(b64) { // signs with the keys we hold; other signer slots get random bytes (signatures are not checked)
  const { n, msg, keys } = parse(b64), signatures = {};
  for (let i = 0; i < n; i++) signatures[keys[i]] = SIGNERS.has(keys[i]) ? new Uint8Array(sign(null, msg, SIGNERS.get(keys[i]))) : new Uint8Array(randomBytes(64));
  return { messageBytes: new Uint8Array(msg), signatures };
}
function run(b64) {
  const { keys, msg } = parse(b64), pre = keys.map((k) => Number(svm.getAccount(k).lamports ?? 0)), r = svm.sendTransaction(toKit(b64));
  if (r.err) { const e = new Error(`${JSON.stringify(r.err(), (_, v) => typeof v === "bigint" ? String(v) : v)} | ${r.meta().logs().filter((l) => /rror|failed|AnchorError/.test(l)).join(" | ").slice(0, 700)}`); throw e; }
  const signature = b58(r.signature());
  sent.push({ signature, keys, memo: memoOf(msg, keys), pre, post: keys.map((k) => Number(svm.getAccount(k).lamports ?? 0)), at: T, cu: Number(r.computeUnitsConsumed()) });
  return signature;
}
async function handle(method, params) {
  switch (method) {
    case "getLatestBlockhash": return { context: { slot: 1 }, value: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1 } };
    case "getMinimumBalanceForRentExemption": return Number(svm.minimumBalanceForRentExemption(BigInt(params[0])));
    case "getAccountInfo": return has(params[0]) || params[0] === Fk.address ? { context: { slot: 1 }, value: enc(params[0], params[1]?.dataSlice) } : real(method, params);
    case "getMultipleAccounts": { const r = params[0].some((a) => !has(a)) ? await real(method, params) : null; return { context: { slot: 1 }, value: params[0].map((a, i) => has(a) ? enc(a, params[1]?.dataSlice) : r.value[i]) }; }
    case "getProgramAccounts": if (params[0] !== FARMS) return real(method, params);
      return svm.getProgramAccounts(FARMS).filter((x) => match(x, params[1].filters)).map((x) => ({ pubkey: x.address, account: enc(x.address, params[1].dataSlice) }));
    case "simulateTransaction": { const s = svm.simulateTransaction(toKit(params[0])); if (s.err) return { context: { slot: 1 }, value: { err: "failed", logs: s.meta().logs() } };
      const post = new Map(s.postAccounts().map((x) => [x.address, x]));
      return { context: { slot: 1 }, value: { err: null, logs: s.meta().logs(), accounts: (params[1].accounts?.addresses ?? []).map((a) => post.has(a) ? { data: [Buffer.from(post.get(a).data).toString("base64"), "base64"] } : enc(a)) } }; }
    case "getBalance": return { context: { slot: 1 }, value: Number(svm.getAccount(params[0]).lamports ?? 0) };
    case "getTokenAccountBalance": if (!has(params[0])) throw new Error("could not find account");
      return { context: { slot: 1 }, value: { amount: String(Buffer.from(svm.getAccount(params[0]).data).readBigUInt64LE(64)) } };
    case "sendTransaction": return run(params[0]);
    case "getSignaturesForAddress": return sent.filter((t) => t.keys.includes(params[0])).reverse().map((t) => ({ signature: t.signature, err: null, blockTime: t.at }));
    case "getTransaction": { const t = sent.find((x) => x.signature === params[0]);
      return t && { transaction: { message: { accountKeys: t.keys.map((pubkey) => ({ pubkey })), instructions: t.memo ? [{ program: "spl-memo", parsed: t.memo }] : [] } }, meta: { preBalances: t.pre, postBalances: t.post } }; }
  }
  return real(method, params);
}
globalThis.fetch = async (url, init) => {
  if (String(url) !== MAINNET) return realFetch(url, init);
  const { method, params } = JSON.parse(init.body);
  try { return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: await handle(method, params) })); }
  catch (e) { return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: e.message } })); }
};

// ---- The campaign
const inc = await import("../dist/lib/incentives.js"), { ata } = await import("../dist/lib/move.js");
const { shares } = await import("../dist/lib/shares.js");
put(ata(S.address, M.address, TOKEN), TOKEN, tokenAcc(S.address, 1_000_000_000n));
const bal = (owner) => { const a = svm.getAccount(ata(owner, M.address, TOKEN)); return a.exists ? Buffer.from(a.data).readBigUInt64LE(64) : 0n; };
const lamports = (a) => BigInt(svm.getAccount(a).lamports ?? 0);
const ok = (cond, text) => { console.log(cond ? "  ok  " : "  FAIL", text); if (!cond) process.exitCode = 1; };

const sample = await shares(POOL), lps = inc.eligible(sample, []), left = lps[1].owner; // leave out the second-largest LP
console.log(`pool ${POOL.slice(0, 6)}: ${sample.owners.length} owners, ${lps.length} able to sign; leaving out ${left.slice(0, 6)}`);

const AMOUNT = 700_000_000n, plan = { pool: POOL, mint: M.address, amount: String(AMOUNT), days: 7, exclude: [left], entries: 30 };
const refused = await inc.prepareFarm(S.address, Fk.address, Gk.address, { ...plan, amount: "1000000001" }).then(() => "", (e) => e.message);
ok(/holds 1,000/.test(refused), "a campaign larger than the wallet's reward balance is refused before anything is signed");
const t1 = await inc.prepareFarm(S.address, Fk.address, Gk.address, plan);
console.log(`tx1 ${Buffer.from(t1.transaction, "base64").length} bytes, cosigners ${t1.cosigners.length}`); run(t1.transaction);
const again = await inc.prepareFarm(S.address, b58(randomBytes(32)), b58(randomBytes(32)), plan);
ok(again.reuse === Fk.address, "a second attempt uses the farm whose reward never arrived");
const t2 = await inc.prepareReward(S.address, Fk.address, plan);
console.log(`tx2 ${Buffer.from(t2.transaction, "base64").length} bytes`); const k0 = lamports(K.address); run(t2.transaction);
const c = await inc.register(Fk.address), rent = svm.minimumBalanceForRentExemption(920n);
ok(BigInt(c.float) === inc.floatFor(30, 7, rent) && lamports(K.address) - k0 === BigInt(c.float), `float ${c.float} lamports reached tooLPin's key, as planned for 30 entries over 7 days`);
ok(c.pool === POOL && c.exclude[0] === left, "registered from the memo: pool and the address left out");
ok(bal(S.address) === 1_000_000_000n - AMOUNT, "sponsor paid the reward into the farm");

setTime(t2.start - 30); // stakes go in just before the stream starts
await inc.rounds10();
let d = await inc.detail(Fk.address), want = inc.eligible(await shares(POOL), [left]);
const owners = d.lps.map((l) => l.owner);
console.log("round 1:", d.rounds[0]?.note || "posted", `| ${d.rounds[0]?.posted} changes in ${d.rounds[0]?.txs.length} transactions`);
ok(d.lps.length === want.length && !d.lps.some((l) => l.owner === left), `${d.lps.length} entries: every LP able to sign, not the one left out`);
const shareGap = Math.max(...want.map((w) => Math.abs((d.lps.find((l) => l.owner === w.owner)?.share ?? 0) - w.weight / want.reduce((s, x) => s + Number(x.weight), 0))));
ok(shareGap < 1e-5, `each stake's share matches the measured share (largest gap ${shareGap.toExponential(2)})`);

setTime(t2.start + 86400);
d = await inc.detail(Fk.address);
const rps = BigInt(d.campaign.perWeek) * 10n ** BigInt(d.campaign.dec) / 604800n, expect = AMOUNT / 7n, released = BigInt(d.campaign.released);
const sumUn = d.lps.reduce((s, l) => s + BigInt(l.unclaimed), 0n);
console.log(`day 1: released ${released} (planned ${expect} a day), LPs hold ${sumUn}`);
ok(released <= expect && expect - released < expect / 10000n, "one day released one seventh of the reward, to within 0.01%");
ok(released - sumUn >= 0n && released - sumUn <= BigInt(d.lps.length), "what was released is all in LPs' entries (rounding at most 1 unit each)");
const worst = Math.max(...d.lps.filter((l) => l.share > 0.001).map((l) => Math.abs(Number(l.unclaimed) / Number(released) - l.share) / l.share));
ok(worst < 0.001, `each LP earned its share of the day (worst relative gap ${(worst * 100).toFixed(4)}%)`);

const listed = (await inc.list(POOL))[0];
ok(listed.released === d.campaign.released, `the pool panel's figure is this second's too (${listed.released})`);
const one = d.lps[0];
svm.airdrop(one.owner, 100_000_000n);
run((await inc.claim(Fk.address, one.owner)).transaction);
ok(bal(one.owner) === BigInt(one.unclaimed), `the largest LP claimed its own ${one.unclaimed}`);
const all = await inc.claimAll(Fk.address, P.address);
for (const t of all.transactions) run(t);
d = await inc.detail(Fk.address);
console.log(`claim for every LP: ${all.lps} LPs in ${all.transactions.length} transactions (${all.transactions.map((t) => Buffer.from(t, "base64").length).join(", ")} bytes)`);
ok(d.lps.every((l) => l.unclaimed === "0"), "after it, no LP has anything left to claim");
ok(d.lps.every((l) => bal(l.owner) === BigInt(l.earned)), "each LP's own token account holds exactly what its entry earned");

setTime(t2.start + 3 * 86400 + 3600);
const sBefore = bal(S.address);
d = await inc.detail(Fk.address);
run((await inc.stop(Fk.address, S.address)).transaction);
d = await inc.detail(Fk.address);
console.log(`stopped at day 3: sponsor took back ${bal(S.address) - sBefore}, released ${d.campaign.released}`);
ok(d.campaign.stopped && d.campaign.left === "0", `the stream is stopped, nothing is left to release, and the plan still reads ${d.campaign.total} over the week`);
await inc.rounds10();
for (const t of (await inc.claimAll(Fk.address, P.address)).transactions) run(t);
setTime(T + 600);
const sLam = lamports(S.address);
await inc.rounds10();
d = await inc.detail(Fk.address);
ok(d.lps.length === 0, `every entry closed after the stop and the last claims`);
ok(lamports(S.address) - sLam === rent * BigInt(owners.length), `the entries' rent, ${rent * BigInt(owners.length)} lamports, went back to the sponsor`);
const paid = owners.reduce((s, o) => s + bal(o), 0n), vault = AMOUNT - paid - (bal(S.address) - sBefore);
console.log(`reward ${AMOUNT}: to LPs ${paid}, back to the sponsor ${bal(S.address) - sBefore}, still in the farm ${vault}`);
ok(vault >= 0n && vault <= BigInt(owners.length) * 2n, "every unit is accounted for (rounding dust only)");
const spent = BigInt(c.float) - lamports(K.address);
ok(spent === BigInt(owners.length) * rent + BigInt(d.float.fees), `tooLPin's key spent ${spent} lamports of the float: ${owners.length} entries' rent and ${d.float.fees} in fees, as counted`);
run((await inc.replaceDelegate(Fk.address, S.address, P.address)).transaction);
await inc.rounds10();
d = await inc.detail(Fk.address);
ok(/no longer/.test(d.rounds[0].note), "after the sponsor replaced the delegate, tooLPin stops: " + d.rounds[0].note);
console.log("compute units, most in one transaction:", Math.max(...sent.map((t) => t.cu)));
process.exit();
