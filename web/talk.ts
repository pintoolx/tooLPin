// Pool threads: the posts under a pool, and every pool's posts in one feed (#/talk). Posting needs a wallet that signs
// a short message once; the server then stamps each post with that wallet's position in the pool, read from Solana.
import type { Post, Stamp, TalkMe } from "../lib/types.js";
import { $, api, app, esc, message } from "./util.js";
import { inWallet, savedWallet, signText } from "./wallet.js";

type Talk = { me: TalkMe; posts: Post[] };
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const RULES = "Plain text, up to 500 characters, no links. Posts are their authors' own views, not advice; tooLPin may hide any post, and a post reported by three wallets folds until a moderator looks.";

async function post<T>(path: string, body: object = {}): Promise<T> {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const d = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(d.error ?? `HTTP ${res.status}`);
  return d;
}

export const ago = (t: number) => {
  const s = (Date.now() - t) / 1000;
  return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
};
const stampText = (s: Stamp) => !s.checked ? "position not checked on this venue" : !s.held ? "no position in this pool"
  : `LP in this pool, ${s.band}${s.range === "in" ? ", in range" : s.range === "out" ? ", out of range" : ""}`;

function postHtml(p: Post, me: TalkMe, withPool: boolean) {
  const held = p.stamp.checked && p.stamp.held;
  const text = p.text == null ? "" : `<p class="post-text">${esc(p.text)}</p>`;
  const body = p.hidden ? `<p class="muted">${esc(p.hidden)}</p>${me.admin ? text : ""}`
    : p.collapsed && !me.admin ? `<details><summary class="muted">Folded after reports from three wallets. Show it anyway</summary>${text}</details>` : text;
  const acts = [
    me.wallet && !p.mine && !p.hidden ? `<button type="button" data-act="report">Report</button>` : "",
    p.mine && !p.hidden ? `<button type="button" data-act="delete">Delete</button>` : "",
    me.admin ? `<button type="button" data-act="${p.hidden ? "show" : "hide"}">${p.hidden ? "Show again" : "Hide"}</button><button type="button" data-act="ban">Ban this wallet</button>` : "",
  ].join("");
  return `<article class="post" data-id="${esc(p.id)}" data-wallet="${esc(p.wallet)}">
    ${withPool ? `<p class="post-pool"><a href="#/pool/${esc(p.pool)}"><strong>${esc(p.name)}</strong></a> <span class="chip">${esc(p.venue)}</span>${p.grade ? ` <span class="chip">Grade ${esc(p.grade)}</span>` : ""}</p>` : ""}
    <p class="post-head"><span class="mono">${esc(short(p.wallet))}</span> · <time datetime="${new Date(p.at).toISOString()}" title="${esc(new Date(p.at).toUTCString())}">${ago(p.at)}</time>
      <span class="chip${held ? " accent" : ""}" title="Read from Solana by tooLPin when this was posted">${esc(stampText(p.stamp))}, when posted</span></p>
    ${body}${acts ? `<div class="post-acts">${acts}</div>` : ""}</article>`;
}

/** Report, delete, and a moderator's hide, show and ban, on any list of posts; `again` paints the list anew. */
function wireActs(list: HTMLElement, again: () => void) {
  list.onclick = async (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-act]"), el = b?.closest<HTMLElement>(".post");
    if (!b || !el) return;
    const act = b.dataset.act!, ask: Record<string, string> = { delete: "Delete this post?", ban: "Ban this wallet from posting? Its posts are hidden too.", report: "Report this post to the moderator?" };
    if (ask[act] && !confirm(ask[act])) return;
    b.disabled = true;
    try {
      if (act === "ban") await post("/api/talk/ban", { wallet: el.dataset.wallet });
      else await post(`/api/talk/${el.dataset.id}/${act}`, act === "hide" ? { reason: prompt("Why? Shown in place of the post.", "Hidden by a moderator.") ?? "" } : {});
      again();
    } catch (err) { b.disabled = false; b.insertAdjacentHTML("afterend", ` <span class="muted" role="status">${esc(message(err))}</span>`); }
  };
}

async function signIn(owner: string) {
  const { nonce, text } = await post<{ nonce: string; text: string }>("/api/talk/challenge", { wallet: owner });
  const signature = await signText(owner, text);
  await post("/api/talk/session", { nonce, signature: btoa(String.fromCharCode(...signature)) });
}

/** The thread at the foot of a pool's page. */
export const talkPanel = () => `<section class="panel" id="talk"><span class="eyebrow">Talk</span><h2>What people say about this pool</h2>
  <p class="muted">Beside each post, tooLPin shows the author's position in this pool, read from Solana when it was posted. ${RULES}</p>
  <div id="talk-compose"></div><div id="talk-list" class="posts"><p class="muted">Loading posts…</p></div>
  <p><a href="#/talk">Posts from every pool</a></p></section>`;

export async function wireTalk(pool: string, closed = false) {
  const here = () => location.hash.startsWith(`#/pool/${pool}`);
  async function paint() {
    let t: Talk;
    try { t = await api<Talk>(`/api/talk?pool=${pool}`); } catch (e) { if (here()) $("talk-list").innerHTML = `<p class="muted">Could not load posts: ${esc(message(e))}</p>`; return; }
    if (!here()) return;
    $("talk-list").innerHTML = t.posts.map((p) => postHtml(p, t.me, false)).join("") || `<p class="muted">No posts yet.${closed ? "" : " Be the first: LPs in this pool get a stamp that says so."}</p>`;
    compose(t.me);
  }
  function compose(me: TalkMe) {
    const box = $("talk-compose"), owner = savedWallet();
    if (me.readonly) { box.innerHTML = `<p class="muted">Posting is paused for now. Reading still works.</p>`; return; }
    if (!me.wallet) {
      const apps = owner ? null : inWallet(location.href);
      box.innerHTML = owner
        ? `<div class="actions"><button type="button" class="primary" id="talk-signin">Sign in as ${esc(short(owner))} to post</button></div>
           <p class="muted" id="talk-status" role="status">Your wallet signs a short message: no transaction, no fee. Your address and your position in each pool you post in, as a size band, then show beside your posts. Hardware wallets cannot sign messages yet.</p>`
        : `<p class="muted">${apps ? `This browser holds no wallet. To post, open this page in ${apps}.` : `<a href="#/wallet">Connect a wallet</a> to post.`} Reading needs nothing.</p>`;
      if (owner) $("talk-signin").onclick = async () => {
        ($("talk-signin") as HTMLButtonElement).disabled = true;
        try { await signIn(owner); paint(); }
        catch (e) { ($("talk-signin") as HTMLButtonElement).disabled = false; $("talk-status").textContent = `Not signed in: ${message(e)}`; }
      };
      return;
    }
    box.innerHTML = `<form id="talk-form" class="talk-form"><label class="field"><span class="eyebrow">Post as ${esc(short(me.wallet))}</span>
        <textarea name="text" rows="3" maxlength="500" required placeholder="What should an LP here know?"></textarea></label>
      <div class="actions"><button type="submit" class="primary">Post</button><button type="button" class="secondary" id="talk-out">Sign out</button></div>
      <p class="muted" id="talk-status" role="status"></p></form>`;
    const form = $("talk-form") as HTMLFormElement;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const button = form.querySelector("button[type=submit]") as HTMLButtonElement;
      button.disabled = true; $("talk-status").textContent = "Reading your position in this pool from Solana…";
      try { await post("/api/talk", { pool, text: (form.elements.namedItem("text") as HTMLTextAreaElement).value }); paint(); }
      catch (err) { button.disabled = false; $("talk-status").textContent = `Not posted: ${message(err)}`; }
    };
    $("talk-out").onclick = async () => { await post("/api/talk/signout").catch(() => null); paint(); };
  }
  wireActs($("talk-list"), paint);
  await paint();
}

/** Every pool's posts, newest first (#/talk). */
export async function renderTalk() {
  const owner = savedWallet();
  app.innerHTML = `
    <section class="page-head">
      <span class="eyebrow">Talk</span>
      <h1>What LPs <span>are saying.</span></h1>
      <p>The newest posts from every pool's thread. Each carries its author's position in that pool, read from Solana by tooLPin when it was posted, so you can tell talk from people with money in the pool. To post, open a pool and sign in with your wallet at the foot of its page.</p>
    </section>
    <section class="panel">${owner ? `<label class="field check"><input type="checkbox" id="talk-mine"> Only pools ${esc(short(owner))} holds</label>` : ""}<div id="talk-feed" class="posts"><p class="muted">Loading posts…</p></div><p class="muted">${RULES}</p></section>`;
  let held: Set<string> | null = null;
  const here = () => location.hash.startsWith("#/talk");
  async function paint() {
    const feed = $("talk-feed");
    try {
      const t = await api<Talk>("/api/talk"), mine = owner && (document.getElementById("talk-mine") as HTMLInputElement | null)?.checked;
      if (mine && !held) {
        feed.innerHTML = `<p class="muted">Reading the wallet's positions from Solana…</p>`;
        held = new Set((await api<{ positions: { pool: { address: string } }[] }>(`/api/wallet/${owner}`)).positions.map((p) => p.pool.address));
      }
      if (!here()) return;
      const list = mine ? t.posts.filter((p) => held!.has(p.pool)) : t.posts;
      feed.innerHTML = list.map((p) => postHtml(p, t.me, true)).join("") || `<p class="muted">${mine ? "No posts yet in the pools this wallet holds." : "No posts yet. Open a pool and start its thread."}</p>`;
    } catch (e) { if (here()) feed.innerHTML = `<p class="muted">Could not load posts: ${esc(message(e))}</p>`; }
  }
  document.getElementById("talk-mine")?.addEventListener("change", paint);
  wireActs($("talk-feed"), paint);
  await paint();
}
