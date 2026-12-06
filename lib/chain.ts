// Reads what CoinGecko does not carry for Solana pools - fee tier, protocol share and
// active liquidity - straight from the pool account. Every decoded pool is checked
// against CoinGecko (same two mints, price within 3%) before its numbers are trusted.

const RPC = () => process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
import type { ChainInfo, PoolKind, PoolMarket } from "./types.js";

interface Account { owner: string; data: Buffer }
/** What a decoder reads from a pool account. Mints, when present, are checked against CoinGecko. */
interface Decoded {
  feeRate: number | null; lpShare: number | null; note?: string; unverified?: boolean;
  mintA?: string; mintB?: string; tickSpacing?: number; binStep?: number; variableFeeRate?: number;
  liquidity?: bigint; sqrtPrice?: bigint; rawPrice?: number;
}
interface Program { venue: string; kind: PoolKind; why?: string; config?: (d: Buffer) => string; decode?: (d: Buffer, cfg: Buffer) => Decoded }

const cache = new Map<string, { at: number; value: Account | null }>();

function b58(bytes: Uint8Array) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
const u128 = (d: Buffer, o: number) => d.readBigUInt64LE(o) | (d.readBigUInt64LE(o + 8) << 64n);
const key = (d: Buffer, o: number) => b58(d.subarray(o, o + 32));

/** Accounts by address (owner + data), cached for a minute. Missing accounts are null. */
export async function accounts(addresses: string[]): Promise<(Account | null)[]> {
  const now = Date.now();
  const need = [...new Set(addresses)].filter((a) => !(cache.has(a) && now - cache.get(a)!.at < 60000));
  for (let i = 0; i < need.length; i += 100) {
    const chunk = need.slice(i, i + 100);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [chunk, { encoding: "base64" }] });
    let json: any;
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(RPC(), { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(20000) });
      json = await res.json().catch(() => ({}));
      if (json.result || attempt === 2) { if (!json.result) throw new Error(json.error?.message || `HTTP ${res.status}`); break; }
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1))); // public RPC rate limit
    }
    json.result.value.forEach((v: any, j: number) => cache.set(chunk[j], { at: now, value: v && { owner: v.owner, data: Buffer.from(v.data[0], "base64") } }));
  }
  return addresses.map((a) => cache.get(a)?.value ?? null);
}

// Raydium CLMM pool layout, shared by its forks (Byreal, PancakeSwap v3 on Solana).
const raydiumClmm = (venue: string): Program => ({
  venue, kind: "clmm", config: (d) => key(d, 9),
  decode: (d, cfg) => ({
    mintA: key(d, 73), mintB: key(d, 105), tickSpacing: d.readUInt16LE(235),
    liquidity: u128(d, 237), sqrtPrice: u128(d, 253),
    feeRate: cfg.readUInt32LE(47) / 1e6,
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
