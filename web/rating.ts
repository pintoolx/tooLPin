// How a pool's rating is shown: a letter per question, the fixed scale it was read off, and the figures behind it.
import { DIMENSIONS, GRADES, SCALES, type Grade, type Rating, type ScaleId } from "../lib/rating.js";
import { esc } from "./util.js";

export const badge = (g: Grade | null, title = "") => `<span class="grade ${g ? `g-${g}` : "none"}"${title ? ` title="${esc(title)}"` : ""}>${g ?? "–"}</span>`;
const show = (v: number, id: ScaleId) => { const u = SCALES[id].unit; return u === "usd" ? `$${v.toFixed(2)}` : `${(v * 100).toFixed(u === "pct2" ? 2 : 0)}%`; };
/** Best first, so sorting a table by it puts S on top; null when the pool is not rated. */
export const rank = (r: Rating | undefined) => (r?.overall ? 5 - GRADES.indexOf(r.overall) : null);

/** One line for a table cell's tooltip. */
export const summary = (r: Rating) => (r.overall
  ? `${r.weakest ? `Weakest: ${DIMENSIONS[r.weakest].name.toLowerCase()}. ` : `${r.why ?? ""} `}${r.dims.map((d) => `${DIMENSIONS[d.id].name} ${d.grade ?? "not graded"}`).join(", ")}.${r.provisional ? ` Provisional: ${r.days} days of history.` : ""}`
  : r.why ?? "Not rated.");

const LEVEL = { ok: "OK", note: "Note", caution: "Caution", fail: "Fail" };

export function ratingPanel(r: Rating): string {
  const head = r.overall
    ? `<strong>Overall ${r.overall}.</strong> ${r.weakest ? `The second-weakest of the four grades below, held to one letter above the weakest, which is ${DIMENSIONS[r.weakest].name.toLowerCase()}.` : esc(r.why ?? "")}${r.provisional ? ` Provisional: only ${r.days} days of history.` : ""}`
    : `<strong>${esc(r.why ?? "Not rated.")}</strong> What could be measured is shown below.`;
  return `<div class="rate-head">${badge(r.overall)}<p>${head}</p><span class="chip ${r.gate === "pass" ? "" : "flag"}">Safety checks: ${r.gate}</span></div>
    <div class="rate-grid">${r.dims.map((d) => {
      const s = SCALES[d.scale];
      return `<article class="rate"><h3>${badge(d.grade)} ${DIMENSIONS[d.id].name}</h3><p class="muted">${DIMENSIONS[d.id].asks}</p>
        <p class="rate-value">${d.value == null ? "n/a" : show(d.value, d.scale)}<span>${s.name}</span></p>
        ${d.why ? `<p class="muted">Not graded: ${esc(d.why)}</p>` : `<ol class="scale" aria-label="Scale: ${s.higher ? "at least" : "at most"} the figure shown for each grade">${GRADES.map((g, i) => `<li${g === d.grade ? ` class="on"` : ""}><b>${g}</b>${i < 5 ? show(s.cuts[i], d.scale) : s.higher ? "less" : "more"}</li>`).join("")}</ol><p class="scale-note">${s.higher ? "At least the figure shown earns the grade: higher is better." : "At most the figure shown earns the grade: lower is better."}</p>`}
        <dl class="kv">${d.facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl></article>`;
    }).join("")}</div>
    <h3 class="rate-sub">Safety checks</h3>
    <ul class="checks">${r.checks.map((c) => `<li class="${c.level}"><span class="chip ${c.level === "caution" || c.level === "fail" ? "flag" : ""}">${LEVEL[c.level]}</span>${esc(c.text)}</li>`).join("")}</ul>
    <p class="muted">How to read this. Each grade is read off a fixed scale, printed under it, so it does not change with which other pools are listed. Nothing is averaged: the overall grade is the second-weakest of the four, and never more than one letter above the weakest. One soft spot is forgiven; a serious one is not, because a good yield does not make up for a price that leaves every range. A failed safety check caps it at F; a caution does not change it. Pools with under 14 days of history are not rated. Grades describe the last ${r.days} days. They are an opinion formed from past data, not advice and not a forecast.</p>`;
}
