// Overview: what deserves an LP's attention today, from the busiest listed pools.
import type { Before, Pool, PoolRisk, StockAsset, Tag, TopPool } from "../lib/types.js";
import { rank, ratingCell as cell } from "./rating.js";
import { $, api, app, esc, feeCell, flags, message, ok, pct, signedPct, tone, usd, usSession } from "./util.js";

type Span = "h1" | "h6" | "h24";
type Category = Tag | "all" | "watch";
type SortKey = "rating" | "fee" | "tvl" | "volume" | "fees" | "yield" | "risk" | "change";
const HOURS: Record<Span, number> = { h1: 1, h6: 6, h24: 24 };

export const lpable = (p: Pool) => p.chain.kind !== "closed" && ok(p.chain.feeRate);
/** Fees paid to LPs in a window, USD: volume x fee tier x LP share. */
export const lpFees = (p: Pool, w: Span = "h24") => (p.volumeUsd[w] ?? 0) * (p.chain.feeRate ?? 0) * (p.chain.lpShare ?? 1);
/** The same as a yearly rate on TVL: the pool-wide average, not what one position earns. */
export const feeYield = (p: Pool, w: Span = "h24") => (lpable(p) && p.tvlUsd > 0 && !p.flags.some((f) => f.id === "tvl") ? (lpFees(p, w) / p.tvlUsd) * ((365 * 24) / HOURS[w]) : null);
export const venue = (p: Pool) => p.chain.venue ?? p.dex.name;

// The view's choices outlive a visit to a pool page.
const VIEW_KEY = "toolpin.market", WATCH_KEY = "toolpin.watch";
const view = { category: "all" as Category, span: "h24" as Span, sort: "fees" as SortKey, down: true, lpOnly: true, all: false };
try { Object.assign(view, JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? "{}")); } catch { /* storage unavailable: the choices last until a reload */ }
export function watched(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(WATCH_KEY) ?? "[]")); } catch { return new Set(); }
}
export function toggleWatch(address: string) {
  const set = watched();
  if (!set.delete(address)) set.add(address);
  try { localStorage.setItem(WATCH_KEY, JSON.stringify([...set])); } catch { /* storage is unavailable, so the watchlist cannot be kept */ }
}

const stat = (label: string, value: string, sub = "", cls = "") => `<div class="stat ${cls}"><span class="eyebrow">${label}</span><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
const board = (id: string, title: string, rows: string, note: string) => `<article class="panel board" id="${id}"><h2>${title}</h2><ol>${rows}</ol><p class="muted">${note}</p></article>`;
const boardRows = <T extends Pool>(list: T[], value: (p: T) => string) => list.slice(0, 5).map((p, i) =>
  `<li><a href="#/pool/${esc(p.address)}"><span class="rank">${i + 1}</span><span class="who"><strong>${esc(p.name)}</strong><span class="muted">${esc(venue(p))}</span></span><span class="figure">${value(p)}</span></a></li>`).join("") || `<li class="muted">Nothing qualifies right now.</li>`;

const CATEGORIES: [Category, string][] = [["all", "All"], ["major", "SOL, BTC, ETH"], ["dollar", "Dollar pairs"], ["stock", "Stocks and RWA"], ["new", "New this week"], ["watch", "Watchlist"]];
const COLUMNS: [SortKey, string][] = [["rating", "Rating"], ["fee", "Fee tier"], ["tvl", "TVL"], ["volume", "Volume"], ["fees", "LP fees"], ["yield", "Fee yield"], ["risk", "Fees per $1 lost, 90d"], ["change", "24h price"]];

export async function renderHome() {
  const session = usSession();
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">Market today</span>
      <h1>Solana liquidity today, <span>from the LP's side.</span></h1>
      <p>Where fees are being paid, which pools stand out, and what to check before providing liquidity. Open any pool for its data, a strategy backtest and a forecast. tooLPin holds no one's keys and no LP's tokens: each transaction it prepares, to open a position or move one, is signed in your own wallet.</p>
    </section>
    <section class="summary" id="home-stats"></section>
    <p class="muted" id="home-status" role="status">Loading pools…</p>
    <section class="boards" id="home-boards"></section>
    <section class="panel">
      <div class="panel-head"><h2 id="home-title">Listed pools holding at least $100K</h2>
        <div class="segmented range" role="group" aria-label="Window" id="home-span">${(Object.keys(HOURS) as Span[]).map((w) => `<button type="button" data-span="${w}" aria-pressed="${w === view.span}">${HOURS[w]}h</button>`).join("")}</div></div>
      <div class="chips" role="group" aria-label="Category" id="home-category">${CATEGORIES.map(([k, l]) => `<button type="button" data-category="${k}" aria-pressed="${k === view.category}">${l}</button>`).join("")}</div>
      <label class="field check"><input type="checkbox" id="home-lp"${view.lpOnly ? " checked" : ""}> Only pools open to LPs</label>
      <div class="table-wrap"><table class="rows" id="home-table" aria-labelledby="home-title"></table></div>
      <div class="actions" id="home-more"></div>
      <p class="muted">Rating: S is best, F worst. Every pool in this table is rated in the background and again each day; any other pool is rated when its page is opened. Four grades (did fees pay for the risk, do they arrive steadily, how hard the price works against a position, who is trading) are each read off a fixed scale and worth points (S 5 down to F 0); the overall one comes from their total (17 of 20 is S, 14 A, 11 B, 8 C, 5 D), never more than two letters above the weakest, and S only when every grade is A or better; hover a grade for the four, open the pool for the figures behind them. An opinion from the last 90 days, not advice.</p>
      <p class="muted">Listed tokens only, at least $100K TVL, ranked from CoinGecko's 24-hour volume. LP fees are volume x fee tier x the share of the fee that goes to LPs, with the fee tier read from each pool's Solana account. Fee yield is those fees as a yearly rate on TVL: a pool-wide average over the chosen window, not a forecast and not what one range earns. Fees per $1 lost compares 90 days of those fees with what arbitrage took from liquidity at the price; the pool page shows how it is worked out. Click a column to sort. <a href="#/pools">Search every Solana pool</a></p>
    </section>`;
  const status = $("home-status"), table = $("home-table");
  let pools: TopPool[], risk: Record<string, PoolRisk>, before: Before | null;
  try { ({ pools, risk, before } = await api<{ pools: TopPool[]; risk: Record<string, PoolRisk>; before: Before | null }>("/api/top")); }
  catch (e) { status.textContent = `Could not load pools: ${message(e)}`; return; }
  if (!document.getElementById("home-table")) return; // the user has moved on
  status.textContent = "";
  $("home-title").textContent = `${pools.length} listed pools holding at least $100K`;

  const open = pools.filter(lpable), sum = (list: Pool[], f: (p: Pool) => number) => list.reduce((t, p) => t + f(p), 0);
  const total = sum(open, lpFees), volume = sum(pools, (p) => p.volumeUsd.h24 ?? 0);
  const byVenue = new Map<string, number>();
  for (const p of open) byVenue.set(venue(p), (byVenue.get(venue(p)) ?? 0) + lpFees(p));
  const [topVenue, topFees] = [...byVenue].sort((a, b) => b[1] - a[1])[0] ?? ["n/a", 0];
  const yields = open.map((p) => feeYield(p)).filter(ok).sort((a, b) => a - b);
  $("home-stats").innerHTML =
    stat("LP fees paid, 24h", usd(total), `across ${open.length} of these ${pools.length} pools`, "accent") +
    stat("Where LPs earn most", esc(topVenue), `${pct(total > 0 ? topFees / total : null, 0)} of those fees`) +
    stat("Typical fee yield", pct(yields[Math.floor(yields.length / 2)], 0), "median pool, 24h, yearly rate") +
    stat("Volume closed to LPs", pct(volume > 0 ? sum(pools.filter((p) => p.chain.kind === "closed"), (p) => p.volumeUsd.h24 ?? 0) / volume : null, 0), "in venues that take no public liquidity") +
    stat("US stock market", session.open ? "Open" : "Closed", `${session.label}; stock pools trade on`);

  const desc = (f: (p: Pool) => number | null) => (a: Pool, b: Pool) => (f(b) ?? -Infinity) - (f(a) ?? -Infinity);
  /** Fees earned per dollar lost to arbitrage; the server works these out in the background, so some may be missing. */
  const paid = (p: Pool) => risk[p.address]?.feesPerLoss ?? null;
  const paidCell = (p: Pool) => { const r = risk[p.address]; return !lpable(p) ? "n/a" : !r ? `<span class="muted" title="Still being worked out">…</span>` : ok(r.feesPerLoss) ? `<span class="${r.feesPerLoss >= 1 ? "ok" : "bad"}">$${r.feesPerLoss.toFixed(2)}</span>` : `<span title="${esc(r.why ?? "")}">n/a</span>`; };
  const ratingCell = (p: Pool) => cell(risk[p.address], lpable(p), "Still being worked out");
  const done = open.filter((p) => risk[p.address]).length;
  $("home-boards").innerHTML =
    board("board-fees", "Most fees paid to LPs", boardRows([...open].sort(desc(lpFees)), (p) => usd(lpFees(p))), "Dollars paid to LPs in the last 24 hours.") +
    board("board-risk", "Best paid for the risk", done ? boardRows(open.filter((p) => !p.tags.includes("dollar") && ok(paid(p)) && risk[p.address].days >= 30).sort(desc(paid)), paidCell) : `<li class="muted">Being worked out in the background. Reload in a few minutes.</li>`,
      `Fees earned for each $1 lost to arbitrage by liquidity at the price, over 90 days. Above $1, fees outran the loss. Dollar pairs are left out: their price barely moves.${done < open.length ? ` Worked out for ${done} of ${open.length} pools so far.` : ""}`) +
    board("board-dollar", "Dollar pairs", boardRows(open.filter((p) => p.tags.includes("dollar")).sort(desc(feeYield)), (p) => pct(feeYield(p), 0)), "Both tokens priced within 1% of $1: little price risk, so the fee yield is most of the story.") +
    board("board-stocks", "Tokenized stocks off their reference", `<li class="muted">Loading…</li>`, "") +
    moves(pools, risk, before);
  api<{ assets: StockAsset[] }>("/api/stocks").then(({ assets }) => {
    const el = document.getElementById("board-stocks");
    if (!el) return;
    const list = assets.flatMap((a) => a.pools).filter((p) => lpable(p) && p.tvlUsd >= 1e5 && ok(p.premium)).sort((a, b) => Math.abs(b.premium ?? 0) - Math.abs(a.premium ?? 0));
    el.outerHTML = board("board-stocks", "Tokenized stocks off their reference", boardRows(list, (p) => `<span class="${tone(p.premium)}">${signedPct(p.premium)}</span>`),
      `Pool price against the perpetual's index, pools with at least $100K TVL.${session.open ? "" : " The US market is closed, so this includes the move since the close."} <a href="#/stocks">All tokenized stocks</a>`);
  }).catch((e) => { const el = document.querySelector("#board-stocks ol"); if (el) el.innerHTML = `<li class="muted">Could not load: ${esc(message(e))}</li>`; });

  const value: Record<SortKey, (p: Pool) => number | null> = {
    rating: (p) => rank(risk[p.address]?.rating), fee: (p) => p.chain.feeRate ?? null, tvl: (p) => p.tvlUsd, volume: (p) => p.volumeUsd[view.span] ?? 0,
    fees: (p) => (lpable(p) ? lpFees(p, view.span) : null), yield: (p) => feeYield(p, view.span), risk: paid, change: (p) => p.change.h24,
  };
  const draw = () => {
    try { sessionStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch { /* as above */ }
    const watch = watched();
    const rows = pools.filter((p) => (view.category === "all" || (view.category === "watch" ? watch.has(p.address) : p.tags.includes(view.category))) && (!view.lpOnly || lpable(p)))
      .sort((a, b) => ((value[view.sort](b) ?? -Infinity) - (value[view.sort](a) ?? -Infinity)) * (view.down ? 1 : -1));
    const span = `${HOURS[view.span]}h`;
    table.innerHTML = `<thead><tr><th class="num">#</th><th>Pool</th>${COLUMNS.map(([k, l]) => `<th class="num"${k === view.sort ? ` aria-sort="${view.down ? "descending" : "ascending"}"` : ""}><button type="button" data-sort="${k}">${l}${k === "volume" || k === "fees" || k === "yield" ? `, ${span}` : ""}</button></th>`).join("")}<th></th></tr></thead>
      <tbody>${rows.slice(0, view.all ? undefined : 100).map((p, i) => `<tr data-pool="${esc(p.address)}" tabindex="0">
        <td class="num">${i + 1}</td>
        <td><a href="#/pool/${esc(p.address)}"><strong>${esc(p.name)}</strong></a> <span class="chip">${esc(venue(p))}</span> ${p.chain.kind === "closed" ? `<span class="chip">not open to LPs</span>` : ""} ${flags(p)}</td>
        <td class="num">${ratingCell(p)}</td>
        <td class="num">${feeCell(p.chain)}</td>
        <td class="num">${usd(p.tvlUsd)}</td>
        <td class="num">${usd(p.volumeUsd[view.span])}</td>
        <td class="num">${lpable(p) ? usd(lpFees(p, view.span)) : "n/a"}</td>
        <td class="num">${pct(feeYield(p, view.span), 0)}</td>
        <td class="num">${paidCell(p)}</td>
        <td class="num ${tone(p.change.h24)}">${ok(p.change.h24) ? signedPct(p.change.h24 / 100, 1) : "n/a"}</td>
        <td><button type="button" class="watch" data-watch="${esc(p.address)}" aria-pressed="${watch.has(p.address)}">${watch.has(p.address) ? "Watching" : "Watch"}</button></td>
      </tr>`).join("") || `<tr><td colspan="11" class="muted">${view.category === "watch" ? "Nothing on the watchlist yet. Press Watch on any row; the list is kept in this browser." : "No pool in this category right now."}</td></tr>`}</tbody>`;
    // A pool can be watched from its own page without being in this table.
    const elsewhere = view.category === "watch" ? [...watch].filter((a) => !pools.some((p) => p.address === a)) : [];
    $("home-more").innerHTML = (rows.length > 100 ? `<button type="button" class="secondary">${view.all ? "Show the first 100" : `Show all ${rows.length} pools`}</button>` : "") +
      (elsewhere.length ? `<span class="muted">Also watched, outside this table (under $100K or unlisted): ${elsewhere.map((a) => `<a href="#/pool/${esc(a)}">${esc(a.slice(0, 4))}…${esc(a.slice(-4))}</a>`).join(", ")}</span>` : "");
  };
  $("home-more").onclick = (e) => { if ((e.target as Element).closest("button")) { view.all = !view.all; draw(); } };
  table.onclick = (e) => {
    const target = e.target as Element, sort = target.closest<HTMLElement>("[data-sort]"), watch = target.closest<HTMLElement>("[data-watch]"), row = target.closest<HTMLElement>("tr[data-pool]");
    if (sort) { const key = sort.dataset.sort as SortKey; view.down = view.sort === key ? !view.down : true; view.sort = key; draw(); }
    else if (watch) { toggleWatch(watch.dataset.watch ?? ""); draw(); }
    else if (row && !target.closest("a")) location.hash = `#/pool/${row.dataset.pool}`;
  };
  table.onkeydown = (e) => { const row = e.target as HTMLElement; if (e.key === "Enter" && row.matches("tr[data-pool]")) location.hash = `#/pool/${row.dataset.pool}`; };
  const pick = (id: string, key: "span" | "category") => {
    const buttons = document.querySelectorAll<HTMLButtonElement>(`#${id} button`);
    buttons.forEach((b) => { b.onclick = () => { buttons.forEach((x) => x.setAttribute("aria-pressed", String(x === b))); if (key === "span") view.span = b.dataset.span as Span; else view.category = b.dataset.category as Category; draw(); }; });
  };
  pick("home-span", "span"); pick("home-category", "category");
  $<HTMLInputElement>("home-lp").onchange = (e) => { view.lpOnly = (e.target as HTMLInputElement).checked; draw(); };
  draw();
}

/** Pools whose grade changed since the last daily snapshot, largest first. */
function moves(pools: TopPool[], risk: Record<string, PoolRisk>, before: Before | null) {
  if (!before) return board("board-moves", "Rating moves", `<li class="muted">Grades are kept once a day. Moves show from the second day.</li>`, "");
  const R = "SABCDF";
  const moved = pools.filter((p) => { const now = risk[p.address]?.rating?.overall, was = before.grades[p.address]; return now && was && now !== was; }).sort((a, b) => b.tvlUsd - a.tvlUsd);
  return board("board-moves", `Rating moves since ${esc(before.day)}`, boardRows(moved, (p) => {
    const now = risk[p.address].rating!.overall!, was = before.grades[p.address]!;
    return `<span class="${R.indexOf(now) < R.indexOf(was) ? "ok" : "bad"}">${esc(was)} → ${esc(now)}</span>`;
  }), `${moved.length} of the pools here changed grade, largest first.`);
}
