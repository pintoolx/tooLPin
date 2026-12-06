// Pool page: data, flow and liquidity, token health, stock sessions, backtest and forecast.
import { backtest, forecast, poolLAt, realizedVol, type Bands, type Candle } from "../lib/engine.js";
import type { CandlesResponse, LiquidityHistory, Peers, PoolDetail, StockAsset, TokenHealth } from "../lib/types.js";
import { $, api, app, esc, feeCell, flags, message, MODEL, ok, pct, sig, signedPct, tone, usd, usSession } from "./util.js";

// Chart.js is vendored and loaded by a script tag, so it has no types here.
declare const Chart: any;
type Point = { x: number; y: number };

const INK = "#0e0f28", ACCENT = "#2050f2", PINK = "#f22085", LINE = "rgb(171 184 206 / 0.5)", MUTED = "#4c5870";
let charts: any[] = [];

function draw(id: string, type: string, datasets: object[], { y1 = false, yFmt, span }: { y1?: boolean; yFmt: (v: number) => string; span: number }) {
  const el = document.getElementById(id);
  if (!el) return;
  Chart.defaults.font.family = '"Space Grotesk", Inter, system-ui, sans-serif';
  Chart.defaults.color = MUTED;
  const short = span < 3 * 86400;
  const tick = (v: number) => new Date(v * 1000).toLocaleString("en-US", short ? { month: "short", day: "numeric", hour: "numeric", timeZone: "UTC" } : { month: "short", day: "numeric", timeZone: "UTC" });
  const scales: Record<string, object> = {
    x: { type: "linear", grid: { color: LINE }, ticks: { maxTicksLimit: 8, callback: tick } },
    y: { grid: { color: LINE }, ticks: { callback: yFmt } },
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
const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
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
  catch (e) { app.innerHTML = `<p><a href="#/">Back to pools</a></p><div class="notice">Could not load this pool: ${esc(message(e))}</div>`; return; }
  if (location.hash !== `#/pool/${address}`) return;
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
  const v = p.venue, lpTake = ok(c.feeRate) ? c.feeRate * (c.lpShare ?? 1) : null;
  const volRatio = v && v.volume24h > 0 && p.volumeUsd.h24 > 0 ? p.volumeUsd.h24 / v.volume24h : null;
  const feeRatio = v && v.lpFees24h > 0 && ok(v.modelLpFees24h) && v.modelLpFees24h > 0 ? v.modelLpFees24h / v.lpFees24h : null;
  let feeK = 1, feeKWhy = "";
  if (c.kind === "dlmm" && v && ok(v.lifetimeLpTake) && v.lifetimeLpTake > 0 && ok(lpTake) && lpTake > 0) {
    feeK = v.lifetimeLpTake / lpTake;
    feeKWhy = `Meteora reports that LPs in this pool have earned ${(v.lifetimeLpTake * 100).toFixed(4)}% of volume over its life, against a base fee of ${(lpTake * 100).toFixed(4)}%: the variable fee makes up the difference.`;
  }
  if (!(feeK > 0.2 && feeK < 5)) { feeK = 1; feeKWhy = ""; }
  feeK = +feeK.toFixed(3);
  const flowRow = (k: string, label: string) => { const f = p.flow?.[k]; return f ? `<tr><td>${label}</td><td class="num">${usd(f.buy)}</td><td class="num">${usd(f.sell)}</td><td class="num ${tone(f.buy - f.sell)}">${usd(f.buy - f.sell)}</td></tr>` : ""; };
  const comp = p.composition, baseShare = comp && comp.baseUsd + comp.quoteUsd > 0 ? comp.baseUsd / (comp.baseUsd + comp.quoteUsd) : null;
  const health = (t: TokenHealth) => `<article class="panel"><span class="eyebrow">Token</span><h2>${esc(t.symbol)}</h2><p class="muted">${esc(t.name)}${t.coinId ? " · listed on CoinGecko" : " · not listed on CoinGecko"}</p>
    <dl class="kv"><dt>GeckoTerminal score</dt><dd>${ok(t.gtScore) ? t.gtScore.toFixed(0) + " / 100" : "n/a"}</dd><dt>Holders</dt><dd>${ok(t.holders) ? t.holders.toLocaleString("en-US") : "n/a"}</dd>
    <dt>Held by top 10</dt><dd>${ok(t.top10Pct) ? t.top10Pct.toFixed(1) + "%" : "n/a"}</dd><dt>Mint authority</dt><dd>${esc(t.mintAuthority ?? "n/a")}</dd><dt>Freeze authority</dt><dd>${esc(t.freezeAuthority ?? "n/a")}</dd>
    <dt>Developer holds</dt><dd>${ok(t.devHoldingPct) ? t.devHoldingPct.toFixed(1) + "%" : "n/a"}</dd></dl></article>`;
  const opt = (list: string[][], cur: string) => list.map(([v, l]) => `<option value="${v}"${v === cur ? " selected" : ""}>${l}</option>`).join("");
  const ranges = full ? [["full", "Full range"]] : [["0.02", "2% each side"], ["0.05", "5% each side"], ["0.1", "10% each side"], ["0.2", "20% each side"], ["0.5", "50% each side"], ["full", "Full range"], ["custom", "Custom prices"]];

  app.innerHTML = `
    <p><a href="${p.stock ? "#/stocks" : "#/"}">Back to ${p.stock ? "tokenized stocks" : "pools"}</a></p>
    <section class="page-head">
      <div class="pool-title"><h1>${esc(p.name)}</h1><span class="chip accent">${esc(c.venue ?? p.dex.name)}</span><span class="chip">${MODEL[c.kind]}</span>${p.stock ? `<span class="chip accent">${esc(p.stock.type)}: ${esc(p.stock.symbol)}</span>` : ""} ${flags(p)}</div>
      <span class="mono">${esc(p.address)}</span>
      ${p.flags.map((f) => `<div class="notice">${esc(f.text)}</div>`).join("")}
      ${c.note ? `<div class="notice ${closed ? "" : "info"}">${esc(c.note)}</div>` : ""}
    </section>
    <section class="summary" id="stats">
      ${stat("Price", sig(p.price), `${esc(p.quote.symbol)} per ${esc(p.base.symbol)}`, "accent")}
      ${stat("TVL", usd(p.tvlUsd), "CoinGecko reserve")}
      ${stat("24h volume", usd(p.volumeUsd.h24), `${p.tx24 ?? "n/a"} trades`)}
      ${stat("Fee tier", feeCell(c), ok(c.feeRate) ? `${pct(c.lpShare ?? 1, 0)} of it to LPs · ${c.verified === false ? "assumed" : "read on chain"}` : "not available")}
      ${stat("Fee APR, 24h", pct(p.feeApr24h, 0), "pool average, one day")}
      <div class="stat" id="vol-stat"><span class="eyebrow">Volatility</span><div class="value">…</div><div class="sub">annualised</div></div>
      <div class="stat" id="lvr-stat"><span class="eyebrow">Fees per $1 of arbitrage loss</span><div class="value">…</div><div class="sub">sampling liquidity…</div></div>
    </section>
    <section class="grid">
      <article class="panel wide"><span class="eyebrow">Price and volume</span>
        <div class="panel-head"><h2>Hourly close, ${esc(p.quote.symbol)} per ${esc(p.base.symbol)}</h2><div class="segmented range" role="group" aria-label="Chart range" id="price-range">${[7, 30, 90].map((d) => `<button type="button" data-days="${d}" aria-pressed="${d === 30}">${d}d</button>`).join("")}</div></div>
        <p class="muted" id="price-note">Loading candles…</p><div class="chart tall"><canvas id="price-chart"></canvas></div></article>
      <article class="panel"><span class="eyebrow">Flow</span><h2>Who is trading against LPs</h2>
        <p class="muted">Buys and sells of ${esc(p.base.symbol)}. One-sided flow pushes the price through an LP's range.</p>
        <div class="table-wrap"><table><thead><tr><th>Window</th><th class="num">Buys</th><th class="num">Sells</th><th class="num">Net</th></tr></thead><tbody>${flowRow("h1", "1 hour")}${flowRow("h6", "6 hours")}${flowRow("h24", "24 hours")}</tbody></table></div>
        <dl class="kv"><dt>Top 5 signers' share of the last ${p.recent.trades} trades</dt><dd>${pct(p.recent.top5Share, 0)}</dd><dt>Those trades span</dt><dd>${p.recent.seconds > 7200 ? (p.recent.seconds / 3600).toFixed(1) + " hours" : Math.round(p.recent.seconds / 60) + " minutes"}</dd></dl>
        <p class="muted">A high share means flow is dominated by a few bots, usually arbitrage: the kind of volume that costs LPs the most.</p></article>
      <article class="panel"><span class="eyebrow">Liquidity</span><h2>How deep is the pool</h2>
        <p class="muted">USD needed to move the price 1%, from independent sources. Fees are shared in proportion to this.</p>
        <dl class="kv">${sources.map(([, label, v]) => `<dt>${label}</dt><dd>${usd(moveCost(v, p))}</dd>`).join("") || "<dt>No liquidity estimate available</dt><dd>n/a</dd>"}</dl>
        ${ok(baseShare) ? `<p class="muted" style="margin-top:12px">Reserves: ${pct(baseShare, 0)} ${esc(p.base.symbol)}, ${pct(1 - baseShare, 0)} ${esc(p.quote.symbol)}</p><div class="bar" role="img" aria-label="Reserve split"><span style="width:${(baseShare * 100).toFixed(1)}%"></span><span style="width:${((1 - baseShare) * 100).toFixed(1)}%"></span></div>` : ""}
        <p class="muted">These are independent estimates of liquidity at the current price. The first one listed is used below. CoinGecko's depth figure is matched to this pool by pair and volume, not by address, so treat it as a rough check.</p></article>
      ${p.tokens.map(health).join("")}
      ${v ? `<article class="panel wide"><span class="eyebrow">Cross-check</span><h2>Do the inputs agree with ${esc(v.source.replace(" API", ""))}'s own figures?</h2>
        <div class="table-wrap"><table><thead><tr><th>Last 24 hours</th><th class="num">CoinGecko + our fee model</th><th class="num">${esc(v.source)}</th><th class="num">Ours / theirs</th></tr></thead><tbody>
          <tr><td>Volume</td><td class="num">${usd(p.volumeUsd.h24)}</td><td class="num">${usd(v.volume24h)}</td><td class="num">${ok(volRatio) ? volRatio.toFixed(2) + "x" : "n/a"}</td></tr>
          <tr><td>Fees paid to LPs</td><td class="num">${usd(v.modelLpFees24h)}</td><td class="num">${usd(v.lpFees24h)}</td><td class="num">${ok(feeRatio) ? feeRatio.toFixed(2) + "x" : "n/a"}</td></tr>
          <tr><td>Fee tier</td><td class="num">${feeCell(c)}</td><td class="num">${ok(v.feeRate) ? feeCell({ feeRate: v.feeRate }) : "n/a"}</td><td class="num">${ok(v.feeRate) && ok(c.feeRate) && v.feeRate > 0 ? (c.feeRate / v.feeRate).toFixed(2) + "x" : "n/a"}</td></tr>
        </tbody></table></div>
        <p class="muted">Our column is CoinGecko's volume times the fee tier and LP share read on chain. ${feeKWhy ? esc(feeKWhy) + ` The backtest and forecast below start with a fee multiplier of ${feeK}.` : ![volRatio, feeRatio].some((r) => ok(r) && Math.abs(r - 1) > 0.1) ? "They agree, so no fee correction is applied below." : /^Raydium/.test(v.source) ? "Raydium's API reports less volume than CoinGecko. We checked which is right against the chain itself: on 2026-12-05 CoinGecko's trades reproduced the fee-growth counters of two Raydium pools to within 1%, so CoinGecko's figure is kept and no correction is applied." : "The figures differ and no correction is applied below: read fee results as uncertain by that ratio."}${v.range ? ` Meteora reports this pool's liquidity is confined to prices ${sig(v.range.min, 4)} to ${sig(v.range.max, 4)}; it is modelled here as full range.` : ""}</p></article>` : ""}
      ${p.stock ? `<article class="panel wide" id="stock-panel"><span class="eyebrow">Tokenized ${esc(p.stock.type)}</span><h2>${esc(p.stock.symbol)}: the market closes, this pool does not</h2><p class="muted" id="stock-note">Loading reference and sessions…</p><section class="summary" id="stock-stats"></section><div class="table-wrap"><table id="session-table"></table></div><p class="muted" id="gap-note"></p></article>` : ""}
      <article class="panel"><span class="eyebrow">Same pair, other venues</span><h2>Where else this pair can be LPed</h2><div id="peers"><p class="muted">Loading…</p></div></article>
      <article class="panel"><span class="eyebrow">Hedging</span><h2>Perpetuals on ${esc(p.base.symbol)}</h2><div id="hedge"><p class="muted">Loading…</p></div></article>
    </section>
    ${closed ? "" : `
    <section class="panel" id="backtest"><span class="eyebrow">Backtest</span><h2>Would this range have beaten holding?</h2>
      <p class="muted">A passive position, deposited at the start of the period and never rebalanced, replayed over CoinGecko candles.</p>
      <form class="backtest-form" id="bt-form">
        <label class="field"><span class="eyebrow">Deposit, USD</span><input name="deposit" type="number" min="1" step="any" value="10000" inputmode="decimal" required></label>
        <label class="field"><span class="eyebrow">Period</span><select name="days">${opt([["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"], ["180", "Last 180 days"]], "30")}</select></label>
        <label class="field"><span class="eyebrow">Range around entry price</span><select name="range">${opt(ranges, full ? "full" : "0.1")}</select></label>
        <label class="field" hidden><span class="eyebrow">Lower price</span><input name="lower" type="number" min="0" step="any" value="${sig(p.price * 0.9, 6).replace(/,/g, "")}"></label>
        <label class="field" hidden><span class="eyebrow">Upper price</span><input name="upper" type="number" min="0" step="any" value="${sig(p.price * 1.1, 6).replace(/,/g, "")}"></label>
        <label class="field"><span class="eyebrow">Fee tier, %</span><input name="fee" type="number" min="0" max="50" step="any" value="${ok(c.feeRate) ? +(c.feeRate * 100).toFixed(4) : ""}" placeholder="e.g. 0.25" required></label>
        <label class="field"><span class="eyebrow">Share of fees to LPs, %</span><input name="lp" type="number" min="0" max="100" step="any" value="${+((c.lpShare ?? 1) * 100).toFixed(2)}" required></label>
        <label class="field"><span class="eyebrow">Pool liquidity</span><select name="source"><option value="history">Implied by trades, sampled through the period</option>${sources.map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select></label>
        <label class="field"><span class="eyebrow">Liquidity multiplier</span><input name="mult" type="number" min="0.01" step="any" value="1" required></label>
        <label class="field"><span class="eyebrow">Fee multiplier</span><input name="feek" type="number" min="0.01" step="any" value="${feeK}" required></label>
      </form>
      <button class="primary" id="bt-run" type="button">Run backtest</button>
      <p class="muted" id="bt-status" role="status"></p>
      <section class="summary" id="bt-stats"></section>
      <div class="grid" id="bt-charts" hidden><div><p class="eyebrow">Position value, USD</p><div class="chart"><canvas id="bt-value"></canvas></div></div><div><p class="eyebrow">Price and range</p><div class="chart"><canvas id="bt-price"></canvas></div></div></div>
      <ul class="assume" id="bt-assume"></ul>
    </section>
    <section class="panel" id="forecast"><span class="eyebrow">Forecast</span><h2>What could the next days look like?</h2>
      <p class="muted">500 simulated paths, rebuilt from this pool's own last 90 days of hourly moves and volume. It uses the deposit, range, fee and liquidity multiplier set above, with the range centred on the current price.</p>
      <div class="segmented" role="group" aria-label="Horizon" id="fc-horizon">${[[24, "1 day"], [168, "7 days"], [720, "30 days"]].map(([h, l]) => `<button type="button" data-steps="${h}" aria-pressed="${h === 168}">${l}</button>`).join("")}</div>
      <p class="muted" id="fc-status" role="status"></p>
      <section class="summary" id="fc-stats"></section>
      <div class="chart tall" id="fc-chart-wrap" hidden><canvas id="fc-chart"></canvas></div>
      <ul class="assume" id="fc-assume"></ul>
    </section>`}
    <section class="panel"><details><summary>Last ${p.recent.tape.length} trades</summary><div class="table-wrap"><table><thead><tr><th>Time, UTC</th><th>Side</th><th class="num">Size</th><th class="num">Price</th><th>Signer</th></tr></thead><tbody>
      ${p.recent.tape.map((t) => `<tr><td>${new Date(t.t * 1000).toISOString().slice(11, 19)}</td><td class="${t.side > 0 ? "ok" : "bad"}">${t.side > 0 ? "Buy" : "Sell"}</td><td class="num">${usd(t.usd)}</td><td class="num">${sig(t.price, 6)}</td><td class="mono">${esc(t.from.slice(0, 4))}…${esc(t.from.slice(-4))}</td></tr>`).join("")}</tbody></table></div></details></section>`;

  // Same pair elsewhere and hedge venues: slower and optional, so they fill in on their own.
  api<Peers>(`/api/pool/${address}/peers`).then((d) => {
    const peersEl = document.getElementById("peers"), hedgeEl = document.getElementById("hedge");
    if (!peersEl || !hedgeEl || location.hash !== `#/pool/${address}`) return;
    const rows = d.pools.sort((a, b) => b.tvlUsd - a.tvlUsd);
    peersEl.innerHTML = rows.length > 1
      ? `<div class="table-wrap"><table class="rows"><thead><tr><th>Venue</th><th class="num">Fee tier</th><th class="num">TVL</th><th class="num">24h volume</th><th class="num">Fee APR, 24h</th></tr></thead><tbody>${rows.map((x) => `<tr><td>${x.address === address ? `<strong>${esc(x.chain.venue ?? x.dex.name)}</strong> (this pool)` : `<a href="#/pool/${esc(x.address)}">${esc(x.chain.venue ?? x.dex.name)}</a>`}</td><td class="num">${feeCell(x.chain)}</td><td class="num">${usd(x.tvlUsd)}</td><td class="num">${usd(x.volumeUsd.h24)}</td><td class="num">${x.chain.kind === "closed" ? "not open" : pct(x.feeApr24h, 0)}</td></tr>`).join("")}</tbody></table></div><p class="muted">Pools of the same two tokens among the 60 busiest pools of ${esc(d.base)}, with at least $10K TVL. Fee APR is each pool's average over one day.</p>`
      : `<p class="muted">No other pool of this pair with at least $10K TVL among the 60 busiest pools of ${esc(d.base)}.</p>`;
    hedgeEl.innerHTML = d.perps.length
      ? `<div class="table-wrap"><table><thead><tr><th>Market</th><th class="num">Funding</th><th class="num">Open interest</th><th class="num">Basis</th></tr></thead><tbody>${d.perps.map((x) => `<tr><td>${esc(x.market)} <span class="muted">${esc(x.symbol)}</span></td><td class="num ${tone(x.fundingPct)}">${ok(x.fundingPct) ? x.fundingPct.toFixed(4) + "%" : "n/a"}</td><td class="num">${usd(x.openInterestUsd)}</td><td class="num">${ok(x.basisPct) ? x.basisPct.toFixed(2) + "%" : "n/a"}</td></tr>`).join("")}</tbody></table></div><p class="muted">The five perpetuals with the most open interest on ${esc(d.hedgeId)}. An LP holds ${esc(d.base)} while in range; a short here offsets it. Positive funding is paid to shorts, per funding interval. Information only: sizing a hedge depends on the range.</p>`
      : `<p class="muted">CoinGecko lists no perpetual for ${esc(d.base)}, so there is no listed venue to hedge the ${esc(d.base)} side of this position.</p>`;
  }).catch((e) => { for (const id of ["peers", "hedge"]) { const el = document.getElementById(id); if (el) el.innerHTML = `<p class="muted">Could not load: ${esc(message(e))}</p>`; } });

  // Hourly candles drive the chart, volatility, the stock sessions and the forecast.
  let hourly: Candle[];
  try { hourly = (await api<CandlesResponse>(`/api/pool/${address}/candles?tf=hour&agg=1&days=90`)).candles; }
  catch (e) { const el = document.getElementById("price-note"); if (el) el.textContent = `Could not load candles: ${message(e)}`; return; }
  if (location.hash !== `#/pool/${address}`) return;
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
  const toggleCustom = () => { const custom = val("range") === "custom"; for (const n of ["lower", "upper"]) field(n).closest("label")!.hidden = !custom; };
  field("range").addEventListener("change", toggleCustom);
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
    return { deposit, feeRate, lpShare, mult, Pa, Pb, k };
  };
  const rangeText = (Pa: number, Pb: number) => (Pa === 0 && Pb === Infinity ? "full range" : `${sig(Pa, 5)} to ${sig(Pb, 5)} ${esc(p.quote.symbol)} per ${esc(p.base.symbol)}`);
  const calNote = (fk: number) => (fk === feeK && feeKWhy ? `Fee multiplier ${fk}: ${feeKWhy}` : fk !== 1 ? `Fee multiplier ${fk} was set by hand.` : "");
  const modelNotes = () => [
    c.kind === "dlmm" ? "Meteora DLMM is modelled as a uniform range. Its variable fee rises with volatility, so a calm period earns less than the lifetime average and a wild one more; curve and bid-ask shapes are not modelled." : "",
    c.kind === "unknown" ? "This venue's LP model is not recognised; it is treated as a constant-product range." : "",
    !v ? "No venue figures are available to cross-check CoinGecko's volume for this pool." : "",
  ].filter(Boolean);

  const liqMemo: Record<string, Promise<LiquidityHistory>> = {};
  /** Pool liquidity for the engine from the form's choice: [[t, L]] samples over `days`, or one constant figure. */
  const poolLiquidity = async (days: number, feeRate: number, mult: number, say: (text: string) => void): Promise<{ poolL: number | [number, number][]; liqText: string }> => {
    if (val("source") !== "history") {
      const poolL = sources.find(([k]) => k === val("source"))![2] * mult;
      return { poolL, liqText: `Pool liquidity: today's figure held constant through the period, ${usd(moveCost(poolL, p))} to move price 1%. Past liquidity may have differed.` };
    }
    say("Sampling past liquidity from trades… the first run for a pool reads up to 90 pages of trades.");
    // Memoised: the headline, the forecast and a 90-day backtest all ask for the same samples.
    const { samples, requested } = await (liqMemo[`${days}|${feeRate}`] ??= api(`/api/pool/${address}/liquidity?days=${days}&fee=${feeRate}`));
    if (samples.length >= 3) {
      // Single samples are noisy (roughly 0.7x to 1.2x on a deep pool): smooth with a 3-sample median.
      const poolL = samples.map(([t], i): [number, number] => [t, median(samples.slice(Math.max(0, i - 1), i + 2).map((x) => x[1])) * mult]);
      const costs = poolL.map(([, l]) => moveCost(l, p));
      return { poolL, liqText: `Pool liquidity: implied by trades at ${samples.length} of ${requested} sampled days, 3-sample median. USD to move price 1% ranged ${usd(Math.min(...costs))} to ${usd(Math.max(...costs))} (at today's price).` };
    }
    if (!ok(nowL)) throw new Error("No liquidity estimate is available for this pool. It trades too rarely to infer one.");
    return { poolL: nowL * mult, liqText: `Pool liquidity: too few trades to sample the past (${samples.length} usable days), so today's figure is used throughout: ${usd(moveCost(nowL * mult, p))} to move price 1%. Past liquidity may have differed.` };
  };

  $("bt-run").onclick = async () => {
    const status = $("bt-status"), statsEl = $("bt-stats"), assume = $("bt-assume");
    statsEl.innerHTML = ""; assume.innerHTML = ""; $("bt-charts").hidden = true;
    try {
      const days = Number(val("days"));
      const [tf, agg] = days <= 30 ? ["minute", 5] : days <= 90 ? ["minute", 15] : ["hour", 1];
      status.textContent = "Loading candles…";
      const { candles, requestedFrom } = await api<CandlesResponse>(`/api/pool/${address}/candles?tf=${tf}&agg=${agg}&days=${days}`);
      if (candles.length < 10) throw new Error("Not enough trading history in this period.");
      const { deposit, feeRate, lpShare, mult, Pa, Pb, k: fk } = inputs(candles[0][1]);
      const { poolL, liqText } = await poolLiquidity(days, feeRate, mult, (m) => { status.textContent = m; });
      const run = (k: number) => backtest({ candles, depositUsd: deposit, Pa, Pb, feeRate: feeRate * fk, lpShare, poolL: typeof poolL === "number" ? poolL * k : poolL.map(([t, l]): [number, number] => [t, l * k]) });
      const r = run(1), half = run(0.5), double = run(2);
      const of = (v: number) => `${signedPct(v / deposit)} of deposit`;
      statsEl.innerHTML =
        stat("Net vs holding", usd(r.netVsHodlUsd), of(r.netVsHodlUsd), r.netVsHodlUsd >= 0 ? "positive" : "negative") +
        stat("Fees earned", usd(r.feesUsd), `${pct(r.feeApr, 0)} APR on deposit`) +
        stat("Impermanent loss", usd(r.ilUsd), of(r.ilUsd)) +
        stat("Net P&L in USD", usd(r.netPnlUsd), of(r.netPnlUsd), r.netPnlUsd >= 0 ? "positive" : "negative") +
        stat("Time in range", pct(r.timeInRange, 0), r.timeInRange < 0.5 ? "low: treat result as rough" : "") +
        stat("Max drawdown", pct(r.maxDrawdown, 1), "position plus fees");
      const rows = thin(r.series);
      $("bt-charts").hidden = false;
      draw("bt-value", "line", [line("LP position plus fees", rows.map((s) => ({ x: s[0], y: s[1] + s[3] })), ACCENT), line("Holding the entry tokens", rows.map((s) => ({ x: s[0], y: s[2] })), PINK), line("Deposit", [{ x: rows[0][0], y: deposit }, { x: rows.at(-1)![0], y: deposit }], INK, { borderDash: [6, 4], borderWidth: 1 })], { yFmt: (v) => usd(v), span: r.days * 86400 });
      const bound = (v: number, label: string) => line(label, [{ x: rows[0][0], y: v }, { x: rows.at(-1)![0], y: v }], INK, { borderDash: [6, 4], borderWidth: 1 });
      draw("bt-price", "line", [line("Price", rows.map((s) => ({ x: s[0], y: s[4] })), ACCENT), ...(Pa > 0 ? [bound(Pa, "Range")] : []), ...(Pb < Infinity ? [bound(Pb, "")] : [])], { yFmt: (v) => sig(v, 4), span: r.days * 86400 });
      assume.innerHTML = [
        `Range: ${rangeText(Pa, Pb)}, entered at ${sig(r.P0, 6)}. Never rebalanced; fees are held in USD and not compounded; entry swap and transaction costs are ignored.`,
        `Data: ${candles.length} ${agg}-${tf} candles over ${r.days.toFixed(1)} days from CoinGecko.${candles[0][0] > requestedFrom + 2 * 86400 ? ` History for this pool starts ${new Date(candles[0][0] * 1000).toISOString().slice(0, 10)}, later than the period asked for.` : ""}`,
        `Fees per candle: volume x ${(feeRate * 100).toFixed(4)}% x ${pct(lpShare, 0)} to LPs${fk !== 1 ? ` x ${fk} fee multiplier` : ""} x share of the candle's price span inside the range x your share of pool liquidity.`,
        calNote(fk),
        liqText,
        `Sensitivity: with half the pool liquidity, fees would be ${usd(half.feesUsd)} and net vs holding ${usd(half.netVsHodlUsd)}; with double, ${usd(double.feesUsd)} and ${usd(double.netVsHodlUsd)}.`,
        ...modelNotes(),
      ].filter(Boolean).map((t) => `<li>${t}</li>`).join("");
      status.textContent = "";
    } catch (e) { status.textContent = message(e); }
  };

  let steps = 168;
  // Headline: what a unit of liquidity at the price earned in fees for each dollar it lost to arbitrage (LVR).
  // Both sides run over the same hours and each hour uses its own pool liquidity, so TVL never enters.
  (async () => {
    try {
      if (!ok(lpTake)) throw new Error("needs a fee tier");
      const { poolL } = await poolLiquidity(90, c.feeRate ?? 0, 1, () => {});
      let fees = 0, loss = 0;
      for (let i = 1; i < hourly.length; i++) {
        const [, , , , close, vol, q] = hourly[i], r = Math.log(close / hourly[i - 1][4]);
        fees += (vol * lpTake * feeK) / poolLAt(poolL, hourly, i);
        loss += (r * r * Math.sqrt(close) * q) / 4; // LVR per unit of liquidity: r^2 * sqrt(P) / 4, in USD
      }
      if (!(loss > 0)) throw new Error("price did not move");
      const ratio = fees / loss, paid = ratio >= 1;
      lvrStat("$" + ratio.toFixed(2), `last ${Math.round(hourly.length / 24)} days, liquidity at the price. ${paid ? "Above" : "Below"} $1: LPs were ${paid ? "" : "not "}paid for the risk`, paid ? "positive" : "negative");
    } catch (e) { const why = message(e); lvrStat("n/a", why.length < 50 ? why : "no liquidity estimate"); }
  })();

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
      const { deposit, feeRate, lpShare, mult, Pa, Pb, k: fk } = inputs(P0);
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
        `Range: ${rangeText(Pa, Pb)}, centred on ${sig(P0, 6)}.`,
        `${liqText} Each simulated hour earns what a unit of liquidity earned in the real hour it copies: that hour's volume against that hour's pool liquidity.`,
        calNote(fk),
        `Method: block bootstrap. Each simulated hour reuses a real hour's return, high-low span and volume from the last ${Math.round(hourly.length / 24)} days, in runs of 24 hours, so calm and wild stretches stay together. The window's average trend is removed: the forecast carries its volatility and volume, not its direction.`,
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
    ? `Across ${gaps.length} weekends, the token's price in this pool at Monday's first regular hour differed from Friday's last by ${pct(abs.reduce((a, b) => a + b, 0) / abs.length, 2)} on average and ${pct(Math.max(...abs), 2)} at most. An LP holds through that move with no exchange open to hedge on. Sessions use New York time and ignore market holidays.`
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
