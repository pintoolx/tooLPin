// How a pool's rating is shown: a letter per question, the fixed scale it was read off, and the figures behind it.
import { DIMENSIONS, GRADES, OVERALL_CUTS, points, SCALES, type Grade, type Rating, type ScaleId } from "../lib/rating.js";
import type { PoolRisk } from "../lib/types.js";
import { esc } from "./util.js";

export const badge = (g: Grade | null, title = "") => `<span class="grade ${g ? `g-${g}` : "none"}"${title ? ` title="${esc(title)}"` : ""}>${g ?? "–"}</span>`;
const show = (v: number, id: ScaleId) => { const u = SCALES[id].unit; return u === "usd" ? `$${v.toFixed(2)}` : `${(v * 100).toFixed(u === "pct2" ? 2 : 0)}%`; };
/** Best first, so sorting a table by it puts S on top; null when the pool is not rated. */
export const rank = (r: Rating | undefined) => (r?.overall ? 5 - GRADES.indexOf(r.overall) : null);

/** One line for a table cell's tooltip. */
export const summary = (r: Rating) => (r.overall
  ? `${r.weakest ? `Weakest: ${DIMENSIONS[r.weakest].name.toLowerCase()}. ` : `${r.why ?? ""} `}${r.dims.map((d) => `${DIMENSIONS[d.id].name} ${d.grade ?? "not graded"}`).join(", ")}.${r.provisional ? ` Provisional: ${r.days} days of history.` : ""}`
  : r.why ?? "Not rated.");

/** A table cell for a pool's overall grade. `r` is missing while the pool has not been rated; `pending` says what happens then. */
export const ratingCell = (r: PoolRisk | undefined, open: boolean, pending: string) => (!open ? "n/a"
  : !r ? `<span class="muted" title="${esc(pending)}">…</span>`
  : r.rating ? `${badge(r.rating.overall, summary(r.rating))}${r.rating.provisional ? `<span title="Provisional: under 30 days of history">*</span>` : ""}`
  : `<span title="${esc(r.why ?? "")}">n/a</span>`);

const LEVEL = { ok: "OK", note: "Note", caution: "Caution", fail: "Fail" };

export function ratingPanel(r: Rating): string {
  const graded = r.dims.filter((d) => d.grade), sum = graded.reduce((t, d) => t + points(d.grade!), 0);
  const read = OVERALL_CUTS.findIndex((c) => sum / graded.length >= c), held = r.overall !== GRADES[read < 0 ? 5 : read];
  const head = r.overall
    ? `<strong>Overall ${r.overall}.</strong> ${r.weakest ? `${sum} of ${graded.length * 5} points from the grades below${held ? (GRADES[read] === "S" && r.overall === "A" ? ", which reads S, but S needs every grade at A or better" : ", held to two letters above the weakest") : ""}. Weakest: ${DIMENSIONS[r.weakest].name.toLowerCase()}.` : esc(r.why ?? "")}${r.provisional ? ` Provisional: only ${r.days} days of history.` : ""}`
    : `<strong>${esc(r.why ?? "Not rated.")}</strong> What could be measured is shown below.`;
  return `<div class="rate-head">${badge(r.overall)}<p>${head}</p><span class="chip ${r.gate === "pass" ? "" : "flag"}">Checks: ${r.gate}</span></div>
    <div class="rate-grid">${r.dims.map((d) => {
      const s = SCALES[d.scale];
      return `<article class="rate"><h3>${badge(d.grade)} ${DIMENSIONS[d.id].name}</h3><p class="muted">${DIMENSIONS[d.id].asks}</p>
        <p class="rate-value">${d.value == null ? "n/a" : show(d.value, d.scale)}<span>${s.name}</span></p>
        ${d.why ? `<p class="muted">Not graded: ${esc(d.why)}</p>` : `<ol class="scale" aria-label="Scale: ${s.higher ? "at least" : "at most"} the figure shown for each grade">${GRADES.map((g, i) => `<li${g === d.grade ? ` class="on"` : ""}><b>${g}</b>${i < 5 ? show(s.cuts[i], d.scale) : s.higher ? "less" : "more"}</li>`).join("")}</ol><p class="scale-note">${s.higher ? "At least the figure shown earns the grade: higher is better." : "At most the figure shown earns the grade: lower is better."}</p>`}
        <dl class="kv">${d.facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl></article>`;
    }).join("")}</div>
    <h3 class="rate-sub">Checks</h3>
    <ul class="checks">${r.checks.map((c) => `<li class="${c.level}"><span class="chip ${c.level === "caution" || c.level === "fail" ? "flag" : ""}">${LEVEL[c.level]}</span>${esc(c.text)}</li>`).join("")}</ul>
    <p class="muted">How to read this. Each grade is read off a fixed scale, printed under it, so it does not change with which other pools are listed. A grade is worth points (S 5, A 4, B 3, C 2, D 1, F 0) and the overall grade is read from their total: with four grades, S from 17 of 20, A from 14, B from 11, C from 8, D from 5. It is never more than two letters above the weakest grade, and S only when every grade is A or better: strengths make up for a soft spot, not for a serious one, because a good yield does not pay back a price that leaves every range. A failed check makes it F whatever the grades: a token that can be frozen under its holders, a TVL figure that cannot be trusted, or a pool so idle that its fees come to under 0.5% a year. A caution does not change it. Pools with under 14 days of history are not rated. Grades describe the last ${r.days} days. They are an opinion formed from past data, not advice and not a forecast.</p>`;
}
