// LP incentives on Kamino's audited farms program, in delegated mode. A sponsor makes a farm, funds one reward and
// sets how it streams: a rate from the start to the end, per second. tooLPin's delegate key is the one key that may set
// each LP's stake, and it sets them to the in-range liquidity lib/shares.ts measures, about every 10 minutes. The farm
// splits the stream by stake. Rewards never pass through tooLPin: they go from the farm's vault to each LP's entry, and
// from there only to the LP's own token account, when the LP (or anyone, for every LP) harvests.
//
// tooLPin holds one thing of the sponsor's: SOL sent with the campaign to pay the rent of each LP's entry (returned to
// the sponsor when the entry closes) and the fees of tooLPin's own transactions. Each campaign's use is counted here.
// The campaign itself is on Solana: the farm, and a memo in the sponsor's funding transaction naming the pool and the
// addresses left out. This server keeps only what it read from there, and how far it has gone.
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { b58, key, pda, rpc, u128, unb58 } from "./chain.js";
import { HttpError, cg } from "./cg.js";
import { ATA, MEMO, SYSTEM, TOKEN, TOKEN_2022, ata, compile, disc, u64, type Ix } from "./move.js";
import { shares, type Shares } from "./shares.js";

export const FARMS = "FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr";
const RENT = "SysvarRent111111111111111111111111111111111", PREFIX = "tooLPin incentive ", MAX = 1232, FEE = 5000n;
const isAddress = (s: unknown): s is string => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const memcmp = (offset: number, bytes: string) => ({ memcmp: { offset, bytes } });

// The delegate key: base58 of the 64-byte secret key (seed, then public key). Server only.
const SECRET = process.env.INCENTIVE_KEY ? unb58(process.env.INCENTIVE_KEY) : null;
const PRIVATE = SECRET && createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), SECRET.subarray(0, 32)]), format: "der", type: "pkcs8" });
export const DELEGATE = SECRET && b58(createPublicKey(PRIVATE!).export({ format: "der", type: "spki" }).subarray(12));
if (SECRET && DELEGATE !== b58(SECRET.subarray(32))) throw new Error("INCENTIVE_KEY's two halves do not match.");

// ---- Reading a farm (Kamino's FarmState, 8,336 bytes; reward 0 starts at byte 192) and its entries (UserState, 920)
export interface Farm {
  address: string; admin: string; config: string; delegate: string; delegated: boolean; once: boolean; open: boolean;
  rewards: number; entries: number; staked: bigint; active: bigint;
  mint: string; decimals: number; program: string; available: bigint; issued: bigint; dec: number;
  curve: { ts: number; rps: bigint }[];
}
export function readFarm(address: string, d: Buffer): Farm {
  const curve = [];
  for (let i = 0; i < 20; i++) { const ts = d.readBigUInt64LE(352 + i * 16); if (ts === 2n ** 64n - 1n) break; curve.push({ ts: Number(ts), rps: d.readBigUInt64LE(360 + i * 16) }); }
  return {
    address, admin: key(d, 8), config: key(d, 40), delegate: key(d, 7328), delegated: d[7362] === 1, once: d[7363] === 1, open: d[7364] === 1,
    rewards: Number(d.readBigUInt64LE(7232)), entries: Number(d.readBigUInt64LE(7240)), staked: d.readBigUInt64LE(7248), active: u128(d, 7408),
    mint: key(d, 192), decimals: Number(d.readBigUInt64LE(224)), program: key(d, 232), available: d.readBigUInt64LE(344), issued: d.readBigUInt64LE(696), dec: d[729], curve,
  };
}
async function farm(address: string): Promise<Farm> {
  const v = (await rpc("getAccountInfo", [address, { encoding: "base64" }])).value;
  if (!v || v.owner !== FARMS || v.space !== 8336) throw new HttpError(404, "No Kamino farm at this address.");
  return readFarm(address, Buffer.from(v.data[0], "base64"));
}
/** The stream: the first rate above zero, from when, to the next point of the curve. A stopped farm has none. */
export function schedule(f: Farm): { start: number; end: number; rps: bigint } | null {
  const i = f.curve.findIndex((p) => p.rps > 0n);
  return i < 0 ? null : { start: f.curve[i].ts, end: f.curve[i + 1]?.ts ?? Infinity, rps: f.curve[i].rps };
}
interface Entry { address: string; owner: string; stake: bigint; unclaimed: bigint; earned: bigint }
const entry = (address: string, d: Buffer, f: Farm): Entry => ({
  address, owner: key(d, 48), stake: f.active > 0n ? (u128(d, 408) * f.staked) / f.active : 0n, unclaimed: d.readBigUInt64LE(248), earned: d.readBigUInt64LE(520),
});
async function entries(f: Farm): Promise<Entry[]> {
  const list = await rpc("getProgramAccounts", [FARMS, { encoding: "base64", filters: [{ dataSize: 920 }, memcmp(16, f.address)] }]);
  return list.map((x: any) => entry(x.pubkey, Buffer.from(x.account.data[0], "base64"), f));
}
/** Entries and farm as they would be this second: the farm's own refresh, simulated (nothing is signed or sent).
 *  With `owner`, only that wallet's entry; "" refreshes the farm alone. */
async function fresh(f: Farm, owner?: string): Promise<{ farm: Farm; entries: Entry[] }> {
  const list = (await entries(f)).filter((e) => owner === undefined || e.owner === owner), out: Entry[] = [];
  let now = f;
  for (let i = 0; i < Math.max(list.length, 1); i += 24) {
    const part = list.slice(i, i + 24), ixs = part.map((e) => ix("refresh_user_state", [[e.address, false, true], [f.address, false, true], [FARMS, false, false]]));
    if (!ixs.length) ixs.push(ix("refresh_farm", [[f.address, false, true], [FARMS, false, false]]));
    const { value: { blockhash } } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
    const sim = (await rpc("simulateTransaction", [compile(f.admin, blockhash, ixs).toString("base64"), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: [f.address, ...part.map((e) => e.address)] } }])).value;
    if (sim.err) return { farm: f, entries: list }; // as last written, if the refresh cannot be simulated
    const d = (j: number) => Buffer.from(sim.accounts[j].data[0], "base64");
    now = readFarm(f.address, d(0));
    part.forEach((e, j) => out.push(entry(e.address, d(j + 1), now)));
  }
  return { farm: now, entries: out };
}

// ---- Instructions
const ix = (name: string, keys: Ix["keys"], ...data: Buffer[]): Ix => ({ program: FARMS, keys, data: Buffer.concat([disc(name), ...data]) });
const setting = (admin: string, farm: string, mode: number, data: Buffer) => ix("update_farm_config", [[admin, true, true], [farm, false, true], [FARMS, false, false]], u16(mode), u32(data.length), data);
const create = (payer: string, account: string, lamports: bigint, space: number): Ix =>
  ({ program: SYSTEM, keys: [[payer, true, true], [account, true, true]], data: Buffer.concat([u32(0), u64(lamports), u64(BigInt(space)), unb58(FARMS)]) });
const tokenAccount = (payer: string, owner: string, mint: string, program: string): Ix =>
  ({ program: ATA, keys: [[payer, true, true], [ata(owner, mint, program), false, true], [owner, false, false], [mint, false, false], [SYSTEM, false, false], [program, false, false]], data: Buffer.from([1]) });
const userState = (farm: string, owner: string) => pda(["user", unb58(farm), unb58(owner)], FARMS);
const rentFor = async (space: number) => BigInt(await rpc("getMinimumBalanceForRentExemption", [space]));
async function treasury(config: string, mint: string) {
  const v = (await rpc("getAccountInfo", [config, { encoding: "base64", dataSlice: { offset: 48, length: 32 } }])).value;
  if (!v) throw new HttpError(404, "The farm's global config is missing.");
  return { authority: b58(Buffer.from(v.data[0], "base64")), vault: pda(["tvault", unb58(config), unb58(mint)], FARMS) };
}
function harvest(f: Farm, payer: string, owner: string, config: { vault: string }): Ix {
  return ix("harvest_reward", [[payer, true, true], [userState(f.address, owner), false, true], [f.address, false, true], [f.config, false, false], [f.mint, false, false],
    [ata(owner, f.mint, f.program), false, true], [pda(["rvault", unb58(f.address), unb58(f.mint)], FARMS), false, true], [config.vault, false, true],
    [pda(["authority", unb58(f.address)], FARMS), false, false], [FARMS, false, false], [f.program, false, false]], u64(0n));
}
/** Groups of instructions packed into as few transactions as fit; a group is never split. */
async function pack(payer: string, groups: Ix[][]): Promise<Buffer[]> {
  const { value: { blockhash } } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
  const out: Buffer[] = []; let cur: Ix[] = [];
  for (const g of groups) {
    if (cur.length && compile(payer, blockhash, [...cur, ...g]).length > MAX) { out.push(compile(payer, blockhash, cur)); cur = []; }
    cur.push(...g);
  }
  if (cur.length) out.push(compile(payer, blockhash, cur));
  return out;
}

/** The rate for `amount` over `seconds`, and the decimals it is kept in: as many as keep a whole run inside 2^62. */
export function rate(amount: bigint, seconds: number): { rps: bigint; dec: number } {
  let dec = 9;
  while (dec > 0 && amount * 10n ** BigInt(dec) >= 2n ** 62n) dec--;
  return { rps: (amount * 10n ** BigInt(dec)) / BigInt(seconds), dec };
}

// ---- Making a campaign: two transactions the sponsor signs.
// First: the farm (and the sponsor's own global config, unless it has one), with the sponsor as its first delegate,
// handed at once to tooLPin's key, and harvesting open to anyone (to the LP's own account only).
export async function prepareFarm(sponsor: string, farmKey: string, configKey: string, p: Plan) {
  if (!DELEGATE) throw new HttpError(503, "This server has no incentive key, so it cannot run campaigns.");
  if (![sponsor, farmKey, configKey].every(isAddress)) throw new HttpError(400, "Give the sponsor's wallet and the two new account keys.");
  const { amount, days, entries } = planOf(p);
  const [own, reuse, rent] = await Promise.all([
    rpc("getProgramAccounts", [FARMS, { encoding: "base64", filters: [{ dataSize: 2136 }, memcmp(8, sponsor)], dataSlice: { offset: 0, length: 0 } }]),
    unfunded(sponsor), rentFor(920),
  ]);
  // Everything the two transactions take, checked before the first is signed: Kamino keeps the farm's rent for good.
  const accounts = (reuse ? 0n : await rentFor(8336)) + (own.length ? 0n : await rentFor(2136));
  await enough(sponsor, p.mint, amount, accounts + floatFor(entries, days, rent) + 4n * FEE);
  if (reuse) return { reuse };
  const config: string = own[0]?.pubkey ?? configKey, ixs: Ix[] = [];
  if (!own.length) ixs.push(create(sponsor, config, await rentFor(2136), 2136),
    ix("initialize_global_config", [[sponsor, true, true], [config, false, true], [pda(["authority", unb58(config)], FARMS), false, false], [SYSTEM, false, false]]));
  ixs.push(create(sponsor, farmKey, await rentFor(8336), 8336),
    ix("initialize_farm_delegated", [[sponsor, true, true], [sponsor, true, false], [farmKey, false, true], [config, false, false], [pda(["authority", unb58(farmKey)], FARMS), false, false], [SYSTEM, false, false], [RENT, false, false]]),
    setting(sponsor, farmKey, 23, unb58(DELEGATE)), setting(sponsor, farmKey, 24, Buffer.from([1])));
  const [tx] = await pack(sponsor, [ixs]);
  return { transaction: tx.toString("base64"), cosigners: own.length ? [farmKey] : [farmKey, config], config };
}

export interface Plan { pool: string; mint: string; amount: string; days: number; exclude: string[]; entries: number }
function planOf(p: Plan) {
  if (!isAddress(p.pool) || !isAddress(p.mint)) throw new HttpError(400, "Give the pool and the reward token's mint.");
  if (!Array.isArray(p.exclude) || p.exclude.length > 12 || !p.exclude.every(isAddress)) throw new HttpError(400, "Leave out at most 12 addresses.");
  const days = Number(p.days), entries = Math.floor(Number(p.entries));
  if (!(days >= 1 && days <= 90)) throw new HttpError(400, "Run a campaign for 1 to 90 days.");
  if (!(entries >= 1 && entries <= 2000)) throw new HttpError(400, "Pay for 1 to 2,000 LP entries.");
  if (!/^\d{1,20}$/.test(String(p.amount)) || BigInt(p.amount) <= 0n) throw new HttpError(400, "Give the amount in the token's smallest unit.");
  return { amount: BigInt(p.amount), days, entries };
}
/** A farm this sponsor made with tooLPin that never got its reward, because the second transaction failed. The next
 *  campaign uses it, so the farm's rent, which Kamino has no instruction to return, is not paid twice. */
async function unfunded(sponsor: string): Promise<string | undefined> {
  const list = await rpc("getProgramAccounts", [FARMS, { encoding: "base64", filters: [{ dataSize: 8336 }, memcmp(8, sponsor), memcmp(7328, DELEGATE!)], dataSlice: { offset: 7232, length: 8 } }]);
  return list.find((a: any) => Buffer.from(a.account.data[0], "base64").readBigUInt64LE(0) === 0n)?.pubkey;
}
/** Refuses, before anything is signed, a campaign the wallet cannot pay for: the reward in its own token account, and
 *  the SOL for rent, the float and fees. */
async function enough(sponsor: string, mint: string, amount: bigint, lamports: bigint) {
  const m = (await rpc("getAccountInfo", [mint, { encoding: "base64", dataSlice: { offset: 44, length: 1 } }])).value;
  if (!m || ![TOKEN, TOKEN_2022].includes(m.owner)) throw new HttpError(400, "The reward mint is not a token.");
  const dec = Buffer.from(m.data[0], "base64")[0], show = (v: bigint, d: number) => (Number(v) / 10 ** d).toLocaleString("en-US", { maximumFractionDigits: d });
  const held = BigInt((await rpc("getTokenAccountBalance", [ata(sponsor, mint, m.owner)]).catch(() => null))?.value?.amount ?? 0);
  if (held < amount) throw new HttpError(400, `The campaign pays ${show(amount, dec)} of the reward token and this wallet holds ${show(held, dec)}. Add the token to the wallet first. Nothing was signed.`);
  const sol = BigInt((await rpc("getBalance", [sponsor])).value);
  if (sol < lamports) throw new HttpError(400, `The campaign needs about ${show(lamports, 9)} SOL for rent, the float and fees, and this wallet holds ${show(sol, 9)} SOL. Nothing was signed.`);
}
/** What the float must hold: each entry's rent, and about two of tooLPin's transactions every 10 minutes. */
export const floatFor = (entries: number, days: number, rent: bigint) => BigInt(entries) * (rent + FEE) + BigInt(days * 144 * 2) * FEE;
// Second: the reward, its deposit and schedule, the float sent to tooLPin's key, and the memo that names the pool.
export async function prepareReward(sponsor: string, farmAddress: string, p: Plan) {
  const f = await farm(farmAddress);
  if (f.admin !== sponsor || f.delegate !== DELEGATE) throw new HttpError(400, "This farm is not one this sponsor made with tooLPin.");
  if (f.rewards) throw new HttpError(400, "This farm already has its reward.");
  const { days, entries } = planOf(p);
  await shares(p.pool); // throws on a venue tooLPin cannot measure
  await enough(sponsor, p.mint, BigInt(p.amount), floatFor(entries, days, await rentFor(920)) + 2n * FEE);
  const mint = (await rpc("getAccountInfo", [p.mint, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }])).value;
  if (!mint || ![TOKEN, TOKEN_2022].includes(mint.owner)) throw new HttpError(400, "The reward mint is not a token.");
  const program = mint.owner, amount = BigInt(p.amount), start = Math.floor(Date.now() / 1000) + 90, end = start + Math.round(days * 86400);
  const { rps, dec } = rate(amount, end - start), t = await treasury(f.config, p.mint);
  const vault = pda(["rvault", unb58(f.address), unb58(p.mint)], FARMS), authority = pda(["authority", unb58(f.address)], FARMS);
  const curve = Buffer.concat([u64(0n), u32(3), u64(0n), u64(0n), u64(BigInt(start)), u64(rps), u64(BigInt(end)), u64(0n)]); // reward 0: nothing, then the rate, then nothing
  const memo = PREFIX + JSON.stringify({ pool: p.pool, exclude: p.exclude });
  const [tx] = await pack(sponsor, [[
    ix("initialize_reward", [[sponsor, true, true], [f.address, false, true], [f.config, false, false], [p.mint, false, false], [vault, false, true], [t.vault, false, true], [authority, false, false], [t.authority, false, false], [program, false, false], [SYSTEM, false, false], [RENT, false, false]]),
    ix("add_rewards", [[sponsor, true, true], [f.address, false, true], [p.mint, false, false], [vault, false, true], [authority, false, false], [ata(sponsor, p.mint, program), false, true], [FARMS, false, false], [program, false, false]], u64(amount), u64(0n)),
    setting(sponsor, f.address, 6, Buffer.concat([u64(0n), Buffer.from([dec])])),
    setting(sponsor, f.address, 16, curve),
    { program: SYSTEM, keys: [[sponsor, true, true], [DELEGATE!, false, true]], data: Buffer.concat([u32(2), u64(floatFor(entries, days, await rentFor(920)))]) },
    { program: MEMO, keys: [[sponsor, true, false]], data: Buffer.from(memo) },
  ]]);
  if (tx.length > MAX) throw new HttpError(400, "Too many addresses left out to fit one transaction: leave out fewer.");
  return { transaction: tx.toString("base64"), start, end };
}

// ---- Campaigns this server runs, and their rounds. DATA_DIR is the volume threads use.
const DIR = process.env.DATA_DIR || fileURLToPath(new URL("../../data/", import.meta.url));
const FILE = `${DIR}/incentives.json`, LOG = `${DIR}/incentives.jsonl`;
export interface Campaign {
  farm: string; pool: string; exclude: string[]; float: string; created: string; at: number; shift: number; fees: string;
  /** The stream as the sponsor set it, kept for display after a stop resets the farm's curve. */
  plan: { start: number; end: number; rps: string; dec: number } | null;
  /** Whether the last round found the stream running with tooLPin's key as delegate; unset until the first round. */
  live?: boolean;
}
interface Round { farm: string; at: number; complete: number | null; moved: boolean; lps: number; posted: number; txs: string[]; note: string }
mkdirSync(DIR, { recursive: true });
const campaigns: Record<string, Campaign> = (() => { try { return JSON.parse(readFileSync(FILE, "utf8")); } catch { return {}; } })();
const rounds: Round[] = (() => { try { return readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).slice(-2000); } catch { return []; } })();
const save = () => writeFileSync(FILE, JSON.stringify(campaigns, null, 1));
const logRound = (r: Round) => { rounds.push(r); appendFileSync(LOG, JSON.stringify(r) + "\n"); };

/** Reads a new farm's campaign from Solana: tooLPin's key as delegate, and the sponsor's memo and float. */
export async function register(address: string): Promise<Campaign> {
  if (campaigns[address]) return campaigns[address];
  const f = await farm(address);
  if (!DELEGATE || f.delegate !== DELEGATE || !f.delegated) throw new HttpError(400, "tooLPin's key is not this farm's delegate.");
  if (f.once) throw new HttpError(400, "This farm lets its delegate pay out by hand; tooLPin does not run such farms.");
  if (!f.rewards) throw new HttpError(409, "The farm has no reward yet.");
  for (const s of (await rpc("getSignaturesForAddress", [address, { limit: 50 }])).reverse()) {
    if (s.err) continue;
    const tx = await rpc("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
    const keys: string[] = tx?.transaction.message.accountKeys.map((k: any) => k.pubkey) ?? [];
    const memo = tx?.transaction.message.instructions.find((i: any) => i.program === "spl-memo" && String(i.parsed).startsWith(PREFIX));
    if (!memo || keys[0] !== f.admin) continue;
    const { pool, exclude } = JSON.parse(String(memo.parsed).slice(PREFIX.length)), k = keys.indexOf(DELEGATE);
    if (!isAddress(pool) || !Array.isArray(exclude) || !exclude.every(isAddress) || k < 0) break;
    const p = schedule(f), plan = p && p.end !== Infinity ? { start: p.start, end: p.end, rps: String(p.rps), dec: f.dec } : null;
    const c: Campaign = { farm: address, pool, exclude, float: String(tx.meta.postBalances[k] - tx.meta.preBalances[k]), created: s.signature, at: s.blockTime * 1000, shift: 0, fees: "0", plan };
    campaigns[address] = c; save();
    return c;
  }
  throw new HttpError(409, "The sponsor's funding transaction is not on Solana yet.");
}

// ---- A round: measure, then set each LP's stake to match
const P = 2n ** 255n - 19n;
const pow = (b: bigint, e: bigint) => { let r = 1n; for (b %= P; e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) r = (r * b) % P; return r; };
const D = ((P - 121665n) * pow(121666n, P - 2n)) % P;
/** A key a wallet can hold: on the ed25519 curve. Addresses off it are a program's (vaults, lockers), which cannot sign. */
export function onCurve(address: string): boolean {
  const k = unb58(address);
  if (k.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? k[i] & 0x7f : k[i]);
  if (y >= P) return false;
  const x2 = (((y * y - 1n + P) % P) * pow((D * y * y + 1n) % P, P - 2n)) % P; // x² = (y² − 1) / (d·y² + 1)
  return x2 === 0n || pow(x2, (P - 1n) / 2n) === 1n;
}
/** Who earns from a measured sample: in range, not left out by the sponsor, able to sign. */
export const eligible = (s: Shares, exclude: string[]) => s.owners.filter((o) => !exclude.includes(o.owner) && isAddress(o.owner) && onCurve(o.owner));

async function round(c: Campaign): Promise<Round> {
  const r: Round = { farm: c.farm, at: Date.now(), complete: null, moved: false, lps: 0, posted: 0, txs: [], note: "" };
  const f = await farm(c.farm), s = schedule(f), now = Date.now() / 1000;
  c.live = false;
  if (f.delegate !== DELEGATE) return { ...r, note: "tooLPin's key is no longer the farm's delegate." };
  const live = (c.live = !!s && now < s.end), list = await entries(f), want = new Map<string, bigint>();
  if (live) {
    let m = await shares(c.pool);
    for (let i = 0; i < 3 && m.moved; i++) m = await shares(c.pool); // a busy pool moves often: read again, at once
    Object.assign(r, { complete: m.complete, moved: m.moved });
    if (m.moved || Math.abs(m.complete - 1) > 0.001) return { ...r, note: m.moved ? "The price moved while measuring: not posted." : "The positions found do not add up to the pool's own total: not posted." };
    const lps = eligible(m, c.exclude), total = lps.reduce((t, o) => t + BigInt(o.weight), 0n);
    c.shift = Math.max(c.shift, total.toString(2).length - 52); // stakes stay under 2^52 in all; the scale only ever grows
    for (const o of lps) { const v = BigInt(o.weight) >> BigInt(c.shift); if (v > 0n) want.set(o.owner, v); }
    r.lps = want.size;
  }
  const rent = await rentFor(920), have = new Map(list.map((e) => [e.owner, e])), groups: Ix[][] = [], K = DELEGATE!;
  let left = BigInt(c.float) - BigInt(f.entries) * rent - BigInt(c.fees), unpaid = 0;
  const stake = (owner: string, v: bigint) => ix("set_stake_delegated", [[K, true, false], [userState(f.address, owner), false, true], [f.address, false, true]], u64(v));
  for (const [owner, v] of want) {
    const e = have.get(owner);
    if (e) { if (e.stake !== v) groups.push([stake(owner, v)]); continue; }
    if (left < rent + 3n * FEE) { unpaid++; continue; }
    left -= rent;
    groups.push([ix("initialize_user", [[K, true, false], [K, true, true], [owner, false, false], [owner, false, false], [userState(f.address, owner), false, true], [f.address, false, true], [SYSTEM, false, false], [RENT, false, false]]), stake(owner, v)]);
  }
  for (const e of list) if (!want.has(e.owner)) {
    if (e.stake > 0n) groups.push([stake(e.owner, 0n)]);
    else if (!live && e.unclaimed === 0n) groups.push([ix("close_empty_user_state", [[K, true, false], [e.address, false, true], [f.address, false, false], [f.admin, false, true], [SYSTEM, false, false]])]);
  }
  const notes = unpaid ? [`${unpaid} LPs have no entry: the float for entries is used up.`] : [];
  for (const tx of groups.length ? await pack(K, groups) : []) {
    if (left < FEE) { notes.push("The float for tooLPin's fees is used up."); break; }
    tx.set(sign(null, tx.subarray(65), PRIVATE!), 1);
    try {
      r.txs.push(await rpc("sendTransaction", [tx.toString("base64"), { encoding: "base64", preflightCommitment: "confirmed" }], 2));
      c.fees = String(BigInt(c.fees) + FEE); left -= FEE; // ponytail: counts every accepted send, landed or not; reads fees from the chain if that matters
    } catch (e) { notes.push(`A transaction was refused: ${(e as Error).message.slice(0, 200)}`); }
  }
  r.posted = groups.length; r.note = notes.join(" ");
  save();
  return r;
}
let running = false;
/** One round for every campaign; the server calls it every 10 minutes. */
export async function rounds10() {
  if (running || !DELEGATE) return;
  running = true;
  try { for (const c of Object.values(campaigns)) logRound(await round(c).catch((e) => ({ farm: c.farm, at: Date.now(), complete: null, moved: false, lps: 0, posted: 0, txs: [], note: `Round failed: ${(e as Error).message.slice(0, 200)}` }))); }
  finally { running = false; }
}

// ---- What the site shows, and the transactions anyone may ask for
/** Pools with a stream running or about to start, from memory: cheap enough for every pool list to ask. */
export const livePools = () => [...new Set(Object.values(campaigns).filter((c) => c.live !== false && c.plan && Date.now() / 1000 < c.plan.end).map((c) => c.pool))];
export interface CampaignView {
  name: string; tvlUsd: number | null; symbol: string; priceUsd: number | null; mine: { unclaimed: string; earned: string } | null;
  farm: string; pool: string; admin: string; mint: string; decimals: number; start: number | null; end: number | null; perWeek: string; dec: number;
  total: string; released: string; left: string; lps: number; delegateOk: boolean; open: boolean; created: string;
  /** The sponsor stopped the stream before its end. */
  stopped: boolean;
}
function view(c: Campaign, f: Farm, lps: number): CampaignView {
  const now = schedule(f), s = c.plan ? { ...c.plan, rps: BigInt(c.plan.rps) } : now, dec = c.plan?.dec ?? f.dec;
  const total = s && s.end !== Infinity ? (s.rps * BigInt(s.end - s.start)) / 10n ** BigInt(dec) : 0n;
  return {
    name: c.pool, tvlUsd: null, symbol: f.mint, priceUsd: null, mine: null,
    farm: c.farm, pool: c.pool, admin: f.admin, mint: f.mint, decimals: f.decimals, start: s?.start ?? null, end: s && s.end !== Infinity ? s.end : null,
    perWeek: s ? String((s.rps * 604800n) / 10n ** BigInt(dec)) : "0", dec, total: String(total), released: String(f.issued), left: String(f.available),
    lps, delegateOk: f.delegate === DELEGATE, open: f.open, created: c.created, stopped: !now,
  };
}
/** Names and prices from CoinGecko: the pool's name and liquidity, the reward token's symbol and price. */
async function named(vs: CampaignView[]): Promise<CampaignView[]> {
  const pools = [...new Set(vs.map((v) => v.pool))], mints = [...new Set(vs.map((v) => v.mint))];
  const multi = pools.length ? await cg(`/onchain/networks/solana/pools/multi/${pools.join(",")}`, 300).catch(() => null) : null;
  const tokens = await Promise.all(mints.map((m) => cg(`/onchain/networks/solana/tokens/${m}`, 3600).catch(() => null)));
  for (const v of vs) {
    const p = multi?.data?.find((d: any) => d.attributes.address === v.pool)?.attributes, t = tokens[mints.indexOf(v.mint)]?.data?.attributes;
    Object.assign(v, { name: p?.name ?? v.pool, tvlUsd: Number(p?.reserve_in_usd) || null, symbol: t?.symbol ?? `${v.mint.slice(0, 4)}…`, priceUsd: Number(t?.price_usd) || null });
  }
  return vs;
}
/** Every campaign, or a pool's; with `owner`, what that wallet's entry holds this second. */
export async function list(pool?: string, owner?: string): Promise<CampaignView[]> {
  const mine = Object.values(campaigns).filter((c) => !pool || c.pool === pool);
  if (!mine.length) return [];
  const raw = (await rpc("getMultipleAccounts", [mine.map((c) => c.farm), { encoding: "base64" }])).value;
  const vs = await Promise.all(mine.map(async (c, i) => {
    if (!raw[i]) return null;
    const r = await fresh(readFarm(c.farm, Buffer.from(raw[i].data[0], "base64")), owner && isAddress(owner) ? owner : "");
    const v = view(c, r.farm, rounds.findLast((x) => x.farm === c.farm)?.lps ?? 0), e = r.entries[0];
    if (e) v.mine = { unclaimed: String(e.unclaimed), earned: String(e.earned) };
    return v;
  }));
  return (await named(vs.filter((v): v is CampaignView => !!v))).sort((a, b) => (b.end ?? 0) - (a.end ?? 0));
}
/** For the sponsor's form: the LPs who would earn now, the entries to pay for, and the SOL that goes with the campaign. */
export async function quote(pool: string, mint: string, days: number) {
  if (!isAddress(pool) || !isAddress(mint)) throw new HttpError(400, "Give the pool and the reward token's mint.");
  const [m, s, rent, farmRent, configRent] = await Promise.all([rpc("getAccountInfo", [mint, { encoding: "base64", dataSlice: { offset: 44, length: 1 } }]), shares(pool), rentFor(920), rentFor(8336), rentFor(2136)]);
  if (!m.value || ![TOKEN, TOKEN_2022].includes(m.value.owner)) throw new HttpError(400, "The reward mint is not a token.");
  const lps = eligible(s, []).length, entries = Math.min(2000, lps + Math.max(10, Math.ceil(lps / 2))), d = Math.min(90, Math.max(1, Number(days) || 7));
  const t = await cg(`/onchain/networks/solana/tokens/${mint}`, 3600).catch(() => null);
  return { venue: s.venue, lps, entries, rent: String(rent), farmRent: String(farmRent), configRent: String(configRent), float: String(floatFor(entries, d, rent)), decimals: Buffer.from(m.value.data[0], "base64")[0], symbol: t?.data?.attributes?.symbol ?? null };
}
export async function detail(address: string) {
  const c = campaigns[address] ?? (await register(address));
  const { farm: f, entries: es } = await fresh(await farm(address)), rent = await rentFor(920);
  const [campaign] = await named([view(c, f, es.filter((e) => e.stake > 0n).length)]);
  return {
    campaign, exclude: c.exclude, delegate: DELEGATE,
    float: { sent: c.float, entries: f.entries, rent: String(rent), fees: c.fees, left: String(BigInt(c.float) - BigInt(f.entries) * rent - BigInt(c.fees)) },
    lps: es.map((e) => ({ owner: e.owner, stake: String(e.stake), share: f.staked > 0n ? Number((e.stake * 1_000_000n) / f.staked) / 1e6 : 0, unclaimed: String(e.unclaimed), earned: String(e.earned) }))
      .sort((a, b) => b.share - a.share || Number(BigInt(b.earned) - BigInt(a.earned))),
    rounds: rounds.filter((r) => r.farm === address).slice(-30).reverse(),
  };
}
/** The LP's own harvest: everything its entry holds, to its own token account (made if missing, at the LP's cost). */
export async function claim(address: string, owner: string) {
  const f = await farm(address), t = await treasury(f.config, f.mint);
  const [tx] = await pack(owner, [[tokenAccount(owner, owner, f.mint, f.program), harvest(f, owner, owner, t)]]);
  return { transaction: tx.toString("base64") };
}
/** Anyone's harvest for every LP with something to collect: each LP's reward goes to that LP's own token account. */
export async function claimAll(address: string, payer: string) {
  const { farm: f, entries: es } = await fresh(await farm(address)), t = await treasury(f.config, f.mint);
  if (!f.open) throw new HttpError(400, "This farm's sponsor has not opened harvesting to anyone.");
  const due = es.filter((e) => e.unclaimed > 0n);
  if (!due.length) throw new HttpError(400, "No LP has anything to collect right now.");
  const txs = await pack(payer, due.map((e) => [tokenAccount(payer, e.owner, f.mint, f.program), harvest(f, payer, e.owner, t)]));
  return { transactions: txs.map((t) => t.toString("base64")), lps: due.length };
}
/** The sponsor stops the stream and takes back what has not been released. */
export async function stop(address: string, sponsor: string) {
  const f = await farm(address);
  if (f.admin !== sponsor) throw new HttpError(403, "Only the farm's sponsor can stop it.");
  const ixs = [tokenAccount(sponsor, sponsor, f.mint, f.program), setting(sponsor, f.address, 0, Buffer.concat([u64(0n), u64(0n)]))];
  if (f.available > 0n) ixs.push(ix("withdraw_reward", [[sponsor, true, true], [f.address, false, true], [f.mint, false, false], [pda(["rvault", unb58(f.address), unb58(f.mint)], FARMS), false, true],
    [pda(["authority", unb58(f.address)], FARMS), false, false], [ata(sponsor, f.mint, f.program), false, true], [FARMS, false, false], [f.program, false, false]], u64(2n ** 64n - 1n), u64(0n)));
  const [tx] = await pack(sponsor, [ixs]);
  return { transaction: tx.toString("base64") };
}
/** The sponsor names another delegate: tooLPin's key can then set no stake on this farm. */
export async function replaceDelegate(address: string, sponsor: string, to: string) {
  const f = await farm(address);
  if (f.admin !== sponsor) throw new HttpError(403, "Only the farm's sponsor can replace its delegate.");
  if (!isAddress(to)) throw new HttpError(400, "Give the new delegate's address.");
  const [tx] = await pack(sponsor, [[setting(sponsor, f.address, 23, unb58(to))]]);
  return { transaction: tx.toString("base64") };
}
