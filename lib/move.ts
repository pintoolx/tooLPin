// Prepares the transaction that moves an Orca Whirlpool position to a new range around the price. Nothing here
// signs or sends: the transaction goes to the owner's wallet unsigned, and only after the cluster has simulated
// it and the simulated result has passed the checks below. One transaction, so it happens whole or not at all:
//   1. decrease_liquidity_v2                    everything out of the old range
//   2. swap_v2, in the same pool                into the mix the new range holds at the price
//   3. reposition_liquidity_v2                  the new range, seeded with a thousandth of the liquidity
//   4. increase_liquidity_by_token_amounts_v2   the rest, sized by the program at the price it sees
// Accounts and arguments from orca-so/whirlpools at cc683ec, programs/whirlpool/src (lib.rs, instructions/v2,
// pinocchio/instructions, util/sparse_swap.rs). Fees the position has earned stay in it, to be collected as before.
import { createHash } from "node:crypto";
import { key, pda, rpc, u128, unb58 } from "./chain.js";
import { HttpError } from "./cg.js";
import { rangeAround } from "./engine.js";
import type { Move } from "./types.js";

export const ORCA = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", SYSTEM = "11111111111111111111111111111111";
export const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const WSOL = "So11111111111111111111111111111111111111112";
export const LN = Math.log(1.0001), MAX_TICK = 443636, ARRAY = 88, Q64 = 2 ** 64;
/** How far the price may run between preparing and landing, as a fraction: past it the transaction fails whole. */
export const SLIP = 0.003;
/** The most a simulated move may cost in swap fee and price impact before it is refused. */
export const MAX_COST = 0.015;

export interface Ix { program: string; keys: [address: string, signer: boolean, writable: boolean][]; data: Buffer }
export const u64 = (v: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
export const u128le = (v: bigint) => Buffer.concat([u64(v & 0xffffffffffffffffn), u64(v >> 64n)]);
export const i32 = (v: number) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
export const disc = (name: string) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
const short = (n: number) => { const out: number[] = []; for (; ; n >>= 7) { if (n > 0x7f) out.push((n & 0x7f) | 0x80); else { out.push(n); break; } } return Buffer.from(out); };
export const whole = (v: number) => BigInt(Math.max(0, Math.floor(v)));
export const tickSqrt = (t: number) => 1.0001 ** (t / 2);

/** An unsigned legacy transaction: a signature slot for each signer, left empty, then the message. `payer` signs first and pays. */
export function compile(payer: string, blockhash: string, ixs: Ix[]): Buffer {
  const meta = new Map<string, { s: boolean; w: boolean }>([[payer, { s: true, w: true }]]);
  for (const ix of ixs) {
    for (const [a, s, w] of ix.keys) { const m = meta.get(a); meta.set(a, { s: !!m?.s || s, w: !!m?.w || w }); }
    if (!meta.has(ix.program)) meta.set(ix.program, { s: false, w: false });
  }
  // Signers first, and writable before read-only within each: the header counts say where each group ends.
  const rank = (m: { s: boolean; w: boolean }) => (m.s ? 0 : 2) + (m.w ? 0 : 1);
  const keys = [...meta].sort((a, b) => rank(a[1]) - rank(b[1])), at = new Map(keys.map(([a], i) => [a, i]));
  const count = (f: (m: { s: boolean; w: boolean }) => boolean) => keys.filter(([, m]) => f(m)).length;
  const message = Buffer.concat([
    Buffer.from([count((m) => m.s), count((m) => m.s && !m.w), count((m) => !m.s && !m.w)]),
    short(keys.length), ...keys.map(([a]) => unb58(a)), unb58(blockhash), short(ixs.length),
    ...ixs.map((ix) => Buffer.concat([Buffer.from([at.get(ix.program)!]), short(ix.keys.length), Buffer.from(ix.keys.map(([a]) => at.get(a)!)), short(ix.data.length), ix.data])),
  ]);
  const signers = count((m) => m.s);
  return Buffer.concat([short(signers), Buffer.alloc(64 * signers), message]);
}

export interface Plan {
  lower: number; upper: number;
  /** The least the old range must pay out, in raw units of token A and B. */
  out: [a: bigint, b: bigint];
  swap: { aToB: boolean; amount: bigint; minOut: bigint } | null;
  /** Liquidity that sets the new range, and the most of each token the rest may take. */
  seed: bigint; max: [a: bigint, b: bigint];
  sqrtMin: bigint; sqrtMax: bigint;
  /** The liquidity the swap was taken to trade against. */
  depth: number;
}

/** The ticks of a range of log-width `width` that holds half its value in each token at the pool's price. */
function around(pool: { sqrt: bigint; tick: number; spacing: number }, width: number): [lower: number, upper: number] {
  const s = Number(pool.sqrt) / Q64, step = pool.spacing, n = Math.max(1, Math.round(width / LN / step));
  const edge = Math.floor(MAX_TICK / step) * step;
  let lower = Math.round(Math.log(rangeAround(s * s, n * step * LN, 0.5)[0]) / LN / step) * step;
  while (pool.tick < lower) lower -= step;
  while (pool.tick >= lower + n * step) lower += step;
  lower = Math.min(Math.max(lower, -edge), edge - n * step);
  const upper = lower + n * step;
  if (lower < -edge || pool.tick < lower || pool.tick >= upper) throw new HttpError(400, "That range is too wide for this pool.");
  return [lower, upper];
}

/**
 * The swap, in the pool itself, that turns `a` of token A and `b` of token B into the mix the range holds at the
 * price the swap leaves, and what is then held for certain. `s`, `lo` and `hi` are square-root prices, `depth` the
 * liquidity the swap trades against, taken to run on unchanged.
 */
export function mix(s: number, depth: number, fee: number, a: number, b: number, lo: number, hi: number, slip = SLIP) {
  if (!(depth > 0)) throw new HttpError(400, "No other liquidity sits at the price to swap against.");
  const keep = 1 - fee;
  // The swap moves the price to x, and the further it moves, the more A and the less B is held. The mismatch with the
  // range's mix at x therefore rises with x: bisect for the x where it is zero, between selling all A and all B.
  const holds = (x: number): [number, number] => (x < s ? [a - (depth * (1 / x - 1 / s)) / keep, b + depth * (s - x)] : [a + depth * (1 / s - 1 / x), b - (depth * (x - s)) / keep]);
  let low = Math.max(lo, 1 / (1 / s + (a * keep) / depth)), high = Math.min(hi, s + (b * keep) / depth);
  for (let i = 0; i < 60; i++) { const x = (low + high) / 2, [A, B] = holds(x); if (A * (x - lo) < B * (1 / x - 1 / hi)) low = x; else high = x; }
  const after = (low + high) / 2, aToB = after < s, [A, B] = holds(after), amount = aToB ? a - A : b - B, got = aToB ? B - b : A - a;
  const swap = whole(amount) > 0n ? { aToB, amount: whole(amount), minOut: whole(got * (1 - slip)) } : null;
  const have: [number, number] = [!swap ? a : aToB ? A : a + got * (1 - slip), !swap ? b : aToB ? b + got * (1 - slip) : B];
  return { after, swap, have };
}
const bound = (x: number) => BigInt(Math.floor(x * 2 ** 40)) << 24n;

/**
 * What to take out, swap and put back to move a position to a range of log-width `width` holding half its value
 * in each token at the price, as the backtest's rebalance does. Amounts are raw units; sizes are worked out on the
 * least each step can pay, so a price that runs inside SLIP leaves a little loose in the wallet and never asks
 * for more than the position held. The swap is sized as if the liquidity at the price ran on unchanged; `depth`
 * replaces that guess with what a simulated swap met.
 */
export function planMove(pool: { sqrt: bigint; liquidity: bigint; tick: number; spacing: number; fee: number }, pos: { liquidity: bigint; lower: number; upper: number }, width: number, depth?: number): Plan {
  const s = Number(pool.sqrt) / Q64, [lower, upper] = around(pool, width);
  if (lower === pos.lower && upper === pos.upper) throw new HttpError(400, "The position is already in that range.");

  const L0 = Number(pos.liquidity), lo0 = tickSqrt(pos.lower), hi0 = tickSqrt(pos.upper), inside = Math.min(Math.max(s, lo0), hi0), live = s > lo0 && s < hi0;
  // What an out-of-range position pays out does not depend on the price, so only rounding is allowed for there.
  const least = live ? 1 - SLIP : 1 - 1e-6, a = L0 * (1 / inside - 1 / hi0) * least, b = L0 * (inside - lo0) * least;
  // The swap trades against what is left at the price once this position has gone.
  const lo = tickSqrt(lower), hi = tickSqrt(upper);
  depth ??= Number(pool.liquidity) - (live ? L0 : 0);
  const { after, swap, have } = mix(s, depth, pool.fee, a, b, lo, hi);
  const seed = whole(Math.min(have[0] / (1 / after - 1 / hi), have[1] / (after - lo)) / 1000);
  if (seed < 1n) throw new HttpError(400, "The position is too small to move.");
  return { lower, upper, out: [whole(a), whole(b)], swap, seed, max: [whole(have[0] * 0.998), whole(have[1] * 0.998)], sqrtMin: bound(after * (1 - SLIP)), sqrtMax: bound(after * (1 + SLIP)), depth };
}

/**
 * The same for a position that does not exist yet: `a` of token A and `b` of token B, raw units, of which one is
 * usually nothing, go into a new range of log-width `width` around the price after one swap in the pool itself.
 */
export function planOpen(pool: { sqrt: bigint; liquidity: bigint; tick: number; spacing: number; fee: number }, a: number, b: number, width: number, depth = Number(pool.liquidity), slip = SLIP): Omit<Plan, "out" | "seed"> & { after: number } {
  const s = Number(pool.sqrt) / Q64, [lower, upper] = around(pool, width);
  const { after, swap, have } = mix(s, depth, pool.fee, a, b, tickSqrt(lower), tickSqrt(upper), slip);
  return { lower, upper, swap, max: [whole(have[0] * 0.998), whole(have[1] * 0.998)], sqrtMin: bound(after * (1 - SLIP)), sqrtMax: bound(after * (1 + SLIP)), depth, after };
}

export const ata = (owner: string, mint: string, program: string) => pda([unb58(owner), unb58(program), unb58(mint)], ATA);
export const tickArray = (pool: string, tick: number, spacing: number, offset = 0) => pda(["tick_array", unb58(pool), String((Math.floor(tick / (ARRAY * spacing)) + offset) * ARRAY * spacing)], ORCA);
/** Accounts as they are now, uncached: a transaction is sized on them. */
export async function fresh(addresses: string[]): Promise<({ owner: string; lamports: number; data: Buffer } | null)[]> {
  const result = await rpc("getMultipleAccounts", [addresses, { encoding: "base64", commitment: "confirmed" }]);
  return result.value.map((v: any) => v && { owner: v.owner, lamports: v.lamports, data: Buffer.from(v.data[0], "base64") });
}

/**
 * The transaction that moves `owner`'s position to a range around the price, and what the cluster's simulation of
 * it did. `widthPct` of w sets the range from price / (1 + w%) to price x (1 + w%), as the pool page's ranges are;
 * without it the position keeps its width.
 */
export async function prepareMove(owner: string, position: string, widthPct?: number): Promise<Move> {
  const [pos] = await fresh([position]);
  if (pos?.owner !== ORCA || pos.data.length !== 216) throw new HttpError(400, "Not an Orca Whirlpool position. Moves are prepared for Orca positions only.");
  const pool = key(pos.data, 8), nft = key(pos.data, 40), held = { liquidity: u128(pos.data, 72), lower: pos.data.readInt32LE(88), upper: pos.data.readInt32LE(92) };
  if (held.liquidity === 0n) throw new HttpError(400, "The position holds no liquidity.");
  const width = widthPct === undefined ? (held.upper - held.lower) * LN : 2 * Math.log(1 + widthPct / 100);
  if (!(width > 0)) throw new HttpError(400, "The range must be wider than 0%.");
  const holders = await rpc("getTokenAccountsByOwner", [owner, { mint: nft }, { encoding: "jsonParsed" }]);
  const nftAccount: string | undefined = holders.value.find((x: any) => x.account.data.parsed.info.tokenAmount.amount === "1")?.pubkey;
  if (!nftAccount) throw new HttpError(400, "This wallet does not hold that position.");

  const [w] = await fresh([pool]);
  if (!w) throw new HttpError(502, "The pool account could not be read.");
  const spacing = w.data.readUInt16LE(41), fee = w.data.readUInt16LE(45) / 1e6;
  const mintA = key(w.data, 101), vaultA = key(w.data, 133), mintB = key(w.data, 181), vaultB = key(w.data, 213);
  const [mA, mB] = await fresh([mintA, mintB]);
  if (!mA || !mB) throw new HttpError(502, "The pool's token mints could not be read.");
  const progA = mA.owner, progB = mB.owner, decimalsA = mA.data[44], decimalsB = mB.data[44];
  const ownerA = ata(owner, mintA, progA), ownerB = ata(owner, mintB, progB);
  const blockhash: string = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash;

  const sA = 10 ** decimalsA, sB = 10 ** decimalsB, px = (sqrt: number) => (sqrt * sqrt * sA) / sB;
  const amounts = (L: number, s: number, lower: number, upper: number): [number, number] => { const x = Math.min(Math.max(s, tickSqrt(lower)), tickSqrt(upper)); return [(L * (1 / x - 1 / tickSqrt(upper))) / sA, (L * (x - tickSqrt(lower))) / sB]; };
  const liquidity = (lower: string, upper: string): Ix["keys"] => [[pool, false, true], [progA, false, false], [progB, false, false], [MEMO, false, false], [owner, true, false], [position, false, true], [nftAccount, false, false],
    [mintA, false, false], [mintB, false, false], [ownerA, false, true], [ownerB, false, true], [vaultA, false, true], [vaultB, false, true], [lower, false, true], [upper, false, true]];
  const open = (account: string, mint: string, program: string): Ix => ({ program: ATA, keys: [[owner, true, true], [account, false, true], [owner, false, false], [mint, false, false], [SYSTEM, false, false], [program, false, false]], data: Buffer.from([1]) });
  const close = (account: string, program: string): Ix => ({ program, keys: [[account, false, true], [owner, false, true], [owner, true, false]], data: Buffer.from([9]) });

  /** Reads the pool and the wallet as they are now, plans on that, builds the transaction and has the cluster simulate it. */
  const attempt = async (depth?: number) => {
    const [now, accA, accB, me] = await fresh([pool, ownerA, ownerB, owner]);
    if (!now) throw new HttpError(502, "The pool account could not be read.");
    const state = { sqrt: u128(now.data, 65), liquidity: u128(now.data, 49), tick: now.data.readInt32LE(81), spacing, fee }, s0 = Number(state.sqrt) / Q64;
    const plan = planMove(state, held, width, depth);
    const arrays = { oldLower: tickArray(pool, held.lower, spacing), oldUpper: tickArray(pool, held.upper, spacing), newLower: tickArray(pool, plan.lower, spacing), newUpper: tickArray(pool, plan.upper, spacing) };
    const ixs: Ix[] = [];
    // Token accounts the wallet lacks are opened; one opened for wrapped SOL is closed at the end, which unwraps it.
    if (!accA) ixs.push(open(ownerA, mintA, progA));
    if (!accB) ixs.push(open(ownerB, mintB, progB));
    ixs.push({ program: ORCA, keys: liquidity(arrays.oldLower, arrays.oldUpper), data: Buffer.concat([disc("decrease_liquidity_v2"), u128le(held.liquidity), u64(plan.out[0]), u64(plan.out[1]), Buffer.from([0])]) });
    if (plan.swap) {
      // The three arrays the program walks in this direction (get_start_tick_indexes in util/sparse_swap.rs).
      const span = ARRAY * spacing, base = Math.floor(state.tick / span) * span;
      const offsets = plan.swap.aToB ? [0, -1, -2] : state.tick + spacing >= base + span ? [1, 2, 3] : [0, 1, 2];
      ixs.push({ program: ORCA, keys: [[progA, false, false], [progB, false, false], [MEMO, false, false], [owner, true, false], [pool, false, true], [mintA, false, false], [mintB, false, false], [ownerA, false, true], [vaultA, false, true], [ownerB, false, true], [vaultB, false, true],
        ...offsets.map((o): Ix["keys"][number] => [tickArray(pool, state.tick, spacing, o), false, true]), [pda(["oracle", unb58(pool)], ORCA), false, true]],
        data: Buffer.concat([disc("swap_v2"), u64(plan.swap.amount), u64(plan.swap.minOut), u128le(0n), Buffer.from([1, plan.swap.aToB ? 1 : 0, 0])]) });
    }
    const keys = liquidity(arrays.newLower, arrays.newUpper);
    ixs.push({ program: ORCA, keys: [...keys.slice(0, 5), [owner, true, true], ...keys.slice(5, 13), [arrays.oldLower, false, true], [arrays.oldUpper, false, true], ...keys.slice(13), [SYSTEM, false, false]],
      data: Buffer.concat([disc("reposition_liquidity_v2"), i32(plan.lower), i32(plan.upper), Buffer.from([0]), u128le(plan.seed), u64(0n), u64(0n), u64(plan.max[0]), u64(plan.max[1]), Buffer.from([0])]) });
    ixs.push({ program: ORCA, keys, data: Buffer.concat([disc("increase_liquidity_by_token_amounts_v2"), Buffer.from([0]), u64(plan.max[0]), u64(plan.max[1]), u128le(plan.sqrtMin), u128le(plan.sqrtMax), Buffer.from([0])]) });
    if (!accA && mintA === WSOL) ixs.push(close(ownerA, progA));
    if (!accB && mintB === WSOL) ixs.push(close(ownerB, progB));

    const tx = compile(owner, blockhash, ixs);
    if (tx.length > 1232) throw new HttpError(400, "This move does not fit in one transaction.");
    const sim = (await rpc("simulateTransaction", [tx.toString("base64"), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: [pool, position, ownerA, ownerB, owner] } }])).value;
    if (sim.err === "AccountNotFound" || sim.err === "InvalidAccountForFee") throw new HttpError(400, "This address cannot pay for a transaction: it is a program's account or holds no SOL, not an ordinary wallet.");
    if (sim.err) {
      // ponytail: a range whose tick arrays nobody has opened yet is refused; opening them costs rent, add it if asked for.
      const [low, high] = await fresh([arrays.newLower, arrays.newUpper]);
      if (low?.owner !== ORCA || high?.owner !== ORCA) throw new HttpError(400, "No position has used that part of the pool's price range yet, and opening it is not supported. Try a narrower range.");
      const log: string = (sim.logs ?? []).filter((l: string) => /error|failed|exceed|insufficient/i.test(l)).at(-1) ?? JSON.stringify(sim.err);
      throw new HttpError(400, `The cluster's simulation of this move failed, so nothing was prepared: ${log.replace(/^Program log: /, "").slice(0, 200)}`);
    }
    const post = sim.accounts.map((x: any) => x && { lamports: x.lamports as number, data: Buffer.from(x.data[0], "base64") });
    if (post[1].data.readInt32LE(88) !== plan.lower || post[1].data.readInt32LE(92) !== plan.upper) throw new HttpError(502, "The simulated position did not end in the planned range, so nothing was prepared.");
    const tokens = (d: Buffer | undefined) => (d && d.length >= 72 ? d.readBigUInt64LE(64) : 0n);
    // Rent paid for token accounts this leaves open. It is reported apart from the swap's cost: the wallet gets it back by closing them.
    const rent: number = [accA, accB].reduce((sum, was, i) => sum + (!was && post[2 + i] ? post[2 + i].lamports : 0), 0);
    // Wrapped SOL in an account opened and closed here comes back as SOL, so it shows in the wallet's lamports, less that rent.
    const delta = (i: number, was: typeof accA, mint: string) => (!was && mint === WSOL ? BigInt(post[4].lamports - me!.lamports + rent) : tokens(post[i]?.data) - tokens(was?.data));
    const s1 = Number(u128(post[0].data, 65)) / Q64, before = amounts(Number(held.liquidity), s0, held.lower, held.upper), after = amounts(Number(u128(post[1].data, 72)), s1, plan.lower, plan.upper);
    const loose: [number, number] = [Number(delta(2, accA, mintA)) / sA, Number(delta(3, accB, mintB)) / sB];
    // Valued at the price before the swap: the swap's own push on the price is a cost, not a gain.
    const worth = (x: [number, number]) => x[0] * px(s0) + x[1];
    return { plan, tx, s0, s1, before, after, loose, rent, cost: 1 - (worth(after) + worth(loose)) / worth(before), left: worth(loose) / worth(before) };
  };
  let best = await attempt();
  // The slippage margins alone leave about 0.4% loose. More than that means the swap crossed ticks the plan could not
  // see, or the price moved between the read and the simulation. Try again on a fresh read, twice at most, with the
  // depth the last simulated swap met when that reading is believable, and keep whichever leaves least in the wallet.
  for (let i = 0, last = best; i < 2 && best.left > 0.006; i++) {
    const swap = last.plan.swap, met = swap ? (Number(swap.amount) * (1 - fee)) / (swap.aToB ? 1 / last.s1 - 1 / last.s0 : last.s1 - last.s0) : 0;
    const again = await attempt(met > 0.5 * last.plan.depth && met < 2 * last.plan.depth ? met : undefined).catch(() => null);
    if (!again) break;
    if ((last = again).left < best.left) best = again;
  }
  const { plan, tx, s1, before, after, loose, rent, cost } = best, swap = plan.swap, got = swap?.aToB ? 1 : 0; // got: the token the swap pays out
  if (!(cost <= MAX_COST)) throw new HttpError(400, `The simulated move loses ${(cost * 100).toFixed(1)}% of the position to the swap, so nothing was prepared. The pool is too thin at the price for a position this size.`);
  return {
    position, pool, mintA, mintB, decimalsA, decimalsB, transaction: tx.toString("base64"),
    price: px(s1), from: [px(tickSqrt(held.lower)), px(tickSqrt(held.upper))], to: [px(tickSqrt(plan.lower)), px(tickSqrt(plan.upper))],
    before, swap: swap && { sell: swap.aToB ? "A" : "B", amount: Number(swap.amount) / (swap.aToB ? sA : sB), receive: after[got] + loose[got] - before[got] },
    after, loose, cost, rentLamports: rent, slip: SLIP,
  };
}
