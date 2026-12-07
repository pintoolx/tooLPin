// What makes a pool shareable. A shared link opens a small page that carries the pool's name and grade for the
// preview a chat or a feed draws, then hands the visitor to the pool page with the sharer's amount and range filled
// in. The opening of a position is also served to the Solana Actions specification, version 2.4
// (solana.com/developers/docs/tools/actions), so any client that speaks it can ask for the transaction. tooLPin's
// own pool page is such a client. Whether a feed unfurls an action into buttons is the feed's and the wallets' doing.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { HttpError } from "./cg.js";
import * as data from "./data.js";
import { openable, prepareOpen } from "./open.js";

const WIDTHS = [1, 2, 5, 10, 20];
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (v: number) => (v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(0)}`);
const sig = (v: number) => String(Number(v.toPrecision(4)));
/** The settings a shared link may carry, and nothing else of what it was given. */
const kept = (q: Record<string, string>) => new URLSearchParams(Object.entries(q).filter(([k, v]) => ["amount", "pay", "width"].includes(k) && /^[\w.]{1,44}$/.test(v)));

async function facts(address: string) {
  const [p, r] = await Promise.all([data.pool(address), data.rated(address).catch(() => null)]);
  const venue = p.chain.venue ?? p.dex.name, grade = r?.rating?.overall ?? null;
  return {
    p, venue, grade, title: `${p.name} on ${venue}${grade ? `: LP rating ${grade}` : ""}`,
    line: [grade ? null : "Not rated yet", p.feeApr24h != null ? `Fee yield ${(p.feeApr24h * 100).toFixed(0)}% a year at today's volume` : null, `${money(p.tvlUsd)} in the pool`].filter(Boolean).join(", "),
  };
}

// The preview image is drawn in the site's own type and colours. The two weights are static cuts of the site's
// Space Grotesk (SIL Open Font License), since the renderer does not read variable fonts.
const ASSETS = new URL("../../web/assets/", import.meta.url);
const LOGO = `data:image/svg+xml;base64,${readFileSync(new URL("toolpinMark.svg", ASSETS)).toString("base64")}`;
const FONTS = ["space-grotesk-500.ttf", "space-grotesk-700.ttf"].map((f) => fileURLToPath(new URL(f, ASSETS)));
/** Each grade's badge, as on the site: fill, then ink. */
const BADGES: Record<string, [string, string]> = { S: ["#2050f2", "#fff"], A: ["#d6efe0", "#1f7a4d"], B: ["#e1e8fd", "#2050f2"], C: ["#fdf0cf", "#6b4a00"], D: ["#fbdfcf", "#8a3500"], F: ["#f6e4e6", "#d0263a"] };
const drawn = new Map<string, { png: Buffer; at: number }>();

/** A pool's preview image: name, venue, grade, fee yield and size. Drawn when first asked for and kept ten minutes. */
export async function shareImage(address: string): Promise<Buffer> {
  const hit = drawn.get(address);
  if (hit && Date.now() - hit.at < 600_000) return hit.png;
  const { p, venue, grade } = await facts(address), [fill, ink] = BADGES[grade ?? ""] ?? ["none", "#4c5870"];
  const name = p.name.length > 28 ? `${p.name.slice(0, 27)}…` : p.name, size = Math.min(64, Math.floor(1240 / name.length));
  const text = (x: number, y: number, px: number, weight: number, color: string, s: string, end = false) =>
    `<text x="${x}" y="${y}" font-size="${px}" font-weight="${weight}" fill="${color}"${end ? ' text-anchor="end"' : ""}>${esc(s)}</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" font-family="Space Grotesk">
<rect width="1200" height="630" fill="#e4eaf2"/>
<rect x="36" y="44" width="1128" height="558" rx="28" fill="#0e0f28"/><rect x="36" y="36" width="1128" height="558" rx="28" fill="#edf1f7" stroke="#0e0f28" stroke-width="3"/>
<image href="${LOGO}" x="88" y="80" width="65" height="54"/><text x="166" y="124" font-size="44" font-weight="700" fill="#2050F2" letter-spacing="-0.9">tooLPin</text>
${text(1112, 116, 26, 500, "#4c5870", "Solana liquidity pools, rated for LPs", true)}
${grade ? `<rect x="88" y="204" width="230" height="230" rx="40" fill="#0e0f28"/>` : ""}<rect x="88" y="196" width="230" height="230" rx="40" fill="${fill}" stroke="#0e0f28" stroke-width="5"${grade ? "" : ' stroke-dasharray="14 10"'}/>
<text x="203" y="${grade ? 364 : 324}" font-size="${grade ? 150 : 40}" font-weight="700" fill="${ink}" text-anchor="middle">${grade ?? "Not rated"}</text>
${text(366, 232, 24, 500, "#4c5870", venue)}
${text(366, 246 + size, size, 700, "#0e0f28", name)}
${text(366, 362, 30, 700, grade ? "#2050f2" : "#4c5870", grade ? `LP rating ${grade}` : "Not rated yet")}
${text(366, 404, 28, 500, "#0e0f28", p.feeApr24h != null ? `Fee yield ${(p.feeApr24h * 100).toFixed(0)}% a year at today's volume` : "No fee yield measured today")}
${text(366, 442, 28, 500, "#0e0f28", `${money(p.tvlUsd)} in the pool`)}
${text(88, 556, 22, 700, "#0e0f28", "Profitability · Income stability · Price risk · Flow quality")}
${text(1112, 556, 22, 700, "#4c5870", "Data by CoinGecko API", true)}
</svg>`;
  const png = new Resvg(svg, { font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: "Space Grotesk" } }).render().asPng();
  // ponytail: a plain map with the oldest dropped past 500 pools; the site lists fewer than 700.
  if (drawn.size >= 500) drawn.delete(drawn.keys().next().value!);
  drawn.set(address, { png, at: Date.now() });
  return png;
}

/** The page behind a shared link: the preview's tags, then on to the pool page. */
export async function sharePage(address: string, q: Record<string, string>, origin: string): Promise<string> {
  const { title, line, grade } = await facts(address), query = kept(q).toString();
  const to = `/#/pool/${address}${query ? `?${query}` : ""}`, image = `${origin}/og/${address}.png`;
  const text = `${line}. Check the rating, backtest a range, and open a position that tooLPin prepares and simulates and you sign. Data by CoinGecko API.`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · tooLPin</title><meta name="description" content="${esc(text)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="tooLPin"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(text)}">
<meta property="og:image" content="${esc(image)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:url" content="${esc(`${origin}/p/${address}${query ? `?${query}` : ""}`)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(text)}"><meta name="twitter:image" content="${esc(image)}">
<script>location.replace(${JSON.stringify(to).replace(/</g, "\\u003c")})</script></head>
<body><p><a href="${esc(to)}">${esc(title)}</a></p><p>${esc(text)}</p></body></html>`;
}

/** What an Actions client shows before asking for the transaction. */
export async function actionGet(address: string, q: Record<string, string>, origin: string) {
  const { p, venue, title, line, grade } = await facts(address), can = !!p.chain.program && openable(p.chain.program);
  const href = (amount: string, pay: string, width: string) => `/api/actions/open/${address}?amount=${amount}&pay=${pay}&width=${width}`;
  const tokens = [p.quote, p.base], given = kept(q), pay = tokens.find((t) => t.mint === given.get("pay")) ?? tokens[0];
  const amount = Number(given.get("amount")), width = WIDTHS.includes(Number(given.get("width"))) ? Number(given.get("width")) : 5;
  return {
    type: "action", icon: `${origin}/og/${address}.png`, title, label: can ? "Open a position" : "Not available here",
    description: `${line}. Opens a liquidity position from one token: part is swapped in the pool itself, the rest goes into a range around the price. tooLPin prepares the transaction and has Solana simulate it; you sign it in your own wallet. Data by CoinGecko API.`,
    ...(can ? {} : { disabled: true, error: { message: `Opening a position is not prepared for ${venue} yet. Open the pool on the venue's own site.` } }),
    links: { actions: !can ? [] : [
      // The amount and range the sharer suggested, as one button, then the visitor's own.
      ...(amount > 0 ? [{ type: "transaction", label: `Open with ${sig(amount)} ${pay.symbol}, ±${width}%`, href: href(String(amount), pay.mint, String(width)) }] : []),
      { type: "transaction", label: "Open a position", href: href("{amount}", "{pay}", "{width}"), parameters: [
        { name: "amount", type: "number", label: "Amount to put in", required: true, min: 0 },
        { name: "pay", type: "select", label: "Pay with", required: true, options: tokens.map((t) => ({ label: t.symbol, value: t.mint, selected: t === pay })) },
        { name: "width", type: "select", label: "Range around the price", required: true, options: WIDTHS.map((w) => ({ label: `±${w}%`, value: String(w), selected: w === width })) },
      ] },
    ] },
  };
}

/**
 * The transaction for the wallet `account`, in the shape the specification asks for, with what the simulation did
 * beside it for a client that can show more than a line. `signer` is the page's own key for the position's mint;
 * a client that sends none gets the transaction with that signature already on it.
 */
export async function actionPost(address: string, q: Record<string, string>, account: unknown) {
  if (!data.isAddress(account)) throw new HttpError(400, "Send the wallet's address as account.");
  const o = await prepareOpen(address, account, { pay: q.pay, amount: Number(q.amount), widthPct: q.width ? Number(q.width) : 5, signer: data.isAddress(q.signer) ? q.signer : undefined });
  const p = await data.pool(address), name = (mint: string) => [p.base, p.quote].find((t) => t.mint === mint)?.symbol ?? "tokens";
  const paid = o.paid[0] > 0 ? `${sig(o.paid[0])} ${name(o.mintA)}` : `${sig(o.paid[1])} ${name(o.mintB)}`;
  return {
    type: "transaction", transaction: o.transaction, open: o,
    message: `Opens a ${p.name} position on ${o.venue} from ${paid}${o.range ? `, range ${sig(o.range[0])} to ${sig(o.range[1])} ${name(o.mintB)} per ${name(o.mintA)}` : ", across every price"}. Simulated on Solana: ${(Math.max(0, o.cost) * 100).toFixed(2)}% goes to the swap's fee and price impact.${o.note ? ` ${o.note}` : ""}`,
  };
}
