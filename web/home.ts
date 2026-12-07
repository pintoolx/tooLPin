// Market today, the home page: cards over the listed pools holding at least $100K. Each card's title opens the full,
// sortable list on All pools in the same order.
import type { Before, Pool, PoolRisk, StockAsset, TopPool } from "../lib/types.js";
import type { CampaignView } from "../lib/incentives.js";
import { $, api, app, esc, message, ok, pct, sig, signedPct, tone, usd, usSession } from "./util.js";

export type Span = "h1" | "h6" | "h24";
export const HOURS: Record<Span, number> = { h1: 1, h6: 6, h24: 24 };
const LAST: Record<Span, string> = { h1: "last hour", h6: "last 6 hours", h24: "last 24 hours" };

export const lpable = (p: Pool) => p.chain.kind !== "closed" && ok(p.chain.feeRate);
/** Fees paid to LPs in a window, USD: volume x fee tier x LP share. */
export const lpFees = (p: Pool, w: Span = "h24") => (p.volumeUsd[w] ?? 0) * (p.chain.feeRate ?? 0) * (p.chain.lpShare ?? 1);
/** The same as a yearly rate on TVL: the pool-wide average, not what one position earns. */
export const feeYield = (p: Pool, w: Span = "h24") => (lpable(p) && p.tvlUsd > 0 && !p.flags.some((f) => f.id === "tvl") ? (lpFees(p, w) / p.tvlUsd) * ((365 * 24) / HOURS[w]) : null);
export const venue = (p: Pool) => p.chain.venue ?? p.dex.name;

const SPAN_KEY = "toolpin.window", WATCH_KEY = "toolpin.watch";
export function watched(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(WATCH_KEY) ?? "[]")); } catch { return new Set(); }
}
export function toggleWatch(address: string) {
  const set = watched();
  if (!set.delete(address)) set.add(address);
  try { localStorage.setItem(WATCH_KEY, JSON.stringify([...set])); } catch { /* storage is unavailable, so the watchlist cannot be kept */ }
}

const stat = (label: string, value: string, sub = "", cls = "") => `<div class="stat ${cls}"><span class="eyebrow">${label}</span><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
const board = (id: string, title: string, href: string, rows: string, note: string) => `<article class="panel board" id="${id}"><h2>${href ? `<a href="${href}">${title}</a>` : title}</h2><ol>${rows}</ol><p class="muted">${note}</p></article>`;
const item = (href: string, rank: number, name: string, sub: string, figure: string) => `<li><a href="${href}"><span class="rank">${rank}</span><span class="who"><strong>${esc(name)}</strong><span class="muted">${sub}</span></span><span class="figure">${figure}</span></a></li>`;
const NONE = `<li class="muted">Nothing qualifies right now.</li>`;
const boardRows = <T extends Pool>(list: T[], value: (p: T) => string) => list.slice(0, 5).map((p, i) => item(`#/pool/${esc(p.address)}`, i + 1, p.name, esc(venue(p)), value(p))).join("") || NONE;
const LOADING = `<li class="muted">Loading…</li>`;

export async function renderHome() {
  const session = usSession();
  let span: Span = "h24";
  try { const s = sessionStorage.getItem(SPAN_KEY); if (s && s in HOURS) span = s as Span; } catch { /* storage unavailable: 24 hours */ }
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">Market today</span>
      <h1>Today's Solana pools, <span>ranked for LPs.</span></h1>
      <p id="home-lede">Listed pools holding at least $100K. Data from CoinGecko and each pool's Solana account. <a href="#/method">How the numbers are checked</a></p>
    </section>
    <div class="window"><span class="eyebrow">Fees and yields over the</span><div class="segmented range" role="group" aria-label="Window" id="home-span">${(Object.keys(HOURS) as Span[]).map((w) => `<button type="button" data-span="${w}" aria-pressed="${w === span}">${LAST[w]}</button>`).join("")}</div></div>
    <section class="summary" id="home-stats"></section>
    <p class="muted" id="home-status" role="status">Loading pools…</p>
    <section class="boards" id="home-boards"></section>`;
  let pools: TopPool[], risk: Record<string, PoolRisk>, before: Before | null;
  try { ({ pools, risk, before } = await api<{ pools: TopPool[]; risk: Record<string, PoolRisk>; before: Before | null }>("/api/top")); }
  catch (e) { $("home-status").textContent = `Could not load pools: ${message(e)}`; return; }
  if (!document.getElementById("home-boards")) return; // the visitor has moved on
  $("home-status").remove();
  $("home-lede").firstChild!.textContent = `${pools.length} listed pools holding at least $100K. Data from CoinGecko and each pool's Solana account. `;

  // Two cards wait on slower calls; each fills in when its data arrives.
  let stocks: StockAsset[] | string | null = null, campaigns: CampaignView[] | string | null = null;
  api<{ assets: StockAsset[] }>("/api/stocks").then((r) => { stocks = r.assets; }, (e) => { stocks = message(e); }).finally(() => draw());
  api<CampaignView[]>("/api/incentives").then((r) => { campaigns = r; }, (e) => { campaigns = message(e); }).finally(() => draw());

  const open = pools.filter(lpable), sum = (list: Pool[], f: (p: Pool) => number) => list.reduce((t, p) => t + f(p), 0);
  const desc = (f: (p: Pool) => number | null) => (a: Pool, b: Pool) => (f(b) ?? -Infinity) - (f(a) ?? -Infinity);
  /** Fees earned per dollar lost to arbitrage; the server works these out in the background, so some may be missing. */
  const paid = (p: Pool) => risk[p.address]?.feesPerLoss ?? null;
  const paidCell = (p: Pool) => { const r = risk[p.address]; return !r ? `<span class="muted" title="Still being worked out">…</span>` : ok(r.feesPerLoss) ? `<span class="${r.feesPerLoss >= 1 ? "ok" : "bad"}">$${r.feesPerLoss.toFixed(2)}</span>` : `<span title="${esc(r.why ?? "")}">n/a</span>`; };
  const done = open.filter((p) => risk[p.address]).length;

  function draw() {
    if (!document.getElementById("home-boards")) return;
    const fees = (p: Pool) => lpFees(p, span), yieldOf = (p: Pool) => feeYield(p, span), last = LAST[span];
    const total = sum(open, fees), volume = sum(pools, (p) => p.volumeUsd[span] ?? 0);
    const byVenue = new Map<string, number>();
    for (const p of open) byVenue.set(venue(p), (byVenue.get(venue(p)) ?? 0) + fees(p));
    const venues = [...byVenue].sort((a, b) => b[1] - a[1]);
    const yields = open.map(yieldOf).filter(ok).sort((a, b) => a - b);
    $("home-stats").innerHTML =
      stat(`LP fees paid, ${HOURS[span]}h`, usd(total), `across ${open.length} of these ${pools.length} pools`, "accent") +
      stat("Where LPs earn most", esc(venues[0]?.[0] ?? "n/a"), `${pct(total > 0 ? (venues[0]?.[1] ?? 0) / total : null, 0)} of those fees`) +
      stat("Typical fee yield", pct(yields[Math.floor(yields.length / 2)], 0), `median pool, ${HOURS[span]}h, yearly rate`) +
      stat("Volume closed to LPs", pct(volume > 0 ? sum(pools.filter((p) => p.chain.kind === "closed"), (p) => p.volumeUsd[span] ?? 0) / volume : null, 0), "in venues that take no public liquidity") +
      stat("US stock market", session.open ? "Open" : "Closed", `${session.label}. Stock pools keep trading.`);

    const stockList = Array.isArray(stocks) ? stocks.flatMap((a) => a.pools).filter((p) => lpable(p) && p.tvlUsd >= 1e5 && ok(p.premium)).sort((a, b) => Math.abs(b.premium ?? 0) - Math.abs(a.premium ?? 0)) : [];
    const now = Date.now() / 1000;
    const live = Array.isArray(campaigns) ? campaigns.filter((c) => !c.stopped && (c.end == null || now < c.end) && (c.start == null || now >= c.start)) : [];
    const yearly = (c: CampaignView) => (c.priceUsd && c.tvlUsd ? ((Number(c.perWeek) / 10 ** c.decimals) * c.priceUsd * (365 / 7)) / c.tvlUsd : null);
    $("home-boards").innerHTML =
      board("board-fees", "Most fees paid to LPs", `#/pools?sort=fees&span=${span}`, boardRows([...open].sort(desc(fees)), (p) => usd(fees(p))), `Dollars paid to LPs in the ${last}.`) +
      board("board-yield", "Highest fee yield", `#/pools?sort=yield&span=${span}`, boardRows(open.filter((p) => ok(yieldOf(p))).sort(desc(yieldOf)), (p) => pct(yieldOf(p), 0)),
        `LP fees in the ${last} as a yearly rate on TVL. The shorter the window, the more it changes from one hour to the next.`) +
      board("board-risk", "Best paid for the risk", "#/pools?sort=risk", done ? boardRows(open.filter((p) => !p.tags.includes("dollar") && ok(paid(p)) && risk[p.address].days >= 30).sort(desc(paid)), paidCell) : `<li class="muted">Being worked out in the background. Reload in a few minutes.</li>`,
        `Fees earned for each $1 that liquidity at the price lost to arbitrage, over 90 days. Above $1, fees beat the loss. Dollar pairs are left out because their price barely moves.${done < open.length ? ` Calculated for ${done} of ${open.length} pools so far.` : ""}`) +
      board("board-dollar", "Dollar pairs", `#/pools?category=dollar&sort=yield&span=${span}`, boardRows(open.filter((p) => p.tags.includes("dollar")).sort(desc(yieldOf)), (p) => pct(yieldOf(p), 0)),
        `Fee yield over the ${last}. Both tokens trade within 1% of $1, so price risk is small and fee yield matters most.`) +
      board("board-new", "New this week", `#/pools?category=new&sort=fees&span=${span}`, boardRows(open.filter((p) => p.tags.includes("new")).sort(desc(fees)), (p) => usd(fees(p))),
        `Pools under a week old, by LP fees in the ${last}. A new pool has too little history to rate.`) +
      board("board-stocks", "Tokenized stocks off their reference", "#/stocks", stocks === null ? LOADING : typeof stocks === "string" ? `<li class="muted">Could not load: ${esc(stocks)}</li>` : boardRows(stockList, (p) => `<span class="${tone(p.premium)}">${signedPct(p.premium)}</span>`),
        `Pool price against the perpetual's index, pools with at least $100K TVL.${session.open ? "" : " The US market is closed, so this includes the move since the close."}`) +
      board("board-venues", "LP fees by venue", "#/protocols", venues.slice(0, 5).map(([v, f], i) => item("#/protocols", i + 1, v, `${pct(total > 0 ? f / total : null, 0)} of LP fees`, usd(f))).join("") || NONE,
        `Fees paid to LPs in the ${last}, by venue.`) +
      moves(pools, risk, before) +
      board("board-incentives", "Live incentives", "#/incentives", campaigns === null ? LOADING : typeof campaigns === "string" ? `<li class="muted">Could not load: ${esc(campaigns)}</li>`
        : live.slice(0, 5).map((c, i) => item(`#/incentive/${esc(c.farm)}`, i + 1, c.name, `${sig(Number(c.perWeek) / 10 ** c.decimals, 4)} ${esc(c.symbol)} a week`, ok(yearly(c)) ? `${pct(yearly(c), 0)} a year` : "")).join("") || `<li class="muted">No campaign is running.</li>`,
        "A sponsor pays a pool's in-range LPs a reward on top of fees, for a set number of days.");
  }
  const buttons = document.querySelectorAll<HTMLButtonElement>("#home-span button");
  buttons.forEach((b) => { b.onclick = () => {
    span = b.dataset.span as Span;
    try { sessionStorage.setItem(SPAN_KEY, span); } catch { /* as above */ }
    buttons.forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    draw();
  }; });
  draw();
}

/** Pools whose grade changed since the last daily snapshot, largest first. */
function moves(pools: TopPool[], risk: Record<string, PoolRisk>, before: Before | null) {
  if (!before) return board("board-moves", "Rating moves", "", `<li class="muted">Grades are kept once a day. Moves show from the second day.</li>`, "");
  const R = "SABCDF";
  const moved = pools.filter((p) => { const now = risk[p.address]?.rating?.overall, was = before.grades[p.address]; return now && was && now !== was; }).sort((a, b) => b.tvlUsd - a.tvlUsd);
  return board("board-moves", "Rating moves", "#/pools?sort=rating", moved.length ? boardRows(moved, (p) => {
    const now = risk[p.address].rating!.overall!, was = before.grades[p.address]!;
    return `<span class="${R.indexOf(now) < R.indexOf(was) ? "ok" : "bad"}">${esc(was)} → ${esc(now)}</span>`;
  }) : `<li class="muted">No grade has changed since ${esc(before.day)}.</li>`, `Overall grades that changed since ${esc(before.day)}, largest pools first.`);
}
