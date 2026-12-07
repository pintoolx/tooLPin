// All pools: the listed pools holding at least $100K, sortable on every column, and any other Solana pool CoinGecko
// tracks. Listed pools come from the same background set as the ratings, so every column sorts here in the browser.
// A search goes to CoinGecko and its few results sort the same way. Below $100K or unlisted, CoinGecko pages the list
// and sorts it, and it can only sort by TVL, volume and price change.
import type { Pool, PoolRisk, Tag, TopPool } from "../lib/types.js";
import { feeYield, HOURS, lpable, lpFees, toggleWatch, venue, watched, type Span } from "./home.js";
import { rank, ratingCell } from "./rating.js";
import { $, api, app, esc, feeCell, flags, message, ok, pct, signedPct, tone, usd } from "./util.js";

type Category = Tag | "all" | "watch";
type SortKey = "rating" | "fee" | "tvl" | "volume" | "fees" | "yield" | "risk" | "change";
type Mode = "listed" | "search" | "browse";

const CATEGORIES: [Category, string][] = [["all", "All"], ["major", "SOL, BTC, ETH"], ["dollar", "Dollar pairs"], ["stock", "Stocks and RWA"], ["new", "New this week"], ["watch", "Watchlist"]];
const COLUMNS: [SortKey, string][] = [["rating", "Rating"], ["fee", "Fee tier"], ["tvl", "TVL"], ["volume", "Volume"], ["fees", "LP fees"], ["yield", "Fee yield"], ["risk", "Fees per $1 lost, 90d"], ["change", "24h price"]];
/** What CoinGecko can sort its own list by. Every other column is worked out here. */
const BY_COINGECKO: Partial<Record<SortKey, (down: boolean) => string>> = {
  tvl: () => "reserve_in_usd_desc", volume: () => "h24_volume_usd_desc", change: (down) => `h24_price_change_percentage_${down ? "desc" : "asc"}`,
};
const VENUES: [string, string][] = [["", "All venues"], ["orca", "Orca"], ["raydium-clmm", "Raydium CLMM"], ["raydium", "Raydium AMM / CPMM"], ["meteora", "Meteora DLMM and DAMM v1"], ["meteora-damm-v2", "Meteora DAMM v2"], ["pumpswap", "PumpSwap"], ["byreal", "Byreal"], ["pancakeswap-v3-solana", "PancakeSwap v3"]];

// The choices outlive a visit to a pool page.
const KEY = "toolpin.pools";
const DEFAULT = { q: "", dexes: "", minTvl: "100000", minVol: "0", listed: true, lpOnly: true, category: "all" as Category, span: "h24" as Span, sort: "fees" as SortKey, down: true, all: false, page: 1 };
const view = { ...DEFAULT };
try { Object.assign(view, JSON.parse(sessionStorage.getItem(KEY) ?? "{}")); } catch { /* storage unavailable: the choices last until a reload */ }

const modeOf = (): Mode => (view.q ? "search" : view.listed && Number(view.minTvl) >= 1e5 ? "listed" : "browse");

export async function renderPools() {
  // A link can carry a search or an order: #/pools?q=SOL from the header, #/pools?sort=yield&span=h1 from a home card.
  const asked = new URLSearchParams(location.hash.split("?")[1] ?? "");
  if ([...asked.keys()].length) {
    const sort = asked.get("sort"), span = asked.get("span"), category = asked.get("category");
    Object.assign(view, DEFAULT, { q: asked.get("q")?.trim().slice(0, 80) ?? "" });
    if (COLUMNS.some(([k]) => k === sort)) view.sort = sort as SortKey;
    if (span && span in HOURS) view.span = span as Span;
    if (CATEGORIES.some(([k]) => k === category)) view.category = category as Category;
    history.replaceState(history.state, "", "#/pools"); // the choices now live in the form, and the same link works again
  }
  const opt = (list: [string, string][], cur: string) => list.map(([v, l]) => `<option value="${v}"${v === cur ? " selected" : ""}>${l}</option>`).join("");
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">All pools</span>
      <h1>All Solana pools <span>CoinGecko tracks.</span></h1>
    </section>
    <section class="panel">
      <div class="panel-head"><h2 id="pools-title">Pools</h2>
        <div class="segmented range" role="group" aria-label="Window" id="pools-span">${(Object.keys(HOURS) as Span[]).map((w) => `<button type="button" data-span="${w}" aria-pressed="${w === view.span}">${HOURS[w]}h</button>`).join("")}</div></div>
      <form class="filters" id="filters">
        <label class="field"><span class="eyebrow">Search</span><input name="q" type="search" value="${esc(view.q)}" placeholder="Token, pair or pool address" autocomplete="off"></label>
        <label class="field"><span class="eyebrow">Venue</span><select name="dexes">${opt(VENUES, view.dexes)}</select></label>
        <label class="field"><span class="eyebrow">Minimum TVL</span><select name="minTvl">${opt([["0", "Any"], ["10000", "$10K"], ["100000", "$100K"], ["1000000", "$1M"]], view.minTvl)}</select></label>
        <label class="field"><span class="eyebrow">Minimum 24h volume</span><select name="minVol">${opt([["0", "Any"], ["100000", "$100K"], ["1000000", "$1M"], ["10000000", "$10M"]], view.minVol)}</select></label>
      </form>
      <div class="filter-checks">
        <label class="check"><input name="listed" type="checkbox" form="filters"${view.listed ? " checked" : ""}> Tokens listed on CoinGecko only</label>
        <label class="check"><input name="lpOnly" type="checkbox" form="filters"${view.lpOnly ? " checked" : ""}> Only pools open to LPs</label>
      </div>
      <div class="chips" role="group" aria-label="Category" id="pools-category"></div>
      <p class="muted" id="pools-status" role="status">Loading pools…</p>
      <div class="table-wrap sticky"><table class="rows" id="pools-table" aria-labelledby="pools-title"></table></div>
      <div class="pager" id="pools-more"></div>
      <p class="muted">Ratings run from S (best) to F. Listed pools holding at least $100K and tokenized stock pools are rated in the background and again each day; any other pool is rated when its page is opened. Each pool gets four grades: profitability, income stability, price risk and flow quality. Each grade comes from a fixed scale and is worth 5 points for S down to 0 for F. The total out of 20 sets the overall grade (S from 17, A 14, B 11, C 8, D 5). The overall grade can be at most two letters above the weakest one, and S needs every grade at A or better. Hover a grade to see all four, or open the pool for the figures. Ratings cover the last 90 days and are not advice.</p>
      <p class="muted">LP fees are volume x fee tier x LPs' share of the fee. Fee tiers and shares are read from each pool's Solana account because CoinGecko does not provide them; an asterisk marks a tier that is assumed or not cross-checked. Fee yield is those fees as a yearly rate on TVL. It is a pool-wide average for the chosen window, and a single range can earn more or less. Fees per $1 lost compares 90 days of fees with what arbitrage took from liquidity at the price; each pool page shows the calculation. Unlisted tokens are hidden by default because spoofed symbols and dead pools report inflated TVL.</p>
    </section>`;
  const form = $<HTMLFormElement>("filters"), table = $("pools-table"), status = $("pools-status"), more = $("pools-more");
  let data: { mode: Mode; pools: Pool[]; risk: Record<string, PoolRisk> } | null = null, top: { pools: TopPool[]; risk: Record<string, PoolRisk> } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined, seq = 0;

  async function load() {
    const mine = ++seq, mode = modeOf();
    if (mode === "browse" && view.sort !== "change") view.down = true; // CoinGecko sorts TVL and volume one way only
    status.textContent = "Loading pools…";
    try {
      if (mode === "listed") top ??= await api<{ pools: TopPool[]; risk: Record<string, PoolRisk> }>("/api/top");
      const got = mode === "listed" ? top! : await api<{ pools: Pool[]; risk: Record<string, PoolRisk> }>(`/api/pools?${new URLSearchParams(mode === "search" ? { q: view.q } : {
        dexes: view.dexes, minTvl: view.minTvl, minVol: view.minVol, listed: view.listed ? "1" : "0", page: String(view.page), sort: (BY_COINGECKO[view.sort] ?? BY_COINGECKO.volume!)(view.down),
      })}`);
      if (mine !== seq || !document.getElementById("pools-table")) return; // a newer request is on its way, or the visitor has moved on
      data = { mode, ...got };
      draw();
    } catch (e) { if (mine === seq) status.textContent = `Could not load pools: ${message(e)}`; }
  }

  function draw() {
    if (!data) return;
    try { sessionStorage.setItem(KEY, JSON.stringify(view)); } catch { /* as above */ }
    const { mode, pools, risk } = data, watch = watched(), span = `${HOURS[view.span]}h`;
    // Categories come from the listed set; a search or CoinGecko's own list has only the watchlist to go by.
    const category = mode === "listed" || view.category === "watch" ? view.category : "all";
    const tags = (p: Pool) => (p as TopPool).tags ?? [];
    const value: Record<SortKey, (p: Pool) => number | null> = {
      rating: (p) => rank(risk[p.address]?.rating), fee: (p) => p.chain.feeRate ?? null, tvl: (p) => p.tvlUsd, volume: (p) => p.volumeUsd[view.span] ?? 0,
      fees: (p) => (lpable(p) ? lpFees(p, view.span) : null), yield: (p) => feeYield(p, view.span), risk: (p) => risk[p.address]?.feesPerLoss ?? null, change: (p) => p.change.h24,
    };
    let rows = pools.filter((p) => (category === "all" || (category === "watch" ? watch.has(p.address) : tags(p).includes(category))) && (!view.lpOnly || lpable(p)));
    if (mode === "listed") rows = rows.filter((p) => (!view.dexes || p.dex.id === view.dexes) && p.tvlUsd >= Number(view.minTvl) && (p.volumeUsd.h24 ?? 0) >= Number(view.minVol));
    if (mode !== "browse") rows.sort((a, b) => ((value[view.sort](b) ?? -Infinity) - (value[view.sort](a) ?? -Infinity)) * (view.down ? 1 : -1));
    const sortable = (k: SortKey) => mode !== "browse" || k in BY_COINGECKO;
    const sorted = mode === "browse" && !(view.sort in BY_COINGECKO) ? "volume" : view.sort;
    const pending = mode === "listed" ? "Still being worked out" : "Not rated yet: open the pool and it is rated on the spot";
    const paidCell = (p: Pool) => { const r = risk[p.address]; return !lpable(p) ? "n/a" : !r ? `<span class="muted" title="${mode === "listed" ? "Still being worked out" : "Worked out for listed pools over $100K, and on the pool's own page"}">${mode === "listed" ? "…" : "n/a"}</span>` : ok(r.feesPerLoss) ? `<span class="${r.feesPerLoss >= 1 ? "ok" : "bad"}">$${r.feesPerLoss.toFixed(2)}</span>` : `<span title="${esc(r.why ?? "")}">n/a</span>`; };

    $("pools-title").textContent = mode === "listed" ? `${rows.length} listed pools holding at least ${view.minTvl === "1000000" ? "$1M" : "$100K"}` : mode === "search" ? `Search results for "${view.q}"` : `Pools from CoinGecko, page ${view.page}`;
    $("pools-category").innerHTML = CATEGORIES.map(([k, l]) => `<button type="button" data-category="${k}" aria-pressed="${k === category}"${mode === "listed" || k === "all" || k === "watch" ? "" : ` disabled title="Categories cover the listed pools holding at least $100K"`}>${l}</button>`).join("");
    status.innerHTML = mode === "search" ? `${pools.length} results. Venue, TVL and volume filters do not apply to a search. <button type="button" class="apply" data-clear>Clear the search</button>`
      : mode === "browse" ? "CoinGecko pages this list and can sort it only by TVL, volume and 24h price. Ratings, fees and yields sort the listed pools holding at least $100K." : "";
    table.innerHTML = `<thead><tr><th class="num">#</th><th>Pool</th>${COLUMNS.map(([k, l]) => {
      const label = `${l}${k === "volume" || k === "fees" || k === "yield" ? `, ${mode === "browse" && k === "volume" ? "24h" : span}` : ""}`;
      return sortable(k) ? `<th class="num"${k === sorted ? ` aria-sort="${view.down ? "descending" : "ascending"}"` : ""}><button type="button" data-sort="${k}">${label}</button></th>` : `<th class="num" title="CoinGecko cannot sort its list by this column">${label}</th>`;
    }).join("")}<th></th></tr></thead>
      <tbody>${rows.slice(0, mode === "browse" || view.all ? undefined : 100).map((p, i) => `<tr data-pool="${esc(p.address)}" tabindex="0">
        <td class="num">${(mode === "browse" ? (view.page - 1) * 20 : 0) + i + 1}</td>
        <td class="pool"><a href="#/pool/${esc(p.address)}"><strong>${esc(p.name)}</strong></a> ${p.chain.kind === "closed" ? `<span class="chip">not open to LPs</span>` : ""} ${flags(p)}<span class="sub">${esc(venue(p))}</span></td>
        <td class="num">${ratingCell(risk[p.address], lpable(p), pending)}</td>
        <td class="num">${feeCell(p.chain)}</td>
        <td class="num">${usd(p.tvlUsd)}</td>
        <td class="num">${usd(p.volumeUsd[view.span])}</td>
        <td class="num">${lpable(p) ? usd(lpFees(p, view.span)) : "n/a"}</td>
        <td class="num">${pct(feeYield(p, view.span), 0)}</td>
        <td class="num">${paidCell(p)}</td>
        <td class="num ${tone(p.change.h24)}">${ok(p.change.h24) ? signedPct(p.change.h24 / 100, 1) : "n/a"}</td>
        <td><button type="button" class="watch" data-watch="${esc(p.address)}" aria-pressed="${watch.has(p.address)}">${watch.has(p.address) ? "Watching" : "Watch"}</button></td>
      </tr>`).join("") || `<tr><td colspan="11" class="muted">${category === "watch" ? "Nothing on the watchlist here. Press Watch on any row; the list is kept in this browser." : "No pool matches these filters."}</td></tr>`}</tbody>`;
    // A pool can be watched from its own page without being in this list.
    const elsewhere = category === "watch" ? [...watch].filter((a) => !pools.some((p) => p.address === a)) : [];
    more.innerHTML = (mode === "browse" ? `<button type="button" class="secondary" data-page="-1"${view.page <= 1 ? " disabled" : ""}>Previous</button><button type="button" class="secondary" data-page="1"${pools.length < 20 ? " disabled" : ""}>Next</button>`
      : rows.length > 100 ? `<button type="button" class="secondary" data-all>${view.all ? "Show the first 100" : `Show all ${rows.length} pools`}</button>` : "") +
      (elsewhere.length ? `<span class="muted">Also watched, not in this list: ${elsewhere.map((a) => `<a href="#/pool/${esc(a)}">${esc(a.slice(0, 4))}…${esc(a.slice(-4))}</a>`).join(", ")}</span>` : "");
  }

  // The two checkboxes sit outside the form's grid, so the panel hears every change.
  form.closest("section")!.addEventListener("input", () => {
    const f = new FormData(form), text = (name: string) => String(f.get(name) ?? "");
    Object.assign(view, { q: text("q").trim(), dexes: text("dexes"), minTvl: text("minTvl"), minVol: text("minVol"), listed: f.has("listed"), lpOnly: f.has("lpOnly"), page: 1 });
    clearTimeout(timer); timer = setTimeout(load, 300);
  });
  form.addEventListener("submit", (e) => e.preventDefault());
  $("pools-span").onclick = (e) => { const b = (e.target as Element).closest<HTMLElement>("[data-span]"); if (!b) return; view.span = b.dataset.span as Span; $("pools-span").querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); draw(); };
  $("pools-category").onclick = (e) => { const b = (e.target as Element).closest<HTMLButtonElement>("[data-category]"); if (b && !b.disabled) { view.category = b.dataset.category as Category; draw(); } };
  status.onclick = (e) => { if ((e.target as Element).closest("[data-clear]")) { view.q = ""; (form.elements.namedItem("q") as HTMLInputElement).value = ""; load(); } };
  more.onclick = (e) => {
    const b = (e.target as Element).closest<HTMLElement>("button");
    if (b?.dataset.page) { view.page += Number(b.dataset.page); load(); } else if (b?.hasAttribute("data-all")) { view.all = !view.all; draw(); }
  };
  table.onclick = (e) => {
    const target = e.target as Element, sort = target.closest<HTMLElement>("[data-sort]"), watch = target.closest<HTMLElement>("[data-watch]"), row = target.closest<HTMLElement>("tr[data-pool]");
    if (sort) {
      const key = sort.dataset.sort as SortKey;
      view.down = view.sort === key ? !view.down : true; view.sort = key;
      if (data?.mode === "browse" && key !== "change") view.down = true; // CoinGecko sorts these one way only
      if (data?.mode === "browse") { view.page = 1; load(); } else draw();
    } else if (watch) { toggleWatch(watch.dataset.watch ?? ""); draw(); }
    else if (row && !target.closest("a")) location.hash = `#/pool/${row.dataset.pool}`;
  };
  table.onkeydown = (e) => { const row = e.target as HTMLElement; if (e.key === "Enter" && row.matches("tr[data-pool]")) location.hash = `#/pool/${row.dataset.pool}`; };
  load();
}
