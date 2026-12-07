// A wallet's LP positions, read straight from Solana: NFT positions (Orca, Raydium CLMM and its forks,
// Meteora DAMM v2), Meteora DLMM position accounts, and LP tokens (Raydium CPMM and AMM v4, PumpSwap).
// Layouts from each program's source, checked against live accounts on 2026-12-06.
import { accounts, key, pda, programAccounts, rpc, u128, unb58 } from "./chain.js";

const ORCA = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", DAMM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const PUMPSWAP = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
// Raydium CLMM and the two forks that keep its position layout.
const CLMM: Record<string, string> = { CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM", REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2: "Byreal CLMM", HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq: "PancakeSwap v3" };
// Mint authorities of Raydium LP tokens: CPMM's ["vault_and_lp_mint_auth_seed"] and AMM v4's "amm authority".
const RAYDIUM_LP: Record<string, string> = { GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL: "Raydium CPMM", "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1": "Raydium AMM v4" };
/** The venues whose positions `positions` reads. */
export const READ_VENUES = new Set([...Object.values(CLMM), ...Object.values(RAYDIUM_LP), "Orca Whirlpool", "Meteora DAMM v2", "Meteora DLMM", "PumpSwap"]);
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const POSITION_V2 = "75b0d4c7f5b485b6"; // DLMM account discriminator; a limit order also has the owner at byte 40
const Q64 = 2 ** 64;

/**
 * A position as the chain holds it, in raw units of the pool's token A and B (mint order).
 * `lower`/`upper` are raw prices (B per A, before decimals); null for full range.
 * `amounts`, when set, are exact raw token amounts; otherwise they follow from `liquidity` and the price.
 */
export interface ChainPosition {
  id: string; venue: string; pool: string; mintA: string; mintB: string;
  lower: number | null; upper: number | null; price: number;
  liquidity?: number; poolLiquidity?: number;
  amounts?: [a: bigint, b: bigint];
  /** Share of the liquidity at the current price, when the chain gives it directly (a DLMM active bin, an LP token's supply). */
  share?: number;
}

/** NFT mints (amount 1, no decimals) and the other tokens the wallet holds. */
async function holdings(owner: string) {
  const lists = await Promise.all(TOKEN_PROGRAMS.map((programId) => rpc("getTokenAccountsByOwner", [owner, { programId }, { encoding: "jsonParsed" }])));
  const all = lists.flatMap((l) => l.value.map((a: any) => a.account.data.parsed.info)).map((i: any) => ({ mint: i.mint as string, amount: BigInt(i.tokenAmount.amount), decimals: i.tokenAmount.decimals as number }));
  return { nfts: all.filter((t) => t.decimals === 0 && t.amount === 1n).map((t) => t.mint), tokens: all.filter((t) => t.amount > 0n && t.decimals > 0) };
}

const tickPrice = (t: number) => 1.0001 ** t;
const sqrtPrice = (v: bigint) => (Number(v) / Q64) ** 2;

/** Position accounts at PDA ["position", nft mint] under each program, with their pools. */
async function nftPositions(nfts: string[], program: string, size: number) {
  const ids = nfts.map((m) => pda(["position", unb58(m)], program));
  const found = (await accounts(ids)).map((a, i) => (a?.owner === program && a.data.length === size ? { id: ids[i], d: a.data } : null)).filter((x) => x !== null);
  return found;
}

export async function orca(nfts: string[]): Promise<ChainPosition[]> {
  // ponytail: positions held in an Orca position bundle are not read; add them if a wallet asks.
  const found = await nftPositions(nfts, ORCA, 216);
  const pools = await accounts(found.map((f) => key(f.d, 8)));
  return found.flatMap(({ id, d }, i) => {
    const w = pools[i]?.data;
    return w ? [{
      id, venue: "Orca Whirlpool", pool: key(d, 8), mintA: key(w, 101), mintB: key(w, 181),
      lower: tickPrice(d.readInt32LE(88)), upper: tickPrice(d.readInt32LE(92)), price: sqrtPrice(u128(w, 65)),
      liquidity: Number(u128(d, 72)), poolLiquidity: Number(u128(w, 49)),
    }] : [];
  });
}

export async function clmm(nfts: string[]): Promise<ChainPosition[]> {
  const found = (await Promise.all(Object.keys(CLMM).map(async (program) => (await nftPositions(nfts, program, 281)).map((f) => ({ ...f, program }))))).flat();
  const pools = await accounts(found.map((f) => key(f.d, 41)));
  return found.flatMap(({ id, d, program }, i) => {
    const w = pools[i]?.data;
    return w ? [{
      id, venue: CLMM[program], pool: key(d, 41), mintA: key(w, 73), mintB: key(w, 105),
      lower: tickPrice(d.readInt32LE(73)), upper: tickPrice(d.readInt32LE(77)), price: sqrtPrice(u128(w, 253)),
      liquidity: Number(u128(d, 81)), poolLiquidity: Number(u128(w, 237)),
    }] : [];
  });
}

/** Meteora DAMM v2: every position spans the pool's own price range, or, in compounding pools, holds a share of the reserves. */
export async function damm(nfts: string[]): Promise<ChainPosition[]> {
  const found = await nftPositions(nfts, DAMM, 408);
  const pools = await accounts(found.map((f) => key(f.d, 8)));
  return found.flatMap(({ id, d }, i): ChainPosition[] => {
    const w = pools[i]?.data;
    if (!w) return [];
    const liq = u128(d, 152) + u128(d, 168) + u128(d, 184), poolLiq = u128(w, 360);
    const base = { id, venue: "Meteora DAMM v2", pool: key(d, 8), mintA: key(w, 168), mintB: key(w, 200), price: sqrtPrice(u128(w, 456)) };
    if (w.readUInt8(484) === 2) {
      // Compounding pool: constant product, amounts pro rata to the pool's token amounts.
      const a = w.readBigUInt64LE(680), b = w.readBigUInt64LE(688);
      return [{ ...base, lower: null, upper: null, amounts: [poolLiq > 0n ? (a * liq) / poolLiq : 0n, poolLiq > 0n ? (b * liq) / poolLiq : 0n] as [bigint, bigint], share: poolLiq > 0n ? Number(liq) / Number(poolLiq) : 0 }];
    }
    const lo = sqrtPrice(u128(w, 424)), hi = sqrtPrice(u128(w, 440)), full = lo < 1e-12 && hi > 1e12;
    // DAMM v2 keeps liquidity scaled up by 2^64 against Orca's convention (checked against the pool's token amounts).
    return [{ ...base, lower: full ? null : lo, upper: full ? null : hi, liquidity: Number(liq) / Q64, poolLiquidity: Number(poolLiq) / Q64 }];
  });
}

const i64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };

/** Meteora DLMM positions: accounts the wallet owns (owner at byte 40), valued bin by bin from the pair's bin arrays. */
async function dlmm(owner: string): Promise<ChainPosition[]> {
  const list = await programAccounts(DLMM, [{ memcmp: { offset: 0, bytes: Buffer.from(POSITION_V2, "hex").toString("base64"), encoding: "base64" } }, { memcmp: { offset: 40, bytes: owner } }]);
  const pairs = await accounts(list.map((p) => key(p.account.data, 8)));
  const arrayOf = (id: number) => Math.floor(id / 70);
  const arrays = list.map(({ account: { data: d } }) => {
    const lo = d.readInt32LE(7912), hi = d.readInt32LE(7916), pair = unb58(key(d, 8));
    const idx = Array.from({ length: arrayOf(hi) - arrayOf(lo) + 1 }, (_, i) => arrayOf(lo) + i);
    return new Map(idx.map((n) => [n, pda(["bin_array", pair, i64(n)], DLMM)]));
  });
  const arrayAccs = await accounts(arrays.flatMap((m) => [...m.values()]));
  const byAddress = new Map(arrays.flatMap((m) => [...m.values()]).map((a, i) => [a, arrayAccs[i]]));
  return list.flatMap(({ address, account: { data: d } }, n) => {
    const pair = pairs[n]?.data;
    if (!pair) return [];
    const lo = d.readInt32LE(7912), hi = d.readInt32LE(7916), active = pair.readInt32LE(76), step = pair.readUInt16LE(80);
    let a = 0n, b = 0n, share = 0;
    for (let id = lo; id <= hi; id++) {
      // Bins past the 70th sit after the base account, 112 bytes each (extendable positions, July 2025).
      const k = id - lo, mine = k < 70 ? u128(d, 72 + 16 * k) : 8120 + (k - 70) * 112 + 16 <= d.length ? u128(d, 8120 + (k - 70) * 112) : 0n;
      const arr = byAddress.get(arrays[n].get(arrayOf(id))!)?.data;
      if (!arr) continue;
      // Bin: amount_x u64, amount_y u64, price u128, liquidity_supply u128, ...; 144 bytes each from byte 56.
      const o = 56 + 144 * (id - arrayOf(id) * 70), supply = u128(arr, o + 32);
      if (supply > 0n && mine > 0n) {
        a += (arr.readBigUInt64LE(o) * mine) / supply;
        b += (arr.readBigUInt64LE(o + 8) * mine) / supply;
        if (id === active) share = Number((mine * 1_000_000n) / supply) / 1e6;
      }
    }
    const binPrice = (id: number) => (1 + step / 1e4) ** id;
    return [{ id: address, venue: "Meteora DLMM", pool: key(d, 8), mintA: key(pair, 88), mintB: key(pair, 120), lower: binPrice(lo), upper: binPrice(hi), price: binPrice(active), amounts: [a, b] as [bigint, bigint], share }];
  });
}

/** LP tokens: Raydium's by their mint authority and Raydium's API, PumpSwap's by the pool that is their mint authority. */
export async function lpTokens(tokens: { mint: string; amount: bigint }[]): Promise<ChainPosition[]> {
  const mints = await accounts(tokens.map((t) => t.mint));
  // Mint: mint_authority COption<Pubkey> (u32 tag, key), supply u64 at 36.
  const authority = mints.map((m) => (m && m.data.length >= 82 && m.data.readUInt32LE(0) === 1 ? key(m.data, 4) : null));
  const out: ChainPosition[] = [];
  const raydium = tokens.filter((_, i) => RAYDIUM_LP[authority[i] ?? ""]);
  if (raydium.length) {
    const res = await fetch(`https://api-v3.raydium.io/pools/info/lps?lps=${raydium.map((t) => t.mint).join(",")}`, { signal: AbortSignal.timeout(15000) });
    const info: any[] = (await res.json()).data ?? [];
    info.forEach((p, i) => {
      if (!p?.id || !(p.lpAmount > 0)) return;
      const t = raydium[i], held = Number(t.amount) / 10 ** p.lpMint.decimals / p.lpAmount;
      const raw = (ui: number, dec: number) => BigInt(Math.round(ui * held * 10 ** dec));
      out.push({ id: t.mint, venue: RAYDIUM_LP[authority[tokens.indexOf(t)]!], pool: p.id, mintA: p.mintA.address, mintB: p.mintB.address, lower: null, upper: null,
        price: (p.mintAmountB * 10 ** p.mintB.decimals) / (p.mintAmountA * 10 ** p.mintA.decimals), amounts: [raw(p.mintAmountA, p.mintA.decimals), raw(p.mintAmountB, p.mintB.decimals)], share: held });
    });
  }
  // A PumpSwap LP mint's authority is its pool.
  const others = tokens.map((t, i) => ({ t, pool: authority[i] })).filter((x) => x.pool && !RAYDIUM_LP[x.pool]);
  const pools = await accounts(others.map((x) => x.pool!));
  const pump = others.map((x, i) => ({ ...x, w: pools[i]?.owner === PUMPSWAP && pools[i]!.data.length >= 211 ? pools[i]!.data : null })).filter((x) => x.w && key(x.w, 107) === x.t.mint);
  const vaults = await accounts(pump.flatMap((x) => [key(x.w!, 139), key(x.w!, 171)]));
  pump.forEach(({ t, pool, w }, i) => {
    // lp_supply in the pool, not the mint's supply: burned LP tokens are left out of it.
    const supply = w!.readBigUInt64LE(203), va = vaults[2 * i]?.data, vb = vaults[2 * i + 1]?.data;
    if (!va || !vb || supply === 0n) return;
    const ra = va.readBigUInt64LE(64), rb = vb.readBigUInt64LE(64);
    out.push({ id: t.mint, venue: "PumpSwap", pool: pool!, mintA: key(w!, 43), mintB: key(w!, 75), lower: null, upper: null, price: Number(rb) / Number(ra),
      amounts: [(ra * t.amount) / supply, (rb * t.amount) / supply], share: Number(t.amount) / Number(supply) });
  });
  return out;
}

/** Every LP position the wallet holds on the venues read here, and what could not be read. */
export async function positions(owner: string): Promise<{ found: ChainPosition[]; skipped: string[] }> {
  const { nfts, tokens } = await holdings(owner);
  // One venue at a time: the public RPC limits connections per IP, and a burst fails where a queue gets through.
  const reads: [string, () => Promise<ChainPosition[]>][] = [["Orca", () => orca(nfts)], ["Raydium CLMM", () => clmm(nfts)], ["Meteora DAMM v2", () => damm(nfts)], ["Meteora DLMM", () => dlmm(owner)], ["LP token", () => lpTokens(tokens)]];
  const found: ChainPosition[] = [], skipped: string[] = [];
  for (const [name, read] of reads) await read().then((list) => found.push(...list), (e: Error) => skipped.push(`${name} positions could not be read (${e.message}).`));
  return { found, skipped };
}
