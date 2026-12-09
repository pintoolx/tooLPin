// Formatting, DOM and fetch helpers shared by the views.
import type { ChainInfo, Flag, PoolKind } from "../lib/types.js";

type Num = number | null | undefined;

/** Element by id. Throws with the id when markup and code disagree, instead of failing later on null. */
export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}
export const app = $("app");
/** A colour token from style.css, as the current theme sets it. */
export const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
/** Where the visitor was before this page, as a hash, so a page can offer the way back to it. */
export const nav = { from: "" };

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
// Every string from the API passes through esc: token names and symbols are user-controlled.
export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c]);
export const ok = (v: Num): v is number => v != null && Number.isFinite(v);
export function usd(v: Num) {
  if (!ok(v)) return "n/a";
  const a = Math.abs(v), s = v < 0 ? "-" : "";
  if (a >= 1e9) return `${s}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${s}$${(a / 1e3).toFixed(1)}K`;
  return `${s}$${a.toLocaleString("en-US", { maximumFractionDigits: a < 100 ? 2 : 0 })}`;
}
export const pct = (v: Num, d = 1) => (ok(v) ? `${(v * 100).toFixed(d)}%` : "n/a");
export const signedPct = (v: Num, d = 2) => (ok(v) ? `${v > 0 ? "+" : ""}${(v * 100).toFixed(d)}%` : "n/a");
export const sig = (v: Num, n = 5) => (ok(v) ? Number(v.toPrecision(n)).toLocaleString("en-US", { maximumSignificantDigits: n }) : "n/a");
export const tone = (v: Num) => (!ok(v) || v === 0 ? "" : v > 0 ? "ok" : "bad");
export const MODEL: Record<PoolKind, string> = { clmm: "Concentrated, ticks", dlmm: "Concentrated, bins", full: "Full range", closed: "Not open to LPs", unknown: "Unknown model" };

export async function api<T>(path: string): Promise<T> {
  const res = await fetch(path);
  const json = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const FLAG_LABEL: Record<Flag["id"], string> = { history: "short history", tvl: "TVL suspect", new: "new" };
// ponytail: asked once per page load and not awaited; pool lists take longer to arrive than this in-memory answer.
let incentivePools = new Set<string>();
fetch("/api/incentives?live=1").then((r) => r.json()).then((a: string[]) => { incentivePools = new Set(a); }).catch(() => {});
export const flags = (p: { flags: Flag[]; address?: string }) => [...p.flags.map((f) => `<span class="chip flag" title="${esc(f.text)}">${FLAG_LABEL[f.id]}</span>`),
  ...(p.address && incentivePools.has(p.address) ? [`<span class="chip accent" title="A sponsor pays this pool's in-range LPs a reward on top of fees.">Incentive</span>`] : [])].join(" ");
export const feeCell = (c: Pick<ChainInfo, "feeRate" | "verified">) => (ok(c.feeRate) ? `${(c.feeRate * 100).toFixed(c.feeRate < 0.001 ? 3 : 2)}%${c.verified === false ? "*" : ""}` : "n/a");

/** Whether US equities are in the regular session right now (holidays not considered). */
export function usSession(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(date).map((p) => [p.type, p.value]));
  const h = Number(parts.hour) + Number(parts.minute) / 60, weekend = parts.weekday === "Sat" || parts.weekday === "Sun";
  return { open: !weekend && h >= 9.5 && h < 16, weekend, label: `${parts.weekday} ${parts.hour}:${parts.minute} New York` };
}
