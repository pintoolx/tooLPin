// Protocols: where LPs are paid across Solana venues, how each venue pays them, and the same pair side by side.
import { PROTOCOLS } from "../lib/protocols.js";
import { GRADES } from "../lib/rating.js";
import type { PoolRisk, TopPool, VenueSeries } from "../lib/types.js";
import { feeYield, lpable, lpFees, venue } from "./home.js";
import { badge, summary } from "./rating.js";
import { $, api, app, esc, feeCell, message, ok, pct, usd } from "./util.js";

declare const Chart: any;
const COLORS = ["#2050f2", "#f22085", "#12804a", "#c2610a", "#6d3fd6", "#0e0f28", "#4c5870"];
const median = (a: (number | null)[]) => { const s = a.filter(ok).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const sum = (list: TopPool[], f: (p: TopPool) => number) => list.reduce((t, p) => t + f(p), 0);
const family = (p: TopPool) => PROTOCOLS[venue(p)]?.family ?? venue(p);
const open = new Set<string>(); // families whose products are shown

export async function renderProtocols() {
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">Protocols</span>
      <h1>Same pair, <span>different deal.</span></h1>
      <p>Each Solana venue pays its LPs differently: a different cut of the swap fee, fees that compound or wait to be claimed, rewards for different positions. This page puts them on one scale, worked out the same way for every venue from CoinGecko's data and each pool's Solana account.</p>
    </section>
    <p class="muted" id="pr-status" role="status">Loading the 100 busiest pools…</p>
    <section class="panel"><span class="eyebrow">Today</span><h2>Where LPs are being paid</h2>
      <div class="table-wrap"><table class="rows" id="pr-table" aria-label="LP fees by protocol"></table></div>
      <p class="muted">From the 100 busiest listed pools, last 24 hours. <strong>LP fees</strong>: volume x fee tier x the share of the fee that goes to LPs, the last two read from each pool's account. <strong>LPs' cut</strong>: that share as found on chain, lowest to highest. <strong>Fee yield</strong>: LP fees as a yearly rate on TVL, median pool. <strong>Fees per $1 lost</strong>: fees earned for each $1 lost to arbitrage over 90 days, median of the pools where it can be measured. <strong>Ratings</strong>: how many pools hold each overall grade.</p>
    </section>
    <section class="panel"><span class="eyebrow">Thirty days</span><h2>Volume by venue</h2>
      <p class="muted" id="pr-chart-note">Loading CoinGecko's exchange volume…</p><div class="chart tall"><canvas id="pr-chart"></canvas></div></section>
    <section class="panel"><span class="eyebrow">The rules</span><h2>How each venue pays its LPs</h2>
      <div class="table-wrap"><table class="rules"><thead><tr><th>Venue</th><th>Liquidity</th><th>LPs' share of the swap fee</th><th>Variable fee</th><th>How fees reach you</th><th>Who earns rewards</th><th>Opening a position</th></tr></thead>
        <tbody>${Object.entries(PROTOCOLS).map(([name, v]) => `<tr><td><strong>${v.docs ? `<a href="${v.docs}" target="_blank" rel="noopener">${esc(name)}</a>` : esc(name)}</strong></td><td>${v.model}</td><td>${v.lpShare}</td><td>${v.variableFee}</td>
          <td>${v.feesArrive === "compound" ? "Added to the pool's reserves: they compound without a transaction" : "Held for the LP to claim: they earn nothing until reinvested"}${v.arriveNote ? `. ${v.arriveNote}` : ""}</td><td>${v.rewards}</td><td>${v.opening}</td></tr>`).join("")}</tbody></table></div>
      <p class="muted">From each protocol's own documentation, read in December 2026; linked names open it. Where a pool's account states its fee and LP share, the pool page uses that reading instead. The APR each venue shows on its own site is not comparable with another's: Raydium annualises fees over in-range TVL, Meteora shows 24-hour fees over TVL without annualising, Byreal adds incentives in. The yields on this site are computed one way for all of them.</p>
    </section>
    <section class="panel"><span class="eyebrow">Side by side</span><h2>The same pair on several venues</h2><div id="pr-pairs"><p class="muted">Loading…</p></div>
      <p class="muted">Pairs among the 100 busiest pools that trade on at least two venues. Open a pool and use "Run this position on every venue" to replay one position across them.</p></section>`;

  api<{ series: VenueSeries[] }>("/api/protocols").then(({ series }) => {
    const el = document.getElementById("pr-chart");
    if (!el) return;
    $("pr-chart-note").textContent = "Daily volume of each venue as CoinGecko's exchange pages report it, converted from BTC at each day's price. It covers every pool on the venue, not only the 100 above.";
    Chart.defaults.font.family = '"Space Grotesk", Inter, system-ui, sans-serif';
    Chart.getChart(el)?.destroy();
    new Chart(el, {
      type: "line",
      data: { datasets: series.sort((a, b) => (b.points.at(-1)?.[1] ?? 0) - (a.points.at(-1)?.[1] ?? 0)).map((s, i) => ({ label: s.name, data: s.points.map(([x, y]) => ({ x, y })), borderColor: COLORS[i % COLORS.length], backgroundColor: COLORS[i % COLORS.length], borderWidth: 2 })) },
      options: {
        animation: false, maintainAspectRatio: false, parsing: false, interaction: { mode: "index", intersect: false }, elements: { point: { radius: 0 } },
        scales: { x: { type: "linear", bounds: "data", min: Math.min(...series.map((s) => s.points[0]?.[0] ?? Infinity)), max: Math.max(...series.map((s) => s.points.at(-1)?.[0] ?? 0)), ticks: { maxTicksLimit: 8, callback: (v: number) => new Date(v * 1000).toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) } }, y: { beginAtZero: true, ticks: { callback: (v: number) => usd(v) } } },
        plugins: { legend: { labels: { boxWidth: 12 } }, tooltip: { callbacks: { title: (items: { parsed: { x: number } }[]) => new Date(items[0].parsed.x * 1000).toISOString().slice(0, 10), label: (c: { dataset: { label: string }; parsed: { y: number } }) => `${c.dataset.label}: ${usd(c.parsed.y)}` } } },
      },
    });
  }).catch((e) => { const el = document.getElementById("pr-chart-note"); if (el) el.textContent = `Could not load venue volume: ${message(e)}`; });

  let pools: TopPool[], risk: Record<string, PoolRisk>;
  try { ({ pools, risk } = await api<{ pools: TopPool[]; risk: Record<string, PoolRisk> }>("/api/top")); }
  catch (e) { $("pr-status").textContent = `Could not load pools: ${message(e)}`; return; }
  if (!document.getElementById("pr-table")) return;
  const list = pools.filter(lpable), total = sum(list, lpFees), done = list.filter((p) => risk[p.address]).length;
  $("pr-status").textContent = done < list.length ? `Ratings and fees per $1 lost are worked out in the background: ${done} of ${list.length} pools so far. Reload in a few minutes.` : "";

  const paid = (p: TopPool) => (p.tags.includes("dollar") ? null : risk[p.address]?.feesPerLoss ?? null);
  const grades = (rows: TopPool[]) => GRADES.map((g) => { const n = rows.filter((p) => risk[p.address]?.rating?.overall === g).length; return n ? `${badge(g)}<span class="count">${n}</span>` : ""; }).join("") || `<span class="muted">none yet</span>`;
  const cells = (rows: TopPool[]) => {
    const cut = rows.map((p) => p.chain.lpShare ?? 1), lo = Math.min(...cut), hi = Math.max(...cut), n = rows.map(paid).filter(ok).length;
    return `<td class="num">${rows.length}</td><td class="num">${usd(sum(rows, (p) => p.tvlUsd))}</td><td class="num">${usd(sum(rows, (p) => p.volumeUsd.h24 ?? 0))}</td><td class="num">${usd(sum(rows, lpFees))}</td>
      <td class="num">${pct(total > 0 ? sum(rows, lpFees) / total : null, 0)}</td><td class="num">${lo === hi ? pct(lo, 0) : `${pct(lo, 0)} to ${pct(hi, 0)}`}</td><td class="num">${pct(median(rows.map((p) => feeYield(p))), 0)}</td>
      <td class="num">${n ? `$${median(rows.map(paid))!.toFixed(2)} <span class="muted">(${n})</span>` : "n/a"}</td><td class="grades">${grades(rows)}</td>`;
  };
  const families = new Map<string, Map<string, TopPool[]>>();
  for (const p of list) { const f = families.get(family(p)) ?? new Map<string, TopPool[]>(); families.set(family(p), f.set(venue(p), [...(f.get(venue(p)) ?? []), p])); }
  const table = $("pr-table");
  const draw = () => {
    table.innerHTML = `<thead><tr><th>Protocol</th><th class="num">Pools</th><th class="num">TVL</th><th class="num">Volume, 24h</th><th class="num">LP fees, 24h</th><th class="num">Share</th><th class="num">LPs' cut</th><th class="num">Fee yield</th><th class="num">Fees per $1 lost</th><th>Ratings</th></tr></thead>
      <tbody>${[...families].sort((a, b) => sum([...b[1].values()].flat(), lpFees) - sum([...a[1].values()].flat(), lpFees)).map(([name, products]) => {
        const all = [...products.values()].flat(), many = products.size > 1, shown = open.has(name);
        return `<tr class="parent"><td>${many ? `<button type="button" class="expand" data-family="${esc(name)}" aria-expanded="${shown}">${shown ? "−" : "+"}<span class="sr">${shown ? "Hide" : "Show"} ${esc(name)}'s products</span></button>` : `<span class="expand"></span>`}<strong>${esc(name)}</strong>${many ? "" : ` <span class="muted">${esc(PROTOCOLS[[...products.keys()][0]]?.model ?? "")}</span>`}</td>${cells(all)}</tr>` +
          (many && shown ? [...products].sort((a, b) => sum(b[1], lpFees) - sum(a[1], lpFees)).map(([v, rows]) => `<tr class="child"><td><span class="expand"></span>${esc(v)} <span class="muted">${esc(PROTOCOLS[v]?.model ?? "")}</span></td>${cells(rows)}</tr>`).join("") : "");
      }).join("")}</tbody>`;
  };
  table.onclick = (e) => { const b = (e.target as Element).closest<HTMLElement>("[data-family]"); if (b) { const f = b.dataset.family ?? ""; if (!open.delete(f)) open.add(f); draw(); } };
  draw();

  // The same two tokens on at least two venues, busiest pairs first.
  const pairs = new Map<string, TopPool[]>();
  for (const p of list) { const k = [p.base.mint, p.quote.mint].sort().join("|"); pairs.set(k, [...(pairs.get(k) ?? []), p]); }
  const shared = [...pairs.values()].filter((rows) => new Set(rows.map(venue)).size > 1).sort((a, b) => sum(b, (p) => p.volumeUsd.h24 ?? 0) - sum(a, (p) => p.volumeUsd.h24 ?? 0)).slice(0, 6);
  $("pr-pairs").innerHTML = shared.map((rows) => `<h3 class="pair">${esc(rows[0].base.symbol)} / ${esc(rows[0].quote.symbol)}</h3>
    <div class="table-wrap"><table class="rows"><thead><tr><th>Venue</th><th class="num">Fee tier</th><th class="num">LPs' cut</th><th>Fees</th><th class="num">TVL</th><th class="num">Volume, 24h</th><th class="num">LP fees, 24h</th><th class="num">Fee yield</th><th class="num">Fees per $1 lost</th><th class="num">Rating</th></tr></thead>
      <tbody>${rows.sort((a, b) => lpFees(b) - lpFees(a)).map((p) => { const r = risk[p.address]; return `<tr><td><a href="#/pool/${esc(p.address)}">${esc(venue(p))}</a></td><td class="num">${feeCell(p.chain)}</td><td class="num">${pct(p.chain.lpShare ?? 1, 0)}</td><td>${PROTOCOLS[venue(p)] ? (PROTOCOLS[venue(p)].feesArrive === "compound" ? "compound" : "claimed") : "n/a"}</td>
        <td class="num">${usd(p.tvlUsd)}</td><td class="num">${usd(p.volumeUsd.h24)}</td><td class="num">${usd(lpFees(p))}</td><td class="num">${pct(feeYield(p), 0)}</td>
        <td class="num">${!r ? "…" : ok(r.feesPerLoss) ? `$${r.feesPerLoss.toFixed(2)}${r.samples < 3 ? `<span title="Today's liquidity held throughout">*</span>` : ""}` : `<span title="${esc(r.why ?? "")}">n/a</span>`}</td><td class="num">${!r ? "…" : r.rating ? badge(r.rating.overall, summary(r.rating)) : "n/a"}</td></tr>`; }).join("")}</tbody></table></div>`).join("")
    || `<p class="muted">No pair among these pools trades on two venues right now.</p>`;
}
