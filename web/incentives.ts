// LP incentives: a sponsor's reward streamed to a pool's in-range LPs by Kamino's farms program, with tooLPin's key
// setting each LP's stake from the liquidity it measures. The pool page's panel, the list with the form that starts a
// campaign (#/incentives), and each campaign's page (#/incentive/<farm>).
import type { CampaignView, detail } from "../lib/incentives.js";
import { $, api, app, esc, message, pct, sig, usd } from "./util.js";
import { b58, savedWallet, signAndSend, signOnly } from "./wallet.js";

type Detail = Awaited<ReturnType<typeof detail>>;
type Quote = { venue: string; lps: number; entries: number; rent: string; farmRent: string; configRent: string; float: string; decimals: number; symbol: string | null };
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const units = (raw: string, dec: number) => sig(Number(raw) / 10 ** dec, 6);
const sol = (lamports: string | number) => `${sig(Number(lamports) / 1e9, 4)} SOL`;
const day = (t: number | null) => (t ? new Date(t * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC" : "n/a");
const tx = (s: string, text = "transaction") => `<a href="https://solscan.io/tx/${esc(s)}" target="_blank" rel="noopener">${text}</a>`;
const acct = (a: string, text = short(a)) => `<a class="mono" href="https://solscan.io/account/${esc(a)}" target="_blank" rel="noopener">${esc(text)}</a>`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function state(c: CampaignView) {
  const now = Date.now() / 1000;
  return c.end != null && now >= c.end ? "Ended" : c.stopped ? "Stopped" : c.start != null && now < c.start ? "Starts soon" : "Live";
}
const yearly = (c: CampaignView) => (c.priceUsd && c.tvlUsd ? ((Number(c.perWeek) / 10 ** c.decimals) * c.priceUsd * (365 / 7)) / c.tvlUsd : null);
const weekly = (c: CampaignView) => `${units(c.perWeek, c.decimals)} ${esc(c.symbol)} a week${c.priceUsd ? ` (${usd((Number(c.perWeek) / 10 ** c.decimals) * c.priceUsd)})` : ""}`;
const HOW = `Rewards are held and paid by Kamino's audited farms program, split by stake every second. tooLPin's key can only set each LP's stake. It sets the stake to the LP's liquidity at the current price, measured on Solana about every 10 minutes. A reading is used only if all positions add up to the pool's total and the price did not move during it. Rewards can only be paid to the LP's own token account.`;

async function post<T>(path: string, body: object = {}): Promise<T> {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const d = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(d.error ?? `HTTP ${res.status}`);
  return d;
}

/** Claim, claim for every LP, and the sponsor's stop and replace: each prepared by the server, signed in the wallet. */
async function act(farm: string, what: string, say: (html: string) => void, after: () => void) {
  const owner = savedWallet();
  if (!owner) return say("Connect a wallet first, top right.");
  try {
    let sent: string[] = [];
    if (what === "claim") sent = [await signAndSend(owner, (await post<{ transaction: string }>(`/api/incentives/${farm}/claim`, { owner })).transaction)];
    if (what === "claim-all") {
      const r = await post<{ transactions: string[]; lps: number }>(`/api/incentives/${farm}/claim-all`, { payer: owner });
      if (!confirm(`This sends ${r.lps} LPs' rewards, each to that LP's own wallet, in ${r.transactions.length} transactions. Your wallet pays the fees, and about 0.002 SOL for each LP that has no account for this token yet.`)) return;
      for (const [i, t] of r.transactions.entries()) { say(`Transaction ${i + 1} of ${r.transactions.length}: confirm in your wallet.`); sent.push(await signAndSend(owner, t)); }
    }
    if (what === "stop") {
      if (!confirm("Stop the stream now and take back every unit not yet released? LPs keep what they have earned and can still claim it.")) return;
      sent = [await signAndSend(owner, (await post<{ transaction: string }>(`/api/incentives/${farm}/stop`, { owner })).transaction)];
    }
    if (what === "delegate") {
      const to = prompt("The new delegate's address. tooLPin's key will then set no stake on this farm.")?.trim();
      if (!to) return;
      sent = [await signAndSend(owner, (await post<{ transaction: string }>(`/api/incentives/${farm}/delegate`, { owner, to })).transaction)];
    }
    say(`Sent: ${sent.map((s, i) => tx(s, sent.length > 1 ? `transaction ${i + 1}` : "see the transaction")).join(", ")}. Figures here update once it confirms.`);
    setTimeout(after, 15000);
  } catch (e) { say(`Not sent: ${esc(message(e))}`); }
}
function wireActs(root: HTMLElement, after: () => void) {
  root.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-act]"), box = b?.closest<HTMLElement>("[data-farm]");
    if (!b || !box) return;
    const status = box.querySelector<HTMLElement>("[role=status]")!;
    act(box.dataset.farm!, b.dataset.act!, (h) => (status.innerHTML = h), after);
  });
}

// ---- The pool page's panel, above "Open a position"
export const incentivePanel = () => `<section class="panel" id="incentives"><span class="eyebrow">Incentives</span><h2>Sponsor rewards</h2><div id="inc-body"><p class="muted">Reading…</p></div></section>`;
export async function wireIncentives(pool: string) {
  const owner = savedWallet(), box = $("inc-body");
  async function paint() {
    try {
      const cs = await api<CampaignView[]>(`/api/incentives?pool=${pool}${owner ? `&owner=${owner}` : ""}`);
      const start = `<a href="#/incentives?pool=${esc(pool)}">Start an incentive on this pool</a>`;
      if (!cs.length) { box.innerHTML = `<p class="muted">None running. ${start}; the reward is split among its LPs by their liquidity at the price.</p>`; return; }
      const live = cs.find((c) => ["Live", "Starts soon"].includes(state(c)));
      if (live && !document.getElementById("inc-chip")) {
        app.querySelector(".pool-title")?.insertAdjacentHTML("beforeend", `<button type="button" class="chip accent" id="inc-chip">Incentive: ${units(live.perWeek, live.decimals)} ${esc(live.symbol)}/week</button>`);
        $("inc-chip").onclick = () => $("incentives").scrollIntoView({ behavior: "smooth", block: "start" });
      }
      box.innerHTML = cs.map((c) => {
        const y = yearly(c);
        return `<div class="inc" data-farm="${esc(c.farm)}">
          <p><strong>${weekly(c)}</strong> · ${state(c)} · ${day(c.start)} to ${day(c.end)}</p>
          <p class="muted">Released ${units(c.released, c.decimals)} of ${units(c.total, c.decimals)} ${esc(c.symbol)} so far, to ${c.lps} LPs in range.${y ? ` About ${pct(y)} a year on the pool's ${usd(c.tvlUsd)} of liquidity; only liquidity at the price earns it, so a position in range earns more.` : ""}</p>
          ${c.mine ? `<p>Your wallet has earned ${units(c.mine.earned, c.decimals)} ${esc(c.symbol)}, of which ${units(c.mine.unclaimed, c.decimals)} is yours to claim. ${c.mine.unclaimed !== "0" ? `<button type="button" class="primary" data-act="claim">Claim</button>` : ""}</p>` : ""}
          <div class="actions"><a href="#/incentive/${esc(c.farm)}">Details, LPs and every round</a>${c.open ? `<button type="button" data-act="claim-all">Claim for every LP</button>` : ""}</div>
          <p class="muted" role="status"></p></div>`;
      }).join("") + `<p class="muted">${HOW} ${start}.</p>`;
    } catch (e) { box.innerHTML = `<p class="muted">Incentives could not be read: ${esc(message(e))}</p>`; }
  }
  wireActs(box, paint);
  await paint();
}

// ---- My positions: what sponsors pay the wallet, and a tag on each position in a pool with a stream
export async function walletIncentives(owner: string) {
  const cs = await api<CampaignView[]>(`/api/incentives?owner=${owner}`).catch(() => [] as CampaignView[]);
  const box = document.getElementById("wallet-inc"), me = owner === savedWallet();
  if (!box) return;
  for (const c of cs.filter((x) => ["Live", "Starts soon"].includes(state(x))))
    document.querySelectorAll(`#wallet-list [data-pool="${c.pool}"] .panel-head h2`).forEach((h) => h.insertAdjacentHTML("afterend", `<a class="chip accent" href="#/incentive/${esc(c.farm)}">Incentive</a>`));
  const paint = (list: CampaignView[]) => {
    const mine = list.filter((c) => c.mine);
    box.hidden = !mine.length;
    box.innerHTML = `<span class="eyebrow">Incentives</span><h2>Sponsor rewards for this wallet</h2>
      ${mine.map((c) => `<div class="inc" data-farm="${esc(c.farm)}">
        <p><a href="#/incentive/${esc(c.farm)}"><strong>${esc(c.name)}</strong></a> · ${state(c)} · ${weekly(c)}</p>
        <p>Earned ${units(c.mine!.earned, c.decimals)} ${esc(c.symbol)}, of which ${units(c.mine!.unclaimed, c.decimals)} ${esc(c.symbol)} is yours to claim.</p>
        ${me && c.mine!.unclaimed !== "0" ? `<div class="actions"><button type="button" class="secondary" data-act="claim">Claim</button></div>` : ""}
        <p class="muted" role="status"></p></div>`).join("")}
      <p class="muted">A wallet's stake is its liquidity at the price, set about every 10 minutes; liquidity out of range earns nothing.${me ? "" : " Only the wallet itself claims here; anyone can send every LP's reward from a campaign's page."}</p>`;
  };
  paint(cs);
  wireActs(box, async () => paint(await api<CampaignView[]>(`/api/incentives?owner=${owner}`).catch(() => cs)));
}

// ---- #/incentives: every campaign, and the form that starts one
export async function renderIncentives() {
  const pre = new URLSearchParams(location.hash.split("?")[1] ?? "").get("pool") ?? "";
  app.innerHTML = `
    <section class="page-head"><span class="eyebrow">Incentives</span><h1>Extra rewards <span>for a pool's LPs.</span></h1>
      <p>A sponsor, usually a token team, funds a reward for one pool. It is paid out every second to the pool's LPs in proportion to their liquidity at the current price, until the end date the sponsor sets. LPs do not need to sign up, and they can claim at any time.</p></section>
    <section class="panel"><span class="eyebrow">Campaigns</span><h2>All campaigns</h2><div id="inc-list"><p class="muted">Reading…</p></div></section>
    <section class="panel" id="inc-start"><span class="eyebrow">Sponsor</span><h2>Start a campaign</h2>
      <form id="inc-form" class="backtest-form">
        <fieldset><legend class="eyebrow">Pool and reward</legend>
          <label class="field wide"><span class="eyebrow">Pool address</span><input name="pool" required value="${esc(pre)}" placeholder="The address in the pool page's link" spellcheck="false" autocomplete="off"><span class="muted" id="inc-pool"></span></label>
          <label class="field wide"><span class="eyebrow">Reward token, by mint address</span><input name="mint" required value="${USDC}" spellcheck="false" autocomplete="off"><span class="picks" id="inc-picks"></span></label>
          <label class="field"><span class="eyebrow">Amount, in tokens</span><input name="amount" required inputmode="decimal" placeholder="e.g. 500"></label>
          <label class="field"><span class="eyebrow">Days</span><input name="days" type="number" min="1" max="90" value="7" required></label>
          <label class="field note talk-form"><span class="eyebrow">Leave out, optional: one address per line, up to 12 (your own liquidity, a market maker)</span><textarea name="exclude" rows="3" spellcheck="false"></textarea></label>
        </fieldset>
        <div class="actions"><button type="button" class="secondary" id="inc-quote">Check the pool</button></div>
        <div id="inc-plan"></div>
      </form>
      <p class="muted">${HOW} You remain the farm's admin. At any time you can stop it and take back the unreleased reward, or replace tooLPin's key. Kamino charges no fee, and your campaign uses its own global config.</p>
    </section>`;
  api<CampaignView[]>("/api/incentives").then((cs) => {
    $("inc-list").innerHTML = !cs.length ? `<p class="muted">No campaign yet.</p>` : `<div class="table-wrap"><table><thead><tr><th>Pool</th><th>Reward</th><th>State</th><th>Ends</th><th class="num">Released</th><th class="num">LPs</th></tr></thead><tbody>
      ${cs.map((c) => `<tr><td><a href="#/incentive/${esc(c.farm)}"><strong>${esc(c.name)}</strong></a></td><td>${weekly(c)}</td><td>${state(c)}</td><td>${day(c.end)}</td><td class="num">${units(c.released, c.decimals)} of ${units(c.total, c.decimals)} ${esc(c.symbol)}</td><td class="num">${c.lps}</td></tr>`).join("")}</tbody></table></div>`;
  }).catch((e) => ($("inc-list").innerHTML = `<p class="muted">Could not read campaigns: ${esc(message(e))}</p>`));

  const form = $("inc-form") as HTMLFormElement, plan = $("inc-plan"), v = (k: string) => (form.elements.namedItem(k) as HTMLInputElement).value.trim();
  let q: Quote | null = null;
  // The reward is often one of the pool's own tokens: offer them, and USDC, as one-tap picks.
  const picks = (list: { mint: string; symbol: string }[]) => {
    const seen = new Set<string>(), mint = form.elements.namedItem("mint") as HTMLInputElement;
    $("inc-picks").innerHTML = list.filter((t) => !seen.has(t.mint) && seen.add(t.mint)).map((t) => `<button type="button" class="chip" data-mint="${esc(t.mint)}" aria-pressed="${t.mint === mint.value.trim()}">${esc(t.symbol)}</button>`).join(" ");
  };
  const usdc = { mint: USDC, symbol: "USDC" };
  const named = async () => {
    const a = v("pool"), out = $("inc-pool");
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) { out.textContent = ""; picks([usdc]); return; }
    out.textContent = "Reading the pool…";
    try {
      const p = await api<{ name: string; tvlUsd: number; dex: { name: string }; chain: { venue?: string | null }; base: { mint: string; symbol: string }; quote: { mint: string; symbol: string } }>(`/api/pool/${a}`);
      out.textContent = `${p.name} on ${p.chain.venue ?? p.dex.name}, ${usd(p.tvlUsd)} of liquidity`;
      picks([p.base, p.quote, usdc]);
    } catch (e) { out.textContent = message(e); picks([usdc]); }
  };
  (form.elements.namedItem("pool") as HTMLInputElement).addEventListener("change", named);
  (form.elements.namedItem("mint") as HTMLInputElement).addEventListener("input", () => $("inc-picks").querySelectorAll<HTMLElement>("[data-mint]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mint === v("mint")))));
  $("inc-picks").onclick = (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-mint]");
    if (!b) return;
    const mint = form.elements.namedItem("mint") as HTMLInputElement;
    mint.value = b.dataset.mint!; mint.dispatchEvent(new Event("input"));
  };
  named();
  $("inc-quote").onclick = async () => {
    plan.innerHTML = `<p class="muted">Measuring the pool's LPs from Solana…</p>`;
    try {
      q = await api<Quote>(`/api/incentives/quote?pool=${encodeURIComponent(v("pool"))}&mint=${encodeURIComponent(v("mint"))}&days=${encodeURIComponent(v("days"))}`);
      plan.innerHTML = `<p>${esc(q.venue)} pool, ${q.lps} LPs in range now who can sign. Reward token: ${esc(q.symbol ?? short(v("mint")))}, ${q.decimals} decimals.</p>
        <label class="field">LP entries to pay for (each LP needs one, ${sol(q.rent)} of rent, back to you when it closes) <input name="entries" type="number" min="1" max="2000" value="${q.entries}"></label>
        <p class="muted" id="inc-float"></p>
        <p class="muted">The campaign's farm also takes ${sol(q.farmRent)} of rent, and a sponsor's first campaign takes ${sol(q.configRent)} more for its settings account. This rent does not come back, because Kamino's farms program cannot close these accounts. Before you sign anything, tooLPin checks that the wallet holds the reward and enough SOL for the whole campaign. If a farm never got its reward, your next campaign uses it, so you do not pay its rent twice.</p>
        <div class="actions"><button type="submit" class="primary">Create: two transactions in your wallet</button></div><p class="muted" role="status" id="inc-status"></p>`;
      const paintFloat = () => { const n = Number(v("entries")), days = Number(v("days"));
        $("inc-float").textContent = `Sent with the campaign to tooLPin's key: ${sol(n * (Number(q!.rent) + 5000) + days * 288 * 5000)}, for ${n} entries' rent and tooLPin's transaction fees. What each campaign uses is shown on its page.`; };
      (form.elements.namedItem("entries") as HTMLInputElement).addEventListener("input", paintFloat); paintFloat();
    } catch (e) { plan.innerHTML = `<p class="muted">${esc(message(e))}</p>`; }
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const say = (h: string) => ($("inc-status").innerHTML = h), sponsor = savedWallet();
    if (!sponsor) return say("Connect the sponsor's wallet first, top right.");
    try {
      const [i, f = ""] = v("amount").split("."), d = q!.decimals;
      if (!/^\d+$/.test(i) || !/^\d*$/.test(f) || f.length > d) throw new Error(`Give the amount as a number with at most ${d} decimals.`);
      const amount = (BigInt(i) * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d) || "0")).toString();
      const exclude = v("exclude").split(/\s+/).filter(Boolean);
      // The farm and the global config are new accounts: their keys are made here, used once to sign, and dropped.
      const keys = await Promise.all([0, 1].map(() => crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as Promise<CryptoKeyPair>));
      let [farm, config] = await Promise.all(keys.map(async (k) => b58(new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey)))));
      const want = { pool: v("pool"), mint: v("mint"), amount, days: Number(v("days")), exclude, entries: Number(v("entries")) };
      say("Checking the wallet holds the reward and the SOL…");
      const t1 = await post<{ transaction: string; cosigners: string[] } | { reuse: string }>("/api/incentives/farm", { sponsor, farm, config, ...want });
      if ("reuse" in t1) { farm = t1.reuse; say("This wallet has a farm from an earlier attempt that never got its reward. Using it, so step 1 is skipped."); }
      else {
        say("Step 1 of 2: the farm. Confirm in your wallet.");
        const signed = Uint8Array.from(await signOnly(sponsor, t1.transaction)), slots = signed[0], body = signed.slice(1 + 64 * slots), at = body[0] & 0x80 ? 5 : 4;
        for (const c of t1.cosigners) {
          const k = [...Array(slots).keys()].find((j) => b58(body.subarray(at + 32 * j, at + 32 * j + 32)) === c);
          if (k === undefined) throw new Error("The wallet returned a different transaction, so it was not sent.");
          signed.set(new Uint8Array(await crypto.subtle.sign("Ed25519", keys[c === farm ? 0 : 1].privateKey, body)), 1 + 64 * k);
        }
        await post("/api/send", { transaction: btoa(String.fromCharCode(...signed)) });
      }
      say("Step 2 of 2: waiting for the farm to land, then the reward. Confirm in your wallet when asked.");
      let t2: { transaction: string } | null = null;
      for (let n = 0; n < 40 && !t2; n++) {
        t2 = await post<{ transaction: string }>("/api/incentives/reward", { sponsor, farm, ...want })
          .catch(async (err) => { if (!/No Kamino farm/.test(message(err))) throw err; await sleep(3000); return null; });
      }
      if (!t2) throw new Error("The farm has not landed after two minutes. Nothing more was sent.");
      const s2 = await signAndSend(sponsor, t2.transaction);
      say(`Funded (${tx(s2)}). Reading the campaign from Solana…`);
      for (let n = 0; n < 40; n++) {
        if (await post(`/api/incentives/${farm}/register`).then(() => true, () => false)) { location.hash = `#/incentive/${farm}`; return; }
        await sleep(3000);
      }
      say(`Funded (${tx(s2)}), but not read yet. Its page, <a href="#/incentive/${esc(farm)}">here</a>, reads it on the first visit.`);
    } catch (err) { say(`Stopped: ${esc(message(err))}`); }
  };
}

// ---- #/incentive/<farm>: one campaign in full
export async function renderIncentive(farm: string) {
  app.innerHTML = `<section class="panel"><p class="muted">Reading the farm from Solana…</p></section>`;
  let d: Detail;
  try { d = await api<Detail>(`/api/incentives/${farm}`); }
  catch (e) { app.innerHTML = `<section class="panel"><p>${esc(message(e))}</p></section>`; return; }
  const c = d.campaign, me = savedWallet(), sym = esc(c.symbol), y = yearly(c), u = (raw: string) => units(raw, c.decimals);
  app.innerHTML = `
    <section class="page-head"><span class="eyebrow">Incentive · ${state(c)}</span><h1><a href="#/pool/${esc(c.pool)}">${esc(c.name)}</a></h1>
      <p>${weekly(c)}, from ${day(c.start)} to ${day(c.end)}, to the pool's LPs in proportion to their liquidity at the price.</p></section>
    <section class="panel" data-farm="${esc(c.farm)}">
      <div class="summary">
        <div class="stat"><span class="eyebrow">Released</span><div class="value">${u(c.released)} ${sym}</div><div class="sub">of ${u(c.total)} planned</div></div>
        <div class="stat"><span class="eyebrow">Still in the farm</span><div class="value">${u(c.left)} ${sym}</div><div class="sub">the sponsor can take this back</div></div>
        <div class="stat"><span class="eyebrow">LPs earning</span><div class="value">${c.lps}</div><div class="sub">in range, at the last round</div></div>
        <div class="stat"><span class="eyebrow">A year, on all liquidity</span><div class="value">${y ? pct(y) : "n/a"}</div><div class="sub">${c.tvlUsd ? `of ${usd(c.tvlUsd)}; in range earns more` : "no price"}</div></div>
      </div>
      <div class="actions">${d.lps.some((l) => l.owner === me && l.unclaimed !== "0") ? `<button type="button" class="primary" data-act="claim">Claim yours</button>` : ""}${c.open ? `<button type="button" data-act="claim-all">Claim for every LP</button>` : ""}
        ${me === c.admin ? `<button type="button" data-act="stop">Stop and take back the rest</button><button type="button" data-act="delegate">Replace tooLPin's key</button>` : ""}</div>
      <p class="muted" role="status"></p>
    </section>
    <section class="panel"><span class="eyebrow">LPs</span><h2>Who earns, and how much</h2>
      <div class="table-wrap"><table><thead><tr><th>Wallet</th><th class="num">Stake now</th><th class="num">Earned</th><th class="num">To claim</th></tr></thead><tbody>
      ${d.lps.map((l) => `<tr${l.owner === me ? ` class="mine"` : ""}><td><a class="mono" href="#/wallet/${esc(l.owner)}">${esc(short(l.owner))}</a>${l.owner === me ? " (you)" : ""}</td><td class="num">${pct(l.share, 2)}</td><td class="num">${u(l.earned)}</td><td class="num">${u(l.unclaimed)}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">No entries yet: the first round makes them.</td></tr>`}</tbody></table></div>
      ${d.exclude.length ? `<p class="muted">Left out by the sponsor: ${d.exclude.map((a) => acct(a)).join(", ")}. Also left out: wallets no one can sign for (vaults and lockers), as no one could claim for them.</p>` : `<p class="muted">Left out: wallets no one can sign for (vaults and lockers), as no one could claim for them.</p>`}
    </section>
    <section class="panel"><span class="eyebrow">Rounds</span><h2>Every measurement, and what was posted</h2>
      <div class="table-wrap"><table><thead><tr><th>Time, UTC</th><th class="num">Positions found</th><th class="num">LPs</th><th class="num">Stakes changed</th><th>Transactions</th><th>Note</th></tr></thead><tbody>
      ${d.rounds.map((r) => `<tr><td>${new Date(r.at).toISOString().slice(5, 16).replace("T", " ")}</td><td class="num">${r.complete == null ? "n/a" : pct(r.complete, 2)}</td><td class="num">${r.lps}</td><td class="num">${r.posted}</td><td>${r.txs.map((s, i) => tx(s, String(i + 1))).join(" ")}</td><td class="muted">${esc(r.note)}</td></tr>`).join("") || `<tr><td colspan="6" class="muted">No round yet: they run every 10 minutes.</td></tr>`}</tbody></table></div>
    </section>
    <section class="panel"><span class="eyebrow">Accounts</span><h2>Check it on Solana</h2>
      <dl class="kv"><dt>Farm</dt><dd>${acct(c.farm, c.farm)}</dd><dt>Sponsor, the farm's admin</dt><dd>${acct(c.admin, c.admin)}</dd>
        <dt>Stakes set by</dt><dd>${d.delegate ? acct(d.delegate, d.delegate) : "n/a"} (tooLPin's key)${c.delegateOk ? "" : ". <strong>The sponsor has replaced it: tooLPin no longer sets stakes here.</strong>"}</dd>
        <dt>Made by</dt><dd>${tx(c.created, "the sponsor's funding transaction")}, whose memo names the pool and the addresses left out</dd>
        <dt>SOL sent to tooLPin's key</dt><dd>${sol(d.float.sent)}: ${d.float.entries} entries' rent so far, ${sol(BigInt(d.float.rent) * BigInt(d.float.entries) + "")} (back to the sponsor as each closes), and ${sol(d.float.fees)} of fees. ${sol(d.float.left)} left.</dd></dl>
      <p class="muted">${HOW}</p>
    </section>`;
  wireActs(app.querySelector<HTMLElement>("[data-farm]")!, () => renderIncentive(farm));
}
