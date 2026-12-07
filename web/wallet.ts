// "My positions": connect a Solana wallet (or paste an address) and see its LP positions with what each one is doing.
// Reading asks the wallet for its address and nothing else. One action goes further: moving an Orca position to a
// new range. The server prepares and simulates that transaction; the wallet's owner signs it in their own wallet.
import type { Move, WalletPosition, WalletView } from "../lib/types.js";
import { rangeAround } from "../lib/engine.js";
import { DIMENSIONS } from "../lib/rating.js";
import { ratingCell } from "./rating.js";
import { walletIncentives } from "./incentives.js";
import { $, api, app, esc, message, ok, pct, sig, usd } from "./util.js";

// Wallet Standard discovery, the protocol Phantom, Solflare, Backpack and others announce themselves with.
interface StdWallet { name: string; icon: string; chains: readonly string[]; features: Record<string, any> }
const wallets: StdWallet[] = [];
const registry = Object.freeze({ register: (...ws: StdWallet[]) => { for (const w of ws) if (!wallets.includes(w)) wallets.push(w); return () => {}; } });
window.addEventListener("wallet-standard:register-wallet", (e) => (e as CustomEvent).detail(registry));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: registry }));
const solanaWallets = () => wallets.filter((w) => w.chains.some((c) => c.startsWith("solana:")) && w.features["standard:connect"]);

/** On a phone whose browser holds no wallet (X's and Telegram's in-app browsers among them), links that open `url` in a
 *  wallet app's own browser, which does hold one; null elsewhere. Each wallet's documented `browse` deep link. */
export function inWallet(url: string): string | null {
  if (solanaWallets().length || !matchMedia("(pointer: coarse)").matches) return null;
  const link = (prefix: string, name: string) => `<a href="${esc(`${prefix}${encodeURIComponent(url)}?ref=${encodeURIComponent(location.origin)}`)}">${name}</a>`;
  return `${link("https://phantom.com/ul/browse/", "Phantom")}, ${link("https://solflare.com/ul/v1/browse/", "Solflare")} or ${link("https://backpack.app/ul/v1/browse/", "Backpack")}`;
}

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

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function b58(bytes: Uint8Array) {
  let n = 0n, s = "";
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  for (; n > 0n; n /= 58n) s = B58[Number(n % 58n)] + s;
  for (const b of bytes) { if (b) break; s = "1" + s; }
  return s;
}
/**
 * Hands a prepared transaction to the wallet that holds `owner` through one of its signing features.
 * A wallet connected on an earlier visit answers a silent connect; otherwise the visitor is asked to connect.
 */
async function withWallet<T>(owner: string, feature: string, transaction: string, use: (sign: any, request: object) => Promise<T>): Promise<T> {
  const able = solanaWallets().filter((w) => w.features[feature]);
  if (!able.length) throw new Error(`No wallet in this browser can sign ${feature === "solana:signMessage" ? "a message" : "a Solana transaction"}.`);
  for (const silent of [true, false]) for (const w of able) {
    const { accounts } = await w.features["standard:connect"].connect(silent ? { silent: true } : undefined).catch(() => ({ accounts: [] }));
    const account = (accounts ?? []).find((a: { address: string }) => a.address === owner);
    if (account) return use(w.features[feature], { account, chain: "solana:mainnet", transaction: Uint8Array.from(atob(transaction), (c) => c.charCodeAt(0)) });
  }
  throw new Error(`None of this browser's wallets holds ${short(owner)}.`);
}
/** The wallet shows the transaction, signs it and sends it. Returns the transaction's signature. */
export const signAndSend = (owner: string, transaction: string): Promise<string> =>
  withWallet(owner, "solana:signAndSendTransaction", transaction, async (f, request) => b58((await f.signAndSendTransaction(request))[0].signature));
/** The wallet shows the transaction and signs it without sending: for one that another key still has to sign after it. */
export const signOnly = (owner: string, transaction: string): Promise<Uint8Array> =>
  withWallet(owner, "solana:signTransaction", transaction, async (f, request) => (await f.signTransaction(request))[0].signedTransaction);
/** A signature over a text message: proof of holding the key, with no transaction and no fee. Not offered by hardware wallets. */
export const signText = (owner: string, text: string): Promise<Uint8Array> =>
  withWallet(owner, "solana:signMessage", "", async (f, r: any) => (await f.signMessage({ account: r.account, message: new TextEncoder().encode(text) }))[0].signature);

export async function renderWallet(address?: string) {
  if (!address) return renderConnect();
  const mine = address === savedWallet();
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">My positions</span>
      <h1>${esc(short(address))} <span>as an LP.</span></h1>
      <p>Every LP position this wallet holds on Orca, Raydium, Byreal, PancakeSwap, Meteora and PumpSwap, valued at today's on-chain price, with what each one earns and risks. Read from Solana; nothing is stored about the wallet unless it posts in a pool's thread. An Orca position can be moved to a new range from here: tooLPin prepares the transaction and the wallet signs it.</p>
      <div class="actions">${mine ? `<button type="button" class="secondary" id="wallet-off">Disconnect</button>` : `<button type="button" class="secondary" id="wallet-keep">Remember this wallet here</button><a href="#/wallet">Use another wallet</a>`}<a href="#/analyst?wallet=${esc(address)}">Ask the analyst about these positions</a></div>
    </section>
    <section class="summary" id="wallet-stats"></section>
    <p class="muted" id="wallet-status" role="status">Reading the wallet's positions from Solana…</p>
    <section class="panel" id="wallet-inc" hidden></section>
    <section class="positions" id="wallet-list"></section>`;
  if (mine) $("wallet-off").addEventListener("click", () => { remember(null); location.hash = "#/wallet"; });
  // A pasted address can be kept too, for a browser with no wallet in it: the header and the front page then lead here.
  else $("wallet-keep").addEventListener("click", () => { remember(address); renderWallet(address); });
  $("wallet-list").addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement, box = form.closest<HTMLElement>(".move")!;
    prepare(address, box, Number(new FormData(form).get("width")));
  });
  $("wallet-list").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-sign]");
    if (b) send(address, b);
  });
  const here = () => location.hash.startsWith(`#/wallet/${address}`); // false once the visitor has moved on
  try {
    const v = await api<WalletView>(`/api/wallet/${encodeURIComponent(address)}`);
    if (here()) { paint(v); walletIncentives(address); }
  } catch (e) { if (here()) $("wallet-status").textContent = `Could not read this wallet: ${message(e)}`; }
}

const shown = new Map<string, WalletPosition>(), prepared = new Map<string, Move>();
/** Asks the server for the move and shows what the cluster's simulation of it did, in the pool's base and quote. */
async function prepare(owner: string, box: HTMLElement, width: number) {
  const id = box.dataset.id!, p = shown.get(id)!, out = box.querySelector<HTMLElement>(".move-out")!;
  out.innerHTML = `<p class="muted">Preparing and simulating on Solana…</p>`;
  let m: Move;
  try { m = await api<Move>(`/api/wallet/${encodeURIComponent(owner)}/move?position=${encodeURIComponent(id)}&width=${width}`); }
  catch (e) { out.innerHTML = `<p class="muted">Not prepared: ${esc(message(e))}</p>`; return; }
  prepared.set(id, m);
  // The move speaks of token A and B in the pool's mint order; the page speaks of base and quote.
  const forward = m.mintA === p.pool.base.mint, base = p.pool.base.symbol, quote = p.pool.quote.symbol;
  const pair = (x: [number, number]) => (forward ? x : [x[1], x[0]]), price = (v: number) => (forward ? v : 1 / v);
  const both = (x: [number, number]) => { const [b, q] = pair(x); return `${sig(b)} ${esc(base)} + ${sig(q)} ${esc(quote)}`; };
  const to = [price(m.to[0]), price(m.to[1])].sort((a, b) => a - b), now = price(m.price);
  const usdOf = (x: [number, number]) => { const [b, q] = pair(x); return b * p.pool.baseUsd + q * p.pool.quoteUsd; };
  const sold = m.swap && ((m.swap.sell === "A") === forward ? base : quote), bought = sold === base ? quote : base;
  out.innerHTML = `
    <dl class="kv">
      <dt>New range</dt><dd>${sig(to[0])} to ${sig(to[1])} ${esc(quote)} per ${esc(base)}; now ${sig(now)}</dd>
      <dt>Swap, in this pool</dt><dd>${m.swap ? `${sig(m.swap.amount)} ${esc(sold)} for ${sig(m.swap.receive)} ${esc(bought)}` : "none needed"}</dd>
      <dt>Position after</dt><dd>${both(m.after)}</dd>
      <dt>Left loose in the wallet</dt><dd>${both(m.loose)}</dd>
      <dt>Cost of the swap</dt><dd>${usd(Math.max(0, m.cost) * usdOf(m.before))} (${pct(Math.max(0, m.cost), 2)} of the position), fee and price impact</dd>
    </dl>
    <p class="muted">Simulated on Solana just now; nothing has been sent. It is one transaction: if the price runs more than ${pct(m.slip, 1)} before it lands, all of it fails and nothing changes, and it expires in about a minute. The swap can land up to ${pct(m.slip, 1)} worse than shown, and the narrower the range, the more a small price move before it lands leaves loose in the wallet instead of in the position. Fees the position has earned stay in it.${m.rentLamports ? ` It opens a token account your wallet lacks, which holds ${(m.rentLamports / 1e9).toFixed(4)} SOL of rent until you close it.` : ""} tooLPin holds no keys: your wallet shows the transaction before you approve it.</p>
    <div class="actions">${owner === savedWallet() ? `<button type="button" class="primary" data-sign="${esc(id)}">Sign and send in your wallet</button>` : `<span class="muted">Only the wallet that holds this position can sign. <a href="#/wallet">Connect it</a> to send this move.</span>`}</div>`;
}

async function send(owner: string, button: HTMLButtonElement) {
  const m = prepared.get(button.dataset.sign!), out = button.closest<HTMLElement>(".actions")!;
  if (!m) return;
  button.disabled = true;
  try {
    const signature = await signAndSend(owner, m.transaction);
    out.innerHTML = `<span>Sent. <a href="https://solscan.io/tx/${esc(signature)}" target="_blank" rel="noopener">See the transaction</a>. The new range shows here within a minute of it confirming.</span> <button type="button" class="secondary" onclick="location.reload()">Reload positions</button>`;
  } catch (e) {
    button.disabled = false;
    out.insertAdjacentHTML("beforeend", `<span class="muted" role="status">Not sent: ${esc(message(e))} Prepare the move again if a minute has passed.</span>`);
  }
}

function renderConnect() {
  const found = solanaWallets();
  const apps = inWallet(location.href);
  const none = apps
    ? `No Solana wallet found in this browser. On a phone, a wallet connects and signs inside its own app: open this page in ${apps}, or paste an address below.`
    : "No Solana wallet found in this browser. Paste an address below instead.";
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">My positions</span>
      <h1>Is your liquidity <span>earning its keep?</span></h1>
      <p>Connect a wallet to see each LP position it holds: whether it is in range, what it earns a day at today's volume, what it is likely losing to arbitrage, and whether a better-rated pool for the same pair exists.</p>
    </section>
    <section class="panel">
      <h2>Connect</h2>
      <p class="muted">Connecting only reads the wallet's address. A signature is asked for only when you choose to send a transaction you prepared here: opening a position, or moving one of yours.</p>
      <div class="actions" id="wallet-picks">${found.map((w, i) => `<button type="button" class="primary" data-i="${i}"><img src="${esc(w.icon)}" alt="" width="20" height="20"> ${esc(w.name)}</button>`).join("") || `<span class="muted">${none}</span>`}</div>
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
  shown.clear();
  for (const p of list) shown.set(p.id, p);
  $("wallet-list").innerHTML = list.map(card).join("");
}

/** What a rule that re-centres when the price leaves the range would do with this position now, and a form to prepare it. */
function move(p: WalletPosition, backtest: string) {
  const W = Math.log(p.upper! / p.lower!), [lo, hi] = rangeAround(p.price, W, 0.5);
  const says = p.inRange
    ? `The price is inside the range, so a rule that re-centres when the price leaves would do nothing now. It would act below ${sig(p.lower)} or above ${sig(p.upper)}.`
    : `The price has left the range, so a rule that re-centres when the price leaves would act now: take the liquidity out, swap it to half of each token and put it back around the price, at about ${sig(lo)} to ${sig(hi)}.`;
  return `<div class="move" data-id="${esc(p.id)}">
    <span class="eyebrow">What a rebalance rule would do now</span>
    <p>${says} <a href="#/pool/${esc(p.pool.address)}?${backtest}&trigger=exit&share=0.5&run=1">How that rule did here over 30 days</a></p>
    <form class="filters"><label class="field"><span class="eyebrow">Range around the price, ±%</span><input name="width" type="number" min="0.01" step="any" value="${+(100 * (Math.exp(W / 2) - 1)).toPrecision(3)}" required></label><button type="submit" class="secondary">Prepare the move</button></form>
    <div class="move-out" role="status"></div>
  </div>`;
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
  return `<article class="panel position" data-pool="${esc(p.pool.address)}">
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
    ${p.venue === "Orca Whirlpool" && p.lower != null && p.upper != null ? move(p, backtest) : ""}
    <div class="actions"><a href="#/pool/${esc(p.pool.address)}?${backtest}&run=1">Backtest this position</a>${p.better ? `<a href="#/pool/${esc(p.better.address)}">See ${esc(p.better.name)} on ${esc(p.better.venue)}</a>` : ""}</div>
  </article>`;
}
