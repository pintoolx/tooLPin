// Shapes that cross the wire between the server (lib/data.ts) and the browser (web/).
import type { Candle } from "./engine.js";
import type { Rating } from "./rating.js";

export interface Token { mint: string; symbol: string; name: string | null; decimals: number | null; coinId: string | null; image: string | null }
export interface Flag { id: "history" | "new" | "tvl"; text: string }
export type PoolKind = "clmm" | "dlmm" | "full" | "closed" | "unknown";

/** What the pool's Solana account says. Fee fields are absent when they could not be read or verified. */
export interface ChainInfo {
  kind: PoolKind;
  program?: string;
  venue?: string | null;
  note?: string | null;
  feeRate?: number | null;
  lpShare?: number | null;
  /** false when the fee is assumed or taken from the venue's API instead of the chain. */
  verified?: boolean;
  tickSpacing?: number;
  binStep?: number;
  variableFeeRate?: number;
  price?: number;
  liquidity?: number;
}

/** A pool as CoinGecko describes it. Price, TVL and volume are 0 when CoinGecko has no figure. */
export interface PoolMarket {
  address: string;
  name: string;
  dex: { id: string; name: string };
  base: Token;
  quote: Token;
  /** Quote tokens per base token. */
  price: number;
  baseUsd: number;
  quoteUsd: number;
  tvlUsd: number;
  /** Keyed by window: m5, m15, m30, h1, h6, h24. */
  volumeUsd: Record<string, number>;
  change: { h1: number | null; h24: number | null };
  tx24: number | null;
  traders24: number | null;
  createdAt: string | null;
  fdvUsd: number | null;
  lockedPct: number | null;
  composition: { base: number; quote: number; baseUsd: number; quoteUsd: number } | null;
  flow: Record<string, { buy: number; sell: number }> | null;
  flags: Flag[];
}
export interface Pool extends PoolMarket { chain: ChainInfo; feeApr24h: number | null }
/** Overview categories: SOL / BTC / ETH pairs, pairs of two dollar-priced tokens, tokenized stocks and RWA, pools under a week old. */
export type Tag = "major" | "dollar" | "stock" | "new";
export interface TopPool extends Pool { tags: Tag[] }

/** One LP position a wallet holds, valued at today's on-chain price. Prices are quote per base, as CoinGecko lists the pool. */
export interface WalletPosition {
  /** Position account, or the LP token mint for pools that issue LP tokens. */
  id: string;
  venue: string;
  kind: PoolKind;
  pool: Pool;
  /** Price bounds; null for a full-range position. */
  lower: number | null;
  upper: number | null;
  price: number;
  base: number;
  quote: number;
  valueUsd: number;
  inRange: boolean;
  /** Share of the liquidity at the current price: what part of each trade's LP fee this position takes. */
  share: number | null;
  feesPerDayUsd: number | null;
  /** Expected loss to arbitrage per day at the pool's 30-day volatility (loss-versus-rebalancing), while in range. */
  lvrPerDayUsd: number | null;
  /** Chance the price is inside the range in 7 days, from the 30-day volatility. */
  stay7d: number | null;
  vol: number | null;
  risk: PoolRisk | null;
  /** The pool's grade on the last snapshot day, when it was different. */
  was: { grade: string; day: string } | null;
  /** The best-rated listed pool for the same two tokens, when it is rated above this one. */
  better: { address: string; name: string; venue: string; grade: string } | null;
}
/** A prepared move of an Orca position to a new range, with what the cluster's simulation of it did. Token A and B are the pool's mint order. */
export interface Move {
  position: string; pool: string; mintA: string; mintB: string; decimalsA: number; decimalsB: number;
  /** Unsigned, base64. It names a recent blockhash, so it is good for about a minute. */
  transaction: string;
  /** Prices are token B per token A, in whole tokens. */
  price: number; from: [lower: number, upper: number]; to: [lower: number, upper: number];
  /** Whole tokens: what the position held, what was swapped, what it holds after, and what was left loose in the wallet. */
  before: [a: number, b: number];
  swap: { sell: "A" | "B"; amount: number; receive: number } | null;
  after: [a: number, b: number];
  loose: [a: number, b: number];
  /** Value lost to the swap's fee and price impact, as a fraction of the position, at the price before the move. */
  cost: number;
  /** Rent for token accounts the transaction opens and leaves open for the wallet. Closing one returns it. */
  rentLamports: number;
  slip: number;
}
/** A new position, prepared and simulated but not signed by the wallet. Amounts are whole tokens, [token A, token B]. */
export interface Open {
  pool: string; venue: string; mintA: string; mintB: string; decimalsA: number; decimalsB: number;
  /** Base64. It names a recent blockhash, so it is good for about a minute. */
  transaction: string;
  /** The address that still has to sign besides the wallet, when the page made the key for it; null when nothing else is missing. */
  cosigner: string | null;
  /** Prices are token B per token A, in whole tokens. `range` is null where liquidity covers every price. */
  price: number; range: [lower: number, upper: number] | null;
  paid: [a: number, b: number];
  swap: { sell: "A" | "B"; amount: number; receive: number } | null;
  /** What the simulation put into the position, and what it left loose in the wallet. */
  added: [a: number, b: number];
  loose: [a: number, b: number];
  /** Value lost to the swap's fee and price impact, as a fraction of what was paid, at the price before the swap. */
  cost: number;
  /** SOL that leaves the wallet besides the tokens: rent for the position's accounts, which closing them returns, and the network fee. */
  rentLamports: number;
  slip: number;
  /** Anything the venue's position calls for saying, such as a range cut short. */
  note: string | null;
}
/** Grades on an earlier day, from the daily snapshot. */
export interface Before { day: string; grades: Record<string, string | null> }
/** A thread post's note of its author's position in the pool, read from Solana by the server when it was posted. */
export type Stamp = { checked: false } | { checked: true; held: false } | { checked: true; held: true; band: string; range: "in" | "out" | "full" };
export interface Post {
  id: string; at: number; pool: string; name: string; venue: string; wallet: string;
  /** Null when hidden, except to a moderator. */
  text: string | null; stamp: Stamp;
  /** Why it is hidden, or null. */
  hidden: string | null;
  /** Reported by three or more wallets: shown folded until a moderator looks. */
  collapsed: boolean; grade: string | null; mine: boolean;
}
export interface TalkMe { wallet: string | null; admin: boolean; readonly: boolean }
export interface WalletView { owner: string; positions: WalletPosition[]; /** Positions found but not shown, and why. */ skipped: string[] }
/**
 * What liquidity at the price earned in fees per dollar it lost to arbitrage, over up to 90 days.
 * `feesPerLoss` is null when it cannot be worked out; `why` then says so.
 */
export interface PoolRisk { feesPerLoss: number | null; days: number; samples: number; why?: string; rating?: Rating }

export interface TokenHealth {
  mint: string; symbol: string; name: string; coinId: string | null; image: string | null;
  gtScore: number | null; verified: boolean | null; holders: number | null; top10Pct: number | null;
  mintAuthority: string | null; freezeAuthority: string | null; devHoldingPct: number | null;
  twitter: string | null; website: string | null;
}
/** The venue's own 24h figures, used to cross-check CoinGecko and the fee model. */
export interface VenueStats {
  source: string;
  volume24h: number;
  lpFees24h: number;
  feeRate?: number;
  lpShare?: number;
  lifetimeLpTake?: number | null;
  /** DLMM: LP fees over volume for the last 24 hours, variable fee included. */
  recentLpTake?: number | null;
  /** Incentives paid on top of fees, as a yearly rate on TVL, by the venue's own API. */
  rewardApr?: number | null;
  rewardNote?: string;
  scheduleActive?: boolean;
  range?: { min: number; max: number } | null;
}
export interface StockRef { id: string; symbol: string; name: string; type: string; issuer: string | null }
export interface LiquidityEstimate { L: number; low: number; high: number; windows: number }
export interface TapeTrade { t: number; side: number; usd: number; price: number; from: string; tx: string }

export interface PoolDetail extends Pool {
  /** Whether tooLPin prepares the opening of a position on this pool's venue. */
  opens: boolean;
  tokens: TokenHealth[];
  /** GeckoTerminal visitors' votes on the pool, as shares (not counts), and how often it was reported as suspicious. */
  community: { positive: number; negative: number; reports: number } | null;
  stock: StockRef | null;
  stockSide: "base" | "quote" | null;
  venue: (VenueStats & { modelLpFees24h: number | null }) | null;
  /** Independent estimates of liquidity at the current price, in sqrt(base x quote) units. */
  liquidity: { onchain: number | null; reserves: number | null; implied: LiquidityEstimate | null; depth: { upUsd: number; downUsd: number; liquidity: number } | null };
  /** Fee calibration against the venue's own figures: multiply modelled fees by `k`. `why` is empty when k is 1. */
  feeModel: { k: number; why: string; /** The multiplier the last 24 hours alone would give (DLMM's variable fee moves with volatility). */ recentK?: number };
  recent: { trades: number; seconds: number; volumeUsd: number; top5Share: number | null; top: { address: string; share: number }[]; tape: TapeTrade[] };
}

export interface CandlesResponse { step: number; candles: Candle[]; requestedFrom: number; firstTs: number | null }
export interface LiquidityHistory { samples: [t: number, L: number][]; requested: number }
export interface Perp { market: string; symbol: string; fundingPct: number | null; openInterestUsd: number; volumeUsd: number | null; basisPct?: number | null; index?: number; price?: number | null }
export interface Peers { base: string; hedgeId: string | null; pools: Pool[]; perps: Perp[]; /** Ratings already worked out for these pools. */ risk: Record<string, PoolRisk> }
/** One venue's result for the same position, or why it could not be run there. */
export interface CompareRow { address: string; venue: string; feeRate: number | null; lpShare: number; full?: boolean; compounds?: boolean; days?: number; netUsd?: number; feesUsd?: number; ilUsd?: number; costsUsd?: number; timeInRange?: number; rebalances?: number; error?: string }
export interface VenueSeries { id: string; name: string; points: [t: number, usd: number][] }

export interface StockPool extends Pool { stockToken: string; issuer: string | null; tokenUsd: number; premium: number | null }
export interface StockAsset {
  id: string; symbol: string; name: string; type: string; image: string | null;
  priceUsd: number | null; volumeUsd: number | null; mcapUsd: number | null; change24h: number | null;
  solana: { mint: string; symbol: string; name: string; issuer: string | null }[];
  perp: Perp | null;
  reference: number | null;
  referenceSource: string;
  pools: StockPool[];
}
export interface Status { plan: string; monthlyCredit: number; used: number; remaining: number; session: { calls: number; cacheHits: number }; /** Pools with a kept rating, and room left for the cache. */ rated?: number; cacheFreeMb?: number | null; /** Whether this server has an Anthropic key, so the analyst can run. */ analyst?: boolean }
