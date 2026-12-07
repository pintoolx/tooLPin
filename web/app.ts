// Router, the pool screener and the tokenized-stock view.
import { renderAnalyst } from "./analyst.js";
import { renderProtocols } from "./protocols.js";
import { renderHome } from "./home.js";
import { renderStart } from "./start.js";
import { renderMethod } from "./method.js";
import { renderPool } from "./pool.js";
import { renderTalk } from "./talk.js";
import { renderIncentive, renderIncentives } from "./incentives.js";
import { paintButton, renderWallet } from "./wallet.js";
import type { Pool, PoolRisk, StockAsset } from "../lib/types.js";
import { ratingCell } from "./rating.js";
import { $, api, app, esc, feeCell, flags, message, MODEL, nav, ok, pct, signedPct, tone, usd, usSession } from "./util.js";

function poolRow(p: Pool, risk: PoolRisk | undefined, pending: string, extra = "") {
  const turnover = p.tvlUsd > 0 ? p.volumeUsd.h24 / p.tvlUsd : null;
  return `<tr data-pool="${esc(p.address)}" tabindex="0">
    <td><a href="#/pool/${esc(p.address)}"><strong>${esc(p.name)}</strong></a> <span class="chip">${esc(p.chain.venue ?? p.dex.name)}</span> ${flags(p)}</td>
    <td class="num">${ratingCell(risk, p.chain.kind !== "closed", pending)}</td>
    <td>${MODEL[p.chain.kind]}</td>
    <td class="num">${feeCell(p.chain)}</td>
    <td class="num">${usd(p.tvlUsd)}</td>
    <td class="num">${usd(p.volumeUsd.h24)}</td>
    <td class="num">${turnover !== null ? turnover.toFixed(2) + "x" : "n/a"}</td>
    <td class="num">${pct(p.feeApr24h, 0)}</td>
    ${extra || `<td class="num ${tone(p.change.h24)}">${ok(p.change.h24) ? signedPct(p.change.h24 / 100, 1) : "n/a"}</td>`}
  </tr>`;
}

const POOL_HEAD = (last: string) => `<thead><tr><th>Pool</th><th class="num">Rating</th><th>LP model</th><th class="num">Fee tier</th><th class="num">TVL</th><th class="num">24h volume</th><th class="num">Turnover</th><th class="num">Fee APR, 24h</th><th class="num">${last}</th></tr></thead>`;
const APR_NOTE = `Fee APR is the pool-wide average for the last 24 hours: volume x fee tier x LP share / TVL, annualised. It is not a forecast, and a concentrated position earns more or less depending on its range. Fee tiers are read from each pool's Solana account because CoinGecko does not provide them; an asterisk marks a tier that is assumed or not cross-checked.`;

function openRows(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>("tr[data-pool]").forEach((tr) => {
    const go = () => { location.hash = `#/pool/${tr.dataset.pool}`; };
    tr.addEventListener("click", (e) => { if (!(e.target as Element).closest("a")) go(); });
    tr.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
  });
}

const VENUES: [string, string][] = [["", "All venues"], ["orca", "Orca"], ["raydium-clmm", "Raydium CLMM"], ["raydium", "Raydium AMM / CPMM"], ["meteora", "Meteora DLMM"], ["meteora-damm-v2", "Meteora DAMM v2"], ["pumpswap", "PumpSwap"], ["byreal", "Byreal"], ["pancakeswap-v3-solana", "PancakeSwap v3"]];
const state = { q: "", dexes: "", minTvl: "100000", minVol: "0", sort: "h24_volume_usd_desc", listed: true, page: 1 };

async function renderPools() {
  // A link can carry a search, e.g. #/pools?q=SOL (the front page's "more" link).
  const asked = new URLSearchParams(location.hash.split("?")[1] ?? "").get("q");
  if (asked !== null) Object.assign(state, { q: asked, page: 1 });
  const opt = (list: [string, string][], cur: string) => list.map(([v, l]) => `<option value="${v}"${v === cur ? " selected" : ""}>${l}</option>`).join("");
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">All pools</span>
      <h1>All Solana pools <span>CoinGecko tracks.</span></h1>
      <p>Filter pools across every Solana DEX on CoinGecko, then open one for its data, a range backtest and a forecast. tooLPin never holds an LP's keys or funds; you sign every transaction in your own wallet.</p>
    </section>
    <section class="panel">
      <div class="panel-head"><h2>Pools</h2><span class="muted">Market data by CoinGecko, refreshed every minute</span></div>
      <form class="filters" id="filters">
        <label class="field"><span class="eyebrow">Search</span><input name="q" type="search" value="${esc(state.q)}" placeholder="Token, pair or pool address" autocomplete="off"></label>
        <label class="field"><span class="eyebrow">Venue</span><select name="dexes">${opt(VENUES, state.dexes)}</select></label>
        <label class="field"><span class="eyebrow">Minimum TVL</span><select name="minTvl">${opt([["0", "Any"], ["10000", "$10K"], ["100000", "$100K"], ["1000000", "$1M"]], state.minTvl)}</select></label>
        <label class="field"><span class="eyebrow">Minimum 24h volume</span><select name="minVol">${opt([["0", "Any"], ["100000", "$100K"], ["1000000", "$1M"], ["10000000", "$10M"]], state.minVol)}</select></label>
        <label class="field"><span class="eyebrow">Sort by</span><select name="sort">${opt([["h24_volume_usd_desc", "24h volume"], ["reserve_in_usd_desc", "TVL"], ["h24_tx_count_desc", "24h transactions"], ["h6_trending", "Trending, 6h"], ["pool_created_at_desc", "Newest"]], state.sort)}</select></label>
        <label class="field check"><input name="listed" type="checkbox"${state.listed ? " checked" : ""}> Tokens listed on CoinGecko only</label>
      </form>
      <p class="muted" id="pools-status" role="status">Loading pools…</p>
      <div class="table-wrap"><table class="rows" id="pools-table" aria-label="Pools"></table></div>
      <div class="pager"><button class="secondary" id="prev" type="button">Previous</button><span class="muted" id="page"></span><button class="secondary" id="next" type="button">Next</button></div>
      <p class="muted">${APR_NOTE} Unlisted tokens are hidden by default because spoofed symbols and dead pools report inflated TVL. Rating: listed pools holding at least $100K and tokenized stock pools are rated in the background; any other pool is rated when its page is opened, and the grade then shows here.</p>
    </section>`;
  const form = $<HTMLFormElement>("filters"), table = $("pools-table"), status = $("pools-status");
  let timer: ReturnType<typeof setTimeout> | undefined, seq = 0;
  async function load() {
    const mine = ++seq;
    status.textContent = "Loading pools…";
    const p = new URLSearchParams({ ...state, page: String(state.page), listed: state.listed ? "1" : "0" });
    try {
      const { pools, risk } = await api<{ pools: Pool[]; risk: Record<string, PoolRisk> }>(`/api/pools?${p}`);
      if (mine !== seq) return; // a newer request is on its way
      table.innerHTML = POOL_HEAD("24h price") + `<tbody>${pools.map((x) => poolRow(x, risk[x.address], "Not rated yet: open the pool and it is rated on the spot")).join("")}</tbody>`;
      openRows(table);
      status.textContent = pools.length ? (state.q ? `${pools.length} search results. Filters other than search are ignored while searching.` : "") : "No pools match these filters.";
      $("page").textContent = state.q ? "" : `Page ${state.page}`;
      $<HTMLButtonElement>("next").disabled = !!state.q || pools.length < 20;
      $<HTMLButtonElement>("prev").disabled = !!state.q || state.page <= 1;
    } catch (e) { if (mine === seq) status.textContent = `Could not load pools: ${message(e)}`; }
  }
  form.addEventListener("input", () => {
    const f = new FormData(form), text = (name: string) => String(f.get(name) ?? "");
    Object.assign(state, { q: text("q").trim(), dexes: text("dexes"), minTvl: text("minTvl"), minVol: text("minVol"), sort: text("sort"), listed: f.has("listed"), page: 1 });
    clearTimeout(timer); timer = setTimeout(load, 300);
  });
  form.addEventListener("submit", (e) => e.preventDefault());
  $("prev").onclick = () => { state.page--; load(); };
  $("next").onclick = () => { state.page++; load(); };
  load();
}

async function renderStocks() {
  const s = usSession();
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">Tokenized stocks</span>
      <h1>Tokenized stock pools <span>on Solana.</span></h1>
      <p>Pools of tokenized stocks, ETFs and commodities that accept public liquidity, each compared with a reference price. These pools trade around the clock while the stock market closes, so LPs carry the risk of a price gap when it reopens.</p>
    </section>
    <section class="summary" id="stock-summary"></section>
    <p class="muted" id="stocks-status" role="status">Loading tokenized assets… the first load reads about 60 assets and takes a few seconds.</p>
    <div class="view" id="stock-list"></div>
    <section class="panel">
      <h2>How to read this</h2>
      <p class="muted">Premium is the token's price in the Solana pool against the reference. The reference is the index price of the deepest perpetual CoinGecko lists for the asset, and CoinGecko's aggregate tokenized price when there is no perpetual. Neither is the exchange's official close. Where a token trades at more than twice or under half the reference, it does not stand for one share at that price (a split the token did not follow, or a different unit), and no premium is shown. Outside US market hours the reference itself can drift, so a weekend premium shows how far the pool has moved since the close. Funding is the perpetual's current rate, which is the cost or income of hedging the stock with a short. ${APR_NOTE}</p>
    </section>`;
  const status = $("stocks-status");
  try {
    const { assets, risk } = await api<{ assets: StockAsset[]; risk: Record<string, PoolRisk> }>("/api/stocks");
    const pools = assets.flatMap((a) => a.pools), open = pools.filter((p) => p.chain.kind !== "closed");
    const stat = (label: string, value: string | number, sub = "", cls = "") => `<div class="stat ${cls}"><span class="eyebrow">${label}</span><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
    $("stock-summary").innerHTML =
      stat("US market", s.open ? "Open" : "Closed", s.label, s.open ? "" : "accent") +
      stat("Assets with Solana pools", assets.length, "stocks, ETFs, commodities") +
      stat("Pools open to LPs", open.length, `of ${pools.length} shown`) +
      stat("TVL in those pools", usd(open.reduce((t, p) => t + (p.tvlUsd || 0), 0))) +
      stat("24h volume", usd(open.reduce((t, p) => t + (p.volumeUsd.h24 || 0), 0)));
    const lpable = (a: StockAsset) => a.pools.filter((p) => p.chain.kind !== "closed");
    $("stock-list").innerHTML = assets.map((a, i) => `
      <details class="panel"${i < 3 ? " open" : ""}>
        <summary class="asset-head">
          <h2>${esc(a.symbol)} <span>${esc(a.name)} · ${esc(a.type)} · ${lpable(a).length} pool${lpable(a).length === 1 ? "" : "s"} open to LPs, ${usd(lpable(a).reduce((t, p) => t + (p.tvlUsd || 0), 0))} TVL</span></h2>
          <div class="asset-facts">
            <span>Reference <strong>${usd(a.reference)}</strong> (${esc(a.referenceSource)})</span>
            ${a.perp ? `<span>Funding <strong class="${tone(a.perp.fundingPct)}">${ok(a.perp.fundingPct) ? a.perp.fundingPct.toFixed(4) + "%" : "n/a"}</strong></span><span>Perp open interest <strong>${usd(a.perp.openInterestUsd)}</strong></span>` : "<span>No perpetual listed: no hedge reference</span>"}
            <span>Tokenized 24h volume <strong>${usd(a.volumeUsd)}</strong></span>
          </div>
        </summary>
        <div class="table-wrap"><table class="rows">${POOL_HEAD("Premium")}<tbody>${a.pools.map((p) => poolRow(p, risk[p.address], "Being rated in the background; open the pool to rate it now", `<td class="num ${tone(p.premium)}">${signedPct(p.premium)}</td>`)).join("")}</tbody></table></div>
      </details>`).join("");
    openRows($("stock-list"));
    status.textContent = s.open ? "" : "The US market is closed: premiums below include whatever has happened since the last close.";
  } catch (e) { status.textContent = `Could not load tokenized assets: ${message(e)}`; }
}

const HOME_TITLE = document.title;
const TITLES: Record<string, string> = { market: "Market today", pools: "All pools", stocks: "Tokenized stocks", protocols: "Protocols", analyst: "Analyst", talk: "Talk", incentives: "Incentives", incentive: "Incentive", wallet: "My positions", method: "How the numbers are checked", pool: "Pool" };

// Back and forward return to where the visitor had scrolled; a new page starts at the top. A history entry this page
// has shown before carries a key in history.state, which is how a return is told from a first visit.
history.scrollRestoration = "manual";
const scrolled = new Map<number, number>();
let entry = 0, here = "";
/** Scrolls to `y` once the page is tall enough to hold it: content arrives after the route changes. */
function settle(y: number) {
  const mine = entry, until = Date.now() + 10000;
  const timer = setInterval(() => {
    if (entry !== mine || Date.now() > until) return clearInterval(timer);
    if (document.documentElement.scrollHeight - window.innerHeight >= y) { clearInterval(timer); window.scrollTo(0, y); }
  }, 100);
  for (const type of ["wheel", "touchstart", "keydown"]) window.addEventListener(type, () => clearInterval(timer), { once: true, passive: true }); // the visitor has taken over
}

function route() {
  const [, view, arg] = location.hash.split("?")[0].split("/"); // a pool link may carry backtest settings after "?"
  document.querySelectorAll(".tabs a").forEach((a) => a.toggleAttribute("aria-current", false));
  const tab = document.querySelector(`.tabs a[data-view="${view}"]`);
  if (tab) { tab.setAttribute("aria-current", "page"); tab.scrollIntoView({ block: "nearest", inline: "nearest" }); } // the tabs scroll sideways on a phone
  document.title = TITLES[view] ? `${TITLES[view]} · tooLPin` : HOME_TITLE;
  nav.from = here; here = location.hash;
  scrolled.set(entry, window.scrollY); // the page being left is still on screen at this point
  const known: number | undefined = history.state?.k;
  entry = known ?? Date.now() + Math.random();
  if (known === undefined) history.replaceState({ k: entry }, "");
  const y = known === undefined ? 0 : scrolled.get(entry) ?? 0;
  window.scrollTo(0, 0);
  if (y) settle(y);
  if (view === "pool" && arg) renderPool(arg);
  else if (view === "wallet") renderWallet(arg);
  else if (view === "stocks") renderStocks();
  else if (view === "pools") renderPools();
  else if (view === "analyst") renderAnalyst();
  else if (view === "talk") renderTalk();
  else if (view === "incentives") renderIncentives();
  else if (view === "incentive" && arg) renderIncentive(arg);
  else if (view === "protocols") renderProtocols();
  else if (view === "market") renderHome();
  else if (view === "method") renderMethod();
  else renderStart();
}
window.addEventListener("hashchange", route);
route();
paintButton();
