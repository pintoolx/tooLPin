// Prepares the transaction that opens a new liquidity position from one token the wallet holds. As with a move,
// nothing here signs for the wallet or sends: the transaction is handed over only after the cluster has simulated it,
// and what the simulation's own token transfers show is what is reported. One transaction, whole or not at all:
//   1. swap, in the pool itself        part of the token paid in, into the pool's other token
//   2. open the position               in the range asked for
//   3. add liquidity                   sized by the program at the price it sees
// A position's address on Orca is made from a new mint, and that mint has to sign once to exist. Its key is made for
// this one transaction, in the visitor's browser when the page asks, and controls nothing afterwards.
// Orca accounts and arguments from orca-so/whirlpools at cc683ec (instructions/open_position_with_token_extensions.rs
// and what lib/move.ts cites).
import { generateKeyPairSync, sign } from "node:crypto";
import { b58, key, pda, rpc, u128, unb58 } from "./chain.js";
import { HttpError } from "./cg.js";
import { candles } from "./data.js";
import { cleanVol, YEAR } from "./engine.js";
import { ATA, ARRAY, type Ix, LN, MAX_COST, MEMO, ORCA, Q64, SLIP, SYSTEM, TOKEN, TOKEN_2022, WSOL, ata, compile, disc, fresh, i32, mix, planOpen, tickArray, tickSqrt, u128le, u64, whole } from "./move.js";
import type { Open } from "./types.js";

const ORCA_NFT_AUTH = "3axbTs2z5GBy6usVbNVoqEgZMng3vZvMnAoX29BFfwhr", RENT = "SysvarRent111111111111111111111111111111111";
const RAYDIUM_CLMM = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", BYREAL = "REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2", PANCAKE = "HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq";
const DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", DLMM_EVENTS = "D1ZN9Wj1fRSUQfCjhvnu1hqDMT7hzjzBBpi12nVniYD6";
const CPMM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", AMM_V4 = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", PUMPSWAP = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const PYTH_PUSH = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT", DAMM_V1 = "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB", METEORA_VAULT = "24Uqj9JCLxUeoC3hGfh5W3s9FM9uCHDS2SG3LYwBpyTi";
const DAMM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", DAMM_AUTHORITY = "HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC", DAMM_EVENTS = "3rmHSu74h1ZcmAisVcWerTCiRDQbUrBKmcwptYGjHfet";
const BUDGET = "ComputeBudget111111111111111111111111111111";
/** SetComputeUnitLimit. */
const limit = (units: number): Ix => { const d = Buffer.alloc(5); d[0] = 2; d.writeUInt32LE(units, 1); return { program: BUDGET, keys: [], data: d }; };
/**
 * Errors, by program, of a swap that ran past the tick arrays named for it (and Anchor's AccountNotEnoughKeys, 0xbbd,
 * for any program), and of a swap that paid out less than planned. The forks number their errors differently.
 */
const PAST: Record<string, string[]> = { [RAYDIUM_CLMM]: ["0x1787"], [PANCAKE]: ["0x178b"], [BYREAL]: ["0x178b"] };
const SHORT: Record<string, string[]> = { [ORCA]: ["0x1794"], [RAYDIUM_CLMM]: ["0x1782"], [PANCAKE]: ["0x1786"], [BYREAL]: ["0x1786"] };
const i32be = (v: number) => { const b = Buffer.alloc(4); b.writeInt32BE(v); return b; };
const i64 = (v: number) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); return b; };
const NO_ARRAYS = "No position has used that part of this pool's price range yet, and opening it costs rent tooLPin does not ask for. Try a narrower range.";
/**
 * How far, as a fraction of the price, the price may run the wrong way before an opening sized on one token fails.
 * It is the pool's own one-minute moves over the last day, scaled to the TRIP seconds between the page's last
 * simulation and the landing (the page prepares again when the visitor presses sign), Z deviations out: about one
 * opening in ten fails whole in the wallet's check. Never under FLOOR, which a dollar pair's price bounces across in
 * a minute; 0.1% when there are no candles. Measured on 2026-12-07: SOL/USDC moved up more than 0.1% in 20% of minutes,
 * two dollar pairs never more than 0.022%.
 */
const TRIP = 20, Z = 1.3, FLOOR = 0.0002;
const band = (pool: string) => candles(pool, "minute", "1", 1).then((c) => cleanVol(c.candles), () => null)
  .then((vol) => Math.max(FLOOR, vol == null ? 0.001 : Z * vol * Math.sqrt(TRIP / YEAR)));
/** Token A and token B per unit of liquidity at square-root price `x` in a range from `lo` to `hi`. */
const per = (x: number, lo: number, hi: number): [number, number] => { const y = Math.min(Math.max(x, lo), hi); return [1 / y - 1 / hi, y - lo]; };

/**
 * Raydium CLMM and the two programs forked from it, which share its accounts and instructions: swap_v2, then
 * open_position_with_token22_nft sized by the program. Layouts, seeds and the differences between the three are from
 * raydium-io/raydium-clmm at 6d7a0f8, the on-chain IDLs of the forks and mainnet transactions, as gathered on 2026-12-07.
 */
const raydium = (program: string, name: string) => async (pool: string, w: Buffer): Promise<Venue> => {
  const config = key(w, 9), mintA = key(w, 73), mintB = key(w, 105), vaultA = key(w, 137), vaultB = key(w, 169), observation = key(w, 201), spacing = w.readUInt16LE(235);
  const [cfg] = await fresh([config]);
  if (!cfg) throw new HttpError(502, "The pool's fee settings could not be read.");
  const byreal = program === BYREAL, pancake = program === PANCAKE;
  // Byreal may set a pool's own fee over its config's.
  const fee = (byreal && w.readUInt32LE(393) ? w.readUInt32LE(393) : cfg.data.readUInt32LE(47)) / 1e6;
  const N = 60 * spacing, start = (t: number) => Math.floor(t / N) * N;
  const array = (at: number) => pda(["tick_array", unb58(pool), i32be(at)], program);
  return {
    name, mintA, mintB, fee, signs: true,
    async build(q) {
      const [[now], hold] = await Promise.all([fresh([pool]), byreal ? SLIP : band(pool)]);
      if (!now) throw new HttpError(502, "The pool account could not be read.");
      const d = now.data;
      if (d[389] & 0x11) throw new HttpError(400, "This pool is paused for new positions or for swaps.");
      // A Byreal pool with its dynamic fee on swaps only through swap_v3_dyn, which reads each token's Pyth price at the
      // address made from the feed id the pool holds (shard 0 of the push oracle), token 0's first whatever the
      // direction. A stale price is not refused: the oracle's part of the fee is then left out. From simulations of
      // both such listed pools on 2026-12-07; the deployed program is ahead of the public source.
      const oracles: Ix["keys"] = byreal && d[1096] & 0x10 ? [1112, 1144].map((at) => [pda([Buffer.from([0, 0]), d.subarray(at, at + 32)], PYTH_PUSH), false, false]) : [];
      const state = { sqrt: u128(d, 253), liquidity: u128(d, 237), tick: d.readInt32LE(269), spacing, fee }, payA = q.a > 0, paid = payA ? q.a : q.b;
      // Raydium and PancakeSwap size the position on one token, at the price they see, and take what that needs of the
      // other up to a ceiling. Here the one is what the swap pays out and the other is what is left of the amount paid,
      // so the swap is planned on a little less than the amount: what is held back covers the price running `hold` the
      // wrong way before the transaction lands, and stays in the wallet otherwise. The narrower the range, the more a
      // small move changes the mix it needs, so the more is held back. The swap's least payout is the same `hold`
      // short, since a price that ran further fails the opening anyway. Byreal sizes on both, like Orca.
      const plans = (budget: number) => planOpen(state, payA ? budget : 0, payA ? 0 : budget, q.width, q.depth, hold);
      // The token the swap pays out is all put in, less a hair for the program's rounding.
      const base = (pl: ReturnType<typeof planOpen>) => (pl.swap ? whole(Number(pl.swap.minOut) * 0.9999) : pl.max[payA ? 1 : 0]);
      let budget = paid, plan = plans(budget);
      for (let i = 0; !byreal && i < 4; i++) {
        const lo = tickSqrt(plan.lower), hi = tickSqrt(plan.upper), [perA, perB] = per(plan.after * Math.sqrt(payA ? 1 - hold : 1 + hold), lo, hi);
        if (!(perA > 0 && perB > 0)) throw new HttpError(400, "That range is too narrow for the price to stay inside it while the transaction lands.");
        const got = Number(base(plan)), need = payA ? (got / perB) * perA : (got / perA) * perB, total = Number(plan.swap?.amount ?? 0n) + need;
        if (total <= paid) break;
        budget *= (paid / total) * 0.999;
        plan = plans(budget);
      }
      const sold = plan.swap?.amount ?? 0n, rest = BigInt(paid) - sold;
      const max: [bigint, bigint] = byreal ? plan.max : payA ? [rest, base(plan)] : [base(plan), rest];
      const lowStart = start(plan.lower), highStart = start(plan.upper), lower = array(lowStart), upper = array(highStart);
      const extension = pda(["pool_tick_array_bitmap_extension", unb58(pool)], program);
      const [l, u, ext] = await fresh([lower, upper, extension]);
      // Byreal's arrays are small and grow as ticks are used, so opening one costs little; Raydium's and PancakeSwap's cost 0.05 SOL each.
      if (!byreal && (l?.owner !== program || u?.owner !== program)) throw new HttpError(400, NO_ARRAYS);
      const created = new Set([lower, upper].filter((a, i) => [l, u][i]?.owner !== program)).size;
      // Which arrays are in use: the pool's own bitmap covers arrays starting within 512 arrays of zero, an extension
      // account the rest (states/pool.rs and states/tickarray_bitmap_extension.rs).
      const T = 512 * N, inside = (at: number) => at >= -T && at < T;
      const used = (at: number) => {
        if (inside(at)) { const i = at / N + 512; return (d[904 + (i >> 3)] >> (i & 7)) & 1; }
        const a = Math.abs(at), k = Math.floor(a / T) - 1 - (at < 0 && a % T === 0 ? 1 : 0), r = (a % T) / N, b = at < 0 && r ? 512 - r : r;
        return k >= 0 && k < 14 && ext ? (ext.data[(at < 0 ? 936 : 40) + 64 * k + (b >> 3)] >> (b & 7)) & 1 : 0;
      };
      const ixs: Ix[] = [];
      if (plan.swap) {
        // The array holding the price if it is in use, then the next ones in use in the swap's direction.
        const found: number[] = [];
        for (let at = start(state.tick); Math.abs(at) <= 443636 + N && found.length < q.arrays; at += plan.swap.aToB ? -N : N) if (used(at)) found.push(at);
        if (!found.length) throw new HttpError(400, "No liquidity was found in the swap's direction, so nothing was prepared.");
        const [inAcc, outAcc, inVault, outVault, inMint, outMint] = plan.swap.aToB ? [q.ownerA, q.ownerB, vaultA, vaultB, mintA, mintB] : [q.ownerB, q.ownerA, vaultB, vaultA, mintB, mintA];
        // The extension goes before the arrays when the swap reaches past the pool's own bitmap.
        const reach = found.every(inside) && inside(start(state.tick)) ? [] : [extension];
        ixs.push({ program, keys: [[q.owner, true, false], [config, false, false], [pool, false, true], [inAcc, false, true], [outAcc, false, true], [inVault, false, true], [outVault, false, true], [observation, false, true],
          [TOKEN, false, false], [TOKEN_2022, false, false], [MEMO, false, false], [inMint, false, false], [outMint, false, false], ...[...reach, ...found.map(array)].map((a): Ix["keys"][number] => [a, false, true]), ...oracles],
          data: Buffer.concat([disc(oracles.length ? "swap_v3_dyn" : "swap_v2"), u64(plan.swap.amount), u64(plan.swap.minOut), u128le(0n), Buffer.from([1])]) });
      }
      const personal = pda(["position", unb58(q.signer)], program);
      // Raydium and Byreal no longer read the protocol position, and a key already in the transaction takes its place; PancakeSwap still creates it.
      const protocol = pancake ? pda(["position", unb58(pool), i32be(plan.lower), i32be(plan.upper)], program) : pool;
      ixs.push({ program, keys: [[q.owner, true, true], [q.owner, false, false], [q.signer, true, true], [ata(q.owner, q.signer, TOKEN_2022), false, true], [pool, false, true], [protocol, false, pancake], [lower, false, true], [upper, false, true], [personal, false, true],
        [q.ownerA, false, true], [q.ownerB, false, true], [vaultA, false, true], [vaultB, false, true], [RENT, false, false], [SYSTEM, false, false], [TOKEN, false, false], [ATA, false, false], [TOKEN_2022, false, false], [mintA, false, false], [mintB, false, false],
        ...(inside(lowStart) && inside(highStart) ? [] : [[extension, false, true] as Ix["keys"][number]])],
        // Liquidity 0 with a base token: the program sizes the position on that token. Byreal ignores the flag and sizes on both.
        data: Buffer.concat([disc("open_position_with_token22_nft"), i32(plan.lower), i32(plan.upper), i32(lowStart), i32(highStart), u128le(0n), u64(max[0]), u64(max[1]), Buffer.from([0]), byreal ? Buffer.from([0]) : Buffer.from([1, payA ? 0 : 1])]) });
      return {
        ixs, swapAt: plan.swap ? 0 : null, addAt: [ixs.length - 1], range: [tickSqrt(plan.lower), tickSqrt(plan.upper)], s0: Number(state.sqrt) / Q64, depth: plan.depth, watch: [pool, personal], slip: hold,
        // Byreal opens a tick array nobody has used yet; its rent stays with the pool's array, not with the position.
        note: byreal && created ? `This opening also opens ${created === 1 ? "a part" : "two parts"} of the pool's price range no position has used yet, about 0.0026 SOL each, counted in the rent; closing the position does not return that part.` : undefined,
        verify([w1, p]) {
          if (!w1 || !p || p.readInt32LE(73) !== plan.lower || p.readInt32LE(77) !== plan.upper || u128(p, 81) === 0n) throw new HttpError(502, "The simulated position did not end in the planned range, so nothing was prepared.");
          return { s1: Number(u128(w1, 253)) / Q64 };
        },
      };
    },
  };
};

/** What a venue needs to know to build its instructions: who pays, with what, and into which range. */
interface Ask {
  owner: string; ownerA: string; ownerB: string; progA: string; progB: string;
  /** Raw units of each token the wallet puts in. */
  a: number; b: number;
  /** Log-width of the range, for venues that take one. */
  width: number;
  /** The address that signs once besides the owner, for venues whose positions need one. */
  signer: string;
  /** The liquidity an earlier simulated swap met, to size the next try on. */
  depth?: number;
  /** The most tick or bin arrays the swap may name. */
  arrays: number;
  /** What `ix`, a swap, pays into `account` when the cluster simulates it alone, and the accounts in `read` after it. */
  probe(ix: Ix, account: string, read: string[]): Promise<{ amount: number; accounts: (Buffer | null)[] }>;
}
interface Built {
  ixs: Ix[];
  /** Which of `ixs` is the swap, and which add the liquidity. */
  swapAt: number | null; addAt: number[];
  /** The range as square-root prices in raw units, or null where liquidity covers every price. */
  range: [number, number] | null;
  /** Square-root price the plan was made at, and the liquidity the swap was sized against. */
  s0: number; depth: number;
  /** Accounts to read back from the simulation, and the check that they hold the position that was planned. */
  watch: string[]; verify(post: (Buffer | null)[]): { s1: number };
  /** When the simulation fails, a plainer reason than the program's own (`log`, its last error line), if there is one. */
  why?(log: string): Promise<string | null>;
  /** How far the price may run before the transaction lands, where it is not SLIP. */
  slip?: number;
  /** Set when the transaction may need more computation than the cluster grants by default. */
  units?: boolean;
  /** Anything the preview should say about this venue's position, such as a range cut short. */
  note?: string;
}
interface Venue { name: string; mintA: string; mintB: string; fee: number; signs: boolean; build(ask: Ask): Promise<Built> }

const paused = () => new HttpError(400, "This pool is paused, so no position can be opened in it now.");
const amount = (d: Buffer | null | undefined) => (d && d.length >= 72 ? Number(d.readBigUInt64LE(64)) : 0);
/** How far the square-root price may run before the transaction lands, for pools over every price: 0.3% of the price. */
const FULL = SLIP / 2;

/**
 * Pools whose liquidity is a share of two reserves over every price, bought with an LP token: Raydium CPMM, Raydium
 * AMM v4, PumpSwap and Meteora DAMM v1. The swap is first sized as for any full-range pool; the cluster says what it
 * pays and where it leaves the reserves, and one step corrects the swap so what is held matches the ratio the deposit
 * takes. The deposit is then the largest share of the reserves both tokens cover, less FULL for the price moving
 * before it lands.
 */
async function share(q: Ask, o: {
  /** A first guess; the correction does not depend on it. */
  fee: number;
  /** The accounts the reserves are read from, before and after the swap. */
  read: string[];
  /** Reserves of token A and B: those the swap prices on, and those the deposit divides by. */
  reserves(acc: (Buffer | null)[]): { swap: [number, number]; deposit: [number, number] };
  swap(amount: bigint, minOut: bigint): Ix;
  /** The deposit of `fit` times the deposit reserves, from at most `has` of each token. */
  deposit(fit: number, has: [bigint, bigint], acc: (Buffer | null)[]): Ix;
  lpMint: string; lpProgram: string;
  /** A stable curve, whose price is not the ratio of its reserves. */
  stable?: boolean;
}): Promise<Built> {
  const [lp, ...now] = await fresh([ata(q.owner, o.lpMint, o.lpProgram), ...o.read]), before = amount(lp?.data);
  const [ra, rb] = o.reserves(now.map((x) => x?.data ?? null)).swap, payA = q.a > 0, paid = payA ? q.a : q.b, out = payA ? q.ownerB : q.ownerA;
  const probe = async (n: bigint) => { const p = await q.probe(o.swap(n, 1n), out, o.read); return { got: p.amount, acc: p.accounts, r: o.reserves(p.accounts).deposit }; };
  let s0 = Math.sqrt(rb / ra);
  if (o.stable) {
    // A stable curve's price is what a two-hundredth of the amount pays, before the fee.
    const n = Math.max(1, Math.floor(paid / 200)), m = (await probe(BigInt(n))).got / n / (1 - o.fee);
    s0 = Math.sqrt(payA ? m : 1 / m);
  }
  let sell = mix(s0, Math.sqrt(ra * rb), o.fee, q.a, q.b, 0, Infinity).swap?.amount ?? 0n;
  if (!(sell > 0n)) throw new HttpError(400, "That amount is too small to split between the pool's two tokens.");
  let p = await probe(sell);
  const held = (n: bigint, got: number): [number, number] => (payA ? [paid - Number(n), got] : [got, paid - Number(n)]);
  // Newton's steps on "what is held, in the deposit's ratio": selling d more moves d across at the price the swap paid.
  // One does on a constant-product pool; a stable pool far from balance takes a second.
  for (let i = 0; i < 2; i++) {
    const r = p.r[1] / p.r[0], m = p.got / Number(sell), [hA, hB] = held(sell, p.got), d = payA ? (hA * r - hB) / (m + r) : (hB - hA * r) / (1 + r * m);
    if (!(Math.abs(d) > paid * 0.0005 && Number(sell) + d > 0 && Number(sell) + d < paid)) break;
    p = await probe((sell = BigInt(Math.floor(Number(sell) + d))));
  }
  const [hA, hB] = held(sell, p.got), fit = Math.min(hA / p.r[0], hB / p.r[1]) * (1 - FULL);
  const lpAccount = ata(q.owner, o.lpMint, o.lpProgram), minOut = (BigInt(p.got) * BigInt(Math.round((1 - SLIP) * 1e6))) / 1_000_000n;
  const ixs: Ix[] = [
    { program: ATA, keys: [[q.owner, true, true], [lpAccount, false, true], [q.owner, false, false], [o.lpMint, false, false], [SYSTEM, false, false], [o.lpProgram, false, false]], data: Buffer.from([1]) },
    o.swap(sell, minOut),
    o.deposit(fit, [BigInt(Math.floor(hA)), BigInt(Math.floor(hB))], p.acc),
  ];
  return {
    ixs, swapAt: 1, addAt: [2], range: null, s0, depth: 0, watch: [lpAccount, ...o.read],
    verify([l, ...acc]) {
      if (!(amount(l) > before)) throw new HttpError(502, "The simulation did not credit the wallet with the pool's LP token, so nothing was prepared.");
      const [a, b] = o.reserves(acc).swap;
      // ponytail: a stable pool's price barely moves for one opening, so the price before stands for after.
      return { s1: o.stable ? s0 : Math.sqrt(b / a) };
    },
  };
}

/** Raydium CPMM: swap_base_input, then deposit for an exact LP amount (raydium-io/raydium-cp-swap, as gathered on 2026-12-07). */
async function cpmm(pool: string, w: Buffer): Promise<Venue> {
  const AUTH = "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL", config = key(w, 8), vaultA = key(w, 72), vaultB = key(w, 104), lpMint = key(w, 136), mintA = key(w, 168), mintB = key(w, 200), observation = key(w, 296);
  return {
    name: "Raydium CPMM", mintA, mintB, fee: 0.0025, signs: false,
    async build(q) {
      if (w[329] & 0b101 || Number(w.readBigUInt64LE(373)) > Date.now() / 1000) throw paused();
      // Vault balances less the fees the pool owes out of them (states/pool.rs, vault_amount_without_fee).
      const reserves = ([p, a, b]: (Buffer | null)[]) => {
        const f = (o: number) => (p ? Number(p.readBigUInt64LE(o)) : 0), r: [number, number] = [amount(a) - f(341) - f(357) - f(397), amount(b) - f(349) - f(365) - f(405)];
        return { swap: r, deposit: r };
      };
      return share(q, {
        fee: 0.0025, read: [pool, vaultA, vaultB], reserves, lpMint, lpProgram: TOKEN,
        swap: (n, min) => {
          const [inAcc, outAcc, inV, outV, inP, outP, inM, outM] = q.a > 0 ? [q.ownerA, q.ownerB, vaultA, vaultB, q.progA, q.progB, mintA, mintB] : [q.ownerB, q.ownerA, vaultB, vaultA, q.progB, q.progA, mintB, mintA];
          return { program: CPMM, keys: [[q.owner, true, false], [AUTH, false, false], [config, false, false], [pool, false, true], [inAcc, false, true], [outAcc, false, true], [inV, false, true], [outV, false, true], [inP, false, false], [outP, false, false], [inM, false, false], [outM, false, false], [observation, false, true]],
            data: Buffer.concat([disc("swap_base_input"), u64(n), u64(min)]) };
        },
        deposit: (fit, [a, b], [p]) => ({ program: CPMM, keys: [[q.owner, true, false], [AUTH, false, false], [pool, false, true], [ata(q.owner, lpMint, TOKEN), false, true], [q.ownerA, false, true], [q.ownerB, false, true], [vaultA, false, true], [vaultB, false, true],
          [TOKEN, false, false], [TOKEN_2022, false, false], [mintA, false, false], [mintB, false, false], [lpMint, false, true]],
          // The LP supply the program divides by is the pool's own count, not the mint's.
          data: Buffer.concat([disc("deposit"), u64(BigInt(Math.floor(fit * Number(p!.readBigUInt64LE(333))))), u64(a), u64(b)]) }),
      });
    },
  };
}

/** Raydium AMM v4: SwapBaseInV2 (8 accounts), then the 11-account Deposit; no OpenBook accounts (raydium-io/raydium-amm, as gathered on 2026-12-07). */
async function ammV4(pool: string, w: Buffer): Promise<Venue> {
  const AUTH = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", vaultA = key(w, 336), vaultB = key(w, 368), mintA = key(w, 400), mintB = key(w, 432), lpMint = key(w, 464), target = key(w, 592);
  const fee = Number(w.readBigUInt64LE(176)) / Number(w.readBigUInt64LE(184));
  return {
    name: "Raydium AMM v4", mintA, mintB, fee, signs: false,
    async build(q) {
      if (![1, 6, 7].includes(Number(w.readBigUInt64LE(0)))) throw paused();
      if (Number(w.readBigUInt64LE(8)) !== 254) throw new HttpError(400, "This pool's authority is not the one tooLPin knows, so nothing was prepared. Open it on Raydium's own site.");
      // Vault balances less the profit the pool has yet to take (math.rs, calc_total_without_take_pnl_no_orderbook).
      const reserves = ([p, a, b]: (Buffer | null)[]) => {
        const r: [number, number] = [amount(a) - (p ? Number(p.readBigUInt64LE(192)) : 0), amount(b) - (p ? Number(p.readBigUInt64LE(200)) : 0)];
        return { swap: r, deposit: r };
      };
      return share(q, {
        fee, read: [pool, vaultA, vaultB], reserves, lpMint, lpProgram: TOKEN,
        swap: (n, min) => ({ program: AMM_V4, keys: [[TOKEN, false, false], [pool, false, true], [AUTH, false, false], [vaultA, false, true], [vaultB, false, true], ...(q.a > 0 ? [[q.ownerA, false, true], [q.ownerB, false, true]] : [[q.ownerB, false, true], [q.ownerA, false, true]]) as Ix["keys"], [q.owner, true, false]],
          data: Buffer.concat([Buffer.from([16]), u64(n), u64(min)]) }),
        // The deposit takes all of token A it is given and works out token B, up to the second figure. Before it does,
        // the program books the pool's profit, which moves the ratio by a few parts in a million; FULL covers that.
        deposit: (fit, [, b], acc) => ({ program: AMM_V4, keys: [[TOKEN, false, false], [pool, false, true], [AUTH, false, false], [target, false, true], [lpMint, false, true], [vaultA, false, true], [vaultB, false, true],
          [q.ownerA, false, true], [q.ownerB, false, true], [ata(q.owner, lpMint, TOKEN), false, true], [q.owner, true, false]],
          data: Buffer.concat([Buffer.from([3]), u64(BigInt(Math.floor(fit * reserves(acc).deposit[0]))), u64(b), u64(0n)]) }),
      });
    },
  };
}

/** PumpSwap: buy_exact_quote_in_v2 or sell_v2, then deposit for an exact LP amount (pump-fun/pump-public-docs and mainnet, as gathered on 2026-12-07). */
async function pumpSwap(pool: string, w: Buffer): Promise<Venue> {
  const GLOBAL = "ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw", FEES = "5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx", EVENTS = "GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR";
  const mintA = key(w, 43), mintB = key(w, 75), lpMint = key(w, 107), vaultA = key(w, 139), vaultB = key(w, 171);
  return {
    name: "PumpSwap", mintA, mintB, fee: 0.003, signs: false,
    async build(q) {
      if (w[243] || w[244]) throw new HttpError(400, "This PumpSwap pool trades by older rules tooLPin does not prepare. Open it on PumpSwap's own site.");
      const [g] = await fresh([GLOBAL]);
      if (!g) throw new HttpError(502, "PumpSwap's settings could not be read.");
      if (g.data[56] & 0b11010) throw paused();
      // The fee goes partly to one of eight buyback accounts, which must already hold the quote token.
      const recipients = [...Array(8).keys()].map((i) => ata(key(g.data, 643 + 32 * i), mintB, q.progB)), held = await fresh(recipients);
      const buyback = recipients[held.findIndex(Boolean)];
      if (!buyback) throw new HttpError(400, "None of PumpSwap's fee accounts holds this pool's quote token, so a swap here cannot be prepared.");
      // Swaps price on the quote vault plus a virtual reserve; deposits divide by the vault less the fees it holds for others.
      const reserves = ([p, a, b]: (Buffer | null)[]) => {
        const v = p ? Number(p.readBigInt64LE(253)) * 2 ** 64 + Number(p.readBigUInt64LE(245)) : 0, owed = p ? Number(p.readBigUInt64LE(271)) + Number(p.readBigUInt64LE(279)) : 0;
        return { swap: [amount(a), amount(b) + v] as [number, number], deposit: [amount(a), amount(b) - owed] as [number, number] };
      };
      return share(q, {
        fee: 0.003, read: [pool, vaultA, vaultB], reserves, lpMint, lpProgram: TOKEN_2022,
        swap: (n, min) => ({ program: PUMPSWAP, keys: [[pool, false, true], [q.owner, true, true], [GLOBAL, false, false], [mintA, false, false], [mintB, false, false], [q.ownerA, false, true], [q.ownerB, false, true], [vaultA, false, true], [vaultB, false, true],
          [q.progA, false, false], [q.progB, false, false], [SYSTEM, false, false], [pda(["user_volume_accumulator", unb58(q.owner)], PUMPSWAP), false, true], [FEES, false, false], [buyback, false, true], [EVENTS, false, false], [PUMPSWAP, false, false]],
          // Paying the base token sells it; paying the quote token buys with exactly that much.
          data: Buffer.concat([disc(q.a > 0 ? "sell_v2" : "buy_exact_quote_in_v2"), u64(n), u64(min)]) }),
        deposit: (fit, [a, b], [p]) => ({ program: PUMPSWAP, keys: [[pool, false, true], [GLOBAL, false, false], [q.owner, true, false], [mintA, false, false], [mintB, false, false], [lpMint, false, true], [q.ownerA, false, true], [q.ownerB, false, true],
          [ata(q.owner, lpMint, TOKEN_2022), false, true], [vaultA, false, true], [vaultB, false, true], [TOKEN, false, false], [TOKEN_2022, false, false], [EVENTS, false, false], [PUMPSWAP, false, false]],
          // The LP supply the program divides by is the pool's own count, not the mint's.
          data: Buffer.concat([disc("deposit"), u64(BigInt(Math.floor(fit * Number(p!.readBigUInt64LE(203))))), u64(a), u64(b)]) }),
      });
    },
  };
}

/**
 * Meteora DLMM: swap2, then initialize_position_pda and add_liquidity_by_strategy2 with the Spot shape. The position
 * sits at an address derived from the wallet, so the wallet is the only signer. Accounts, seeds and how Spot splits
 * the amounts are from Meteora's IDL and SDK and from mainnet transactions, as gathered on 2026-12-07.
 */
async function dlmm(pool: string, w: Buffer): Promise<Venue> {
  const mintA = key(w, 88), mintB = key(w, 120), reserveA = key(w, 152), reserveB = key(w, 184), oracle = key(w, 552), step = w.readUInt16LE(80);
  const array = (i: number) => pda(["bin_array", unb58(pool), i64(i)], DLMM), index = (id: number) => Math.floor(id / 70);
  // A bin's price is (1 + step) to the power of its id, in raw token B per raw token A.
  const sqrtAt = (id: number) => (1 + step / 1e4) ** (id / 2);
  return {
    name: "Meteora DLMM", mintA, mintB, fee: (w.readUInt16LE(8) * step * 10 * 10 ** w[34]) / 1e9, signs: false,
    async build(q) {
      const [now] = await fresh([pool]);
      if (!now) throw new HttpError(502, "The pool account could not be read.");
      const d = now.data, a0 = d.readInt32LE(76), payA = q.a > 0, paid = payA ? q.a : q.b;
      if (d[82] !== 0) throw paused();
      // Spot puts token B in the bins from the range's bottom up to the price's own bin and token A in the bins above,
      // the same worth in each. A position holds at most 70 bins when it is opened, so a wide range on a pool of
      // narrow bins is cut to 69; the preview shows the range it got.
      const asked = Math.max(1, Math.round(q.width / 2 / Math.log(1 + step / 1e4))), n = Math.min(34, asked);
      const sell = BigInt(Math.floor((paid * (payA ? n + 1 : n)) / (2 * n + 1)));
      const used = (i: number) => i >= -512 && i < 512 && (d[584 + ((i + 512) >> 3)] >> ((i + 512) & 7)) & 1;
      const found: number[] = [];
      for (let i = index(a0); i >= -512 && i < 512 && found.length < q.arrays; i += payA ? -1 : 1) if (used(i)) found.push(i);
      // ponytail: the bitmap extension for prices beyond 512 arrays from zero is not read; such pools are refused.
      if (index(a0) < -512 || index(a0) >= 512) throw new HttpError(400, "The price sits in a part of this pool's range tooLPin does not read yet, so nothing was prepared. Open it on Meteora's own site.");
      if (!found.length) throw new HttpError(400, "No liquidity was found in the swap's direction, so nothing was prepared.");
      const [inAcc, outAcc] = payA ? [q.ownerA, q.ownerB] : [q.ownerB, q.ownerA];
      const swap = (minOut: bigint): Ix => ({ program: DLMM, keys: [[pool, false, true], [DLMM, false, false], [reserveA, false, true], [reserveB, false, true], [inAcc, false, true], [outAcc, false, true], [mintA, false, false], [mintB, false, false],
        [oracle, false, true], [DLMM, false, false], [q.owner, true, false], [q.progA, false, false], [q.progB, false, false], [MEMO, false, false], [DLMM_EVENTS, false, false], [DLMM, false, false], ...found.map((i): Ix["keys"][number] => [array(i), false, true])],
        data: Buffer.concat([disc("swap2"), u64(sell), u64(minOut), Buffer.alloc(4)]) });
      // The swap's fee changes with recent volatility, so the cluster is asked what it pays and where it leaves the price.
      const probe = sell > 0n ? await q.probe(swap(0n), outAcc, [pool]) : null, got = BigInt(probe?.amount ?? 0), a1 = probe?.accounts[0]?.readInt32LE(76) ?? a0;
      const minOut = (got * BigInt(Math.round((1 - SLIP) * 1e6))) / 1_000_000n, lower = a1 - n, upper = a1 + n, width = 2 * n + 1;
      const arrays = [...new Set([index(lower), index(upper)])], position = pda(["position", unb58(pool), unb58(q.owner), i32(lower), i32(width)], DLMM);
      const [p, ...have] = await fresh([position, ...arrays.map(array)]);
      if (p) throw new HttpError(400, "This wallet already holds a position over exactly this range in this pool. Add to it on Meteora, or choose another range.");
      if (have.some((x) => x?.owner !== DLMM) || arrays.some((i) => i < -512 || i >= 512)) throw new HttpError(400, NO_ARRAYS);
      // What the swap pays out is deposited no higher than its guaranteed minimum, so the deposit never asks for more than the wallet holds.
      const [ax, ay] = payA ? [BigInt(paid) - sell, minOut] : [minOut, BigInt(paid) - sell];
      const slip = Math.max(1, Math.ceil(SLIP / (step / 1e4)));
      const ixs: Ix[] = [
        ...(sell > 0n ? [swap(minOut)] : []),
        { program: DLMM, keys: [[q.owner, true, true], [q.owner, true, false], [position, false, true], [pool, false, false], [q.owner, true, false], [SYSTEM, false, false], [RENT, false, false], [DLMM_EVENTS, false, false], [DLMM, false, false]],
          data: Buffer.concat([disc("initialize_position_pda"), i32(lower), i32(width)]) },
        { program: DLMM, keys: [[position, false, true], [pool, false, true], [DLMM, false, false], [q.ownerA, false, true], [q.ownerB, false, true], [reserveA, false, true], [reserveB, false, true], [mintA, false, false], [mintB, false, false],
          [q.owner, true, false], [q.progA, false, false], [q.progB, false, false], [DLMM_EVENTS, false, false], [DLMM, false, false], ...arrays.map((i): Ix["keys"][number] => [array(i), false, true])],
          data: Buffer.concat([disc("add_liquidity_by_strategy2"), u64(ax), u64(ay), i32(a1), i32(slip), i32(lower), i32(upper), Buffer.from([6]), Buffer.alloc(64), Buffer.alloc(4)]) },
      ];
      return {
        ixs, swapAt: sell > 0n ? 0 : null, addAt: [ixs.length - 1], range: [sqrtAt(lower), sqrtAt(upper)], s0: sqrtAt(a0), depth: 0, watch: [pool, position], units: true,
        note: asked > n ? `This pool's bins are ${step / 100}% apart and a position opened in one transaction holds at most 69 of them, so the range is narrower than the one asked for.` : undefined,
        verify([w1, pos]) {
          if (!w1 || !pos || key(pos, 40) !== q.owner || pos.readInt32LE(7912) !== lower || pos.readInt32LE(7916) !== upper || !pos.subarray(72, 72 + 16 * width).some((b) => b)) throw new HttpError(502, "The simulated position did not end in the planned range, so nothing was prepared.");
          return { s1: sqrtAt(w1.readInt32LE(76)) };
        },
      };
    },
  };
}

/**
 * Meteora DAMM v2: swap, then create_position and add_liquidity. A pool is one price range, often every price, and
 * the position takes the pool's range. The position's NFT is a new mint, so a second, one-time key signs. Layouts and
 * math are from MeteoraAg/damm-v2 and mainnet transactions, as gathered on 2026-12-07.
 */
async function damm(pool: string, w: Buffer): Promise<Venue> {
  const mintA = key(w, 168), mintB = key(w, 200), vaultA = key(w, 232), vaultB = key(w, 264);
  return {
    name: "Meteora DAMM v2", mintA, mintB, fee: Number(w.readBigUInt64LE(8)) / 1e9, signs: true,
    async build(q) {
      const [now] = await fresh([pool]);
      if (!now) throw new HttpError(502, "The pool account could not be read.");
      const d = now.data, payA = q.a > 0, paid = BigInt(payA ? q.a : q.b);
      if (d[481] !== 0) throw paused();
      if (d[484] === 2) throw new HttpError(400, "This pool adds its fees back into its reserves, and opening a position in such a pool is not prepared yet. Open it on Meteora's own site.");
      const L = u128(d, 360), loRaw = u128(d, 424), hiRaw = u128(d, 440), lo = Number(loRaw) / Q64, hi = Number(hiRaw) / Q64, s0 = Number(u128(d, 456)) / Q64;
      // Liquidity here is 2^64 times the usual unit: token B = L * (difference of square-root prices) / 2^64.
      const depth = Number(L) / Q64, plan = (fee: number) => mix(s0, depth, fee, q.a, q.b, lo, hi).swap?.amount ?? 0n;
      const [inAcc, outAcc] = payA ? [q.ownerA, q.ownerB] : [q.ownerB, q.ownerA];
      // Pools on the old rate-limited fee read the instructions sysvar; other pools ignore the extra account.
      const swapIx = (amount: bigint, minOut: bigint): Ix => ({ program: DAMM, keys: [[DAMM_AUTHORITY, false, false], [pool, false, true], [inAcc, false, true], [outAcc, false, true], [vaultA, false, true], [vaultB, false, true], [mintA, false, false], [mintB, false, false],
        [q.owner, true, false], [q.progA, false, false], [q.progB, false, false], [DAMM, false, false], [DAMM_EVENTS, false, false], [DAMM, false, false], ...(d[16] === 2 ? [["Sysvar1nstructions1111111111111111111111111", false, false] as Ix["keys"][number]] : [])],
        data: Buffer.concat([disc("swap"), u64(amount), u64(minOut)]) });
      // The fee may follow a schedule from the pool's launch or the market's recent moves. The first probe measures
      // what the swap pays against the same swap without a fee, and the swap is planned once more on that.
      const fee0 = Number(d.readBigUInt64LE(8)) / 1e9, bare = (x: number) => (payA ? depth * (s0 - 1 / (1 / s0 + x / depth)) : depth * (1 / s0 - 1 / (s0 + x / depth)));
      let sell = plan(fee0), probe = sell > 0n ? await q.probe(swapIx(sell, 0n), outAcc, [pool]) : null;
      const fee = probe ? 1 - probe.amount / bare(Number(sell)) : fee0;
      if (probe && Math.abs(fee - fee0) > 0.0005) { sell = plan(Math.max(0, fee)); probe = sell > 0n ? await q.probe(swapIx(sell, 0n), outAcc, [pool]) : null; }
      const got = BigInt(probe?.amount ?? 0);
      const s1 = probe?.accounts[0] ? Number(u128(probe.accounts[0], 456)) / Q64 : s0;
      // Liquidity is fixed when the transaction is built and the program prices it when it runs, so it is sized to
      // fit with the price FULL either way of where the swap leaves it.
      const [hA, hB] = payA ? [Number(paid - sell), Number(got)] : [Number(got), Number(paid - sell)];
      const fit = Math.min(hA / per(s1 * (1 - FULL), lo, hi)[0], hB / per(s1 * (1 + FULL), lo, hi)[1]);
      if (!(fit > 0)) throw new HttpError(400, "The price sits at the edge of this pool's range, so a position here would hold one token only. Open it on Meteora's own site.");
      const liquidity = BigInt(Math.floor(fit * 0.9999)) * 2n ** 64n;
      const nft = pda(["position_nft_account", unb58(q.signer)], DAMM), position = pda(["position", unb58(q.signer)], DAMM);
      const ixs: Ix[] = [
        ...(sell > 0n ? [swapIx(sell, (got * BigInt(Math.round((1 - SLIP) * 1e6))) / 1_000_000n)] : []),
        { program: DAMM, keys: [[q.owner, false, false], [q.signer, true, true], [nft, false, true], [pool, false, true], [position, false, true], [DAMM_AUTHORITY, false, false], [q.owner, true, true], [TOKEN_2022, false, false], [SYSTEM, false, false], [DAMM_EVENTS, false, false], [DAMM, false, false]],
          data: disc("create_position") },
        { program: DAMM, keys: [[pool, false, true], [position, false, true], [q.ownerA, false, true], [q.ownerB, false, true], [vaultA, false, true], [vaultB, false, true], [mintA, false, false], [mintB, false, false], [nft, false, false],
          [q.owner, true, false], [q.progA, false, false], [q.progB, false, false], [DAMM_EVENTS, false, false], [DAMM, false, false]],
          data: Buffer.concat([disc("add_liquidity"), u128le(liquidity), u64(BigInt(hA)), u64(BigInt(hB))]) },
      ];
      return {
        ixs, swapAt: sell > 0n ? 0 : null, addAt: [ixs.length - 1], s0, depth: 0, watch: [pool, position],
        // A pool over every price that the program allows is shown as the full range.
        range: loRaw <= 4295048016n && hiRaw >= 79226673521066979257578248091n ? null : [lo, hi],
        verify([w1, pos]) {
          if (!w1 || !pos || key(pos, 8) !== pool || u128(pos, 152) === 0n) throw new HttpError(502, "The simulated position was not created as planned, so nothing was prepared.");
          return { s1: Number(u128(w1, 456)) / Q64 };
        },
      };
    },
  };
}

/**
 * Meteora DAMM v1, the older dynamic AMM: swap, then add_balance_liquidity for an exact LP amount. Its tokens sit in
 * Meteora's lending vaults, so a reserve is the pool's vault LP over the vault's LP supply, of the vault's tokens not
 * locked as recent profit. Accounts, offsets and rounding from MeteoraAg's dynamic-amm IDL and quote crate, checked by
 * simulating all 19 listed pools on 2026-12-07; pools pegged to a staking token also name the account it is priced by.
 */
async function dammV1(pool: string, w: Buffer): Promise<Venue> {
  const lpMint = key(w, 8), mintA = key(w, 40), mintB = key(w, 72), aVault = key(w, 104), bVault = key(w, 136), aLp = key(w, 168), bLp = key(w, 200);
  const fee = Number(w.readBigUInt64LE(330)) / Number(w.readBigUInt64LE(338)), stable = w[874] === 1;
  const depeg = stable ? ({ 1: "8szGkuLTAux9XMgZ2vtY39jVSowEcpBfFfD8hXSEqdGC", 2: "49Yi1TKkNyYjPAFdR9LBvoHcUjuPX4Df5T5yv39w2XTn", 3: key(w, 363) } as Record<number, string>)[w[916]] : undefined;
  const tail: Ix["keys"] = depeg ? [[depeg, false, false]] : [];
  return {
    name: "Meteora DAMM v1", mintA, mintB, fee, signs: false,
    async build(q) {
      const [va, vb] = await fresh([aVault, bVault]);
      if (!w[233] || !va?.data[8] || !vb?.data[8]) throw paused();
      const aTok = key(va.data, 19), bTok = key(vb.data, 19), aVlp = key(va.data, 115), bVlp = key(vb.data, 115);
      // ponytail: the vault's LP supply is the one it counts itself (version 1, all 20 vaults behind the listed pools).
      const reserve = (v: Buffer | null, lp: Buffer | null) => {
        if (!v) return 0;
        const since = Date.now() / 1000 - Number(v.readBigUInt64LE(1211)), fade = since * Number(v.readBigUInt64LE(1219));
        const locked = fade > 1e12 ? 0 : (Number(v.readBigUInt64LE(1203)) * (1e12 - fade)) / 1e12;
        return (amount(lp) * (Number(v.readBigUInt64LE(11)) - locked)) / Number(v.readBigUInt64LE(1076));
      };
      const reserves = ([, a, b, la, lb]: (Buffer | null)[]) => { const r: [number, number] = [reserve(a, la), reserve(b, lb)]; return { swap: r, deposit: r }; };
      return share(q, {
        fee, read: [pool, aVault, bVault, aLp, bLp], reserves, lpMint, lpProgram: TOKEN, stable,
        // The protocol's fee account is the one for the token sold.
        swap: (n, min) => ({ program: DAMM_V1, keys: [[pool, false, true], [q.a > 0 ? q.ownerA : q.ownerB, false, true], [q.a > 0 ? q.ownerB : q.ownerA, false, true], [aVault, false, true], [bVault, false, true], [aTok, false, true], [bTok, false, true],
          [aVlp, false, true], [bVlp, false, true], [aLp, false, true], [bLp, false, true], [key(w, q.a > 0 ? 234 : 266), false, true], [q.owner, true, false], [METEORA_VAULT, false, false], [TOKEN, false, false], ...tail],
          data: Buffer.concat([disc("swap"), u64(n), u64(min)]) }),
        deposit: (fit, [a, b], [p]) => ({ program: DAMM_V1, keys: [[pool, false, true], [lpMint, false, true], [ata(q.owner, lpMint, TOKEN), false, true], [aLp, false, true], [bLp, false, true], [aVault, false, true], [bVault, false, true],
          [aVlp, false, true], [bVlp, false, true], [aTok, false, true], [bTok, false, true], [q.ownerA, false, true], [q.ownerB, false, true], [q.owner, true, false], [METEORA_VAULT, false, false], [TOKEN, false, false], ...tail],
          // The LP supply the program divides by is the pool's own count, not the mint's.
          data: Buffer.concat([disc("add_balance_liquidity"), u64(BigInt(Math.floor(fit * Number(p!.readBigUInt64LE(532))))), u64(a), u64(b)]) }),
      });
    },
  };
}

/** Each venue by the program that owns its pools. */
const VENUES: Record<string, (pool: string, data: Buffer) => Promise<Venue>> = {
  [ORCA]: async (pool, w) => {
    const spacing = w.readUInt16LE(41), fee = w.readUInt16LE(45) / 1e6;
    const mintA = key(w, 101), vaultA = key(w, 133), mintB = key(w, 181), vaultB = key(w, 213);
    return {
      name: "Orca Whirlpool", mintA, mintB, fee, signs: true,
      async build(q) {
        const [now] = await fresh([pool]);
        if (!now) throw new HttpError(502, "The pool account could not be read.");
        const state = { sqrt: u128(now.data, 65), liquidity: u128(now.data, 49), tick: now.data.readInt32LE(81), spacing, fee };
        const plan = planOpen(state, q.a, q.b, q.width, q.depth);
        const position = pda(["position", unb58(q.signer)], ORCA), nft = ata(q.owner, q.signer, TOKEN_2022);
        const lower = tickArray(pool, plan.lower, spacing), upper = tickArray(pool, plan.upper, spacing);
        const ixs: Ix[] = [];
        if (plan.swap) {
          // The three arrays the program walks in this direction (get_start_tick_indexes in util/sparse_swap.rs).
          const span = ARRAY * spacing, base = Math.floor(state.tick / span) * span;
          const offsets = plan.swap.aToB ? [0, -1, -2] : state.tick + spacing >= base + span ? [1, 2, 3] : [0, 1, 2];
          // ponytail: Orca's swap_v2 is always given its three arrays; the opening fits in 1,047 to 1,150 bytes as measured.
          ixs.push({ program: ORCA, keys: [[q.progA, false, false], [q.progB, false, false], [MEMO, false, false], [q.owner, true, false], [pool, false, true], [mintA, false, false], [mintB, false, false], [q.ownerA, false, true], [vaultA, false, true], [q.ownerB, false, true], [vaultB, false, true],
            ...offsets.map((o): Ix["keys"][number] => [tickArray(pool, state.tick, spacing, o), false, true]), [pda(["oracle", unb58(pool)], ORCA), false, true]],
            data: Buffer.concat([disc("swap_v2"), u64(plan.swap.amount), u64(plan.swap.minOut), u128le(0n), Buffer.from([1, plan.swap.aToB ? 1 : 0, 0])]) });
        }
        ixs.push({ program: ORCA, keys: [[q.owner, true, true], [q.owner, false, false], [position, false, true], [q.signer, true, true], [nft, false, true], [pool, false, false], [TOKEN_2022, false, false], [SYSTEM, false, false], [ATA, false, false], [ORCA_NFT_AUTH, false, false]],
          data: Buffer.concat([disc("open_position_with_token_extensions"), i32(plan.lower), i32(plan.upper), Buffer.from([1])]) });
        ixs.push({ program: ORCA, keys: [[pool, false, true], [q.progA, false, false], [q.progB, false, false], [MEMO, false, false], [q.owner, true, false], [position, false, true], [nft, false, false], [mintA, false, false], [mintB, false, false], [q.ownerA, false, true], [q.ownerB, false, true], [vaultA, false, true], [vaultB, false, true], [lower, false, true], [upper, false, true]],
          data: Buffer.concat([disc("increase_liquidity_by_token_amounts_v2"), Buffer.from([0]), u64(plan.max[0]), u64(plan.max[1]), u128le(plan.sqrtMin), u128le(plan.sqrtMax), Buffer.from([0])]) });
        return {
          ixs, swapAt: plan.swap ? 0 : null, addAt: [ixs.length - 1], range: [tickSqrt(plan.lower), tickSqrt(plan.upper)], s0: Number(state.sqrt) / Q64, depth: plan.depth, watch: [pool, position],
          verify([w1, p]) {
            if (!w1 || !p || p.readInt32LE(88) !== plan.lower || p.readInt32LE(92) !== plan.upper || u128(p, 72) === 0n) throw new HttpError(502, "The simulated position did not end in the planned range, so nothing was prepared.");
            return { s1: Number(u128(w1, 65)) / Q64 };
          },
          // ponytail: a range whose tick arrays nobody has opened yet is refused; opening them costs rent, add it if asked for.
          async why() { const [l, u] = await fresh([lower, upper]); return l?.owner !== ORCA || u?.owner !== ORCA ? "No position has used that part of the pool's price range yet, and opening it is not supported. Try a narrower range." : null; },
        };
      },
    };
  },
  [RAYDIUM_CLMM]: raydium(RAYDIUM_CLMM, "Raydium CLMM"),
  [BYREAL]: raydium(BYREAL, "Byreal CLMM"),
  [PANCAKE]: raydium(PANCAKE, "PancakeSwap v3"),
  [DLMM]: dlmm,
  [DAMM]: damm,
  [CPMM]: cpmm,
  [AMM_V4]: ammV4,
  [PUMPSWAP]: pumpSwap,
  [DAMM_V1]: dammV1,
};
/** The venues a position can be opened on, for the page to say so before asking. */
export const openable = (program: string) => program in VENUES;

/**
 * The transaction that opens a position in `pool` for `owner` from `amount` whole tokens of one of the pool's two
 * tokens (`pay`, its mint), and what the cluster's simulation of it did. `widthPct` of w sets the range from price / (1 + w%) to price x (1 + w%).
 * `signer` is the address the page made to sign for the position's mint; without one a key is made and used here,
 * once, and the transaction comes back carrying its signature.
 */
export async function prepareOpen(pool: string, owner: string, q: { pay: string; amount: number; widthPct: number; signer?: string }): Promise<Open> {
  const [w] = await fresh([pool]);
  const make = w && VENUES[w.owner];
  if (!make) throw new HttpError(400, "Opening a position is not prepared for this pool's venue. Open the pool on the venue's own site.");
  const venue = await make(pool, w.data), { mintA, mintB } = venue;
  if (q.pay !== mintA && q.pay !== mintB) throw new HttpError(400, "Pay with one of the pool's two tokens.");
  const payA = q.pay === mintA;
  if (!(q.amount > 0)) throw new HttpError(400, "Give an amount above zero.");
  if (!(q.widthPct > 0 && q.widthPct <= 1000)) throw new HttpError(400, "The range must be wider than 0%.");
  const made = venue.signs && !q.signer ? generateKeyPairSync("ed25519") : null;
  const signer = made ? b58(made.publicKey.export({ format: "der", type: "spki" }).subarray(-32)) : q.signer ?? owner;

  const [mA, mB] = await fresh([mintA, mintB]);
  if (!mA || !mB) throw new HttpError(502, "The pool's token mints could not be read.");
  const progA = mA.owner, progB = mB.owner, decimalsA = mA.data[44], decimalsB = mB.data[44], sA = 10 ** decimalsA, sB = 10 ** decimalsB;
  const ownerA = ata(owner, mintA, progA), ownerB = ata(owner, mintB, progB);
  const payAccount = payA ? ownerA : ownerB, raw = Math.floor(q.amount * (payA ? sA : sB));
  if (!(raw > 0)) throw new HttpError(400, "That amount is too small for this token.");
  const blockhash: string = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash;
  const tokens = (d: Buffer | undefined) => (d && d.length >= 72 ? Number(d.readBigUInt64LE(64)) : 0);
  const open = (account: string, mint: string, program: string): Ix => ({ program: ATA, keys: [[owner, true, true], [account, false, true], [owner, false, false], [mint, false, false], [SYSTEM, false, false], [program, false, false]], data: Buffer.from([1]) });
  const close = (account: string, program: string): Ix => ({ program, keys: [[account, false, true], [owner, false, true], [owner, true, false]], data: Buffer.from([9]) });

  const simulate = async (ixs: Ix[], read: string[]) => (await rpc("simulateTransaction", [compile(owner, blockhash, ixs).toString("base64"), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", innerInstructions: true, accounts: { encoding: "base64", addresses: read } }])).value;
  const plain = (log: string) => {
    const [, program, code] = log.match(/Program (\w+) failed: custom program error: (0x[0-9a-f]+)/) ?? [];
    if (code === "0xbbd" || PAST[program]?.includes(code)) return "The swap would cross more of the pool's price range than one transaction can name. Try a smaller amount.";
    if (SHORT[program]?.includes(code)) return "The swap would move this pool's price further than planned, so nothing was prepared. Try a smaller amount.";
    return null;
  };
  const failure = (sim: any) => ((sim.logs ?? []).filter((l: string) => /error|failed|exceed|insufficient/i.test(l)).at(-1) ?? JSON.stringify(sim.err)).replace(/^Program log: /, "").slice(0, 200);

  // What the programs themselves moved, read from a simulation's token transfers: out of or into one account, by one instruction.
  const moved = (sim: any, at: number, account: string, dir: "source" | "destination") => ((sim.innerInstructions ?? []).find((g: any) => g.index === at)?.instructions ?? [])
    .reduce((sum: number, i: any) => sum + (i.parsed?.info?.[dir] === account ? Number(i.parsed.info.amount ?? i.parsed.info.tokenAmount?.amount ?? 0) : 0), 0);
  const attempt = async (depth?: number, arrays = 3): Promise<any> => {
    const [accA, accB, me] = await fresh([ownerA, ownerB, owner]);
    if (!me) throw new HttpError(400, "This address holds no SOL, so it cannot pay for a transaction.");
    // SOL is paid in as SOL: it is wrapped here, and a wrapped-SOL account opened here is closed at the end, which unwraps what is left.
    const wraps = q.pay === WSOL, held = wraps ? me.lamports : tokens((payA ? accA : accB)?.data);
    if (held < raw) throw new HttpError(400, `This wallet holds ${held / (payA ? sA : sB)} of the token it would pay with, less than the ${q.amount} asked for.`);
    const before: Ix[] = [];
    if (!accA) before.push(open(ownerA, mintA, progA));
    if (!accB) before.push(open(ownerB, mintB, progB));
    if (wraps) before.push({ program: SYSTEM, keys: [[owner, true, true], [payAccount, false, true]], data: Buffer.concat([Buffer.from([2, 0, 0, 0]), u64(BigInt(raw))]) }, { program: TOKEN, keys: [[payAccount, false, true]], data: Buffer.from([17]) });
    // A venue whose swap is not modelled here asks the cluster what the swap pays out, by simulating it alone.
    const probe = async (ix: Ix, account: string, read: string[]) => {
      const sim = await simulate([limit(1_400_000), ...before, ix], read);
      if (sim.err) throw new HttpError(400, plain(failure(sim)) ?? `The cluster's simulation of the swap failed, so nothing was prepared: ${failure(sim)}`);
      return { amount: moved(sim, 1 + before.length, account, "destination"), accounts: sim.accounts.map((x: any) => x && Buffer.from(x.data[0], "base64")) as (Buffer | null)[] };
    };
    const built = await venue.build({ owner, ownerA, ownerB, progA, progB, a: payA ? raw : 0, b: payA ? 0 : raw, width: 2 * Math.log(1 + q.widthPct / 100), signer, depth, arrays, probe });
    const head = built.units ? [limit(1_400_000)] : [], at0 = head.length + before.length, ixs = [...head, ...before, ...built.ixs];
    const closedA = !accA && mintA === WSOL, closedB = !accB && mintB === WSOL;
    if (closedA) ixs.push(close(ownerA, progA));
    if (closedB) ixs.push(close(ownerB, progB));

    // ponytail: no priority fee is set, so the wallet's own default applies; add a compute-budget instruction if these land slowly.
    let tx = compile(owner, blockhash, ixs);
    // Fewer tick or bin arrays for the swap make room; a swap that then runs past them fails whole in the simulation.
    if (tx.length > 1232) { if (built.swapAt !== null && arrays > 1) return attempt(depth, arrays - 1); throw new HttpError(400, "Opening this position does not fit in one transaction."); }
    const sim = await simulate(ixs, [owner, ...built.watch]);
    if (sim.err === "AccountNotFound" || sim.err === "InvalidAccountForFee") throw new HttpError(400, "This address cannot pay for a transaction: it is a program's account or holds no SOL, not an ordinary wallet.");
    if (sim.err) throw new HttpError(400, plain(failure(sim)) ?? (await built.why?.(failure(sim))) ?? `The cluster's simulation of this transaction failed, so nothing was prepared: ${failure(sim)}`);
    // The limit asked for is what the simulation used and a fifth more, so a priority fee is not paid on unused room.
    if (built.units) tx = compile(owner, blockhash, [limit(Math.min(1_400_000, Math.ceil(sim.unitsConsumed * 1.2))), ...ixs.slice(1)]);
    const post: (Buffer | null)[] = sim.accounts.map((x: any) => x && Buffer.from(x.data[0], "base64")), { s1 } = built.verify(post.slice(1));
    const from = (ats: number[], account: string) => ats.reduce((sum, at) => sum + moved(sim, at0 + at, account, "source"), 0);
    const sold: [number, number] = built.swapAt === null ? [0, 0] : [from([built.swapAt], ownerA), from([built.swapAt], ownerB)];
    const bought: [number, number] = built.swapAt === null ? [0, 0] : [moved(sim, at0 + built.swapAt, ownerA, "destination"), moved(sim, at0 + built.swapAt, ownerB, "destination")];
    const added: [number, number] = [from(built.addAt, ownerA), from(built.addAt, ownerB)];
    const paid: [number, number] = [payA ? raw : 0, payA ? 0 : raw];
    const loose: [number, number] = [paid[0] - sold[0] + bought[0] - added[0], paid[1] - sold[1] + bought[1] - added[1]];
    if (!(added[0] + added[1] > 0) || loose[0] < 0 || loose[1] < 0) throw new HttpError(502, "The simulation's token transfers do not add up to the position planned, so nothing was prepared.");
    // Valued in token B at the price before the swap: the swap's own push on the price is a cost, not a gain.
    const worth = (x: [number, number]) => x[0] * built.s0 * built.s0 + x[1];
    // SOL the wallet pays besides the tokens, read from the simulation's own system transfers: rent for the position's
    // accounts and for token accounts left open (not for a wrapped-SOL account closed again at the end), and the
    // network fee of 5,000 lamports a signature. ponytail: no priority fee is counted, since none is set here.
    const rent = (sim.innerInstructions ?? []).flatMap((g: any) => g.instructions).reduce((sum: number, i: any) => {
      const info = i.parsed?.info;
      if (i.program !== "system" || info?.source !== owner || (closedA && info.newAccount === ownerA) || (closedB && info.newAccount === ownerB)) return sum;
      return sum + Number(info.lamports ?? 0);
    }, 5000 * tx[0]);
    return { built, tx, s1, sold, bought, added, loose, rent, cost: 1 - (worth(added) + worth(loose)) / worth(paid), left: worth(loose) / worth(paid) };
  };
  let best = await attempt();
  // As with a move: more than the slippage margins left loose means the swap met other liquidity than planned for.
  // Try again, twice at most, on the depth the simulated swap met, and keep whichever leaves least in the wallet.
  for (let i = 0, last = best; i < 2 && best.left > 0.006 && best.built.depth > 0; i++) {
    const aToB = last.sold[0] > 0, met = ((aToB ? last.sold[0] : last.sold[1]) * (1 - venue.fee)) / (aToB ? 1 / last.s1 - 1 / last.built.s0 : last.s1 - last.built.s0);
    // A pool can fill a swap from more than its liquidity at the price (Byreal's bbSOL/SOL met ten times it), so any
    // depth from half the planned one up is taken.
    const again = await attempt(met > 0.5 * last.built.depth && met < 100 * last.built.depth ? met : undefined).catch(() => null);
    if (!again) break;
    if ((last = again).left < best.left) best = again;
  }
  const { built, s1, sold, bought, added, loose, rent, cost } = best, tx = best.tx;
  if (best.left > 0.25) throw new HttpError(400, `Only ${((1 - best.left) * 100).toFixed(0)}% of the amount would go into the position, and the rest would stay in the wallet: the swap moves this pool's price more than planned, or the range is too narrow to hold the price while the transaction lands. Try a smaller amount or a wider range.`);
  if (!(cost <= MAX_COST)) throw new HttpError(400, `The simulated swap loses ${(cost * 100).toFixed(1)}% of the amount to its fee and price impact, so nothing was prepared. The pool is too thin at the price for this size.`);
  // A key made here signs now, over the message exactly as it will be sent; one made by the page signs there, after the wallet.
  if (made) {
    const slots = tx[0], message = tx.subarray(1 + 64 * slots), at = [...Array(slots).keys()].find((i) => b58(message.subarray(4 + 32 * i, 36 + 32 * i)) === signer)!;
    sign(null, message, made.privateKey).copy(tx, 1 + 64 * at);
  }
  const px = (sqrt: number) => (sqrt * sqrt * sA) / sB, units = (x: [number, number]): [number, number] => [x[0] / sA, x[1] / sB], sell = sold[0] > 0 ? 0 : 1;
  return {
    pool, venue: venue.name, mintA, mintB, decimalsA, decimalsB, transaction: tx.toString("base64"),
    cosigner: venue.signs && !made ? signer : null,
    price: px(s1), range: built.range && [px(built.range[0]), px(built.range[1])],
    paid: units([payA ? raw : 0, payA ? 0 : raw]),
    swap: built.swapAt === null ? null : { sell: sell ? "B" : "A", amount: sold[sell] / (sell ? sB : sA), receive: bought[1 - sell] / (sell ? sA : sB) },
    added: units(added), loose: units(loose), cost, rentLamports: rent, slip: built.slip ?? SLIP, note: built.note ?? null,
  };
}
