// Checks the fee model against the chain itself. Usage: npm run validate [-- seconds]
//
// Concentrated pools keep a fee-growth counter: LP fees earned per unit of liquidity, updated on
// every swap. Reading it twice gives the true LP fee income over the window. The model predicts
// the same quantity as CoinGecko volume x fee tier x LP share / active liquidity. A ratio of 1.00
// means CoinGecko's volume, the decoded fee tier and the decoded LP share are all right at once.
import { cg } from "../lib/cg.js";

const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const NET = "/onchain/networks/solana";
const SOL = "So11111111111111111111111111111111111111112", USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// [name, address, layout, fee tier, LP share, token0, decimals0, token1, decimals1]; fee figures as decoded by lib/chain.ts.
type Layout = "orca" | "raydium";
const POOLS: [string, string, Layout, number, number, string, number, string, number][] = [
  ["Orca SOL/USDC 0.04%", "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", "orca", 0.0004, 0.87, SOL, 9, USDC, 6],
  ["Raydium CLMM SOL/USDC 0.04%", "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv", "raydium", 0.0004, 0.84, SOL, 9, USDC, 6],
];
// Byte offsets of [fee growth 0, fee growth 1, liquidity] in each pool account.
const LAYOUT: Record<Layout, [number, number, number]> = { orca: [165, 245, 49], raydium: [277, 293, 237] };
const seconds = Number(process.argv[2]) || 300;
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const u128 = (d: Buffer, o: number) => d.readBigUInt64LE(o) | (d.readBigUInt64LE(o + 8) << 64n);

async function rpc(method: string, params: unknown[]): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const json = await res.json().catch(() => ({}));
    if (json.result !== undefined) return json.result;
    if (attempt === 4) throw new Error(json.error?.message || `RPC HTTP ${res.status}`);
    await sleep(1.5);
  }
}
async function snapshot() {
  const r = await rpc("getMultipleAccounts", [POOLS.map((p) => p[1]), { encoding: "base64", commitment: "confirmed" }]);
  const t = await rpc("getBlockTime", [r.context.slot]);
  return { t, pools: r.value.map((a: any, i: number) => { const d = Buffer.from(a.data[0], "base64"), [g0, g1, l] = LAYOUT[POOLS[i][2]]; return { g0: u128(d, g0), g1: u128(d, g1), L: Number(u128(d, l)) }; }) };
}

const a = await snapshot();
console.log(`Watching ${POOLS.length} pools for ${seconds}s...`);
await sleep(seconds);
const b = await snapshot();
console.log("Waiting 150s for CoinGecko to index the window...");
await sleep(150);

let worst = 0;
for (const [i, [name, address, , fee, lp, mint0, dec0, mint1, dec1]] of POOLS.entries()) {
  const trades: any[] = [];
  for (let page: string | null = `${NET}/pools/${address}/trades?per_page=300`, n = 0; page && n < 20; n++) {
    const json = await cg(page, 0);
    trades.push(...json.data.map((t: any) => t.attributes));
    const oldest = json.data.at(-1);
    page = json.meta?.next_cursor && oldest && Date.parse(oldest.attributes.block_timestamp) / 1000 > a.t ? `${NET}/pools/${address}/trades?per_page=300&cursor=${encodeURIComponent(json.meta.next_cursor)}` : null;
  }
  const inWindow = trades.filter((t) => { const ts = Date.parse(t.block_timestamp) / 1000; return ts > a.t && ts <= b.t; });
  const sold = (mint: string) => inWindow.filter((t) => t.from_token_address === mint).reduce((s, t) => s + Number(t.from_token_amount), 0);
  const A = a.pools[i], B = b.pools[i], L = (A.L + B.L) / 2;
  // Fees are charged on the token going in, so each token's counter measures the volume sold into the pool.
  const chain = (g1: bigint, g0: bigint, dec: number) => (Number(g1 - g0) / 2 ** 64) * L / (fee * lp) / 10 ** dec;
  const r0 = sold(mint0) / chain(B.g0, A.g0, dec0), r1 = sold(mint1) / chain(B.g1, A.g1, dec1);
  worst = Math.max(worst, Math.abs(r0 - 1), Math.abs(r1 - 1));
  console.log(`${name}: ${inWindow.length} CoinGecko trades in ${b.t - a.t}s. Model / chain: ${r0.toFixed(3)} (token 0 in), ${r1.toFixed(3)} (token 1 in). Liquidity moved ${((B.L / A.L - 1) * 100).toFixed(1)}%.`);
}
// Liquidity is averaged over the window, so a few percent of slack is expected when it moves.
console.log(worst < 0.05 ? "PASS: the fee model matches on-chain fee growth within 5%." : "FAIL: model and chain differ by more than 5%.");
process.exit(worst < 0.05 ? 0 : 1);
