// The pool page's "Open a position", and the link that shares the pool with a suggested amount and range. The server
// prepares and simulates the transaction (lib/open.ts, asked for the way a Solana Action is); the visitor signs it in
// their own wallet. Where a position needs a second, one-time key to exist, that key is made here in the page and
// signs after the wallet, as wallets ask of transactions with more than one signer; it never leaves the browser.
import type { Open, PoolDetail } from "../lib/types.js";
import { $, esc, message, pct, sig, usd } from "./util.js";
import { b58, inWallet, savedWallet, signAndSend, signOnly } from "./wallet.js";

const WIDTHS = [1, 2, 5, 10, 20];

export function openPanel(p: PoolDetail, venuePage: string | null): string {
  const venue = p.chain.venue ?? p.dex.name, full = p.chain.kind === "full";
  return `<section class="panel" id="open"><span class="eyebrow">Position</span><h2>Open a position in this pool</h2>
    ${p.opens ? `<p class="muted">Paid from one token you hold: part is swapped in this pool, the rest goes into ${full ? "the pool" : "a range around the price"}. tooLPin prepares the transaction and has Solana simulate it first; nothing moves until you sign it in your own wallet.</p>
    <form class="backtest-form" id="open-form">
      <label class="field"><span class="eyebrow">Pay with</span><select name="pay">${[p.quote, p.base].map((t) => `<option value="${esc(t.mint)}">${esc(t.symbol)}</option>`).join("")}</select></label>
      <label class="field"><span class="eyebrow">Amount</span><input name="amount" type="number" min="0" step="any" inputmode="decimal" placeholder="0" required></label>
      <label class="field"${full ? " hidden" : ""}><span class="eyebrow">Range around the price</span><select name="width">${WIDTHS.map((w) => `<option value="${w}"${w === 5 ? " selected" : ""}>${w}% each side</option>`).join("")}</select></label>
    </form>
    <p class="muted" id="open-worth"></p>` : `<p class="muted">Opening a position from here is not prepared for ${esc(venue)} yet.${venuePage ? ` <a href="${esc(venuePage)}" target="_blank" rel="noopener">Open this pool on ${esc(venue)}</a> instead.` : ""} The link below still shares the pool with its rating.</p>`}
    <div class="actions">${p.opens ? `<button class="primary" id="open-prepare" type="button">Prepare and simulate</button>` : ""}<button class="secondary" id="open-share" type="button">Copy a link to this pool</button><a id="open-x" target="_blank" rel="noopener">Post it on X</a></div>
    <p class="muted" id="open-status" role="status"></p>
    <div id="open-out"></div>
  </section>`;
}

export function wireOpen(p: PoolDetail) {
  const form = document.getElementById("open-form") as HTMLFormElement | null, status = $("open-status"), out = $("open-out");
  const field = (name: string) => (form?.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | null)?.value ?? "";
  // A shared link carries the sharer's amount and range: #/pool/<address>?amount=100&pay=<mint>&width=5.
  const asked = new URLSearchParams(location.hash.split("?")[1] ?? "");
  for (const name of ["pay", "amount", "width"]) {
    const el = form?.elements.namedItem(name), value = asked.get(name);
    if (value && (el instanceof HTMLInputElement || (el instanceof HTMLSelectElement && [...el.options].some((o) => o.value === value)))) el.value = value;
  }
  if (asked.has("amount") || asked.has("width")) $("open").scrollIntoView();

  const link = () => {
    const q = new URLSearchParams();
    if (Number(field("amount")) > 0) { q.set("amount", field("amount")); q.set("pay", field("pay")); }
    if (form && p.chain.kind !== "full") q.set("width", field("width"));
    return `${location.origin}/p/${p.address}${[...q].length ? `?${q}` : ""}`;
  };
  const x = $("open-x") as HTMLAnchorElement, paintX = () => { x.href = `https://x.com/intent/post?${new URLSearchParams({ text: `${p.name} on ${p.chain.venue ?? p.dex.name}, rated for LPs on tooLPin`, url: link() })}`; };
  // The amount is in tokens, so its worth in dollars is shown as it is typed: 100 SOL is not 100 USDC.
  const worth = () => { const n = Number(field("amount")), el = document.getElementById("open-worth"); if (el) el.textContent = n > 0 ? `About ${usd(n * (field("pay") === p.base.mint ? p.baseUsd : p.quoteUsd))} at CoinGecko's price.` : ""; };
  form?.addEventListener("input", () => { paintX(); worth(); });
  paintX(); worth();
  $("open-share").onclick = async () => {
    try { await navigator.clipboard.writeText(link()); status.textContent = "Link copied. Whoever opens it lands here with this amount and range filled in."; }
    catch { status.textContent = link(); }
  };
  if (!form) return;

  type Ready = { o: Open; key: CryptoKeyPair | null; q: URLSearchParams };
  let ready: Ready | null = null;
  // The one-time key for the position's own address, where the venue's positions need one, is kept for a second try.
  async function prepare(owner: string, q: URLSearchParams, key?: CryptoKeyPair | null): Promise<Ready> {
    key ??= await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]).catch(() => null) as CryptoKeyPair | null;
    if (key) q.set("signer", b58(new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey))));
    const res = await fetch(`/api/actions/open/${p.address}?${q}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: owner }) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error ?? `HTTP ${res.status}`);
    return { o: d.open, key, q };
  }
  $("open-prepare").onclick = async () => {
    const owner = savedWallet();
    out.innerHTML = ""; ready = null;
    if (!owner) {
      // On a phone with no wallet here, the pool opens in a wallet app's browser with the same amount and range.
      const apps = inWallet(link());
      status.innerHTML = apps ? `This browser holds no wallet. Open this pool, with this amount and range, in ${apps}, and prepare it there.`
        : `<a href="#/wallet">Connect a wallet</a> first, then come back to this pool: the transaction is prepared for the wallet that will sign it.`;
      return;
    }
    if (!(Number(field("amount")) > 0)) { status.textContent = "Give an amount above zero."; return; }
    status.textContent = "Preparing and simulating on Solana…";
    try {
      const r = await prepare(owner, new URLSearchParams({ amount: field("amount"), pay: field("pay"), width: field("width") }));
      if (!location.hash.startsWith(`#/pool/${p.address}`)) return;
      ready = r;
      paint(r.o);
    } catch (e) { status.textContent = `Not prepared: ${message(e)}`; }
  };

  function paint(o: Open, signing = false) {
    // The transaction speaks of token A and B in the pool's mint order; the page speaks of base and quote.
    const forward = o.mintA === p.base.mint, base = p.base.symbol, quote = p.quote.symbol;
    const pair = (v: [number, number]) => (forward ? v : [v[1], v[0]]), price = (v: number) => (forward ? v : 1 / v);
    const both = (v: [number, number]) => { const [b, q] = pair(v); return `${sig(b)} ${esc(base)} + ${sig(q)} ${esc(quote)}`; };
    const usdOf = (v: [number, number]) => { const [b, q] = pair(v); return b * p.baseUsd + q * p.quoteUsd; };
    const sold = o.swap && ((o.swap.sell === "A") === forward ? base : quote), bought = sold === base ? quote : base;
    const range = o.range && [price(o.range[0]), price(o.range[1])].sort((a, b) => a - b);
    status.textContent = "";
    out.innerHTML = `
      <dl class="kv">
        <dt>Range</dt><dd>${range ? `${sig(range[0])} to ${sig(range[1])} ${esc(quote)} per ${esc(base)}; now ${sig(price(o.price))}` : "every price (full range)"}</dd>
        <dt>Swap, in this pool</dt><dd>${o.swap ? `${sig(o.swap.amount)} ${esc(sold)} for ${sig(o.swap.receive)} ${esc(bought)}` : "none needed"}</dd>
        <dt>Goes into the position</dt><dd>${both(o.added)} (${usd(usdOf(o.added))})</dd>
        <dt>Left loose in the wallet</dt><dd>${both(o.loose)}</dd>
        <dt>Cost of the swap</dt><dd>${usd(Math.max(0, o.cost) * usdOf(o.paid))} (${pct(Math.max(0, o.cost), 2)} of the amount), fee and price impact</dd>
        <dt>Rent and network fee</dt><dd>${sig(o.rentLamports / 1e9)} SOL; closing the position returns the rent</dd>
      </dl>
      ${o.note ? `<p class="muted">${esc(o.note)}</p>` : ""}
      <p class="muted">Simulated on Solana just now; nothing has been sent. Pressing sign prepares and simulates it once more at that moment's price, and these figures change to that run's. It is one transaction: if the price runs more than ${pct(o.slip, o.slip < 0.001 ? 2 : 1)} before it lands, all of it fails and nothing changes. The swap can land up to ${pct(o.slip, o.slip < 0.001 ? 2 : 1)} worse than shown. Dollar figures use CoinGecko's token prices.</p>
      <div class="actions"><button type="button" class="primary" id="open-sign"${signing ? " disabled" : ""}>${signing ? "Prepared again just now: confirm in your wallet" : "Sign and send in your wallet"}</button></div>`;
    $("open-sign").onclick = send;
  }

  async function send() {
    const owner = savedWallet();
    if (!ready || !owner) return;
    ($("open-sign") as HTMLButtonElement).disabled = true;
    try {
      // Prepared again now, so the price has only the wallet's few seconds to run before the transaction lands.
      ready = await prepare(owner, ready.q, ready.key);
      paint(ready.o, true);
    } catch (e) {
      ($("open-sign") as HTMLButtonElement).disabled = false;
      $("open-sign").closest(".actions")!.insertAdjacentHTML("beforeend", `<span class="muted" role="status">Not prepared again: ${esc(message(e))}</span>`);
      return;
    }
    const { o, key } = ready, button = $("open-sign") as HTMLButtonElement, box = button.closest<HTMLElement>(".actions")!;
    try {
      let signature: string;
      if (!o.cosigner) signature = await signAndSend(owner, o.transaction);
      else {
        if (!key) throw new Error("This browser cannot make the one-time key this venue's positions need. Update the browser, or open the pool on the venue's own site.");
        // The wallet signs first and hands the transaction back; the page's key then signs the very message the wallet signed.
        const tx = Uint8Array.from(await signOnly(owner, o.transaction)), slots = tx[0], body = tx.slice(1 + 64 * slots), keys = body[0] & 0x80 ? 5 : 4;
        const at = [...Array(slots).keys()].find((i) => b58(body.subarray(keys + 32 * i, keys + 32 * i + 32)) === o.cosigner);
        if (at === undefined) throw new Error("The wallet returned a transaction that no longer names the position's key, so it was not sent.");
        tx.set(new Uint8Array(await crypto.subtle.sign("Ed25519", key.privateKey, body)), 1 + 64 * at);
        const res = await fetch("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction: btoa(String.fromCharCode(...tx)) }) });
        const d = await res.json();
        if (!res.ok) throw new Error(d.error ?? `HTTP ${res.status}`);
        signature = d.signature;
      }
      box.innerHTML = `<span>Sent. <a href="https://solscan.io/tx/${esc(signature)}" target="_blank" rel="noopener">See the transaction</a>. The position shows under <a href="#/wallet/${esc(owner)}">your positions</a> within a minute of it confirming.</span>`;
      ready = null;
    } catch (e) {
      button.disabled = false;
      button.textContent = "Sign and send in your wallet";
      box.insertAdjacentHTML("beforeend", `<span class="muted" role="status">Not sent: ${esc(message(e))}</span>`);
    }
  }
}
