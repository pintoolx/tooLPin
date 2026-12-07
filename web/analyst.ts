// Analyst: state a goal, watch the analyst work through this site's tools, read a brief printed from their results.
import type { AgentEvent, BriefItem, Step } from "../lib/agent.js";
import type { Status } from "../lib/types.js";
import { $, api, app, esc, message } from "./util.js";

// A run outlives a visit to a pool page: its events are kept here and replayed when the visitor comes back.
const run = { events: [] as AgentEvent[], busy: false, error: "", stop: null as AbortController | null, kept: 0 };
const goal = { deposit: "10000", days: "30", assets: "major", appetite: "medium", note: "", wallet: "" };
// The last finished brief is kept in this browser with its goal, so a reload or a closed tab does not lose a run.
const KEPT = "toolpin.brief";
try {
  const k = JSON.parse(localStorage.getItem(KEPT) ?? "null");
  if (k) { run.events = k.events; run.kept = k.at; Object.assign(goal, k.goal); }
} catch { /* storage unavailable or an unreadable entry: start empty */ }
const TOOL: Record<string, string> = { list_pools: "Screen", pool_facts: "Facts", backtest: "Backtest", suggest_strategies: "Strategy scan", forecast: "Forecast", same_pair_elsewhere: "Other venues", wallet_positions: "Wallet" };

const opt = (list: [string, string][], cur: string) => list.map(([v, l]) => `<option value="${v}"${v === cur ? " selected" : ""}>${l}</option>`).join("");
const mounted = () => !!document.getElementById("an-trace");

/** Adds one event to the page; safe to call when the visitor is on another page. */
function show(e: AgentEvent) {
  if (!mounted()) return;
  const trace = $("an-trace");
  if (e.type === "step") {
    $("an-trace-panel").hidden = false;
    trace.insertAdjacentHTML("beforeend", `<li data-id="${esc(e.id)}" class="pending"><span class="chip">${esc(TOOL[e.tool] ?? e.tool)}</span><span class="what">${esc(e.label)}…</span></li>`);
  } else if (e.type === "result") {
    const li = trace.querySelector<HTMLElement>(`li[data-id="${CSS.escape(e.id)}"]`);
    if (!li) return;
    li.className = e.ok ? "done" : "failed";
    li.querySelector(".what")!.innerHTML = `${esc(e.label)}<span class="found">${esc(e.ok ? e.summary : `Could not run: ${e.summary}`)}</span>`;
    if (e.link) li.insertAdjacentHTML("beforeend", `<a href="${esc(e.link)}">Open</a>`);
  } else if (e.type === "note") {
    $("an-trace-panel").hidden = false;
    trace.insertAdjacentHTML("beforeend", `<li class="note">${esc(e.text)}</li>`);
  } else if (e.type === "brief") {
    const { brief, steps } = e;
    // The brief takes the top of the page; the steps that led to it fold away below.
    $<HTMLDetailsElement>("an-trace-panel").open = false;
    $("an-trace-title").textContent = `What it did: ${e.calls} tool call${e.calls === 1 ? "" : "s"} in ${e.seconds} seconds`;
    const evidence = (id: string, s: Step) => `<div class="evidence"><h3><span class="chip">${esc(id)}</span> ${esc(s.label)}</h3><dl class="kv">${s.figures.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>${s.link ? `<a href="${esc(s.link)}">${s.link.startsWith("#/wallet") ? "Open the wallet's positions" : "Open this on the pool page"}</a>` : ""}</div>`;
    const removed = `<p class="muted">This passage was removed: it contained a figure that none of its cited results supports.</p>`;
    const card = (x: BriefItem, tag: string) => `<article class="panel pick"><span class="eyebrow">${tag}</span><h2><a href="#/pool/${esc(x.address)}">${esc(x.pool)}</a> <span class="chip">${esc(x.venue)}</span></h2>
      ${x.why ? `<p>${esc(x.why)}</p>` : removed}${x.watch ? `<p class="muted"><strong>What would change this:</strong> ${esc(x.watch)}</p>` : ""}
      <div class="evidence-list">${x.evidence.map((id) => (steps[id] ? evidence(id, steps[id]) : "")).join("") || `<p class="muted">No result was cited for this, so no figures are shown.</p>`}</div></article>`;
    $("an-brief").innerHTML = `<section class="panel"><span class="eyebrow">Brief</span><h2>${brief.headline ? esc(brief.headline) : "The analyst's findings"}</h2>
        <p class="muted">${e.calls} tool calls in ${e.seconds} seconds, planned by ${esc(e.model)}. Every figure below is printed from tooLPin's own results; the model wrote the reasoning and chose what to run. Opening a result reruns it on the pool page with the same settings, so its figures can shift slightly as new candles arrive.${brief.removed ? ` ${brief.removed} passage${brief.removed === 1 ? " was" : "s were"} removed for containing a figure no cited result supports.` : ""}</p>
        ${brief.picks.length ? "" : `<div class="notice info">The analyst found no pool that fits this goal. That is a result too: see what it looked at below.</div>`}</section>
      ${brief.picks.map((x, i) => card(x, `Fits the goal · ${i + 1}`)).join("")}
      ${brief.passed.map((x) => card(x, "Looked at and set aside")).join("")}
      ${brief.caveats.length ? `<section class="panel"><span class="eyebrow">Limits</span><h2>What this analysis cannot tell you</h2><ul class="assume">${brief.caveats.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
        <p class="muted">Past data and simulations, not a prediction. Not financial advice.</p></section>` : ""}`;
  } else {
    $("an-brief").innerHTML = `<div class="notice">${esc(e.message)}</div>`;
  }
}

function sync() {
  if (!mounted()) return;
  $("an-run").hidden = run.busy;
  $("an-stop").hidden = !run.busy;
  $("an-status").textContent = run.busy ? "Working. A run takes one to three minutes; you can open results as they arrive and come back." : run.error || (run.kept ? `This brief was kept in this browser from ${new Date(run.kept).toLocaleString()}. Its figures are from then; run again for today's.` : "");
}

async function start() {
  const q = new URLSearchParams(goal);
  run.events = []; run.error = ""; run.kept = 0; run.busy = true; run.stop = new AbortController();
  if (mounted()) { $("an-trace").innerHTML = ""; $("an-brief").innerHTML = ""; $("an-trace-panel").hidden = true; $<HTMLDetailsElement>("an-trace-panel").open = true; $("an-trace-title").textContent = "What it is doing"; }
  sync();
  try {
    const res = await fetch(`/api/analyst?${q}`, { signal: run.stop.signal });
    if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    // One JSON event per line; a line can arrive split across chunks.
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    for (let buffer = ""; ;) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (buffer + value).split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) { const e = JSON.parse(line) as AgentEvent; run.events.push(e); show(e); }
    }
    if (!run.events.some((e) => e.type === "brief" || e.type === "error")) run.error = "The connection closed before the analyst finished.";
    if (run.events.some((e) => e.type === "brief")) try { localStorage.setItem(KEPT, JSON.stringify({ at: Date.now(), goal, events: run.events })); } catch { /* not kept */ }
  } catch (e) {
    run.error = run.stop.signal.aborted ? "Stopped." : message(e);
  }
  run.busy = false;
  sync();
}

export async function renderAnalyst() {
  // A link can carry a goal, e.g. #/analyst?deposit=1000&days=30&assets=major&appetite=low (the front page's presets).
  for (const [k, v] of new URLSearchParams(location.hash.split("?")[1] ?? "")) if (k in goal) goal[k as keyof typeof goal] = v;
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">Analyst</span>
      <h1>State a goal. <span>Watch it get checked.</span></h1>
      <p>An AI analyst plans its own way through this site's tools: it screens pools, reads their facts, backtests ranges and strategies, checks whether a good result survives days it was not picked on, and simulates what could come next. Every figure in its brief is printed from those results. The model writes the reasoning, never the numbers.</p>
    </section>
    <section class="panel">
      <form class="backtest-form" id="an-form">
        <fieldset><legend class="eyebrow">Goal</legend>
          <label class="field"><span class="eyebrow">Deposit, USD</span><input name="deposit" type="number" min="10" max="100000000" step="any" value="${esc(goal.deposit)}" inputmode="decimal" required></label>
          <label class="field"><span class="eyebrow">For about</span><select name="days">${opt([["7", "7 days"], ["30", "30 days"], ["90", "90 days"]], goal.days)}</select></label>
          <label class="field wide"><span class="eyebrow">Assets you would hold</span><select name="assets">${opt([["major", "SOL, BTC, ETH and dollar tokens"], ["dollar", "Dollar tokens only"], ["stock", "Tokenized stocks and RWA"], ["any", "Anything listed"]], goal.assets)}</select></label>
          <label class="field wide"><span class="eyebrow">Risk appetite</span><select name="appetite">${opt([["low", "Low: stay in range, small drawdowns"], ["medium", "Medium: balance yield and risk"], ["high", "High: accept swings and active management"]], goal.appetite)}</select></label>
          <label class="field note"><span class="eyebrow">Anything else, optional</span><input name="note" type="text" maxlength="300" value="${esc(goal.note)}" placeholder="e.g. I can only check the position once a week"></label>
          <label class="field note"><span class="eyebrow">A wallet whose LP positions to weigh, optional</span><input name="wallet" type="text" value="${esc(goal.wallet)}" placeholder="Solana wallet address" autocomplete="off" spellcheck="false" pattern="[1-9A-HJ-NP-Za-km-z]{32,44}"></label>
        </fieldset>
      </form>
      <div class="actions"><button class="primary" id="an-run" type="button">Run the analyst</button><button class="secondary" id="an-stop" type="button" hidden>Stop</button></div>
      <p class="muted" id="an-status" role="status"></p>
    </section>
    <div id="an-brief"></div>
    <details class="panel" id="an-trace-panel" open hidden><summary><h2 id="an-trace-title">What it is doing</h2></summary><ol class="trace" id="an-trace" aria-live="polite"></ol></details>`;
  const form = $<HTMLFormElement>("an-form");
  form.addEventListener("submit", (e) => e.preventDefault());
  form.addEventListener("change", () => { for (const k of Object.keys(goal) as (keyof typeof goal)[]) goal[k] = (form.elements.namedItem(k) as HTMLInputElement).value; });
  $("an-run").onclick = () => { form.dispatchEvent(new Event("change")); if (form.reportValidity()) start(); };
  $("an-stop").onclick = () => run.stop?.abort();
  run.events.forEach(show);
  sync();
  // The analyst is optional: without an Anthropic key on the server the rest of the site works as before.
  const status = await api<Status>("/api/status").catch(() => null);
  if (status && !status.analyst && mounted()) { $<HTMLButtonElement>("an-run").disabled = true; $("an-status").textContent = "The analyst is not set up on this server. Add ANTHROPIC_API_KEY to .env to turn it on; everything else works without it."; }
}
