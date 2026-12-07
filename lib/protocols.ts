// How each Solana venue pays its LPs, from the protocols' own documentation as read in December 2026.
// A pool's fee tier and LP share are read from its account where possible; that reading wins over this table.

export interface Protocol {
  family: string;
  /** How liquidity is laid out. */
  model: string;
  /** Share of the swap fee that reaches LPs, by the documentation. */
  lpShare: string;
  variableFee: string;
  /** "compound": fees join the pool's reserves and earn fees themselves. "claim": they wait to be collected. */
  feesArrive: "compound" | "claim";
  rewards: string;
  /** What opening a position costs beyond the transaction fee. */
  opening: string;
  /** Anything the two-way split above does not capture. */
  arriveNote?: string;
  docs?: string;
}

const TICKS = "Rent for the position account, returned on closing. A tick array nobody has opened yet costs about 0.07 SOL, not returned.";
const FORK = "Runs the same pool layout as Raydium CLMM; its costs are not documented separately.";
const POOLED = "Nothing beyond the transaction: liquidity is a share of one pool.";

export const PROTOCOLS: Record<string, Protocol> = {
  "Orca Whirlpool": { family: "Orca", model: "Concentrated: a range of ticks", lpShare: "87%", variableFee: "Only in adaptive-fee pools", feesArrive: "claim", rewards: "Positions in range", opening: TICKS, docs: "https://docs.orca.so" },
  "Raydium CLMM": { family: "Raydium", model: "Concentrated: a range of ticks", lpShare: "84%", variableFee: "Optional, set per pool", feesArrive: "claim", rewards: "Positions in range", opening: TICKS, docs: "https://docs.raydium.io" },
  "Raydium CPMM": { family: "Raydium", model: "Full range, constant product", lpShare: "84%", variableFee: "None", feesArrive: "compound", rewards: "Staked LP tokens", opening: POOLED, docs: "https://docs.raydium.io" },
  "Raydium AMM v4": { family: "Raydium", model: "Full range, constant product", lpShare: "88% (0.22% of a fixed 0.25%)", variableFee: "None", feesArrive: "compound", rewards: "Staked LP tokens", opening: POOLED, docs: "https://docs.raydium.io" },
  "Meteora DLMM": { family: "Meteora", model: "Concentrated: discrete price bins", lpShare: "90% (80% in launch pools)", variableFee: "Built in: rises with volatility, capped at 10%", feesArrive: "claim", rewards: "Only the bin trading at the moment", opening: "Position rent about seven times Orca's, returned on closing. A bin array nobody has opened yet costs about 0.07 SOL, not returned.", docs: "https://docs.meteora.ag" },
  "Meteora DLMM Pro": { family: "Meteora", model: "Concentrated: discrete price bins", lpShare: "Set per pool", variableFee: "Not documented", feesArrive: "claim", rewards: "Not documented", opening: "Not documented in what we read.", docs: "https://docs.meteora.ag" },
  "Meteora DAMM v2": { family: "Meteora", model: "Full range, or one fixed range per pool", lpShare: "80%", variableFee: "A schedule that starts high and decays; optional dynamic fee", feesArrive: "claim", rewards: "All liquidity", opening: "Not documented in what we read.", arriveNote: "A pool can be created in a compounding mode instead.", docs: "https://docs.meteora.ag" },
  "Meteora DAMM v1": { family: "Meteora", model: "Full range: constant product, or a stable curve for pegged pairs", lpShare: "80% on constant-product pools; all of it on the stable pools listed", variableFee: "None", feesArrive: "compound", rewards: "Not documented", opening: POOLED, arriveNote: "The pool's tokens sit in Meteora vaults that lend part of them out, which can add a little yield.", docs: "https://docs.meteora.ag" },
  PumpSwap: { family: "PumpSwap", model: "Full range, constant product", lpShare: "0.20% of volume in graduated pools", variableFee: "Tiers that change with market cap", feesArrive: "compound", rewards: "Not documented", opening: POOLED },
  "Byreal CLMM": { family: "Byreal", model: "Concentrated: a range of ticks", lpShare: "80%", variableFee: "Not documented", feesArrive: "claim", rewards: "Positions in range", opening: FORK },
  "PancakeSwap v3": { family: "PancakeSwap", model: "Concentrated: a range of ticks", lpShare: "84%", variableFee: "Not documented", feesArrive: "claim", rewards: "Positions in range", opening: FORK },
};

/** True where swap fees join the pool's reserves, so an LP's fees compound without a transaction. */
export const compoundsItself = (venue: string | null | undefined) => PROTOCOLS[venue ?? ""]?.feesArrive === "compound";
