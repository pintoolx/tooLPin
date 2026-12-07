// How the numbers are checked: the validation results, what each figure means, and the known limits.
// The same results are in the README; this page is for visitors who never open the repository.
import type { PoolRisk, TopPool } from "../lib/types.js";
import { lpable, lpFees, venue } from "./home.js";
import { ratingCell } from "./rating.js";
import { api, app, esc, ok, pct, usd } from "./util.js";

const CHECKS: [check: string, result: string][] = [
  ["Modelled LP fees against the pool's own on-chain fee-growth counter, 5-minute window, 4 pools", "Model / chain between 0.988 and 1.009 (Orca SOL/USDC, Orca cbBTC/USDC, Raydium CLMM SOL/USDC, Raydium CLMM USD1/USDC)"],
  ["The same check, repeated by the validation script, 2-minute window", "Orca 0.999 and 0.998, Raydium 1.000 and 1.000"],
  ["CoinGecko candle volume against the sum of its own trades", "1.0000 on two pools"],
  ["CoinGecko 24h volume against the venue's own API", "Orca within 0.5% (3 pools), Meteora within 1.5% (9 pools). Raydium's API reports 17% to 48% less; the fee-growth check sides with CoinGecko"],
  ["Fee tier decoded from the pool account against the venue's API", "Equal on Orca (3 pools), Raydium (4), Meteora DLMM (3) and Meteora DAMM v2 (5)"],
  ["Modelled LP fees against Meteora's reported LP fees, DAMM v2", "Within 2% on 3 pools"],
  ["Wallet LP-token positions against the same share of CoinGecko's TVL", "PumpSwap within 0.01%, Raydium CPMM within 0.4%"],
  ["Pool price decoded on chain against CoinGecko's, wallet positions on five venues", "Within 0.3% on every one (Raydium CLMM, Byreal, Meteora DAMM v2, PumpSwap, Raydium CPMM)"],
  ["Move transaction for an Orca position, simulated on mainnet on 2026-12-07", "28 of 28 prepared for 4 real SOL/USDC positions worth $244 to $67,752, at their own width and at ±0.5% to ±30%: 1,026 to 1,139 of 1,232 bytes, swap cost 0.007% to 0.073% of the position, 0.2% to 0.6% left loose in the wallet"],
];

const TERMS: [term: string, meaning: string][] = [
  ["Fee APR", "Fees paid to LPs over the last 24 hours as a yearly rate on the pool's TVL. A pool-wide average: a concentrated position earns more or less."],
  ["Fees per $1 lost", "Over 90 days, what liquidity at the price earned in fees for each dollar it lost to arbitrage (loss-versus-rebalancing). Below $1, fees did not cover the arbitrage loss."],
  ["Arbitrage cost a day", "For a position: the loss-versus-rebalancing expected at the pool's 30-day volatility, while the position is in range. It is a model estimate."],
  ["Chance in range in 7 days", "From the 30-day volatility, assuming no trend. Wide ranges are almost certain; ranges a few percent wide often are not."],
  ["Rating", "Four grades on fixed scales, each printed with the figure behind it: profitability, income stability, price risk, flow quality. The overall grade is read from their points, held to two letters above the weakest, and S only when every grade is A or better. A failed check makes it F."],
];

export function renderMethod() {
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">Method</span>
      <h1>How the numbers <span>are checked.</span></h1>
      <p>Every figure starts from CoinGecko market data and the pool's own Solana account. Where an independent record exists, the figure was compared with it. All checks are reproducible from the repository.</p>
    </section>
    <section class="panel example" id="method-example"><span class="eyebrow">A live example</span><p class="muted">Loading today's pools…</p></section>
    <section class="panel"><h2>Checked against independent records</h2>
      <div class="table-wrap"><table class="wrap"><thead><tr><th>Check</th><th>Result</th></tr></thead><tbody>${CHECKS.map(([c, r]) => `<tr><td>${c}</td><td>${r}</td></tr>`).join("")}</tbody></table></div>
      <p class="muted">The fee-growth check tests all the inputs together. The counter is the venue's own record of fees per unit of liquidity, so a match means volume, fee tier, LP share and liquidity are all right.</p>
    </section>
    <section class="panel"><h2>Where the simple model is wrong, and how the app corrects it</h2>
      <ul class="plain">
        <li>Meteora DLMM charges a variable fee on top of the base fee: LP income ran at 1.13x to 1.21x the base fee on three pools, more on volatile days. Backtests start from the pool's own lifetime ratio, which can be edited. Wallet fee estimates use the base fee only, so they err low.</li>
        <li>Meteora DAMM v2 fee schedules and DLMM Pro fees are not in the pool account; the pool page takes them from Meteora's API and says so.</li>
        <li>PumpSwap's fee is assumed (0.25%, 0.20% to LPs) and marked with an asterisk.</li>
        <li>CoinGecko prices each trade by its own ratio, so a trade of a few base units prints whatever rounding left: 29/31 on a pair that trades at 1.000. On a dollar pair such prints sat in about three hourly candles in ten. They are removed before anything uses the candles: a candle with under $1 traded carries the price before it, a close that jumps more than eight typical moves and is back within three traded candles is flattened, and a high or low reaches at most that far past the open and close. Heavy volume widens the allowance, so a real crash stays: every close on Orca SOL/USDC over 90 days is unchanged.</li>
      </ul>
    </section>
    <section class="panel"><h2>What the figures mean</h2>
      <dl class="terms">${TERMS.map(([t, m]) => `<dt>${t}</dt><dd>${m}</dd>`).join("")}</dl>
    </section>
    <section class="panel"><h2>Limits</h2>
      <ul class="plain">
        <li>A rating is an opinion formed from the last 90 days, not advice or a forecast. Its cut-offs are judgements, printed with every grade.</li>
        <li>Backtests rebalance at candle closes and do not charge the entry swap. Suggested strategies are checked on a third of the period they were not picked on; passing it does not guarantee future results.</li>
        <li>Meteora DLMM is modelled as a uniform range; curve and bid-ask shapes are not.</li>
        <li>Removing bad prints also removes a real spike that returns within three candles on ordinary volume. Dollar values use CoinGecko's dollar price for each candle, which wobbles by a few tenths of a percent on quiet pools: a drawdown near 1% on a dollar pair is inside that noise.</li>
        <li>Wallet positions held in an Orca position bundle are not read yet. Unclaimed fees are not counted in a position's value.</li>
        <li>Opening a position is prepared on Orca Whirlpool, Raydium CLMM, Byreal CLMM, PancakeSwap v3, Meteora DLMM, Meteora DAMM v2, Raydium CPMM, Raydium AMM v4, PumpSwap and Meteora DAMM v1; other pools link to their venue. Raydium CLMM and PancakeSwap v3 size a position from one token, so it is sized to survive the price running against it for 20 seconds, by as far as that pool's own one-minute moves reach (never under 0.02%), and leaves more in the wallet the narrower the range: at ±1%, about 2% on dollar pairs and 9% to 18% on SOL and smaller tokens, as measured on 2026-12-07. Pressing sign prepares and simulates the transaction once more, so the price has only the wallet's confirmation to move. A Meteora DLMM position holds at most 69 bins, so on pools with narrow bins the range is narrower than asked, and the preview says so. No opening has been signed and sent by us.</li>
        <li>A move is prepared for Orca positions only, and an opening on the ten venues the pool page names; both are signed by the owner in their own wallet, and tooLPin holds no wallet's keys. What the page shows is the cluster's simulation at that moment: the price moves before the transaction lands, which leaves more or less loose in the wallet, and past 0.3% the transaction fails whole. No move has been signed and sent by us.</li>
        <li>Incentives are the only part tooLPin runs by itself. Its key sets each LP's stake on the farms that name it, about every 10 minutes, and holds the SOL each sponsor sends for LP entries' rent and tooLPin's fees, counted per campaign. The key can set stakes and nothing else: it cannot withdraw a reward, but whoever holds it decides who earns, so each campaign's page lists every stake it set and the sponsor can replace the key at any time. No campaign has run with real money yet.</li>
        <li>CoinGecko's pool history on Solana starts on 2026-04-30 for the largest pools; those pools are flagged.</li>
      </ul>
    </section>`;
  example();
}

/** Why fee APR is not what an LP keeps, on a real pool: the one paying the most fees whose LPs still lost more to
 *  arbitrage than the fees paid back. */
async function example() {
  const { pools, risk } = await api<{ pools: TopPool[]; risk: Record<string, PoolRisk> }>("/api/top").catch(() => ({ pools: [] as TopPool[], risk: {} as Record<string, PoolRisk> }));
  const el = document.getElementById("method-example");
  if (!el) return; // the visitor has moved on
  const p = pools.filter((x) => lpable(x) && ok(x.feeApr24h) && x.tvlUsd >= 1e6 && !x.tags.includes("dollar") && ok(risk[x.address]?.feesPerLoss) && risk[x.address].feesPerLoss! < 1)
    .sort((a, b) => lpFees(b) - lpFees(a))[0];
  if (!p) { el.remove(); return; }
  const r = risk[p.address], back = r.feesPerLoss!;
  el.innerHTML = `
    <span class="eyebrow">A live example: ${esc(p.name)} on ${esc(venue(p))}</span>
    <h2>Fee APR does not show what LPs lose to arbitrage</h2>
    <div class="steps">
      <div><span class="eyebrow">1. Fee APR</span><div class="big">${pct(p.feeApr24h, 0)}</div><p class="muted">Last 24 hours: ${usd(lpFees(p))} paid to LPs on ${usd(p.tvlUsd)} TVL.</p></div>
      <div><span class="eyebrow">2. Fees per $1 lost to arbitrage</span><div class="big bad">$${back.toFixed(2)}</div><p class="muted">Paid back in fees for every $1 its LPs lost to arbitrage over the last ${r.days >= 90 ? 90 : r.days} days, with liquidity at the price.</p></div>
      <div><span class="eyebrow">3. Rating</span><div class="big">${ratingCell(r, true, "")}</div><p class="muted">Fees covered ${pct(back, 0)} of the arbitrage loss. The grade combines this with three other measures, each on a fixed, published scale.</p></div>
    </div>
    <div class="actions"><a class="primary" href="#/pool/${esc(p.address)}">Open this pool</a><a class="secondary" href="#/pool/${esc(p.address)}?range=0.1&days=30&run=1">Backtest $10,000 in it</a></div>`;
}
