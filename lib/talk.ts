// Pool threads. A post is plain text under one pool, by a wallet that proved it holds its key by signing a short
// message, and carries a stamp: that wallet's position in the pool as the server read it from Solana when posting.
// Everything is one append-only file of JSON lines in DATA_DIR (a volume on Railway), read at start. Each post, hide,
// report and ban is a line, so the file is also the moderation log. Nonces, sessions' rate limits: memory only.
import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HttpError } from "./cg.js";
import { unb58 } from "./chain.js";
import { gradeOf, isAddress, stamp } from "./data.js";
import type { Post, Stamp, TalkMe } from "./types.js";

const DIR = process.env.DATA_DIR || fileURLToPath(new URL("../../data/", import.meta.url));
mkdirSync(DIR, { recursive: true });
const FILE = join(DIR, "talk.jsonl");
// The key that signs session cookies, made once and kept beside the posts, so a deploy signs nobody out.
const KEY = (() => { const f = join(DIR, "talk.key"); try { return readFileSync(f); } catch { const k = randomBytes(32); writeFileSync(f, k, { mode: 0o600 }); return k; } })();
const ADMINS = new Set((process.env.TALK_ADMINS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const readonly = () => process.env.TALK === "readonly"; // a switch for a spam wave: reading goes on
const MINUTE = 60000, DAY = 86400000, TTL = 10 * MINUTE, SESSION_DAYS = 7;

type Line =
  | { t: "post"; id: string; at: number; pool: string; name: string; venue: string; wallet: string; text: string; stamp: Stamp }
  | { t: "hide" | "show" | "report"; id: string; at: number; by: string; reason?: string }
  | { t: "ban"; wallet: string; at: number; by: string };
type Kept = Extract<Line, { t: "post" }> & { hidden: string | null; reporters: Set<string> };
const posts = new Map<string, Kept>(), banned = new Set<string>();
function apply(l: Line) {
  if (l.t === "post") return void posts.set(l.id, { ...l, hidden: null, reporters: new Set() });
  if (l.t === "ban") return void banned.add(l.wallet);
  const p = posts.get(l.id);
  if (p) l.t === "hide" ? (p.hidden = l.reason || "Hidden by a moderator.") : l.t === "show" ? (p.hidden = null) : p.reporters.add(l.by);
}
for (const s of (() => { try { return readFileSync(FILE, "utf8").split("\n"); } catch { return []; } })()) {
  try { if (s) apply(JSON.parse(s)); } catch { /* a line cut short by a crash */ }
}
const write = (l: Line) => { appendFileSync(FILE, JSON.stringify(l) + "\n"); apply(l); };

// Sessions: a cookie the page's scripts cannot read, holding the wallet, an expiry and their HMAC.
const mac = (s: string) => createHmac("sha256", KEY).update(s).digest("base64url");
function session(req: IncomingMessage): string | null {
  const [wallet, exp, sig] = (/(?:^|;\s*)talk=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ?? "").split(".");
  if (!wallet || !sig || !(Number(exp) > Date.now())) return null;
  const want = Buffer.from(mac(`${wallet}.${exp}`)), got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got) ? wallet : null;
}
function cookie(wallet: string | null, secure: boolean) {
  const exp = Date.now() + SESSION_DAYS * DAY, tail = `; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  return wallet ? `talk=${wallet}.${exp}.${mac(`${wallet}.${exp}`)}; Max-Age=${SESSION_DAYS * 86400}${tail}` : `talk=; Max-Age=0${tail}`;
}

// Sign-in: the server writes the text, the wallet signs it, and the server checks the signature against its own copy.
const challenges = new Map<string, { wallet: string; text: string; at: number }>();
function challenge(wallet: string, host: string) {
  for (const [n, c] of challenges) if (Date.now() - c.at > TTL) challenges.delete(n);
  if (challenges.size > 5000) throw new HttpError(503, "Too many sign-ins at once. Try again in a minute.");
  const nonce = randomBytes(12).toString("hex"), at = Date.now();
  const text = `tooLPin: sign in to post in pool threads.\n\nSite: ${host}\nWallet: ${wallet}\nNonce: ${nonce}\nIssued: ${new Date(at).toISOString()}\n\nSigning proves you hold this wallet. It sends no transaction and costs nothing.`;
  challenges.set(nonce, { wallet, text, at });
  return { nonce, text };
}
const SPKI = Buffer.from("302a300506032b6570032100", "hex"); // DER header of an Ed25519 public key
export function checkSignature(wallet: string, text: string, signature: Buffer) {
  try { return signature.length === 64 && verify(null, Buffer.from(text), createPublicKey({ key: Buffer.concat([SPKI, unb58(wallet)]), format: "der", type: "spki" }), signature); }
  catch { return false; }
}

const hits = new Map<string, number[]>();
function limit(key: string, n: number, ms: number, why: string) {
  const now = Date.now(), list = (hits.get(key) ?? []).filter((t) => now - t < ms);
  if (list.length >= n) throw new HttpError(429, why);
  list.push(now); hits.set(key, list);
  if (hits.size > 20000) for (const [k, v] of hits) if (now - v[v.length - 1] > DAY) hits.delete(k);
}

// Plain text only. Links are how scams spread in comment threads, so anything shaped like one is refused, after
// folding look-alike characters and removing invisible ones, which are used to disguise addresses.
const LINK = /https?:|www\.|[\p{L}\p{N}_-]{2,}\.\p{L}{2,}/iu;
export function clean(raw: unknown): string {
  const text = String(raw ?? "").normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n]/gu, "")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) throw new HttpError(400, "Write something to post.");
  if ([...text].length > 500) throw new HttpError(400, "A post is at most 500 characters.");
  if (text.split("\n").length > 12) throw new HttpError(400, "A post is at most 12 lines.");
  if (LINK.test(text)) throw new HttpError(400, "Posts cannot carry links or anything shaped like a web address (name.tld).");
  return text;
}

function view(p: Kept, me: string | null): Post {
  const hidden = p.hidden ?? (banned.has(p.wallet) ? "Its wallet can no longer post here." : null), admin = !!me && ADMINS.has(me);
  return { id: p.id, at: p.at, pool: p.pool, name: p.name, venue: p.venue, wallet: p.wallet, stamp: p.stamp, text: hidden && !admin ? null : p.text,
    hidden, collapsed: p.reporters.size >= 3, grade: gradeOf(p.pool), mine: p.wallet === me };
}

/** The /api/talk routes. `read` gives the request's JSON body; `origin` is the site's own, as the visitor reached it. */
export async function talk(req: IncomingMessage, path: string, q: Record<string, string>, origin: string, read: () => Promise<Record<string, unknown>>): Promise<{ json: unknown; cookie?: string }> {
  const me = session(req), admin = !!me && ADMINS.has(me), who: TalkMe = { wallet: me, admin, readonly: readonly() };
  if (req.method === "GET" && path === "/api/talk") {
    if (q.pool && !isAddress(q.pool)) throw new HttpError(400, "Not a Solana address.");
    const list = [...posts.values()].filter((p) => !q.pool || p.pool === q.pool).sort((a, b) => b.at - a.at).slice(0, q.pool ? 200 : 100);
    return { json: { me: who, posts: list.map((p) => view(p, me)) } };
  }
  if (req.method !== "POST") throw new HttpError(405, "Method not allowed.");
  // Every write comes from this site's own pages, so another site cannot post as a signed-in visitor.
  if (req.headers.origin !== origin) throw new HttpError(403, "Posting works from tooLPin's own pages only.");
  const b = await read(), secure = origin.startsWith("https:");
  const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0].trim();
  if (path === "/api/talk/challenge") {
    if (!isAddress(b.wallet)) throw new HttpError(400, "Not a Solana address.");
    limit(`ip:${ip}`, 10, MINUTE, "Too many sign-ins from here. Try again in a minute.");
    return { json: challenge(b.wallet, new URL(origin).host) };
  }
  if (path === "/api/talk/session") {
    const c = challenges.get(String(b.nonce)); challenges.delete(String(b.nonce));
    if (!c || Date.now() - c.at > TTL) throw new HttpError(400, "This sign-in has expired. Start it again.");
    if (!checkSignature(c.wallet, c.text, Buffer.from(String(b.signature ?? ""), "base64"))) throw new HttpError(401, "The signature does not match this wallet.");
    return { json: { wallet: c.wallet, admin: ADMINS.has(c.wallet), readonly: readonly() } satisfies TalkMe, cookie: cookie(c.wallet, secure) };
  }
  if (path === "/api/talk/signout") return { json: { wallet: null, admin: false, readonly: readonly() } satisfies TalkMe, cookie: cookie(null, secure) };
  if (!me) throw new HttpError(401, "Sign in with your wallet first.");
  if (path === "/api/talk") {
    if (readonly()) throw new HttpError(403, "Posting is paused for now. Reading still works.");
    if (banned.has(me)) throw new HttpError(403, "This wallet can no longer post here.");
    if (!isAddress(b.pool)) throw new HttpError(400, "Not a Solana address.");
    const text = clean(b.text);
    if ([...posts.values()].filter((p) => p.wallet === me && Date.now() - p.at < DAY).length >= 20) throw new HttpError(429, "A wallet can post 20 times a day.");
    limit(`w:${me}`, 1, 30000, "One post every 30 seconds.");
    limit("all", 30, MINUTE, "Many posts are arriving right now. Try again in a minute.");
    const s = await stamp(me, b.pool);
    const line = { t: "post" as const, id: randomBytes(6).toString("base64url"), at: Date.now(), pool: b.pool, name: s.name, venue: s.venue, wallet: me, text, stamp: s.stamp };
    write(line);
    return { json: view(posts.get(line.id)!, me) };
  }
  if (path === "/api/talk/ban") {
    if (!admin) throw new HttpError(403, "Only a moderator can do that.");
    if (!isAddress(b.wallet)) throw new HttpError(400, "Not a Solana address.");
    write({ t: "ban", wallet: b.wallet, at: Date.now(), by: me });
    return { json: { ok: true } };
  }
  const m = path.match(/^\/api\/talk\/([\w-]{8})\/(report|hide|show|delete)$/), p = m && posts.get(m[1]);
  if (!m || !p) throw new HttpError(404, "No such post.");
  const act = m[2];
  if (act === "report") {
    if (p.wallet === me) throw new HttpError(400, "You cannot report your own post. Delete it instead.");
    if (!p.reporters.has(me)) write({ t: "report", id: p.id, at: Date.now(), by: me });
  } else if (act === "delete") {
    if (p.wallet !== me) throw new HttpError(403, "Only its author can delete a post.");
    write({ t: "hide", id: p.id, at: Date.now(), by: me, reason: "Deleted by its author." });
  } else {
    if (!admin) throw new HttpError(403, "Only a moderator can do that.");
    write(act === "hide" ? { t: "hide", id: p.id, at: Date.now(), by: me, reason: String(b.reason || "").slice(0, 200) || undefined } : { t: "show", id: p.id, at: Date.now(), by: me });
  }
  return { json: view(posts.get(p.id)!, me) };
}
