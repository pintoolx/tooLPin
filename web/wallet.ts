// "My positions": connect a Solana wallet (or paste an address) and see its LP positions with what each one is doing.
// Read-only: the page asks the wallet for its address and nothing else, no signature and no transaction.
import type { WalletPosition, WalletView } from "../lib/types.js";
import { DIMENSIONS } from "../lib/rating.js";
import { ratingCell } from "./rating.js";
import { $, api, app, esc, message, ok, pct, sig, usd } from "./util.js";

// Wallet Standard discovery, the protocol Phantom, Solflare, Backpack and others announce themselves with.
interface StdWallet { name: string; icon: string; chains: readonly string[]; features: Record<string, any> }
const wallets: StdWallet[] = [];
const registry = Object.freeze({ register: (...ws: StdWallet[]) => { for (const w of ws) if (!wallets.includes(w)) wallets.push(w); return () => {}; } });
window.addEventListener("wallet-standard:register-wallet", (e) => (e as CustomEvent).detail(registry));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: registry }));
const solanaWallets = () => wallets.filter((w) => w.chains.some((c) => c.startsWith("solana:")) && w.features["standard:connect"]);

const KEY = "toolpin.wallet", RANKS = "SABCDF";
export const savedWallet = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
function remember(address: string | null) {
  try { address ? localStorage.setItem(KEY, address) : localStorage.removeItem(KEY); } catch { /* storage unavailable: the address lasts for this visit */ }
  paintButton();
}
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** The header button: "Connect wallet", or the connected address linking to its positions. */
export function paintButton() {
  const a = savedWallet(), b = $("wallet-button") as HTMLAnchorElement;
  b.textContent = a ? short(a) : "Connect wallet";
  b.href = a ? `#/wallet/${a}` : "#/wallet";
}

async function connect(w: StdWallet) {
  const { accounts } = await w.features["standard:connect"].connect();
  const address: string | undefined = accounts?.[0]?.address;
  if (!address) throw new Error(`${w.name} returned no Solana account.`);
  remember(address);
  location.hash = `#/wallet/${address}`;
}

export async function renderWallet(address?: string) {
  if (!address) return renderConnect();
  const mine = address === savedWallet();
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">My positions</span>
      <h1>${esc(short(address))} <span>as an LP.</span></h1>
      <p>Every LP position this wallet holds on Orca, Raydium and Meteora, valued at today's on-chain price, with what each one earns and risks. Read from Solana; nothing is stored about the wallet.</p>
      <div class="actions">${mine ? `<button type="button" class="secondary" id="wallet-off">Disconnect</button>` : `<a href="#/wallet">Use another wallet</a>`}</div>
    </section>
    <section class="summary" id="wallet-stats"></section>
    <p class="muted" id="wallet-status" role="status">Reading the wallet's positions from Solana…</p>
    <section class="positions" id="wallet-list"></section>`;
  if (mine) $("wallet-off").addEventListener("click", () => { remember(null); location.hash = "#/wallet"; });
  try {
    const v = await api<WalletView>(`/api/wallet/${encodeURIComponent(address)}`);
    paint(v);
  } catch (e) { $("wallet-status").textContent = `Could not read this wallet: ${message(e)}`; }
}

function renderConnect() {
  const found = solanaWallets();
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">My positions</span>
      <h1>Is your liquidity <span>earning its keep?</span></h1>
      <p>Connect a wallet to see each LP position it holds: whether it is in range, what it earns a day at today's volume, what it is likely losing to arbitrage, and whether a better-rated pool for the same pair exists.</p>
    </section>
    <section class="panel">
      <h2>Connect</h2>
      <p class="muted">tooLPin only reads the wallet's address. It never asks for a signature or a transaction.</p>
      <div class="actions" id="wallet-picks">${found.map((w, i) => `<button type="button" class="primary" data-i="${i}"><img src="${esc(w.icon)}" alt="" width="20" height="20"> ${esc(w.name)}</button>`).join("") || `<span class="muted">No Solana wallet found in this browser. Paste an address below instead.</span>`}</div>
      <p class="muted" id="wallet-error" role="status"></p>
      <form class="filters" id="wallet-form">
        <label class="field grow"><span class="eyebrow">Or look at any wallet</span><input name="address" placeholder="Solana wallet address" autocomplete="off" spellcheck="false" required pattern="[1-9A-HJ-NP-Za-km-z]{32,44}"></label>
        <button type="submit" class="secondary">Show positions</button>
      </form>
    </section>`;
  $("wallet-picks").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-i]");
    if (b) connect(found[Number(b.dataset.i)]).catch((err) => { $("wallet-error").textContent = `Not connected: ${message(err)}`; });
  });
  $("wallet-form").addEventListener("submit", (e) => {
    e.preventDefault();
    location.hash = `#/wallet/${(new FormData(e.target as HTMLFormElement).get("address") as string).trim()}`;
  });
}

const stat = (label: string, value: string, sub = "", cls = "") => `<div class="stat ${cls}"><span class="eyebrow">${label}</span><div class="value">${value}</div><div class="sub">${sub}</div></div>`;

function paint(v: WalletView) {
  const list = [...v.positions].sort((a, b) => b.valueUsd - a.valueUsd);
  const total = list.reduce((s, p) => s + p.valueUsd, 0), live = list.filter((p) => p.inRange);
  const fees = list.reduce((s, p) => s + (p.feesPerDayUsd ?? 0), 0), lvr = list.reduce((s, p) => s + (p.lvrPerDayUsd ?? 0), 0);
  const weak = list.filter((p) => p.risk?.rating?.overall && "DF".includes(p.risk.rating.overall));
  $("wallet-status").textContent = list.length ? (v.skipped.length ? `Not shown: ${v.skipped.join(" ")}` : "") : `No LP positions found on the venues tooLPin reads.${v.skipped.length ? ` ${v.skipped.join(" ")}` : ""}`;
  if (!list.length) return;
  $("wallet-stats").innerHTML = [
    stat("LP value", usd(total), `${list.length} position${list.length > 1 ? "s" : ""}`, "accent"),
    stat("Earning now", `${live.length} of ${list.length}`, live.length < list.length ? `${usd(list.filter((p) => !p.inRange).reduce((s, p) => s + p.valueUsd, 0))} is out of range and earns nothing` : "every position is in range"),
    stat("Fees a day", usd(fees), "at today's volume, your share"),
    stat("Arbitrage cost a day", usd(lvr), "expected, at 30-day volatility", fees >= lvr ? "" : "warn"),
    stat("In weak pools", String(weak.length), weak.length ? `rated D or F: ${usd(weak.reduce((s, p) => s + p.valueUsd, 0))}` : "none rated D or F"),
  ].join("");
  $("wallet-list").innerHTML = list.map(card).join("");
}

/** What the numbers say about one position, most pressing first. */
export function insights(p: WalletPosition): { tone: "bad" | "warn" | "ok"; text: string }[] {
  const out: { tone: "bad" | "warn" | "ok"; text: string }[] = [];
  const sym = p.pool.quote.symbol;
  if (!p.inRange && p.lower != null && p.upper != null) {
    const above = p.price > p.upper;
    out.push({ tone: "bad", text: `Out of range: the price is ${pct(above ? p.price / p.upper - 1 : 1 - p.price / p.lower, 1)} ${above ? "above" : "below"} your range, so the position earns no fees and is all ${esc(above ? sym : p.pool.base.symbol)}.${ok(p.stay7d) ? ` ${p.stay7d < 0.01 ? "Under 1%" : pct(p.stay7d, 0)} chance the price is back inside it in 7 days.` : ""}` });
  }
  if (p.inRange && ok(p.feesPerDayUsd) && ok(p.lvrPerDayUsd) && p.lvrPerDayUsd > 0) {
    const r = p.feesPerDayUsd / p.lvrPerDayUsd;
    out.push(r >= 1
      ? { tone: "ok", text: `Fees (${usd(p.feesPerDayUsd)} a day) cover the expected loss to arbitrage (${usd(p.lvrPerDayUsd)}) ${r.toFixed(1)} times at today's volume.` }
      : { tone: r >= 0.5 ? "warn" : "bad", text: `Fees (${usd(p.feesPerDayUsd)} a day) cover only ${pct(r, 0)} of the expected loss to arbitrage (${usd(p.lvrPerDayUsd)}) at today's volume.` });
  }
  if (p.inRange && ok(p.stay7d) && p.lower != null) {
    out.push({ tone: p.stay7d < 0.5 ? "warn" : "ok", text: `${p.stay7d > 0.99 ? "Over 99%" : pct(p.stay7d, 0)} chance the price is still inside this range in 7 days, at the pool's 30-day volatility of ${pct(p.vol, 0)} a year.` });
  }
  const g = p.risk?.rating?.overall;
  if (g && "DF".includes(g)) out.push({ tone: "bad", text: `The pool is rated ${g}${p.risk!.rating!.weakest ? `; weakest on ${DIMENSIONS[p.risk!.rating!.weakest].name.toLowerCase()}` : ""}.` });
  if (p.was && g) out.push({ tone: RANKS.indexOf(g) > RANKS.indexOf(p.was.grade) ? "warn" : "ok", text: `The pool's rating moved from ${esc(p.was.grade)} to ${esc(g)} since ${esc(p.was.day)}.` });
  if (p.better) out.push({ tone: "warn", text: `The same pair is rated ${esc(p.better.grade)} on ${esc(p.better.venue)}.` });
  return out;
}

function card(p: WalletPosition) {
  const range = p.lower == null || p.upper == null ? "Full range" : `${sig(p.lower)} to ${sig(p.upper)}`;
  const backtest = p.lower != null && p.upper != null ? `range=custom&lower=${p.lower}&upper=${p.upper}&deposit=${Math.round(p.valueUsd)}` : `range=full&deposit=${Math.round(p.valueUsd)}`;
  return `<article class="panel position">
    <div class="panel-head"><h2><a href="#/pool/${esc(p.pool.address)}">${esc(p.pool.name)}</a></h2>
      <span class="chip">${esc(p.venue)}</span><span class="chip ${p.inRange ? "accent" : "flag"}">${p.inRange ? "In range" : "Out of range"}</span>
      ${ratingCell(p.risk ?? undefined, true, "rating soon")}</div>
    <dl class="kv">
      <dt>Value</dt><dd>${usd(p.valueUsd)}</dd>
      <dt>Holding</dt><dd>${sig(p.base)} ${esc(p.pool.base.symbol)} + ${sig(p.quote)} ${esc(p.pool.quote.symbol)}</dd>
      <dt>Range</dt><dd>${range} ${esc(p.pool.quote.symbol)} per ${esc(p.pool.base.symbol)}; now ${sig(p.price)}</dd>
      ${p.inRange && ok(p.share) ? `<dt>Share at the price</dt><dd>${p.share < 0.0001 ? "under 0.01%" : pct(p.share, 2)} of the liquidity trading there</dd>` : ""}
    </dl>
    <ul class="insights">${insights(p).map((i) => `<li class="${i.tone}">${i.text}</li>`).join("")}</ul>
    <div class="actions"><a href="#/pool/${esc(p.pool.address)}?${backtest}&run=1">Backtest this position</a>${p.better ? `<a href="#/pool/${esc(p.better.address)}">See ${esc(p.better.name)} on ${esc(p.better.venue)}</a>` : ""}</div>
  </article>`;
}
