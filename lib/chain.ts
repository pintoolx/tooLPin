// Reads what CoinGecko does not carry for Solana pools - fee tier, protocol share and
// active liquidity - straight from the pool account. Every decoded pool is checked
// against CoinGecko (same two mints, price within 3%) before its numbers are trusted.

import { createHash } from "node:crypto";
import type { ChainInfo, PoolKind, PoolMarket } from "./types.js";

const RPC = () => process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export interface Account { owner: string; data: Buffer }
/** What a decoder reads from a pool account. Mints, when present, are checked against CoinGecko. */
interface Decoded {
  feeRate: number | null; lpShare: number | null; note?: string; unverified?: boolean;
  mintA?: string; mintB?: string; tickSpacing?: number; binStep?: number; variableFeeRate?: number;
  liquidity?: bigint; sqrtPrice?: bigint; rawPrice?: number;
}
interface Program { venue: string; kind: PoolKind; why?: string; config?: (d: Buffer) => string; decode?: (d: Buffer, cfg: Buffer) => Decoded }

const cache = new Map<string, { at: number; value: Account | null }>();

export function b58(bytes: Uint8Array) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
export const u128 = (d: Buffer, o: number) => d.readBigUInt64LE(o) | (d.readBigUInt64LE(o + 8) << 64n);
export const key = (d: Buffer, o: number) => b58(d.subarray(o, o + 32));

export function unb58(s: string): Buffer {
  let n = 0n;
  for (const c of s) { const v = ALPHABET.indexOf(c); if (v < 0) throw new Error(`Not base58: ${s}`); n = n * 58n + BigInt(v); }
  const out: number[] = [];
  while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== "1") break; out.unshift(0); }
  return Buffer.from(out);
}

// ed25519 field: a program address must not be a point on the curve.
const FP = 2n ** 255n - 19n;
const powmod = (b: bigint, e: bigint) => { let r = 1n; b %= FP; for (; e > 0n; e >>= 1n, b = (b * b) % FP) if (e & 1n) r = (r * b) % FP; return r; };
const ED_D = (((-121665n * powmod(121666n, FP - 2n)) % FP) + FP) % FP;
function onCurve(bytes: Buffer) {
  const y = BigInt("0x" + Buffer.from(bytes).reverse().toString("hex")) & ((1n << 255n) - 1n);
  const y2 = (y * y) % FP, u = (y2 - 1n + FP) % FP, v = (ED_D * y2 + 1n) % FP;
  const x2 = (u * powmod(v, FP - 2n)) % FP;
  return x2 === 0n || powmod(x2, (FP - 1n) / 2n) === 1n; // x^2 = u/v must have a root
}

/** Solana's findProgramAddress: the first bump, from 255 down, whose hash is off the curve. */
export function pda(seeds: (string | Buffer)[], program: string): string {
  const parts = seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : s));
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash("sha256").update(Buffer.concat([...parts, Buffer.from([bump]), unb58(program), Buffer.from("ProgramDerivedAddress")])).digest();
    if (!onCurve(h)) return b58(h);
  }
  throw new Error("No program address found");
}

/** Accounts by address (owner + data), cached for a minute. Missing accounts are null. */
export async function accounts(addresses: string[]): Promise<(Account | null)[]> {
  const now = Date.now();
  const need = [...new Set(addresses)].filter((a) => !(cache.has(a) && now - cache.get(a)!.at < 60000));
  for (let i = 0; i < need.length; i += 100) {
    const chunk = need.slice(i, i + 100);
    const result = await rpc("getMultipleAccounts", [chunk, { encoding: "base64" }]);
    result.value.forEach((v: any, j: number) => cache.set(chunk[j], { at: now, value: v && { owner: v.owner, data: Buffer.from(v.data[0], "base64") } }));
  }
  return addresses.map((a) => cache.get(a)?.value ?? null);
}

/** One JSON-RPC call, retried four times on a rate limit or error, waiting 1, 2, 4 and 8 seconds; `tries` sets another limit. */
export async function rpc(method: string, params: unknown[], tries = 5): Promise<any> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(RPC(), { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(30000) }).catch((e: Error) => ({ status: 0, json: async () => ({ error: { message: e.message } }) }));
    const json: any = await res.json().catch(() => ({}));
    if (json.result !== undefined) return json.result;
    if (attempt === tries - 1) throw new Error(json.error?.message || `HTTP ${res.status}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt)); // public RPC rate limits: per IP, and per method
  }
}

/** Accounts a program owns that match byte filters, e.g. [{ memcmp: { offset, bytes } }]. */
export async function programAccounts(program: string, filters: object[]): Promise<{ address: string; account: Account }[]> {
  const list = await rpc("getProgramAccounts", [program, { encoding: "base64", filters }]);
  return list.map((x: any) => ({ address: x.pubkey, account: { owner: program, data: Buffer.from(x.account.data[0], "base64") } }));
}

// Raydium CLMM pool layout, shared by its forks (Byreal, PancakeSwap v3 on Solana). Byreal may set a pool's own fee
// at 393 over its config's (checked by simulation on four pools on 2026-12-07, where the config's was 2x to 100x it).
const raydiumClmm = (venue: string): Program => ({
  venue, kind: "clmm", config: (d) => key(d, 9),
  decode: (d, cfg) => ({
    mintA: key(d, 73), mintB: key(d, 105), tickSpacing: d.readUInt16LE(235),
    liquidity: u128(d, 237), sqrtPrice: u128(d, 253),
    feeRate: ((venue === "Byreal CLMM" && d.readUInt32LE(393)) || cfg.readUInt32LE(47)) / 1e6,
    ...(venue === "Byreal CLMM" && d[1096] & 0x10 ? { note: "Base fee read from the pool account. This pool's dynamic fee can add to it when the pool's price strays from the oracle's or a swap is large." } : {}),
    lpShare: 1 - cfg.readUInt32LE(43) / 1e6 - cfg.readUInt32LE(53) / 1e6,
  }),
});

const closed = (venue: string, why: string): Program => ({ venue, kind: "closed", why });

/** Owner program -> how to read the pool. `kind` drives which LP model the UI offers. */
const PROGRAMS: Record<string, Program> = {
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: {
    venue: "Orca Whirlpool", kind: "clmm",
    decode: (d) => ({
      mintA: key(d, 101), mintB: key(d, 181), tickSpacing: d.readUInt16LE(41),
      feeRate: d.readUInt16LE(45) / 1e6, lpShare: 1 - d.readUInt16LE(47) / 1e4,
      liquidity: u128(d, 49), sqrtPrice: u128(d, 65),
    }),
  },
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: raydiumClmm("Raydium CLMM"),
  REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2: raydiumClmm("Byreal CLMM"),
  HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq: raydiumClmm("PancakeSwap v3"),
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: {
    venue: "Meteora DLMM", kind: "dlmm",
    decode: (d) => {
      const binStep = d.readUInt16LE(80), activeId = d.readInt32LE(76);
      const feeRate = (d.readUInt16LE(8) * binStep * 10 * 10 ** d.readUInt8(34)) / 1e9;
      // Variable fee from the pool's current volatility accumulator; it moves with every swap.
      const variableFeeRate = (d.readUInt32LE(16) * (d.readUInt32LE(40) * binStep) ** 2) / 1e11 / 1e9;
      return {
        mintA: key(d, 88), mintB: key(d, 120), binStep, feeRate, variableFeeRate,
        lpShare: 1 - d.readUInt16LE(32) / 1e4, rawPrice: (1 + binStep / 1e4) ** activeId,
        note: "Base fee shown. DLMM adds a variable fee in volatile periods, so real fees are at least this.",
      };
    },
  },
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: {
    venue: "Raydium CPMM", kind: "full", config: (d) => key(d, 8),
    decode: (d, cfg) => ({
      mintA: key(d, 168), mintB: key(d, 200),
      feeRate: Number(cfg.readBigUInt64LE(12)) / 1e6,
      lpShare: 1 - Number(cfg.readBigUInt64LE(20)) / 1e6 - Number(cfg.readBigUInt64LE(28)) / 1e6,
      note: "Excludes any creator fee, which does not go to LPs.",
    }),
  },
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": {
    venue: "Raydium AMM v4", kind: "full",
    // Protocol constant: 0.25% per swap, 0.22% of it stays in the pool for LPs.
    decode: () => ({ feeRate: 0.0025, lpShare: 0.88, note: "Fixed protocol fee: 0.25%, of which 0.22% goes to LPs." }),
  },
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: {
    venue: "Meteora DAMM v2", kind: "full",
    decode: (d) => {
      const scheduled = d.readUInt16LE(22) > 0;
      // Checked against Meteora's API on 2026-12-06: base fee and 20% protocol share matched on 5 of 5 unscheduled pools.
      return scheduled
        ? { feeRate: null, lpShare: 1 - d.readUInt8(48) / 100, note: "This pool uses a fee schedule that starts high and decays, so the current fee is not in the pool account. Open the pool to load it from Meteora." }
        : { feeRate: Number(d.readBigUInt64LE(8)) / 1e9, lpShare: 1 - d.readUInt8(48) / 100, note: "Base fee read from the pool account. A dynamic fee may apply on top." };
    },
  },
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: {
    venue: "Meteora DAMM v1", kind: "full",
    // The pool account's fee fields (offsets 330 to 354, MeteoraAg's dynamic-amm IDL, checked against simulated swaps of
    // all 19 listed pools on 2026-12-07); the protocol's cut is a share of the trade fee, not an extra.
    decode: (d) => ({
      feeRate: Number(d.readBigUInt64LE(330)) / Number(d.readBigUInt64LE(338)), lpShare: 1 - Number(d.readBigUInt64LE(346)) / Number(d.readBigUInt64LE(354) || 1n),
      note: "Fee read from the pool account. The pool's tokens sit in Meteora vaults that lend part of them out; that lending yield is not counted here.",
    }),
  },
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: {
    venue: "PumpSwap", kind: "full",
    decode: () => ({ feeRate: 0.0025, lpShare: 0.8, unverified: true, note: "Assumed 0.25% with 0.20% to LPs. PumpSwap fee tiers vary; check the pool and edit if needed." }),
  },
  "9H6tua7jkLhdm3w8BvgpTn5LZNU7g4ZynDmCiNN3q6Rp": closed("HumidiFi", "Proprietary market maker: liquidity is not open to public LPs."),
  ZERor4xhbUycZ6gb9ntrhqscUcZmAbQDjEAtCf4hbZY: closed("ZeroFi", "Proprietary market maker: liquidity is not open to public LPs."),
  MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms: closed("Manifest", "Order book: makers place orders, there is no pooled LP position."),
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": closed("pump.fun", "Bonding curve before graduation: no LP positions."),
  LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj: closed("Raydium LaunchLab", "Bonding curve before graduation: no LP positions."),
  dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN: closed("Meteora DBC", "Bonding curve before graduation: no LP positions."),
  HADRoNbLovyqhCsocfYQYB7QdfCAAinN9HTePvBCVDQ8: closed("Hadron", "Reported to be a proprietary market maker, each pool run by its own operator: not open to public LPs."),
  dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n: {
    venue: "Meteora DLMM Pro", kind: "clmm",
    // ponytail: no account decoder yet; the pool page takes the fee from Meteora's API. Decode on chain when the layout is published.
    decode: () => ({ feeRate: null, lpShare: null, note: "Fee tier is not decoded on chain for this venue yet. Open the pool to load it from Meteora." }),
  },
};

/**
 * On-chain facts for pools. `pools` is [{ address, base: {mint, decimals}, quote: {...}, price }]
 * with price = quote per base from CoinGecko. Returns one entry per pool, or null when the
 * account cannot be read.
 */
export async function chainInfo(pools: Pick<PoolMarket, "address" | "base" | "quote" | "price">[]): Promise<(ChainInfo | null)[]> {
  const accs = await accounts(pools.map((p) => p.address));
  const configs = accs.map((a) => (a && PROGRAMS[a.owner]?.config ? PROGRAMS[a.owner].config!(a.data) : null));
  const wanted = configs.filter((c) => c !== null);
  const cfgAccs = await accounts(wanted);
  const cfgByAddr = new Map(wanted.map((c, i) => [c, cfgAccs[i]]));
  return pools.map((pool, i): ChainInfo | null => {
    const acc = accs[i];
    if (!acc) return null;
    const prog = PROGRAMS[acc.owner];
    if (!prog) return { program: acc.owner, venue: null, kind: "unknown", note: "Unrecognised pool program: fee tier unknown, enter it by hand. Modelled as a full-range pool." };
    if (prog.kind === "closed" || !prog.decode) return { program: acc.owner, venue: prog.venue, kind: "closed", note: prog.why };
    let d: Decoded;
    try {
      // A missing config account makes the decoder throw, which lands in the catch below.
      d = prog.decode(acc.data, cfgByAddr.get(configs[i] ?? "")?.data as Buffer);
    } catch {
      return { program: acc.owner, venue: prog.venue, kind: prog.kind, note: "Pool account did not match the expected layout: fee tier unknown." };
    }
    const out: ChainInfo = { program: acc.owner, venue: prog.venue, kind: prog.kind, feeRate: d.feeRate, lpShare: d.lpShare, note: d.note ?? null, verified: !d.unverified, tickSpacing: d.tickSpacing, binStep: d.binStep, variableFeeRate: d.variableFeeRate };
    if (d.mintA) {
      const forward = d.mintA === pool.base.mint && d.mintB === pool.quote.mint;
      const reverse = d.mintA === pool.quote.mint && d.mintB === pool.base.mint;
      if (!forward && !reverse) return { program: acc.owner, venue: prog.venue, kind: prog.kind, note: "Pool account mints do not match CoinGecko's tokens: on-chain figures withheld." };
      const [decA, decB] = forward ? [pool.base.decimals, pool.quote.decimals] : [pool.quote.decimals, pool.base.decimals];
      const raw = d.rawPrice ?? (d.sqrtPrice !== undefined ? (Number(d.sqrtPrice) / 2 ** 64) ** 2 : null);
      if (raw !== null && decA != null && decB != null) {
        const bPerA = raw * 10 ** (decA - decB);
        out.price = forward ? bPerA : 1 / bPerA;
        // A decoder is only trusted when it reproduces CoinGecko's price for the same pool.
        if (pool.price > 0 && Math.abs(out.price / pool.price - 1) > 0.03) {
          return { program: acc.owner, venue: prog.venue, kind: prog.kind, note: `On-chain price ${out.price.toPrecision(6)} disagrees with CoinGecko ${pool.price.toPrecision(6)}: on-chain figures withheld.` };
        }
        if (d.liquidity !== undefined) out.liquidity = Number(d.liquidity) / 10 ** ((decA + decB) / 2);
      }
    }
    return out;
  });
}
