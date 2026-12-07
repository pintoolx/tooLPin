// Pool page: data, flow and liquidity, token health, stock sessions, backtest and forecast.
import { backtest, candidates, forecast, realizedVol, scan, smoothed, type Bands, type Candle, type Strategy } from "../lib/engine.js";
import type { CandlesResponse, CompareRow, LiquidityHistory, Peers, PoolDetail, PoolRisk, StockAsset, TokenHealth } from "../lib/types.js";
import { compoundsItself, PROTOCOLS } from "../lib/protocols.js";
import { toggleWatch, watched } from "./home.js";
import { openPanel, wireOpen } from "./open.js";
import { talkPanel, wireTalk } from "./talk.js";
import { incentivePanel, wireIncentives } from "./incentives.js";
import { badge, ratingPanel, summary } from "./rating.js";
import { $, api, app, esc, feeCell, flags, message, MODEL, nav, ok, pct, sig, signedPct, tone, usd, usSession } from "./util.js";

// The venue's own page for a pool, where a position is opened. Each form was opened in a browser on 2026-12-07 and
// landed on the pool it names; a venue without a checked form gets the explorer link only.
const raydiumPool = (a: string) => `https://raydium.io/liquidity/increase/?mode=add&pool_id=${a}`;
const VENUE_PAGE: Record<string, (address: string) => string> = {
  "Orca Whirlpool": (a) => `https://www.orca.so/pools/${a}`,
  "Raydium CLMM": (a) => `https://raydium.io/clmm/create-position/?pool_id=${a}`,
  "Raydium CPMM": raydiumPool,
  "Raydium AMM v4": raydiumPool,
  "Meteora DLMM": (a) => `https://www.meteora.ag/dlmm/${a}`,
  "Meteora DAMM v2": (a) => `https://www.meteora.ag/dammv2/${a}`,
  "PancakeSwap v3": (a) => `https://solana.pancake.xyz/clmm/create-position/?pool_id=${a}`,
};
// The way back names the page the visitor came from, where that is not the market table.
const BACK: [prefix: string, label: string][] = [["#/wallet/", "the wallet's positions"], ["#/analyst", "the analyst"], ["#/stocks", "tokenized stocks"], ["#/pools", "all pools"], ["#/protocols", "protocols"]];

// Chart.js is vendored and loaded by a script tag, so it has no types here.
declare const Chart: any;
type Point = { x: number; y: number };

const INK = "#0e0f28", ACCENT = "#2050f2", PINK = "#f22085", LINE = "rgb(171 184 206 / 0.5)", MUTED = "#4c5870";
let charts: any[] = [];

function draw(id: string, type: string, datasets: object[], { y1 = false, yFmt, span, grace = 0 }: { y1?: boolean; yFmt: (v: number) => string; span: number; grace?: number | string }) {
  const el = document.getElementById(id);
  if (!el) return;
  const old = Chart.getChart(el);
  if (old) { charts.splice(charts.indexOf(old), 1); old.destroy(); }
  Chart.defaults.font.family = '"Space Grotesk", Inter, system-ui, sans-serif';
  Chart.defaults.color = MUTED;
  const short = span < 3 * 86400;
  const tick = (v: number) => new Date(v * 1000).toLocaleString("en-US", short ? { month: "short", day: "numeric", hour: "numeric", timeZone: "UTC" } : { month: "short", day: "numeric", timeZone: "UTC" });
  const scales: Record<string, object> = {
    x: { type: "linear", bounds: "data", grid: { color: LINE }, ticks: { maxTicksLimit: 8, callback: tick } },
    y: { grid: { color: LINE }, grace, ticks: { callback: yFmt } },
  };
  if (y1) scales.y1 = { position: "right", grid: { display: false }, ticks: { callback: (v: number) => usd(v) }, beginAtZero: true };
  charts.push(new Chart(el, {
    type, data: { datasets },
    options: {
      animation: false, maintainAspectRatio: false, parsing: false, normalized: true,
      interaction: { mode: "index", intersect: false }, elements: { point: { radius: 0 } }, scales,
      plugins: { legend: { labels: { boxWidth: 12, filter: (i: { text: string }) => !!i.text } }, tooltip: { callbacks: { title: (items: { parsed: Point }[]) => new Date(items[0].parsed.x * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" } } },
    },
  }));
}
const thin = <T>(rows: T[], max = 500): T[] => { const k = Math.ceil(rows.length / max); return k <= 1 ? rows : rows.filter((_, i) => i % k === 0 || i === rows.length - 1); };
const line = (label: string, data: Point[], color: string, extra: object = {}) => ({ label, data, borderColor: color, backgroundColor: color, borderWidth: 2, ...extra });
const stat = (label: string, value: string, sub = "", cls = "") => `<div class="stat ${cls}"><span class="eyebrow">${label}</span><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
/** USD needed to move the price 1% against constant liquidity L: a readable unit for liquidity. */
const moveCost = (L: number, p: { price: number; quoteUsd: number }) => L * Math.sqrt(p.price) * (Math.sqrt(1.01) - 1) * p.quoteUsd;
/** Fills a stat tile; does nothing once the user has left the page. */
function setStat(id: string, value: string, sub: string, cls?: string) {
  const el = document.getElementById(id);
  if (!el) return;
  if (cls !== undefined) el.className = `stat ${cls}`;
  el.querySelector(".value")!.textContent = value;
  el.querySelector(".sub")!.textContent = sub;
}
/** Wires a segmented control: marks the pressed button and reports its data-<key> number. */
function segmented(id: string, key: string, pick: (value: number) => void) {
  const buttons = document.querySelectorAll<HTMLButtonElement>(`#${id} button`);
  buttons.forEach((b) => { b.onclick = () => { buttons.forEach((x) => x.setAttribute("aria-pressed", String(x === b))); pick(Number(b.dataset[key])); }; });
}

export async function renderPool(address: string) {
  charts.forEach((c) => c.destroy()); charts = [];
  app.innerHTML = `<p class="muted" role="status">Loading pool…</p>`;
  let p: PoolDetail;
  try { p = await api<PoolDetail>(`/api/pool/${address}`); }
  catch (e) { app.innerHTML = `<p><a href="#/">Back to market today</a></p><div class="notice">Could not load this pool: ${esc(message(e))}</div>`; return; }
  if (!location.hash.startsWith(`#/pool/${address}`)) return;
  const c = p.chain, closed = c.kind === "closed", full = c.kind === "full" || c.kind === "unknown";
  const liq = p.liquidity;
  const sources = ([
    ["onchain", "Active liquidity read on chain now", liq.onchain],
    ["reserves", "Pool reserves now (exact for constant product)", liq.reserves],
    ["implied", `Implied by the last ${p.recent.trades} trades`, liq.implied?.L],
    ["depth", "CoinGecko 2% depth now (rough)", liq.depth?.liquidity],
  ] as [id: string, label: string, L: number | null | undefined][]).filter((s): s is [string, string, number] => ok(s[2]) && s[2] > 0);
  const nowL = sources[0]?.[2] ?? null;
  // Fee calibration: where the venue's own figures show the plain model is off, start from the venue's ratio.
  const v = p.venue, proto = PROTOCOLS[c.venue ?? ""], auto = compoundsItself(c.venue);
  const volRatio = v && v.volume24h > 0 && p.volumeUsd.h24 > 0 ? p.volumeUsd.h24 / v.volume24h : null;
  const feeRatio = v && v.lpFees24h > 0 && ok(v.modelLpFees24h) && v.modelLpFees24h > 0 ? v.modelLpFees24h / v.lpFees24h : null;
  const { k: feeK, why: feeKWhy } = p.feeModel;
  const flowRow = (k: string, label: string) => { const f = p.flow?.[k]; return f ? `<tr><td>${label}</td><td class="num">${usd(f.buy)}</td><td class="num">${usd(f.sell)}</td><td class="num ${tone(f.buy - f.sell)}">${usd(f.buy - f.sell)}</td></tr>` : ""; };
  const comp = p.composition, baseShare = comp && comp.baseUsd + comp.quoteUsd > 0 ? comp.baseUsd / (comp.baseUsd + comp.quoteUsd) : null;
  const health = (t: TokenHealth) => `<article class="panel"><span class="eyebrow">Token</span><h2>${esc(t.symbol)}</h2><p class="muted">${esc(t.name)}${t.coinId ? " · listed on CoinGecko" : " · not listed on CoinGecko"}</p>
    <dl class="kv"><dt>GeckoTerminal score</dt><dd>${ok(t.gtScore) ? t.gtScore.toFixed(0) + " / 100" : "n/a"}</dd><dt>Holders</dt><dd>${ok(t.holders) ? t.holders.toLocaleString("en-US") : "n/a"}</dd>
    <dt>Held by top 10</dt><dd>${ok(t.top10Pct) ? t.top10Pct.toFixed(1) + "%" : "n/a"}</dd><dt>Mint authority</dt><dd>${esc(t.mintAuthority ?? "n/a")}</dd><dt>Freeze authority</dt><dd>${esc(t.freezeAuthority ?? "n/a")}</dd>
    <dt>Developer holds</dt><dd>${ok(t.devHoldingPct) ? t.devHoldingPct.toFixed(1) + "%" : "n/a"}</dd></dl></article>`;
  const opt = (list: string[][], cur: string) => list.map(([v, l]) => `<option value="${v}"${v === cur ? " selected" : ""}>${l}</option>`).join("");
  const venueName = c.venue ?? p.dex.name, venuePage = closed ? null : VENUE_PAGE[venueName]?.(p.address) ?? null;
  const venueLink = venuePage ? `<a class="secondary" href="${esc(venuePage)}" target="_blank" rel="noopener">Open this pool on ${esc(venueName)}</a>` : "";
  const from = BACK.find(([prefix]) => nav.from.startsWith(prefix));
  document.title = `${p.name} on ${venueName} · tooLPin`;
  const ranges = full ? [["full", "Full range"]] : [["0.02", "2% each side"], ["0.05", "5% each side"], ["0.1", "10% each side"], ["0.2", "20% each side"], ["0.5", "50% each side"], ["full", "Full range"], ["custom", "Custom prices"]];

  // Half-width panels pair up; when their count is odd the last one, Hedging, takes the whole row.
  const halves = 3 + (p.community ? 1 : 0) + p.tokens.length;
  app.innerHTML = `
    <p>${from ? `<a href="${esc(nav.from)}">Back to ${from[1]}</a>` : `<a href="${p.stock ? "#/stocks" : "#/"}">Back to ${p.stock ? "tokenized stocks" : "market today"}</a>`}</p>
    <section class="page-head">
      <div class="pool-title"><h1>${esc(p.name)}</h1><span class="chip accent">${esc(c.venue ?? p.dex.name)}</span><span class="chip">${MODEL[c.kind]}</span>${p.stock ? `<span class="chip accent">${esc(p.stock.type)}: ${esc(p.stock.symbol)}</span>` : ""} ${flags({ flags: p.flags })}</div>
      <span class="mono">${esc(p.address)}</span>
      <div class="actions">${venueLink}<a class="secondary" href="https://solscan.io/account/${esc(p.address)}" target="_blank" rel="noopener">See the account on Solscan</a><button type="button" class="secondary" id="pool-watch"></button></div>
      ${p.flags.map((f) => (f.id === "history" ? `<p class="muted">${esc(f.text)}</p>` : `<div class="notice">${esc(f.text)}</div>`)).join("")}
      ${c.note ? `<div class="notice ${closed ? "" : "info"}">${esc(c.note)}</div>` : ""}
    </section>
    <nav class="jump" aria-label="On this page">${[["rating", "Rating"], ["stats", "Figures"], ["price-chart", "Price"], ["peers", "Other venues"], ["backtest", "Backtest"], ["forecast", "Forecast"], ["incentives", "Incentives"], ["open", "Open a position"], ["talk", "Talk"]].filter(([id]) => !closed || !["rating", "backtest", "forecast", "incentives", "open"].includes(id)).map(([id, l]) => `<button type="button" data-jump="${id}">${l}</button>`).join("")}</nav>
    ${closed ? "" : `<section class="panel" id="rating"><span class="eyebrow">Rating</span><h2>LP rating</h2><div id="rating-body"><p class="muted">Working out the rating from 90 days of candles and sampled trades. A pool opened for the first time takes about a minute.</p></div></section>`}
    <section class="summary" id="stats">
      ${stat("Price", sig(p.price), `${esc(p.quote.symbol)} per ${esc(p.base.symbol)}`, "accent")}
      ${stat("TVL", usd(p.tvlUsd), "CoinGecko reserve")}
      ${stat("24h volume", usd(p.volumeUsd.h24), `${p.tx24 ?? "n/a"} trades`)}
      ${stat("Fee tier", feeCell(c), ok(c.feeRate) ? `${pct(c.lpShare ?? 1, 0)} of it to LPs · ${c.verified === false ? "assumed" : "read on chain"}` : "not available")}
      ${stat("Fee APR, 24h", pct(p.feeApr24h, 0), "pool average, one day")}
      ${v && (ok(v.rewardApr) || v.rewardNote) ? stat("Rewards", v.rewardNote ? "Farm" : v.rewardApr! > 0 ? pct(v.rewardApr, 1) : "None", v.rewardNote ? "paid on top of fees; see the venue for its rate" : `yearly rate on top of fees, per the ${esc(v.source)}. Not in any figure below`) : ""}
      <div class="stat" id="vol-stat"><span class="eyebrow">Volatility</span><div class="value">…</div><div class="sub">annualised</div></div>
      <div class="stat" id="lvr-stat"><span class="eyebrow">Fees per $1 of arbitrage loss</span><div class="value">…</div><div class="sub">sampling liquidity…</div></div>
    </section>
    <section class="grid">
      <article class="panel wide"><span class="eyebrow">Price and volume</span>
        <div class="panel-head"><h2>Hourly close, ${esc(p.quote.symbol)} per ${esc(p.base.symbol)}</h2><div class="segmented range" role="group" aria-label="Chart range" id="price-range">${[7, 30, 90].map((d) => `<button type="button" data-days="${d}" aria-pressed="${d === 30}">${d}d</button>`).join("")}</div></div>
        <p class="muted" id="price-note">Loading candles…</p><div class="chart tall"><canvas id="price-chart"></canvas></div></article>
      <article class="panel"><span class="eyebrow">Flow</span><h2>Trade flow</h2>
        <p class="muted">Buys and sells of ${esc(p.base.symbol)}. Heavy one-way flow moves the price through LP ranges.</p>
        <div class="table-wrap"><table><thead><tr><th>Window</th><th class="num">Buys</th><th class="num">Sells</th><th class="num">Net</th></tr></thead><tbody>${flowRow("h1", "1 hour")}${flowRow("h6", "6 hours")}${flowRow("h24", "24 hours")}</tbody></table></div>
        <dl class="kv"><dt>Top 5 signers' share of the last ${p.recent.trades} trades</dt><dd>${pct(p.recent.top5Share, 0)}</dd><dt>Those trades span</dt><dd>${p.recent.seconds > 7200 ? (p.recent.seconds / 3600).toFixed(1) + " hours" : Math.round(p.recent.seconds / 60) + " minutes"}</dd></dl>
        <p class="muted">A high share means a few bots, usually arbitrageurs, do most of the trading. That kind of volume costs LPs the most.</p></article>
      <article class="panel"><span class="eyebrow">Liquidity</span><h2>Pool depth</h2>
        <p class="muted">USD needed to move the price 1%, from independent sources. Fees are shared in proportion to this depth.</p>
        <dl class="kv">${sources.map(([, label, v]) => `<dt>${label}</dt><dd>${usd(moveCost(v, p))}</dd>`).join("") || "<dt>No liquidity estimate available</dt><dd>n/a</dd>"}</dl>
        ${ok(baseShare) ? `<p class="muted" style="margin-top:12px">Reserves: ${pct(baseShare, 0)} ${esc(p.base.symbol)}, ${pct(1 - baseShare, 0)} ${esc(p.quote.symbol)}</p><div class="bar" role="img" aria-label="Reserve split"><span style="width:${(baseShare * 100).toFixed(1)}%"></span><span style="width:${((1 - baseShare) * 100).toFixed(1)}%"></span></div>` : ""}
        <p class="muted">The backtest and forecast below use the first estimate. CoinGecko's depth figure is matched to this pool by pair and volume rather than by address, so it is only a rough check.</p></article>
      ${p.community ? `<article class="panel"><span class="eyebrow">Community</span><h2>GeckoTerminal votes</h2>
        <dl class="kv">${p.community.positive + p.community.negative > 0 ? `<dt>Votes</dt><dd>${p.community.positive.toFixed(0)}% positive, ${p.community.negative.toFixed(0)}% negative</dd>` : ""}<dt>Reported as suspicious</dt><dd>${p.community.reports.toLocaleString("en-US")} times</dd></dl>
        <p class="muted">GeckoTerminal reports votes as percentages, so a single vote can show 100%. <a href="https://www.geckoterminal.com/solana/pools/${esc(p.address)}" target="_blank" rel="noopener">Vote or report on GeckoTerminal</a>.</p></article>` : ""}
      ${p.tokens.map(health).join("")}
      <article class="panel${halves % 2 ? " wide" : ""}"><span class="eyebrow">Hedging</span><h2>Perpetuals on ${esc(p.base.symbol)}</h2><div id="hedge"><p class="muted">Loading…</p></div></article>
      <article class="panel wide"><span class="eyebrow">Other venues</span><h2>The same pair elsewhere</h2><div id="peers"><p class="muted">Loading…</p></div></article>
      ${v ? `<article class="panel wide"><span class="eyebrow">Cross-check</span><h2>Our inputs against ${esc(v.source.replace(" API", ""))}'s figures</h2>
        <div class="table-wrap"><table><thead><tr><th>Last 24 hours</th><th class="num">CoinGecko + our fee model</th><th class="num">${esc(v.source)}</th><th class="num">Ours / theirs</th></tr></thead><tbody>
          <tr><td>Volume</td><td class="num">${usd(p.volumeUsd.h24)}</td><td class="num">${usd(v.volume24h)}</td><td class="num">${ok(volRatio) ? volRatio.toFixed(2) + "x" : "n/a"}</td></tr>
          <tr><td>Fees paid to LPs</td><td class="num">${usd(v.modelLpFees24h)}</td><td class="num">${usd(v.lpFees24h)}</td><td class="num">${ok(feeRatio) ? feeRatio.toFixed(2) + "x" : "n/a"}</td></tr>
          <tr><td>Fee tier</td><td class="num">${feeCell(c)}</td><td class="num">${ok(v.feeRate) ? feeCell({ feeRate: v.feeRate }) : "n/a"}</td><td class="num">${ok(v.feeRate) && ok(c.feeRate) && v.feeRate > 0 ? (c.feeRate / v.feeRate).toFixed(2) + "x" : "n/a"}</td></tr>
        </tbody></table></div>
        <p class="muted">Our column is CoinGecko's volume times the fee tier and LP share read on chain. ${feeKWhy ? esc(feeKWhy) + ` The backtest and forecast below start with a fee multiplier of ${feeK}.` : ![volRatio, feeRatio].some((r) => ok(r) && Math.abs(r - 1) > 0.1) ? "They agree, so no fee correction is applied below." : /^Raydium/.test(v.source) ? "Raydium's API reports less volume than CoinGecko. We checked which is right against the chain itself: on 2026-12-05 CoinGecko's trades reproduced the fee-growth counters of two Raydium pools to within 1%, so CoinGecko's figure is kept and no correction is applied." : "The figures differ and no correction is applied below: read fee results as uncertain by that ratio."}${v.range ? ` Meteora reports this pool's liquidity is confined to prices ${sig(v.range.min, 4)} to ${sig(v.range.max, 4)}; it is modelled here as full range.` : ""}</p></article>` : ""}
      ${p.stock ? `<article class="panel wide" id="stock-panel"><span class="eyebrow">Tokenized ${esc(p.stock.type)}</span><h2>${esc(p.stock.symbol)} against its reference price</h2><p class="muted" id="stock-note">Loading reference and sessions…</p><section class="summary" id="stock-stats"></section><div class="table-wrap"><table id="session-table"></table></div><p class="muted" id="gap-note"></p></article>` : ""}
    </section>
    ${closed ? "" : `
    <section class="panel" id="backtest"><span class="eyebrow">Backtest</span><h2>Position against holding</h2>
      <p class="muted">Replays a position opened at the start of the period over CoinGecko candles. Leave it passive, or set when it rebalances, what it holds after a rebalance and whether fees are reinvested.</p>
      <form class="backtest-form" id="bt-form">
        <fieldset><legend class="eyebrow">Position</legend>
          <label class="field"><span class="eyebrow">Deposit, USD</span><input name="deposit" type="number" min="1" step="any" value="10000" inputmode="decimal" required></label>
          <label class="field"><span class="eyebrow">Period</span><select name="days">${opt([["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"], ["180", "Last 180 days"]], "30")}</select></label>
          <label class="field"><span class="eyebrow">Range around entry price</span><select name="range">${opt(ranges, full ? "full" : "0.1")}</select></label>
          <label class="field" hidden><span class="eyebrow">Lower price</span><input name="lower" type="number" min="0" step="any" value="${sig(p.price * 0.9, 6).replace(/,/g, "")}"></label>
          <label class="field" hidden><span class="eyebrow">Upper price</span><input name="upper" type="number" min="0" step="any" value="${sig(p.price * 1.1, 6).replace(/,/g, "")}"></label>
        </fieldset>
        <fieldset><legend class="eyebrow">Strategy</legend>
          <label class="field wide"${full ? " hidden" : ""}><span class="eyebrow">Rebalance</span><select name="trigger">${opt([["never", "Never: a passive position"], ["exit", "When the price leaves the range"], ["schedule", "On a fixed schedule"]], "never")}</select></label>
          <label class="field" hidden><span class="eyebrow">Wait outside the range, hours</span><input name="wait" type="number" min="0" step="any" value="0" inputmode="decimal"></label>
          <label class="field" hidden><span class="eyebrow">Rebalance every, hours</span><input name="every" type="number" min="1" step="any" value="24" inputmode="decimal"></label>
          <label class="field wide" hidden><span class="eyebrow">Assets after a rebalance</span><select name="share">${opt([["0.5", `50% ${esc(p.base.symbol)}: range centred on price`], ["0.75", `75% ${esc(p.base.symbol)}: range mostly above price`], ["0.25", `25% ${esc(p.base.symbol)}: range mostly below price`], ["keep", "Keep what it holds: no swap"]], "0.5")}</select></label>
          <label class="field"><span class="eyebrow">Fees</span><select name="compound">${opt([...(auto ? [["auto", "Compounded by the pool itself"] as [string, string]] : []), ["0", "Held aside, not reinvested"], ["24", "Reinvested every day"], ["168", "Reinvested every week"], ...(full ? [] : [["Infinity", "Reinvested at each rebalance"]])], auto ? "auto" : "0")}</select></label>
          <label class="field" hidden><span class="eyebrow">Swap cost, % of amount swapped</span><input name="swap" type="number" min="0" max="50" step="any" value="${ok(c.feeRate) ? +(c.feeRate * 100).toFixed(4) : 0.1}" inputmode="decimal"></label>
          <label class="field" hidden><span class="eyebrow">Network cost per transaction, USD</span><input name="tx" type="number" min="0" step="any" value="0.01" inputmode="decimal"></label>
        </fieldset>
        <fieldset><legend class="eyebrow">Model inputs</legend>
          <label class="field"><span class="eyebrow">Fee tier, %</span><input name="fee" type="number" min="0" max="50" step="any" value="${ok(c.feeRate) ? +(c.feeRate * 100).toFixed(4) : ""}" placeholder="e.g. 0.25" required></label>
          <label class="field"><span class="eyebrow">Share of fees to LPs, %</span><input name="lp" type="number" min="0" max="100" step="any" value="${+((c.lpShare ?? 1) * 100).toFixed(2)}" required></label>
          <label class="field wide"><span class="eyebrow">Pool liquidity</span><select name="source"><option value="history">Implied by trades, sampled through the period</option>${sources.map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select></label>
          <label class="field"><span class="eyebrow">Liquidity multiplier</span><input name="mult" type="number" min="0.01" step="any" value="1" required></label>
          <label class="field"><span class="eyebrow">Fee multiplier</span><input name="feek" type="number" min="0.01" step="any" value="${feeK}" required></label>
          <label class="field"><span class="eyebrow">Opening cost, USD</span><input name="open" type="number" min="0" step="any" value="0" inputmode="decimal"></label>
        </fieldset>
      </form>
      <div class="actions"><button class="primary" id="bt-run" type="button" disabled>Run backtest</button><button class="secondary" id="bt-suggest" type="button" disabled>Suggest strategies</button>${venueLink}</div>
      <p class="muted" id="bt-status" role="status"></p>
      <section class="summary" id="bt-stats"></section>
      <div class="grid" id="bt-charts"><div><p class="eyebrow">Price and range</p><div class="chart"><canvas id="bt-price"></canvas></div><p class="muted" id="bt-drag" aria-live="off"></p></div><div id="bt-value-wrap" hidden><p class="eyebrow">Position value, USD</p><div class="chart"><canvas id="bt-value"></canvas></div></div></div>
      <ul class="assume" id="bt-assume"></ul>
      <div id="bt-scan"></div>
    </section>
    <section class="panel" id="forecast"><span class="eyebrow">Forecast</span><h2>The next days, simulated</h2>
      <p class="muted">500 simulated paths, rebuilt from this pool's own last 90 days of hourly moves and volume. It uses the deposit, range, fee and liquidity multiplier set above, with the range centred on the current price. The forecast is for a passive position: rebalancing and reinvesting are not simulated.</p>
      <div class="segmented" role="group" aria-label="Horizon" id="fc-horizon">${[[24, "1 day"], [168, "7 days"], [720, "30 days"]].map(([h, l]) => `<button type="button" data-steps="${h}" aria-pressed="${h === 168}">${l}</button>`).join("")}</div>
      <p class="muted" id="fc-status" role="status"></p>
      <section class="summary" id="fc-stats"></section>
      <div class="chart tall" id="fc-chart-wrap" hidden><canvas id="fc-chart"></canvas></div>
      <ul class="assume" id="fc-assume"></ul>
    </section>
    ${incentivePanel()}
    ${openPanel(p, venuePage)}`}
    ${talkPanel()}
    <section class="panel"><details><summary>Last ${p.recent.tape.length} trades</summary><div class="table-wrap"><table><thead><tr><th>Time, UTC</th><th>Side</th><th class="num">Size</th><th class="num">Price</th><th>Signer</th></tr></thead><tbody>
      ${p.recent.tape.map((t) => `<tr><td>${new Date(t.t * 1000).toISOString().slice(11, 19)}</td><td class="${t.side > 0 ? "ok" : "bad"}">${t.side > 0 ? "Buy" : "Sell"}</td><td class="num">${usd(t.usd)}</td><td class="num">${sig(t.price, 6)}</td><td class="mono">${esc(t.from.slice(0, 4))}…${esc(t.from.slice(-4))}</td></tr>`).join("")}</tbody></table></div></details></section>`;

  // In-page links cannot use #fragments: the hash holds the route.
  const watch = $("pool-watch");
  const paintWatch = () => { const on = watched().has(p.address); watch.setAttribute("aria-pressed", String(on)); watch.textContent = on ? "Watching" : "Watch"; };
  watch.onclick = () => { toggleWatch(p.address); paintWatch(); };
  paintWatch();
  if (!closed) { wireOpen(p); wireIncentives(p.address); }
  wireTalk(p.address, closed);
  app.querySelector(".jump")?.addEventListener("click", (e) => { const id = (e.target as HTMLElement).closest<HTMLElement>("[data-jump]")?.dataset.jump; if (id) document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }); });

  // Same pair elsewhere and hedge venues: slower and optional, so they fill in on their own.
  api<Peers>(`/api/pool/${address}/peers`).then((d) => {
    const peersEl = document.getElementById("peers"), hedgeEl = document.getElementById("hedge");
    if (!peersEl || !hedgeEl || !location.hash.startsWith(`#/pool/${address}`)) return;
    const rows = d.pools.sort((a, b) => b.tvlUsd - a.tvlUsd);
    const paidCell = (a: string) => { const r = d.risk[a]; return !r ? `<span class="muted" title="Not rated yet: open that pool and it is rated on the spot">n/a</span>` : ok(r.feesPerLoss) ? `$${r.feesPerLoss.toFixed(2)}` : `<span title="${esc(r.why ?? "")}">n/a</span>`; };
    peersEl.innerHTML = rows.length > 1
      ? `<div class="table-wrap"><table class="rows"><thead><tr><th>Venue</th><th class="num">Fee tier</th><th class="num">LPs' cut</th><th>Fees</th><th class="num">TVL</th><th class="num">24h volume</th><th class="num">Fee APR, 24h</th><th class="num">Fees per $1 lost</th><th class="num">Rating</th></tr></thead><tbody>${rows.map((x) => { const name = x.chain.venue ?? x.dex.name, r = d.risk[x.address]?.rating; return `<tr><td>${x.address === address ? `<strong>${esc(name)}</strong> (this pool)` : `<a href="#/pool/${esc(x.address)}">${esc(name)}</a>`}</td><td class="num">${feeCell(x.chain)}</td><td class="num">${pct(x.chain.lpShare ?? null, 0)}</td><td>${PROTOCOLS[name] ? (PROTOCOLS[name].feesArrive === "compound" ? "compound" : "claimed") : "n/a"}</td><td class="num">${usd(x.tvlUsd)}</td><td class="num">${usd(x.volumeUsd.h24)}</td><td class="num">${pct(x.feeApr24h, 0)}</td><td class="num">${paidCell(x.address)}</td><td class="num">${r ? badge(r.overall, summary(r)) : "n/a"}</td></tr>`; }).join("")}</tbody></table></div>
        <p class="muted">Venues differ in fee tier, in the share of fees LPs keep, and in whether fees compound in the pool or wait to be claimed. <a href="#/protocols">How each venue pays LPs</a></p>
        <div class="actions"><button class="secondary" id="cmp-run" type="button">Run this position on every venue</button></div><p class="muted" id="cmp-status" role="status"></p><div id="cmp-out"></div>`
      : `<p class="muted">No other pool of this pair with at least $10K TVL among the 60 busiest pools of ${esc(d.base)}.</p>`;
    const cmp = document.getElementById("cmp-run") as HTMLButtonElement | null;
    if (cmp) cmp.onclick = async () => {
      const status = $("cmp-status"), form = document.getElementById("bt-form") as HTMLFormElement | null, get = (k: string) => (form?.elements.namedItem(k) as HTMLInputElement | null)?.value ?? "";
      // The range as multiples of the entry price, so each venue gets the same shape around its own price.
      const range = get("range"), w = Number(range);
      const [lower, upper] = range === "custom" ? [Number(get("lower")) / p.price, Number(get("upper")) / p.price] : range === "full" || !(w > 0) ? [1e-6, 99] : [1 / (1 + w), 1 + w];
      const q = new URLSearchParams({ deposit: get("deposit") || "10000", days: get("days") || "30", lower: String(lower), upper: String(upper), trigger: get("trigger") || "never", wait: get("wait") || "0", every: get("every") || "24", share: get("share") || "0.5", compound: get("compound") === "auto" ? "0" : get("compound") || "0", tx: get("tx") || "0.01" });
      cmp.disabled = true; status.textContent = "Replaying the position on each venue. A venue seen for the first time needs about a minute of trade samples.";
      try {
        const { rows: out } = await api<{ rows: CompareRow[] }>(`/api/pool/${address}/compare?${q}`);
        const dep = Number(q.get("deposit"));
        status.textContent = "";
        $("cmp-out").innerHTML = `<div class="table-wrap"><table class="rows"><thead><tr><th>Venue</th><th class="num">Fee x LPs' cut</th><th class="num">Net vs holding</th><th class="num">Fees earned</th><th class="num">Price effect</th><th class="num">Time in range</th><th class="num">Rebalances, costs</th></tr></thead><tbody>${out.map((x) => `<tr><td>${x.address === address ? `<strong>${esc(x.venue)}</strong>` : `<a href="#/pool/${esc(x.address)}">${esc(x.venue)}</a>`}${x.full ? ` <span class="chip">full range</span>` : ""}${x.compounds ? ` <span class="chip">compounds</span>` : ""}</td><td class="num">${ok(x.feeRate) ? `${+(x.feeRate * 100).toFixed(4)}% x ${pct(x.lpShare, 0)}` : "n/a"}</td>${x.error !== undefined || !ok(x.netUsd) ? `<td colspan="5" class="muted">Could not be run: ${esc(x.error ?? "no result")}</td>` : `<td class="num ${tone(x.netUsd)}">${usd(x.netUsd)} <span class="muted">${signedPct(x.netUsd / dep)}</span></td><td class="num">${usd(x.feesUsd)}</td><td class="num">${usd(x.ilUsd)}</td><td class="num">${pct(x.timeInRange, 0)}</td><td class="num">${x.rebalances}, ${usd(x.costsUsd)}</td>`}</tr>`).join("")}</tbody></table></div>
          <p class="muted">The backtest form's deposit, period, range and rules, replayed on the six deepest pools of this pair. Each venue uses its own hourly candles, its own liquidity through the period and its own fee, and the range keeps the same proportions around that venue's entry price. A full-range venue ignores the range; where the venue compounds fees itself, they compound. Hourly candles make this coarser than the backtest below, so this pool's line can differ a little from it.</p>`;
      } catch (e) { status.textContent = `Could not run the comparison: ${message(e)}`; }
      cmp.disabled = false;
    };
    hedgeEl.innerHTML = d.perps.length
      ? `<div class="table-wrap"><table><thead><tr><th>Market</th><th class="num">Funding</th><th class="num">Open interest</th><th class="num">Basis</th></tr></thead><tbody>${d.perps.map((x) => `<tr><td>${esc(x.market)} <span class="muted">${esc(x.symbol)}</span></td><td class="num ${tone(x.fundingPct)}">${ok(x.fundingPct) ? x.fundingPct.toFixed(4) + "%" : "n/a"}</td><td class="num">${usd(x.openInterestUsd)}</td><td class="num">${ok(x.basisPct) ? x.basisPct.toFixed(2) + "%" : "n/a"}</td></tr>`).join("")}</tbody></table></div><p class="muted">The five ${esc(d.base)} perpetuals with the most open interest. An LP holds ${esc(d.base)} while in range, and a short here offsets that exposure. Positive funding is paid to shorts each funding interval. The right hedge size depends on the range; this table is for information.</p>`
      : `<p class="muted">CoinGecko lists no perpetual for ${esc(d.base)}, so there is no listed venue to hedge the ${esc(d.base)} side of this position.</p>`;
  }).catch((e) => { for (const id of ["peers", "hedge"]) { const el = document.getElementById(id); if (el) el.innerHTML = `<p class="muted">Could not load: ${esc(message(e))}</p>`; } });

  // Hourly candles drive the chart, volatility, the stock sessions and the forecast.
  let hourly: Candle[];
  try { hourly = (await api<CandlesResponse>(`/api/pool/${address}/candles?tf=hour&agg=1&days=90`)).candles; }
  catch (e) { const el = document.getElementById("price-note"); if (el) el.textContent = `Could not load candles: ${message(e)}`; return; }
  if (!location.hash.startsWith(`#/pool/${address}`)) return;
  if (hourly.length < 2) { $("price-note").textContent = "No trading history available for this pool."; return; }
  const latest = hourly[hourly.length - 1];

  let priceChart: any = null;
  const showPrice = (days: number) => {
    const rows = thin(hourly.filter((k) => k[0] >= latest[0] - days * 86400));
    if (priceChart) { charts.splice(charts.indexOf(priceChart), 1); priceChart.destroy(); }
    draw("price-chart", "line", [line("Close", rows.map((k) => ({ x: k[0], y: k[4] })), ACCENT), line("Hourly volume, USD", rows.map((k) => ({ x: k[0], y: k[5] })), "rgb(242 32 133 / 0.35)", { yAxisID: "y1", fill: true, stepped: true, borderWidth: 0 })], { y1: true, yFmt: (v) => sig(v, 4), span: days * 86400 });
    priceChart = charts.at(-1);
    $("price-note").textContent = `${hourly.length} hourly candles from ${new Date(hourly[0][0] * 1000).toISOString().slice(0, 10)}. CoinGecko pool OHLCV, empty hours filled.`;
  };
  segmented("price-range", "days", showPrice);
  showPrice(30);

  const last30 = hourly.filter((k) => k[0] >= latest[0] - 30 * 86400);
  const sigma = realizedVol(last30);
  setStat("vol-stat", pct(sigma, 0), `annualised, hourly closes, ${Math.round(last30.length / 24)} days`);
  const lvrStat = (value: string, sub: string, cls = "") => setStat("lvr-stat", value, sub, cls);

  if (p.stock) renderStock(p, hourly);
  if (closed) return lvrStat("n/a", "not open to LPs");

  const form = $<HTMLFormElement>("bt-form");
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const val = (name: string) => field(name).value;
  /** Shows only the fields the current choices use. */
  const syncFields = () => {
    const custom = val("range") === "custom", trigger = val("trigger"), managed = trigger !== "never" || val("compound") !== "0";
    const show: Record<string, boolean> = { lower: custom, upper: custom, wait: trigger === "exit", every: trigger === "schedule", share: trigger !== "never", swap: managed, tx: managed };
    for (const [name, on] of Object.entries(show)) field(name).closest("label")!.hidden = !on;
  };
  form.addEventListener("change", syncFields);
  form.addEventListener("submit", (e) => e.preventDefault());
  /** Inputs shared by backtest and forecast; throws a readable message when one is invalid. */
  const inputs = (centre: number) => {
    const deposit = Number(val("deposit")), feeRate = Number(val("fee")) / 100, lpShare = Number(val("lp")) / 100, mult = Number(val("mult")), k = Number(val("feek"));
    if (!(k > 0)) throw new Error("Fee multiplier must be greater than zero.");
    if (!(deposit > 0)) throw new Error("Enter a deposit greater than zero.");
    if (val("fee") === "" || !(feeRate >= 0 && feeRate < 0.5)) throw new Error("Enter the pool's fee tier in percent.");
    if (!(lpShare >= 0 && lpShare <= 1)) throw new Error("LP share must be between 0 and 100.");
    if (!(mult > 0)) throw new Error("Liquidity multiplier must be greater than zero.");
    let Pa = 0, Pb = Infinity;
    if (val("range") === "custom") { Pa = Number(val("lower")); Pb = Number(val("upper")); if (!(Pa >= 0 && Pb > Pa)) throw new Error("Upper price must be above lower price."); }
    else if (val("range") !== "full") { const w = Number(val("range")); Pa = centre / (1 + w); Pb = centre * (1 + w); }
    // A range open at either end has no width to carry over, so there is nothing to rebalance.
    const trigger = Pa > 0 && Pb < Infinity ? (val("trigger") as NonNullable<Strategy["trigger"]>) : "never";
    const strategy: Strategy = {
      trigger, waitHours: Number(val("wait")), everyHours: Number(val("every")),
      baseShare: val("share") === "keep" ? "keep" : Number(val("share")),
      // Where the venue adds fees to its reserves, they compound at every candle and no transaction is paid for it.
      compoundHours: val("compound") === "auto" ? 1e-6 : val("compound") === "Infinity" && trigger === "never" ? 0 : Number(val("compound")),
      swapCost: Number(val("swap")) / 100, txCostUsd: val("compound") === "auto" && trigger === "never" ? 0 : Number(val("tx")),
    };
    return { deposit, feeRate, lpShare, mult, Pa, Pb, k, strategy };
  };
  const rangeText = (Pa: number, Pb: number) => (Pa === 0 && Pb === Infinity ? "full range" : `${sig(Pa, 5)} to ${sig(Pb, 5)} ${esc(p.quote.symbol)} per ${esc(p.base.symbol)}`);
  const hours = (h: number) => (h >= 24 && h % 24 === 0 ? (h === 24 ? "1 day" : `${h / 24} days`) : h === 1 ? "1 hour" : `${h} hours`);
  const every = (h: number) => `every ${hours(h).replace(/^1 /, "")}`;
  /** A strategy in words, for the assumptions and the suggestions table. */
  const describe = (s: Strategy) => ({
    when: s.trigger === "exit" ? (s.waitHours ? `After ${hours(s.waitHours)} outside the range` : "On leaving the range") : s.trigger === "schedule" ? `E${every(s.everyHours ?? 0).slice(1)}` : "Never",
    assets: s.trigger === "exit" || s.trigger === "schedule" ? (s.baseShare === "keep" ? "No swap" : `${pct(s.baseShare ?? 0.5, 0)} ${esc(p.base.symbol)}`) : "n/a",
    fees: !s.compoundHours ? "Held aside" : s.compoundHours < 1 ? "Compounded by the pool itself" : s.compoundHours === Infinity ? "Reinvested at each rebalance" : `Reinvested ${every(s.compoundHours)}`,
  });
  const calNote = (fk: number) => (fk === feeK && feeKWhy ? `Fee multiplier ${fk}: ${feeKWhy}` : fk !== 1 ? `Fee multiplier ${fk} was set by hand.` : "");
  const modelNotes = () => [
    c.kind === "dlmm" ? "Meteora DLMM is modelled as a uniform range. Its variable fee rises with volatility, so a calm period earns less than the lifetime average and a wild one more; curve and bid-ask shapes are not modelled." : "",
    c.kind === "unknown" ? "This venue's LP model is not recognised; it is treated as a constant-product range." : "",
    !v ? "No venue figures are available to cross-check CoinGecko's volume for this pool." : "",
  ].filter(Boolean);

  const liqMemo: Record<string, Promise<LiquidityHistory>> = {};
  type Liquidity = number | [t: number, L: number][];
  const scaled = (poolL: Liquidity, k: number): Liquidity => (typeof poolL === "number" ? poolL * k : poolL.map(([t, l]): [number, number] => [t, l * k]));
  /** Pool liquidity for the engine from the form's choice: [[t, L]] samples over `days`, or one constant figure. */
  const poolLiquidity = async (days: number, feeRate: number, mult: number, say: (text: string) => void): Promise<{ poolL: Liquidity; liqText: string }> => {
    if (val("source") !== "history") {
      const poolL = sources.find(([k]) => k === val("source"))![2] * mult;
      return { poolL, liqText: `Pool liquidity: today's figure held constant through the period, ${usd(moveCost(poolL, p))} to move price 1%. Past liquidity may have differed.` };
    }
    say("Sampling past liquidity from trades… the first run for a pool reads up to 90 pages of trades.");
    // Memoised: the headline, the forecast and a 90-day backtest all ask for the same samples.
    const { samples, requested } = await (liqMemo[`${days}|${feeRate}`] ??= api(`/api/pool/${address}/liquidity?days=${days}&fee=${feeRate}`));
    if (samples.length >= 3) {
      // Single samples are noisy (roughly 0.7x to 1.2x on a deep pool): smooth with a 3-sample median.
      const poolL = smoothed(samples).map(([t, l]): [number, number] => [t, l * mult]);
      const costs = poolL.map(([, l]) => moveCost(l, p));
      return { poolL, liqText: `Pool liquidity: implied by trades at ${samples.length} of ${requested} sampled days, 3-sample median. USD to move price 1% ranged ${usd(Math.min(...costs))} to ${usd(Math.max(...costs))} (at today's price).` };
    }
    if (!ok(nowL)) throw new Error("No liquidity estimate is available for this pool. It trades too rarely to infer one.");
    return { poolL: nowL * mult, liqText: `Pool liquidity: too few trades to sample the past (${samples.length} usable days), so today's figure is used throughout: ${usd(moveCost(nowL * mult, p))} to move price 1%. Past liquidity may have differed.` };
  };

  /** Candles, inputs and pool liquidity for the period chosen in the form. */
  const prepare = async (say: (text: string) => void) => {
    const days = Number(val("days"));
    const [tf, agg] = days <= 30 ? ["minute", 5] : days <= 90 ? ["minute", 15] : ["hour", 1];
    say("Loading candles…");
    const { candles, requestedFrom } = await api<CandlesResponse>(`/api/pool/${address}/candles?tf=${tf}&agg=${agg}&days=${days}`);
    if (candles.length < 10) throw new Error("Not enough trading history in this period.");
    const input = inputs(candles[0][1]);
    const liquidity = await poolLiquidity(days, input.feeRate, input.mult, say);
    const dataText = `Data: ${candles.length} ${agg}-${tf} candles from CoinGecko.${candles[0][0] > requestedFrom + 2 * 86400 ? ` History for this pool starts ${new Date(candles[0][0] * 1000).toISOString().slice(0, 10)}, later than the period asked for.` : ""}`;
    return { ...input, ...liquidity, candles, dataText };
  };

  const runBacktest = async () => {
    const status = $("bt-status"), statsEl = $("bt-stats"), assume = $("bt-assume");
    statsEl.innerHTML = ""; assume.innerHTML = "";
    try {
      const { candles, deposit, feeRate, lpShare, Pa, Pb, k: fk, strategy, poolL, liqText, dataText } = await prepare((m) => { status.textContent = m; });
      const run = (k: number) => backtest({ candles, depositUsd: deposit, Pa, Pb, feeRate: feeRate * fk, lpShare, strategy, poolL: scaled(poolL, k) });
      const r = run(1), half = run(0.5), double = run(2), openCost = Math.max(0, Number(val("open")) || 0);
      const byPool = !!strategy.compoundHours && strategy.compoundHours < 1 && strategy.trigger === "never";
      const managed = !byPool && (strategy.trigger !== "never" || !!strategy.compoundHours), words = describe(strategy);
      const net = r.netVsHodlUsd - openCost, pnl = r.netPnlUsd - openCost;
      const of = (v: number) => `${signedPct(v / deposit)} of deposit`;
      statsEl.innerHTML =
        stat("Net vs holding", usd(net), of(net), net >= 0 ? "positive" : "negative") +
        stat("Fees earned", usd(r.feesUsd), `${pct(r.feeApr, 0)} APR on deposit`) +
        stat(r.rebalances ? "Divergence loss" : "Impermanent loss", usd(r.ilUsd), r.rebalances ? "locked in at each rebalance" : of(r.ilUsd)) +
        (managed ? (strategy.trigger === "never" ? stat("Reinvestments", String(r.reinvestments), `${usd(r.costsUsd)} in swap and network costs`) : stat("Rebalances", String(r.rebalances), `${usd(r.costsUsd)} in swap and network costs`)) : "") +
        stat("Net P&L in USD", usd(pnl), of(pnl), pnl >= 0 ? "positive" : "negative") +
        stat("Time in range", pct(r.timeInRange, 0), r.timeInRange < 0.5 ? "low: treat result as rough" : "") +
        stat("Max drawdown", pct(r.maxDrawdown, 1), "position plus fees");
      const rows = thin(r.series), end = rows.at(-1)![0];
      $("bt-value-wrap").hidden = false;
      draw("bt-value", "line", [line("LP position plus fees", rows.map((s) => ({ x: s[0], y: s[1] + s[3] })), ACCENT), line("Holding the entry tokens", rows.map((s) => ({ x: s[0], y: s[2] })), PINK), line("Deposit", [{ x: rows[0][0], y: deposit }, { x: end, y: deposit }], INK, { borderDash: [6, 4], borderWidth: 1 })], { yFmt: (v) => usd(v), span: r.days * 86400 });
      drawRange(rows.map((s) => ({ x: s[0], y: s[4] })), r.ranges, r.P0);
      assume.innerHTML = [
        `Range: ${rangeText(Pa, Pb)}, entered at ${sig(r.P0, 6)}, over ${r.days.toFixed(1)} days. The cost of the entry swap is ignored.`,
        byPool ? "Passive: never rebalanced. Fees join the pool's reserves as they are paid, as this venue does, so they earn fees themselves and no transaction is needed." : !managed ? "Passive: never rebalanced; fees are held in USD and not reinvested." : [
          `Strategy: rebalance ${words.when.toLowerCase()}.`,
          strategy.trigger === "never" ? "" : strategy.baseShare === "keep" ? "The new range keeps the old width and is placed around the tokens the position holds, so nothing is swapped." : `The new range keeps the old width and is placed so the position holds ${words.assets}; the difference is swapped at ${+((strategy.swapCost ?? 0) * 100).toFixed(4)}% plus the price impact of that swap against this pool's liquidity.`,
          `Fees: ${words.fees.toLowerCase()}${strategy.compoundHours ? ", assumed to arrive half in each token" : ""}. Each transaction costs ${usd(strategy.txCostUsd)}.`,
          `Result: ${r.rebalances} rebalances and ${r.reinvestments} separate reinvestments, costing ${usd(r.costsUsd)} in all. The check is made once per candle, at its close.`,
        ].filter(Boolean).join(" "),
        val("trigger") !== "never" && strategy.trigger === "never" ? "A range open at either end has nothing to rebalance, so the rebalance setting was not used." : "",
        proto ? `Opening a position on ${esc(c.venue ?? "")}: ${esc(proto.opening)} ${openCost ? `The ${usd(openCost)} entered as opening cost is taken off both net results.` : "Nothing is charged for it here; enter it under Opening cost to take it off the result."}` : "",
        dataText,
        `Fees per candle: volume x ${(feeRate * 100).toFixed(4)}% x ${pct(lpShare, 0)} to LPs${fk !== 1 ? ` x ${fk} fee multiplier` : ""} x share of the candle's price span inside the range x your share of pool liquidity.`,
        calNote(fk),
        liqText,
        `Sensitivity: with half the pool liquidity, fees would be ${usd(half.feesUsd)} and net vs holding ${usd(half.netVsHodlUsd - openCost)}; with double, ${usd(double.feesUsd)} and ${usd(double.netVsHodlUsd - openCost)}.`,
        ...modelNotes(),
      ].filter(Boolean).map((t) => `<li>${t}</li>`).join("");
      status.textContent = "";
      // The address bar now carries the run, so it can be bookmarked or sent to someone: the choices that differ from
      // what the page opens with, which is also what a link is read back into.
      const q = new URLSearchParams();
      for (const el of form.elements) {
        if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement) || el.closest("label")?.hidden) continue;
        const opens = el instanceof HTMLInputElement ? el.defaultValue : ([...el.options].find((o) => o.defaultSelected) ?? el.options[0]).value;
        if (el.value !== opens) q.set(el.name, el.value);
      }
      q.set("run", "1");
      if (location.hash.startsWith(`#/pool/${address}`)) history.replaceState(history.state, "", `#/pool/${address}?${q}`);
    } catch (e) { status.textContent = message(e); $("bt-value-wrap").hidden = true; }
  };
  $("bt-run").onclick = runBacktest;
  // Both buttons wait for the price history above: until it has arrived there is nothing to run them on.
  for (const id of ["bt-run", "bt-suggest"]) $<HTMLButtonElement>(id).disabled = false;

  // The range can be set on the chart itself: drag either dashed line and the backtest reruns on release.
  const canvas = $<HTMLCanvasElement>("bt-price"), hint = $("bt-drag");
  let entry: [lower: number, upper: number] = [0, Infinity], entryPrice = 0, drawn = 0, grab: 0 | 1 | null = null;
  const finite = (v: number) => v > 0 && v < Infinity;
  const away = (v: number) => `${sig(v, 5)} (${signedPct(v / entryPrice - 1, 1)} from entry)`;
  /** Price with the range over it. Each range holds from its own start to the next one's, so a rebalance shows as a step. */
  function drawRange(price: Point[], ranges: [t: number, lower: number, upper: number][], P0: number) {
    const end = price.at(-1)!.x;
    drawn++; entry = [ranges[0][1], ranges[0][2]]; entryPrice = P0;
    const bound = (k: 0 | 1, label: string) => line(label, ranges.flatMap((g, i) => [{ x: g[0], y: g[k + 1] }, { x: ranges[i + 1]?.[0] ?? end, y: g[k + 1] }]), INK, { borderDash: [6, 4], borderWidth: 1, bound: k });
    draw("bt-price", "line", [line("Price", price, ACCENT), ...(finite(entry[0]) ? [bound(0, "Range")] : []), ...(finite(entry[1]) ? [bound(1, "")] : [])], { yFmt: (v) => sig(v, 4), span: end - price[0].x, grace: "15%" });
    hint.textContent = entry.some(finite) ? "Drag either dashed line to move the range. The backtest reruns when you let go." : "Full range: there is no bound to drag.";
  }
  /** The range the form describes, over hourly candles, until a backtest replaces it with its own. */
  let longer: Promise<CandlesResponse> | null = null, shown = "";
  const preview = async () => {
    const key = ["days", "range", "lower", "upper"].map(val).join("|"), mine = drawn;
    if (key === shown) return;
    shown = key;
    const days = Number(val("days"));
    // 90 days are already loaded; a longer period is fetched once, and is what the backtest itself will read.
    const all = days <= 90 ? hourly : (await (longer ??= api<CandlesResponse>(`/api/pool/${address}/candles?tf=hour&agg=1&days=180`)).catch(() => ({ candles: hourly }))).candles;
    const rows = thin(all.filter((k) => k[0] >= latest[0] - days * 86400));
    if (mine !== drawn || rows.length < 2 || !document.getElementById("bt-price")) return; // a result, or another page, is on screen
    let Pa = 0, Pb = Infinity;
    try { ({ Pa, Pb } = inputs(rows[0][1])); } catch { /* an invalid field is reported when the backtest runs */ }
    drawRange(rows.map((k) => ({ x: k[0], y: k[4] })), [[rows[0][0], Pa, Pb]], rows[0][1]);
  };
  form.addEventListener("change", preview);
  // A link can carry settings, e.g. #/pool/<address>?days=30&range=0.05&trigger=exit&run=1: the analyst's results open this way.
  const asked = new URLSearchParams(location.hash.split("?")[1] ?? "");
  for (const [name, value] of asked) {
    const el = form.elements.namedItem(name);
    if (el instanceof HTMLInputElement || (el instanceof HTMLSelectElement && [...el.options].some((o) => o.value === value))) el.value = value;
  }
  if ([...asked].length) form.dispatchEvent(new Event("change"));
  else preview();
  if (asked.get("run") === "1") { $("backtest").scrollIntoView(); runBacktest(); }

  const pixel = (e: { clientY: number }) => e.clientY - canvas.getBoundingClientRect().top;
  /** The bound within reach of a pointer at this height, if any. */
  const reach = (y: number): 0 | 1 | null => {
    const scale = Chart.getChart(canvas)?.scales.y;
    if (!scale) return null;
    const gap = entry.map((v) => (finite(v) ? Math.abs(scale.getPixelForValue(v) - y) : Infinity));
    const k = gap[0] <= gap[1] ? 0 : 1;
    return gap[k] <= 14 ? k : null;
  };
  canvas.addEventListener("pointerdown", (e) => {
    grab = reach(pixel(e));
    const chart = Chart.getChart(canvas);
    if (grab === null || !chart) return;
    canvas.setPointerCapture(e.pointerId);
    // Hold the axis still while a line moves, or the scale would slide under the pointer.
    Object.assign(chart.options.scales.y, { min: chart.scales.y.min, max: chart.scales.y.max });
  });
  canvas.addEventListener("pointermove", (e) => {
    const chart = Chart.getChart(canvas);
    if (grab === null || !chart) { canvas.style.cursor = reach(pixel(e)) === null ? "" : "ns-resize"; return; }
    const { min, max } = chart.scales.y, next: [number, number] = [...entry];
    next[grab] = Math.min(max, Math.max(min, chart.scales.y.getValueForPixel(pixel(e))));
    if (!(next[0] >= 0 && next[grab] > 0 && next[1] > next[0])) return; // the lower bound stays below the upper one
    entry = next;
    const held = chart.data.datasets.find((d: { bound?: number }) => d.bound === grab), xs = chart.scales.x;
    held.data = [{ x: xs.min, y: next[grab] }, { x: xs.max, y: next[grab] }];
    chart.update("none");
    hint.textContent = `Lower ${finite(entry[0]) ? away(entry[0]) : "open"} · upper ${finite(entry[1]) ? away(entry[1]) : "open"}`;
  });
  const drop = () => {
    if (grab === null) return;
    grab = null;
    field("range").value = "custom";
    field("lower").value = String(finite(entry[0]) ? +entry[0].toPrecision(6) : 0);
    if (finite(entry[1])) field("upper").value = String(+entry[1].toPrecision(6));
    shown = ["days", "range", "lower", "upper"].map(val).join("|"); // the chart already shows this range
    form.dispatchEvent(new Event("change")); // shows the price fields and refreshes the forecast
    runBacktest();
  };
  canvas.addEventListener("pointerup", drop);
  canvas.addEventListener("pointercancel", drop);
  // A touch that starts on a line moves the line; any other touch scrolls the page as usual.
  canvas.addEventListener("touchstart", (e) => { if (reach(pixel(e.touches[0])) !== null) e.preventDefault(); }, { passive: false });

  // Suggestions: every preset width against every way of managing it, ranked on the first two thirds
  // of the period and then shown on the last third, which the ranking never saw.
  $("bt-suggest").onclick = async () => {
    const status = $("bt-status"), out = $("bt-scan");
    out.innerHTML = "";
    try {
      const { candles, deposit, feeRate, lpShare, k: fk, strategy: mine, poolL } = await prepare((m) => { status.textContent = m; });
      const tried = candidates(full, { swapCost: mine.swapCost, txCostUsd: mine.txCostUsd });
      const ranked = scan({ candles, depositUsd: deposit, feeRate: feeRate * fk, lpShare, poolL }, tried);
      const best = ranked[0], shown = ranked.slice(0, 8);
      const unseenRank = [...ranked].sort((a, b) => b.unseen.netVsHodl - a.unseen.netVsHodl).indexOf(best) + 1;
      const d1 = best.seen.days.toFixed(0), d2 = best.unseen.days.toFixed(0), beat = ranked.filter((x) => x.unseen.netVsHodl > 0).length;
      const widthText = (w: number) => (w === Infinity ? "Full range" : `${pct(w, 0)} each side`);
      out.innerHTML = `<h3>Suggested strategies</h3>
        <p class="muted">${ranked.length} setups were tried with your deposit, fee and cost inputs. They are ranked on the first ${d1} days only; the last ${d2} days were kept back as a check.</p>
        <div class="notice info">The best setup on the first ${d1} days made ${signedPct(best.seen.netVsHodl)} against holding. On the ${d2} days it was not picked from, it made ${signedPct(best.unseen.netVsHodl)} and ranked ${unseenRank} of ${ranked.length}. ${beat} of ${ranked.length} setups beat holding on those days.</div>
        <div class="table-wrap"><table><thead><tr><th>Range</th><th>Rebalance</th><th>Assets after</th><th>Fees</th><th class="num">Net vs holding, first ${d1}d</th><th class="num">Next ${d2}d, unseen</th><th class="num">Rebalances</th><th></th></tr></thead><tbody>${shown.map((x, i) => { const w = describe(x.strategy); return `<tr><td>${widthText(x.width)}</td><td>${w.when}</td><td>${w.assets}</td><td>${w.fees}</td><td class="num ${tone(x.seen.netVsHodl)}">${signedPct(x.seen.netVsHodl)}</td><td class="num ${tone(x.unseen.netVsHodl)}">${signedPct(x.unseen.netVsHodl)}</td><td class="num">${x.seen.rebalances + x.unseen.rebalances}</td><td><button type="button" class="apply" data-i="${i}">Apply</button></td></tr>`; }).join("")}</tbody></table></div>
        <p class="muted">Each period starts a fresh position at that period's first price. A setup that wins the first period and loses the second was probably fitted to noise. Past results do not predict future ones.</p>`;
      out.onclick = (e) => {
        const button = (e.target as Element).closest<HTMLButtonElement>("button.apply");
        if (!button) return;
        const { width, strategy } = shown[Number(button.dataset.i)];
        const set: Record<string, string> = { range: width === Infinity ? "full" : String(width), trigger: strategy.trigger ?? "never", wait: String(strategy.waitHours), every: String(strategy.everyHours), share: String(strategy.baseShare), compound: String(strategy.compoundHours) };
        for (const [name, value] of Object.entries(set)) field(name).value = value;
        form.dispatchEvent(new Event("change")); // shows the right fields and refreshes the forecast
        $("backtest").scrollIntoView();
        runBacktest();
      };
      status.textContent = "";
    } catch (e) { status.textContent = message(e); }
  };

  let steps = 168;
  // Headline: what liquidity at the price earned in fees for each dollar it lost to arbitrage (LVR).
  // The server works it out, so this tile and the overview's ranking are one number.
  api<PoolRisk>(`/api/pool/${address}/risk`).then((r) => {
    const body = document.getElementById("rating-body");
    if (body && location.hash.startsWith(`#/pool/${address}`)) body.innerHTML = r.rating ? ratingPanel(r.rating) : `<p class="muted">Not rated: ${esc(r.why ?? "no estimate")}.</p>`;
    if (!ok(r.feesPerLoss)) return lvrStat("n/a", r.why ?? "no estimate");
    const paid = r.feesPerLoss >= 1;
    lvrStat("$" + r.feesPerLoss.toFixed(2), `last ${r.days} days, ${r.samples >= 3 ? "liquidity at the price" : "today's liquidity held throughout"}. ${paid ? "Above $1, fees beat" : "Below $1, fees did not cover"} the arbitrage loss`, paid ? "positive" : "negative");
  }).catch((e) => { lvrStat("n/a", "could not be worked out"); const body = document.getElementById("rating-body"); if (body) body.innerHTML = `<p class="muted">Could not work out the rating: ${esc(message(e))}</p>`; });

  let fcRun = 0;
  const runForecast = async () => {
    const mine = ++fcRun;
    const status = $("fc-status"), statsEl = $("fc-stats"), assume = $("fc-assume"), wrap = $("fc-chart-wrap");
    statsEl.innerHTML = ""; assume.innerHTML = ""; wrap.hidden = true;
    const old = charts.findIndex((x) => x.canvas.id === "fc-chart");
    if (old >= 0) charts.splice(old, 1)[0].destroy();
    try {
      if (hourly.length < 72) throw new Error("This pool has under 3 days of history: too little to simulate from.");
      const P0 = latest[4];
      const { deposit, feeRate, lpShare, mult, Pa, Pb, k: typed } = inputs(P0);
      // A forecast starts from today: where the venue reports the last day's actual fee level, use it unless the multiplier was set by hand.
      const recent = typed === feeK ? p.feeModel.recentK : undefined, fk = recent ?? typed;
      const { poolL, liqText } = await poolLiquidity(90, feeRate, mult, (m) => { status.textContent = m; });
      if (mine !== fcRun) return; // a newer run took over while liquidity was loading
      const f = forecast({ candles: hourly, depositUsd: deposit, Pa, Pb, feeRate: feeRate * fk, lpShare, poolL, steps, paths: 500, block: Math.min(24, Math.floor(hourly.length / 3)), seed: 7 });
      const yr = 8766 / steps, band = (b: Bands, d = 1) => `${signedPct(b.p5, d)} to ${signedPct(b.p95, d)}`;
      statsEl.innerHTML =
        stat("Still in range at the end", pct(f.pEndInRange, 0), `random walk says ${pct(f.gbmEndInRange, 0)}`, "accent") +
        stat("Leaves the range at some point", pct(f.pExit, 0), f.medianExitStep ? `median exit after ${f.medianExitStep < 48 ? f.medianExitStep + " hours" : (f.medianExitStep / 24).toFixed(1) + " days"}` : "no path left") +
        stat("Net vs holding, median", signedPct(f.netVsHodl.p50), `5th to 95th percentile: ${band(f.netVsHodl)}`, f.netVsHodl.p50 >= 0 ? "positive" : "negative") +
        stat("Chance of trailing holding", pct(f.pLoseVsHodl, 0), "after fees") +
        stat("Fees, median", signedPct(f.fees.p50), `${pct(f.fees.p50 * yr, 0)} APR if it held all year`) +
        stat("Break-even fee APR", pct(f.lvrRate, 0), "arbitrage loss rate while in range");
      wrap.hidden = false;
      const t0 = latest[0], x = (s: number) => t0 + s * 3600, pts = (k: keyof Bands) => [{ x: t0, y: P0 }, ...f.fan.map((m) => ({ x: x(m.step), y: m[k] }))];
      const histRows = thin(hourly.filter((k) => k[0] >= t0 - Math.max(steps, 72) * 3600), 200).map((k) => ({ x: k[0], y: k[4] }));
      const bound = (v: number, label: string) => line(label, [{ x: histRows[0].x, y: v }, { x: x(steps), y: v }], INK, { borderDash: [6, 4], borderWidth: 1 });
      draw("fc-chart", "line", [
        line("History", histRows, INK, { borderWidth: 1.5 }),
        line("Median path", pts("p50"), ACCENT),
        line("Middle 50% of paths", pts("p25"), "rgb(32 80 242 / 0.25)", { borderWidth: 0, fill: "+1" }), line("", pts("p75"), "rgb(32 80 242 / 0.25)", { borderWidth: 0 }),
        line("Middle 90% of paths", pts("p5"), "rgb(32 80 242 / 0.12)", { borderWidth: 0, fill: "+1" }), line("", pts("p95"), "rgb(32 80 242 / 0.12)", { borderWidth: 0 }),
        ...(Pa > 0 ? [bound(Pa, "Range")] : []), ...(Pb < Infinity ? [bound(Pb, "")] : []),
      ], { yFmt: (v) => sig(v, 4), span: steps * 3600 * 2 });
      assume.innerHTML = [
        recent ? `Fee level: the last 24 hours' actual fee on this pool, a multiplier of ${recent} on the base fee (the backtest uses the lifetime average, ${feeK}). Type a fee multiplier to override it.` : "",
        `Range: ${rangeText(Pa, Pb)}, centred on ${sig(P0, 6)}.`,
        `${liqText} Each simulated hour earns what a unit of liquidity earned in the real hour it copies: that hour's volume against that hour's pool liquidity.`,
        calNote(fk),
        `Method: block bootstrap. Each simulated hour reuses a real hour's return, high-low span and volume from the last ${Math.round(hourly.length / 24)} days, in runs of 24 hours, so calm and wild stretches stay together. The window's average trend is removed, so the forecast keeps its volatility and volume but not its direction.`,
        `Volatility in that window: ${pct(f.sigma, 0)} a year. The random-walk figure assumes that volatility is constant; a gap between the two numbers means the history had fat tails or volatility that came in bursts.`,
        `Break-even fee APR is loss-versus-rebalancing for this range, about volatility squared / 8 for full range and higher the tighter the range. Fees below it lose to arbitrage on average.`,
        ...modelNotes(),
      ].filter(Boolean).map((t) => `<li>${t}</li>`).join("");
      status.textContent = "";
    } catch (e) { if (mine === fcRun) status.textContent = message(e); }
  };
  segmented("fc-horizon", "steps", (n) => { steps = n; runForecast(); });
  form.addEventListener("change", runForecast);
  runForecast();
}

/** Tokenized-stock panel: premium to reference, and how the pool behaves when the market is shut. */
type Session = "regular" | "extended" | "overnight" | "weekend";
async function renderStock(p: PoolDetail, hourly: Candle[]) {
  const stock = p.stock;
  if (!stock) return;
  const note = $("stock-note");
  const stockIsBase = p.stockSide === "base";
  // USD price of the stock token in each hour, whichever side of the pool it is on.
  const px = hourly.map((k) => [k[0], stockIsBase ? k[4] * k[6] : k[6], k[5]]);
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", hourCycle: "h23" });
  const session = (t: number): Session => {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value])), h = Number(parts.hour), d = parts.weekday;
    if (d === "Sat" || (d === "Sun" && h < 20) || (d === "Fri" && h >= 20)) return "weekend";
    if (h >= 9 && h < 16) return "regular";
    return (h >= 4 && h < 9) || (h >= 16 && h < 20) ? "extended" : "overnight";
  };
  const agg: Record<Session, [hours: number, sumSquares: number, volumeUsd: number]> = { regular: [0, 0, 0], extended: [0, 0, 0], overnight: [0, 0, 0], weekend: [0, 0, 0] };
  const gaps: [t: number, move: number][] = [];
  let lastRegular: number | null = null, sawBreak = false;
  for (let i = 1; i < px.length; i++) {
    const s = session(px[i][0]), a = agg[s], r = Math.log(px[i][1] / px[i - 1][1]);
    if (Number.isFinite(r)) { a[0]++; a[1] += r * r; a[2] += px[i][2]; }
    if (s === "regular") {
      // First regular hour after a weekend: compare with the last regular close before it.
      if (sawBreak && lastRegular) gaps.push([px[i][0], px[i][1] / lastRegular - 1]);
      lastRegular = px[i][1]; sawBreak = false;
    } else if (s === "weekend") sawBreak = true;
  }
  const totalVol = Object.values(agg).reduce((t, a) => t + a[2], 0);
  const label: Record<Session, string> = { regular: "Regular session, 09:00 to 16:00 New York", extended: "Pre-market and after-hours", overnight: "Weekday overnight", weekend: "Weekend, Fri 20:00 to Sun 20:00" };
  $("session-table").innerHTML = `<thead><tr><th>Session</th><th class="num">Hours seen</th><th class="num">Share of volume</th><th class="num">Volume per hour</th><th class="num">Volatility, annualised</th></tr></thead><tbody>${Object.entries(agg).map(([k, [n, sq, vol]]) => `<tr><td>${label[k as Session]}</td><td class="num">${n}</td><td class="num">${pct(totalVol > 0 ? vol / totalVol : null, 0)}</td><td class="num">${n ? usd(vol / n) : "n/a"}</td><td class="num">${n > 1 ? pct(Math.sqrt((sq / n) * 8766), 0) : "n/a"}</td></tr>`).join("")}</tbody>`;
  const abs = gaps.map((g) => Math.abs(g[1]));
  $("gap-note").textContent = gaps.length
    ? `Across ${gaps.length} weekends, the token's price in this pool at Monday's first regular hour differed from Friday's last by ${pct(abs.reduce((a, b) => a + b, 0) / abs.length, 2)} on average and ${pct(Math.max(...abs), 2)} at most. LPs hold through that move while no exchange is open to hedge on. Sessions use New York time and ignore market holidays.`
    : "No complete weekend in this pool's history yet. Sessions use New York time and ignore market holidays.";
  try {
    const { assets } = await api<{ assets: StockAsset[] }>("/api/stocks");
    const a = assets.find((x) => x.id === stock.id), mine = a?.pools.find((x) => x.address === p.address);
    const s = usSession();
    $("stock-stats").innerHTML =
      stat("US market", s.open ? "Open" : "Closed", s.label, s.open ? "" : "accent") +
      stat("Reference price", usd(a?.reference), esc(a?.referenceSource ?? "not available")) +
      stat("This pool's premium", signedPct(mine?.premium), mine ? `token at ${usd(mine.tokenUsd)}` : "pool not in the top 8 for this asset", mine ? ((mine.premium ?? 0) >= 0 ? "positive" : "negative") : "") +
      stat("Hedge funding", a?.perp && ok(a.perp.fundingPct) ? a.perp.fundingPct.toFixed(4) + "%" : "n/a", a?.perp ? `${esc(a.perp.market)}, per funding interval` : "no perpetual listed") +
      stat("Perp open interest", usd(a?.perp?.openInterestUsd), "room to hedge");
    note.textContent = `${stock.issuer ? `Issued by ${stock.issuer}. ` : ""}The reference is a perpetual's index price, not the exchange close, and it can drift while the market is shut.`;
  } catch (e) { note.textContent = `Reference prices could not be loaded: ${message(e)}`; }
}
