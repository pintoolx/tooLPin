// Each venue's own public API, used only to cross-check CoinGecko's volume and our fee model.
// CoinGecko stays the data source; these figures calibrate and flag, they never replace.

import type { ChainInfo, VenueStats } from "./types.js";

type Source = (address: string, chain: ChainInfo) => Promise<VenueStats | null>;
const memo = new Map<string, { at: number; value: VenueStats | null }>();
async function get(url: string): Promise<any> {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const raydium: Source = async (address, chain) => {
  const [d] = (await get(`https://api-v3.raydium.io/pools/info/ids?ids=${address}`)).data ?? [];
  if (!d?.day) return null;
  // volumeFee is the whole swap fee; the LP part follows from the on-chain protocol and fund shares.
  return { source: "Raydium API", volume24h: d.day.volume, lpFees24h: d.day.volumeFee * (chain.lpShare ?? 1), feeRate: d.feeRate, rewardApr: (d.day.rewardApr ?? []).reduce((a: number, b: number) => a + b, 0) / 100 };
};

const SOURCES: Record<string, Source> = {
  "Orca Whirlpool": async (address, chain) => {
    const d = (await get(`https://api.orca.so/v2/solana/pools/${address}`)).data;
    const s = d.stats["24h"];
    // Rewards are reported in USD for the window; as a yearly rate on the venue's own TVL.
    return { source: "Orca API", volume24h: Number(s.volume), lpFees24h: Number(s.fees) * (chain.lpShare ?? 1), feeRate: d.feeRate / 1e6, rewardApr: Number(d.tvlUsdc) > 0 ? (Number(s.rewards) / Number(d.tvlUsdc)) * 365 : null };
  },
  "Raydium CLMM": raydium,
  "Raydium CPMM": raydium,
  "Raydium AMM v4": raydium,
  "Meteora DLMM": async (address) => {
    const d = await get(`https://dlmm.datapi.meteora.ag/pools/${address}`);
    const life = d.cumulative_metrics;
    return {
      source: "Meteora API", volume24h: d.volume["24h"], lpFees24h: d.fees["24h"], feeRate: d.pool_config.base_fee_pct / 100,
      // Base plus variable fee actually paid to LPs per dollar traded, over the pool's whole life.
      lifetimeLpTake: life?.volume > 0 ? life.fees / life.volume : null,
      // The same over the last day, once enough has traded for the ratio to mean something.
      recentLpTake: d.volume["24h"] > 100000 ? d.fees["24h"] / d.volume["24h"] : null,
      // ponytail: Meteora does not say whether farm_apr is a yearly rate, so only the fact of a farm is passed on.
      rewardNote: d.has_farm ? "This pool has a Meteora farm paying rewards on top of fees; see the venue for its rate." : undefined,
    };
  },
  "Meteora DLMM Pro": async (address) => {
    const d = await get(`https://dlmm-pro.datapi.meteora.ag/pools/${address}`);
    return { source: "Meteora API", volume24h: d.volume["24h"], lpFees24h: d.fees["24h"], feeRate: d.pool_config.base_fee_pct / 100, lpShare: 1 - d.pool_config.protocol_fee_pct / 100 };
  },
  "Meteora DAMM v2": async (address) => {
    const d = await get(`https://damm-v2.datapi.meteora.ag/pools/${address}`);
    const c = d.pool_config;
    return {
      source: "Meteora API", volume24h: d.volume["24h"], lpFees24h: d.fees["24h"], feeRate: c.base_fee_pct / 100,
      scheduleActive: !!c.is_fee_scheduler_active,
      range: c.concentrated_liquidity ? { min: c.min_price, max: c.max_price } : null,
    };
  },
};

/** The venue's own 24h volume and LP fees for a pool, or null when the venue has no public API we read. */
export async function venueStats(address: string, chain: ChainInfo): Promise<VenueStats | null> {
  const read = SOURCES[chain.venue ?? ""];
  if (!read) return null;
  const hit = memo.get(address);
  if (hit && Date.now() - hit.at < 300000) return hit.value;
  const value = await read(address, chain).catch(() => null);
  memo.set(address, { at: Date.now(), value });
  return value;
}
