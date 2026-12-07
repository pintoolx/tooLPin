// Who holds a pool's liquidity at the price: each owner's weight, read from Solana in one pass, with a check that the
// positions found add up to the total the pool keeps itself. The measure behind LP incentives: a sponsor's reward is
// split by these weights, sampled through an epoch. Five readers cover the ten venues tooLPin opens positions on.
//
// - Concentrated (Raydium CLMM and its forks, Orca): a position weighs its liquidity while the current tick is inside
//   its range; the in-range positions must sum to the pool's active liquidity.
// - Meteora DLMM: only the active bin trades, so a position weighs its share of that bin; the shares must sum to the
//   bin's supply. A position resized past 70 bins keeps the rest after byte 8,120, 112 bytes a bin, share first.
// - Meteora DAMM v2: every position spans the pool's range, so it weighs its unlocked, vesting and locked liquidity;
//   they must sum to the pool's liquidity.
// - LP tokens (Raydium CPMM and AMM v4, PumpSwap, Meteora DAMM v1): a holder weighs its balance; balances must sum to
//   the mint's supply.
// Owners of NFT positions are the NFT's holder, looked up once and kept for a day.
import { accounts, b58, key, pda, rpc, u128, unb58 } from "./chain.js";
import { HttpError } from "./cg.js";
import { TOKEN, TOKEN_2022 } from "./move.js";

export interface Shares {
  pool: string; venue: string; at: number;
  /** Sum of the weights found over the pool's own total: 1 when nothing was missed. A pool whose LP tokens were
   *  all burned, or with no liquidity at the price, has a total of 0 and no owners: nothing missed, no one to share. */
  complete: number;
  /** The price moved while the sample was read (tick or active bin): the sample should be taken again. */
  moved: boolean;
  total: string;
  owners: { owner: string; weight: string; share: number; positions: number }[];
}
type Found = { owner?: string; mint?: string; weight: bigint };

const DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const RAYDIUM_CLMM = ["CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", "REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2", "HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq"];
const LP_MINT: Record<string, [venue: string, offset: number]> = {
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: ["Raydium CPMM", 136], "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": ["Raydium AMM v4", 464],
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: ["PumpSwap", 107], Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: ["Meteora DAMM v1", 8],
};
const VENUE: Record<string, string> = { CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM", REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2: "Byreal CLMM", HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq: "PancakeSwap v3",
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Orca Whirlpool", [DLMM]: "Meteora DLMM", cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: "Meteora DAMM v2" };

const memcmp = (offset: number, bytes: string) => ({ memcmp: { offset, bytes } });
const slice = (program: string, filters: object[], offset: number, length: number) =>
  rpc("getProgramAccounts", [program, { encoding: "base64", filters, dataSlice: { offset, length } }]).then((l: any[]) => l.map((x) => ({ address: x.pubkey as string, d: Buffer.from(x.account.data[0], "base64") })));
/** The pool account now, not from the minute's cache: the tick or bin it sits at decides who is in range. */
async function read(address: string): Promise<{ owner: string; d: Buffer }> {
  const v = (await rpc("getAccountInfo", [address, { encoding: "base64" }])).value;
  if (!v) throw new HttpError(404, "No such pool account.");
  return { owner: v.owner, d: Buffer.from(v.data[0], "base64") };
}
const pool = async (address: string) => (await read(address)).d;

async function concentrated(address: string, program: string, d: Buffer): Promise<[Found[], bigint, boolean]> {
  // [size, pool offset, slice start, mint, liquidity, lower, upper (within the slice)], [pool tick, pool liquidity]
  const [size, at, from, mint, liq, lo, hi, tickAt, liqAt] = program === "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"
    ? [216, 8, 40, 0, 32, 48, 52, 81, 49] : [281, 41, 9, 0, 72, 64, 68, 269, 237];
  const tick = d.readInt32LE(tickAt), list = await slice(program, [{ dataSize: size }, memcmp(at, address)], from, 88);
  const after = await pool(address);
  const found = list.map(({ d: p }) => ({ mint: key(p, mint), weight: p.readInt32LE(lo) <= tick && tick < p.readInt32LE(hi) ? u128(p, liq) : 0n }));
  return [found, u128(after, liqAt), after.readInt32LE(tickAt) !== tick];
}

async function dlmm(address: string, d: Buffer): Promise<[Found[], bigint, boolean]> {
  const filters = [memcmp(0, b58(Buffer.from("75b0d4c7f5b485b6", "hex"))), memcmp(8, address)], active = d.readInt32LE(76);
  const [shares, ranges] = await Promise.all([slice(DLMM, filters, 40, 1152), slice(DLMM, filters, 7912, 8)]);
  const idx = Math.floor(active / 70), i64 = Buffer.alloc(8); i64.writeBigInt64LE(BigInt(idx));
  const [arr] = await accounts([pda(["bin_array", unb58(address), i64], DLMM)]);
  if (!arr) throw new HttpError(502, "The pool's active bin could not be read.");
  const supply = u128(arr.data, 56 + (active - idx * 70) * 144 + 32), range = new Map(ranges.map((r) => [r.address, [r.d.readInt32LE(0), r.d.readInt32LE(4)]]));
  const found: Found[] = [];
  for (const { address: at, d: p } of shares) {
    const [lo, hi] = range.get(at) ?? [1, 0], slot = active - lo;
    if (active < lo || active > hi) continue;
    const share = slot < 70 ? u128(p, 32 + slot * 16)
      : u128(Buffer.from((await rpc("getAccountInfo", [at, { encoding: "base64", dataSlice: { offset: 8120 + (slot - 70) * 112, length: 16 } }])).value.data[0], "base64"), 0);
    found.push({ owner: key(p, 0), weight: share });
  }
  return [found, supply, (await pool(address)).readInt32LE(76) !== active];
}

async function dammV2(address: string, d: Buffer): Promise<[Found[], bigint, boolean]> {
  const list = await slice("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", [{ dataSize: 408 }, memcmp(8, address)], 40, 160);
  return [list.map(({ d: p }) => ({ mint: key(p, 0), weight: u128(p, 112) + u128(p, 128) + u128(p, 144) })), u128(d, 360), false];
}

async function lpTokens(lpMint: string): Promise<[Found[], bigint, boolean]> {
  const [mint] = await accounts([lpMint]);
  if (!mint) throw new HttpError(502, "The pool's LP mint could not be read.");
  const filters = mint.owner === TOKEN_2022 ? [memcmp(0, lpMint)] : [{ dataSize: 165 }, memcmp(0, lpMint)];
  const list = await slice(mint.owner, filters, 32, 40);
  return [list.map(({ d: t }) => ({ owner: key(t, 0), weight: t.readBigUInt64LE(32) })), mint.data.readBigUInt64LE(36), false];
}

// NFT position -> holder. One call per mint, kept a day: holders rarely change, and the public RPC is slow to ask.
const holders = new Map<string, { owner: string | null; at: number }>();
async function holder(mint: string, program: string): Promise<string | null> {
  const kept = holders.get(mint);
  if (kept && Date.now() - kept.at < 86400000) return kept.owner;
  const filters = program === TOKEN_2022 ? [memcmp(0, mint)] : [{ dataSize: 165 }, memcmp(0, mint)];
  const owner = (await slice(program, filters, 32, 40)).find((t) => t.d.readBigUInt64LE(32) === 1n);
  holders.set(mint, { owner: owner ? key(owner.d, 0) : null, at: Date.now() });
  return owner ? key(owner.d, 0) : null;
}

export async function shares(address: string): Promise<Shares> {
  const { owner: program, d } = await read(address);
  const [found, total, moved] = RAYDIUM_CLMM.includes(program) || program === "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc" ? await concentrated(address, program, d)
    : program === DLMM ? await dlmm(address, d) : VENUE[program] === "Meteora DAMM v2" ? await dammV2(address, d)
    : LP_MINT[program] ? await lpTokens(key(d, LP_MINT[program][1]))
    : (() => { throw new HttpError(400, "tooLPin does not measure shares on this pool's venue."); })();
  const live = found.filter((f) => f.weight > 0n);
  // NFT positions: find each holder. The mint's token program tells which program to ask.
  const mints = live.filter((f) => f.mint).map((f) => f.mint!), programs = await accounts(mints);
  for (const f of live) if (f.mint) f.owner = (await holder(f.mint, programs[mints.indexOf(f.mint)]?.owner ?? TOKEN)) ?? `unknown holder of ${f.mint}`;
  const sum = live.reduce((s, f) => s + f.weight, 0n), by = new Map<string, { weight: bigint; positions: number }>();
  for (const f of live) { const o = by.get(f.owner!) ?? { weight: 0n, positions: 0 }; o.weight += f.weight; o.positions++; by.set(f.owner!, o); }
  return {
    pool: address, venue: VENUE[program] ?? LP_MINT[program][0], at: Date.now(), moved, total: sum.toString(),
    complete: total > 0n ? Number((sum * 1_000_000n) / total) / 1e6 : sum === 0n ? 1 : 0,
    owners: [...by].map(([owner, o]) => ({ owner, weight: o.weight.toString(), share: sum > 0n ? Number((o.weight * 1_000_000n) / sum) / 1e6 : 0, positions: o.positions }))
      .sort((a, b) => b.share - a.share),
  };
}
