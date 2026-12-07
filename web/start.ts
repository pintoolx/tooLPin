// The front door: one live example of why fee APR is not what an LP keeps, then a way in for each kind of visitor.
import type { PoolRisk, TopPool } from "../lib/types.js";
import { lpable, lpFees, feeYield, venue } from "./home.js";
import { rank, ratingCell } from "./rating.js";
import { $, api, app, esc, message, ok, pct, usd } from "./util.js";
import { savedWallet } from "./wallet.js";
import { ago } from "./talk.js";
import type { Post } from "../lib/types.js";

const PRESETS: [label: string, query: string][] = [
  ["$1,000 in SOL, BTC or ETH pairs for 30 days, low risk", "deposit=1000&days=30&assets=major&appetite=low"],
  ["$10,000 in dollar pairs for 90 days", "deposit=10000&days=90&assets=dollar&appetite=low"],
  ["$5,000 in tokenized stocks for 7 days, high risk", "deposit=5000&days=7&assets=stock&appetite=high"],
];

export async function renderStart() {
  const mine = savedWallet(); // a returning visitor's wallet goes straight to its positions
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">tooLPin</span>
      <h1>What Solana LPs earn <span>after arbitrage.</span></h1>
      <p>Fee APR shows what a pool pays its LPs. It does not show what they lose when the price moves and arbitrageurs trade against the pool at a stale price. tooLPin measures both for every listed Solana pool, grades each pool from S to F, and checks the positions in your wallet. It can prepare a transaction to open a position on ten venues or move an Orca position, and you sign it in your own wallet. tooLPin never holds an LP's keys or funds. <a href="#/method">How the numbers are checked</a>.</p>
    </section>
    <section class="panel example" id="start-example"><span class="eyebrow">A live example</span><p class="muted">Loading today's pools…</p></section>
    <section class="paths">
      <article class="panel path">
        <span class="eyebrow">I already provide liquidity</span>
        <h2>Check my positions</h2>
        <p class="muted">Lists every position your wallet holds on Orca, Raydium, Byreal, PancakeSwap, Meteora and PumpSwap, with its range status, daily fees, daily arbitrage cost and any better-rated pool for the pair. Orca positions can be re-centred from there.</p>
        <div class="actions">${mine ? `<a class="primary" href="#/wallet/${esc(mine)}">See my positions</a><a href="#/wallet">Use another wallet</a>` : `<a class="primary" href="#/wallet">Connect a wallet</a>`}</div>
      </article>
      <article class="panel path">
        <span class="eyebrow">I want to provide liquidity</span>
        <h2>Find a pool for my token</h2>
        <form id="start-find" class="find"><label class="field"><span class="eyebrow">Token</span><input name="token" placeholder="SOL, JUP, USDC…" autocomplete="off" spellcheck="false"></label><button type="submit" class="secondary">Find</button></form>
        <ol class="found" id="start-found"></ol>
      </article>
      <article class="panel path">
        <span class="eyebrow">I follow the market</span>
        <h2>Market today</h2>
        <p class="muted">The pools that paid LPs the most in the last 24 hours, the ones whose fees beat their arbitrage loss, dollar pairs, tokenized stocks away from their reference price, and every listed pool with its grade.</p>
        <div class="actions"><a class="secondary" href="#/market">Open market today</a><a class="secondary" href="#/protocols">By protocol</a></div>
      </article>
      <article class="panel path">
        <span class="eyebrow">I want a plan</span>
        <h2>Ask the AI analyst</h2>
        <p class="muted">It screens pools, backtests ranges and re-tests its pick on days it did not use to choose it. Start from one of these goals:</p>
        <ul class="presets">${PRESETS.map(([label, q]) => `<li><a href="#/analyst?${q}">${esc(label)}</a></li>`).join("")}</ul>
      </article>
    </section>
    <section class="panel strip">
      <p><strong>For token teams:</strong> pay a pool's LPs a reward on top of fees, split by their liquidity at the price. <a href="#/incentives">Start an incentive</a></p>
      <p id="start-talk"><strong>Talk:</strong> <span class="muted">each pool page has a discussion thread.</span> <a href="#/talk">All posts</a></p>
    </section>`;
  latestPost();
  let pools: TopPool[], risk: Record<string, PoolRisk>;
  try { ({ pools, risk } = await api<{ pools: TopPool[]; risk: Record<string, PoolRisk> }>("/api/top")); }
  catch (e) { $("start-example").innerHTML = `<p class="muted">Could not load pools: ${esc(message(e))}</p>`; return; }
  if (!document.getElementById("start-example")) return; // the visitor has moved on
  example(pools, risk);
  finder(pools, risk);
}

/** The pool paying the most fees whose LPs still lost more to arbitrage than the fees paid back. */
function example(pools: TopPool[], risk: Record<string, PoolRisk>) {
  const p = pools.filter((x) => lpable(x) && ok(x.feeApr24h) && x.tvlUsd >= 1e6 && !x.tags.includes("dollar") && ok(risk[x.address]?.feesPerLoss) && risk[x.address].feesPerLoss! < 1)
    .sort((a, b) => lpFees(b) - lpFees(a))[0];
  if (!p) { $("start-example").remove(); return; }
  const r = risk[p.address], back = r.feesPerLoss!;
  $("start-example").innerHTML = `
    <span class="eyebrow">A live example: ${esc(p.name)} on ${esc(venue(p))}</span>
    <div class="steps">
      <div><span class="eyebrow">1. Fee APR</span><div class="big">${pct(p.feeApr24h, 0)}</div><p class="muted">last 24 hours: ${usd(lpFees(p))} paid to LPs on ${usd(p.tvlUsd)} TVL.</p></div>
      <div><span class="eyebrow">2. Fees per $1 lost to arbitrage</span><div class="big bad">$${back.toFixed(2)}</div><p class="muted">paid back in fees for every $1 its LPs lost to arbitrage over the last ${r.days >= 90 ? 90 : r.days} days, with liquidity at the price.</p></div>
      <div><span class="eyebrow">3. Rating</span><div class="big">${ratingCell(r, true, "")}</div><p class="muted">Fees covered ${pct(back, 0)} of the arbitrage loss. The grade combines this with three other measures, each on a fixed, published scale.</p></div>
    </div>
    <div class="actions"><a class="primary" href="#/pool/${esc(p.address)}">Open this pool</a><a class="secondary" href="#/pool/${esc(p.address)}?range=0.1&days=30&run=1">Backtest $10,000 in it</a></div>`;
}

function finder(pools: TopPool[], risk: Record<string, PoolRisk>) {
  const form = $<HTMLFormElement>("start-find"), out = $("start-found");
  // Tokens seen in a pool of two majors or two dollar tokens are themselves one or the other.
  const familiar = new Set(pools.filter((p) => p.tags.includes("major") || p.tags.includes("dollar")).flatMap((p) => [p.base.mint, p.quote.mint]));
  form.onsubmit = (e) => {
    e.preventDefault();
    const t = String(new FormData(form).get("token") ?? "").trim().toLowerCase();
    if (!t) return;
    // A symbol, or failing that a name ("solana"). A pool whose other token is SOL, BTC, ETH or a dollar token comes
    // first: someone holding one token rarely wants to buy an unfamiliar one to pair it with.
    const named = (x: TopPool["base"]) => [x.name?.toLowerCase(), x.coinId, x.coinId?.replace(/^wrapped-/, "")].some((n) => n === t || n === t.replace(/\s+/g, "-")); // SOL is listed as "Wrapped SOL", id wrapped-solana
    const has = (p: TopPool, by: "symbol" | "name") => [p.base, p.quote].find((x) => (by === "symbol" ? x.symbol.toLowerCase() === t : named(x)));
    const by = pools.some((p) => has(p, "symbol")) ? "symbol" : "name";
    const plain = (p: TopPool) => +(p.tags.includes("major") || p.tags.includes("dollar") || familiar.has((has(p, by) === p.base ? p.quote : p.base).mint));
    const list = pools.filter((p) => lpable(p) && has(p, by))
      .sort((a, b) => plain(b) - plain(a) || (rank(risk[b.address]?.rating) ?? -1) - (rank(risk[a.address]?.rating) ?? -1) || (feeYield(b) ?? 0) - (feeYield(a) ?? 0));
    out.innerHTML = list.slice(0, 5).map((p) => `<li><a class="row" href="#/pool/${esc(p.address)}"><span class="grade-slot">${ratingCell(risk[p.address], true, "")}</span><span class="who"><strong>${esc(p.name)}</strong><span class="muted">${esc(venue(p))} · fee yield ${pct(feeYield(p), 0)} · ${usd(p.tvlUsd)} TVL</span></span></a></li>`).join("")
      || `<li class="muted">No listed pool over $100K holds ${esc(t.toUpperCase())}. <a href="#/pools?q=${encodeURIComponent(t)}">Search every pool for it</a></li>`;
    if (list.length > 5) out.insertAdjacentHTML("beforeend", `<li class="muted">${list.length - 5} more: <a href="#/pools?q=${encodeURIComponent(t)}">search all pools for ${esc(t.toUpperCase())}</a>. Pairs with SOL, BTC, ETH or a dollar token come first, then the best rated.</li>`);
  };
}

/** The newest post anyone can read, under the four ways in. */
async function latestPost() {
  const t = await api<{ posts: Post[] }>("/api/talk").catch(() => null), p = t?.posts.find((x) => x.text && !x.hidden && !x.collapsed);
  const el = document.getElementById("start-talk");
  if (!p || !el) return;
  el.innerHTML = `<strong>Latest in Talk:</strong> <a href="#/pool/${esc(p.pool)}">${esc(p.name)}</a>, "${esc(p.text!.length > 140 ? `${p.text!.slice(0, 140)}…` : p.text!)}" <span class="muted">${ago(p.at)}</span> <a href="#/talk">All posts</a>`;
}
