/* ClearYield frontend — vanilla JS, Lightweight Charts (price) + Chart.js (everything else). */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const state = { stockRequest: 0, meta: null, ticker: null, period: "1y", bars: "day", stock: null, lw: [], charts: {}, lastScreen: null };

const CSS = getComputedStyle(document.documentElement);
const C = (n) => CSS.getPropertyValue(n).trim();
const PALETTE = ["#f2b84b", "#4fb3bf", "#a78bfa", "#3fb68b", "#ef5b5b", "#f472b6", "#60a5fa", "#fb923c", "#94a3b8", "#22d3ee"];
const tint = (token, alpha) => C(token) + alpha; // tokens are #rrggbb, so this adds transparency
Chart.defaults.color = C("--muted");
Chart.defaults.borderColor = C("--line");
Chart.defaults.font.family = "IBM Plex Sans, system-ui, -apple-system, Segoe UI, sans-serif";
// A line without a fill colour of its own takes its line colour, so its square in the legend and the hover is filled
// with that colour, not white (a line that fills an area sets its own)
Chart.defaults.datasets.line.backgroundColor = (ctx) => ctx.dataset.borderColor;

/* ---------------------------------------------------------------- helpers */
async function api(path, opts = {}) {
  const o = { ...opts };
  if (o.body && typeof o.body !== "string") { o.body = JSON.stringify(o.body); o.headers = { "Content-Type": "application/json" }; }
  let r;
  try { r = await fetch(path, o); } catch (e) {
    if (e?.name === "AbortError") throw e;
    wentOffline();
    throw new Error("Can't reach ClearYield. Check your connection: this page reloads itself when it's back.");
  }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && j.signIn) location.href = "/login"; // the session ended
  if (!r.ok) throw new Error(typeof j.detail === "string" ? j.detail : r.status === 422 ? "Please check the values you entered." : `Request failed (${r.status})`);
  return j;
}
// Lost the app (no network, or it's restarting): ask again every few seconds, and draw the page again once it answers
let offlineTimer = null;
function wentOffline() {
  if (offlineTimer) return;
  offlineTimer = setInterval(async () => {
    try { const r = await fetch("/api/meta"); if (!r.ok && r.status !== 401) return; } catch { return; }
    clearInterval(offlineTimer); offlineTimer = null;
    toast("Back online"); window.dispatchEvent(new Event("hashchange"));
  }, 4000);
}
// A comma in a number box is a decimal point ("0,3"): Chrome drops it otherwise, and 0,3 shares became 3. One that
// could mean thousands ("1,000") is asked for again rather than guessed.
document.addEventListener("beforeinput", (e) => {
  const el = e.target;
  if (el?.type === "number" && el.dataset.unclear) { e.preventDefault(); return; }  // the rest of a number that wasn't clear
  if (el?.type !== "number" || !e.data || !e.data.includes(",")) return;
  e.preventDefault();
  if (e.data === ",") {
    if (el.value.includes(".")) { unclear(el, `${el.value},`); el.dataset.unclear = "1"; setTimeout(() => { delete el.dataset.unclear; }, 2500); return; }
    el.dataset.comma = "1"; document.execCommand("insertText", false, ".");
  } else fromPaste(el, e.data);
});
document.addEventListener("paste", (e) => {
  const el = e.target, t = e.clipboardData?.getData("text")?.trim() || "";
  if (el?.type !== "number" || !/[.,]/.test(t) || !/^[\d.,\s]+$/.test(t)) return;
  e.preventDefault(); fromPaste(el, t);
});
function fromPaste(el, t) {
  t = t.replace(/\s/g, "");
  const c = t.lastIndexOf(","), d = t.lastIndexOf("."), only = (ch) => t.split(ch).length === 2;
  let v = t;
  if (c >= 0 && d >= 0) v = c > d ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
  else if (c >= 0) { if (!only(",") || /^[1-9]\d{0,2},\d{3}$/.test(t)) return unclear(el, t); v = t.replace(",", "."); }
  el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
}
function unclear(el, t) { el.value = ""; delete el.dataset.comma; el.dispatchEvent(new Event("input", { bubbles: true })); toast(`${t} isn't clear: type it without the comma, such as 1000 or 1.5`, 7000); }
document.addEventListener("change", (e) => {
  const el = e.target;
  if (el?.dataset?.comma && /^[1-9]\d{0,2}\.\d{3}$/.test(el.value)) unclear(el, el.value.replace(".", ","));
  else if (el?.dataset) delete el.dataset.comma;
}, true);
const isNum = (v) => v !== null && v !== undefined && !Number.isNaN(v);
const num = (v, d = 2) => (isNum(v) ? Number(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }) : "—");
const pct = (v, d = 1, sign = true) => (isNum(v) ? `${sign && v > 0 ? "+" : ""}${(v * 100).toFixed(d)}%` : "—");
const cls = (v) => (isNum(v) ? (v > 0 ? "up" : v < 0 ? "down" : "") : "");
const cpct = (v, d = 1) => `<span class="${cls(v)}">${pct(v, d)}</span>`;
function big(v) {
  if (!isNum(v)) return "—";
  const a = Math.abs(v);
  for (const [n, s] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]]) if (a >= n) return (v / n).toFixed(2) + s;
  return num(v, 0);
}
function money(v, cur = "USD", d = 2) {
  if (!isNum(v)) return "—";
  if (Math.abs(v) < 0.5 / 10 ** d) v = 0;  // never "-€0"
  if (!cur) return num(v, d);
  if (cur === "GBp") return `${num(v, d)} GBp`;
  try { return new Intl.NumberFormat(undefined, { style: "currency", currency: cur, minimumFractionDigits: d, maximumFractionDigits: d }).format(v); }
  catch { return `${num(v, d)} ${esc(cur)}`; }
}
// "Today" only when every holding's latest price is from today; otherwise the day (or days) the change is for,
// since at a weekend stocks show Friday's move and crypto the weekend's
const shortDay = (iso) => new Date(`${iso}T12:00`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
function dayChange(p) {
  if (!p.dayTo) return ["Today", ""];
  const today = new Date().toLocaleDateString("en-CA");
  if (p.dayFrom === today && p.dayTo === today) return ["Today", ""];
  return ["Latest day", p.dayFrom === p.dayTo ? shortDay(p.dayTo) : `${shortDay(p.dayFrom)} – ${shortDay(p.dayTo)}, each holding's latest`];
}
// A price as it should read: a yield like the 10-year Treasury's in percent, an index in points, anything else in its currency
const priceOf = (v, r) => r?.priceUnit === "%" ? (isNum(v) ? `${num(v, 2)}%` : "—") : r?.priceUnit === "points" ? num(v, 2) : money(v, r?.currency);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const badge = (st) => `<span class="badge b-${esc((st || "Insufficient").split(" ")[0])}">${esc(st || "n/a")}</span>`;
const scoreColor = (s) => (!isNum(s) ? C("--muted") : s >= 70 ? C("--up") : s >= 58 ? C("--accent2") : s >= 45 ? C("--neutral") : s >= 35 ? C("--accent") : C("--down"));
const bar = (s) => `<div class="bar"><i style="width:${isNum(s) ? s : 0}%;background:${scoreColor(s)}"></i></div>`;
function toast(msg, ms = 3500) { const t = $("#toast"); t.textContent = msg; t.classList.remove("hidden"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.add("hidden"), ms); }
const missingNote = (p) => `<b>Incomplete:</b> no current data for ${esc(p.missing.join(", "))}, so these totals leave ${p.missing.length > 1 ? "them" : "it"} out and weights and rebalancing are withheld. Check the symbol, or try again later.`;
const loading = (el, msg = "Loading…") => { el.innerHTML = `<div class="muted"><span class="spinner"></span>${msg}</div>`; };
// The factors' names on the page. The "risk" factor is called Calm, since a high score is the good, steady side
const factorName = (k) => (k === "risk" ? "calm" : k);
const factorTitle = (k) => factorName(k)[0].toUpperCase() + factorName(k).slice(1);
const FACTOR_INFO = {
  value: "Value: is the price cheap for what the company earns and owns? From P/E, forward P/E, price/book, EV/EBITDA and free-cash-flow yield. A higher score means cheaper. Stocks only. Track record (Score check, 2017-2026): suggestive, not proven.",
  quality: "Quality: how profitable and financially sound the business is. From return on equity, operating and net margins, debt/equity and the current ratio. A higher score means a stronger business. Stocks only. Track record (Score check, 2017-2026): it pointed the wrong way, mostly in Europe: read it as a description of the business, not a prediction.",
  growth: "Growth: how fast the business is growing. From revenue and net income growth a year over the last three annual statements (the latest quarter against a year before, where there aren't three years or a loss at either end), and forecast against trailing earnings per share. A higher score means faster growth. Stocks only. Track record (Score check, 2017-2026): no evidence it predicted returns.",
  momentum: "Momentum: how the price has been trending. From the 12-month return leaving out the last month, the price against its 200-day average, and the 3-month return, measured in US dollars so a currency's inflation doesn't count as a trend. A higher score means a stronger trend. All assets. Track record (Score check, 2017-2026): suggestive within countries.",
  risk: "Calm: how steady the price has been. From 1-year volatility and the largest fall from a peak in the past year. A higher score means a calmer price, so LOWER risk. One scale for every asset, crypto included. Track record (Score check, 2017-2026): works: calmer-scored stocks stayed calmer.",
};
// A small "i" that explains something on hover or keyboard focus; the text is shown by the floating tooltip below
const infoIcon = (text) => `<span class="info" tabindex="0" role="img" aria-label="${esc(text)}" data-tip="${esc(text)}">i</span>`;
const factorInfo = (name) => infoIcon(FACTOR_INFO[name]);
// Plain words for the jargon on screen, wherever a figure carries one of these names: an "i" beside it says what it
// means and which way is better. Keep each in step with how the figure is worked out.
const GLOSSARY = {
  "Market cap": "The value of all the company's shares at today's price.",
  "RSI": "Relative strength index, 0 to 100: near 100 the price mostly rose over the past 14 days, near 0 it mostly fell. It describes the recent past; it isn't a signal to buy or sell.",
  "CAGR": "The yearly growth rate: the steady return each year that would have given the same result over the whole period.",
  "Volatility": "How much the price swings, as a yearly figure. At 15%, about two years in three end within 15% of their average return; higher means a bumpier ride.",
  "Drawdown": "The deepest fall from a high to a later low over the period: what someone who bought at the worst moment would have been down at the bottom.",
  "Sharpe": "Return above cash for each unit of swing. Higher is better: above 1 is good, below 0 did worse than cash.",
  "Sortino": "Like the Sharpe ratio, but counting only the swings down, since nobody minds swings up. Higher is better.",
  "Beta": "How much it moved with the market: 1 in step, 0.5 half as much, 0 unrelated, below 0 the other way. Measured over years; it doesn't explain a single day's move.",
  "P/E": "Price to earnings: the share price over the past year's profit per share, so what you pay for each 1 of yearly profit. Lower is cheaper, though fast growers usually cost more.",
  "Fwd P/E": "Forward P/E: the share price over the profit per share analysts expect for the coming year.",
  "P/B": "Price to book: the share price over what the company owns less what it owes, per share. Around 1 means priced at its accounts' value.",
  "EV/EBITDA": "The whole business's value (shares plus debt, less cash) over its yearly profit before interest, tax and write-offs. Compares companies with different debts; lower is cheaper.",
  "ROE": "Return on equity: the yearly profit as a share of the owners' money in the company. Higher means each 1 the owners put in earns more.",
  "Op. margin": "Operating margin: what's left of each 1 of sales after the costs of running the business, before interest and tax.",
  "Net margin": "What's left of each 1 of sales as profit after every cost, interest and tax.",
  "Debt/Equity": "Debt as a multiple of the owners' money: 1.5x means 1.5 borrowed for each 1 of equity. Lower is safer (banks work differently).",
  "Rev. growth": "Sales in the latest quarter against the same quarter a year before.",
  "EPS growth": "Profit per share in the latest quarter against the same quarter a year before.",
  "Div. yield": "Dividends paid over the past year as a share of today's price.",
  "Payout ratio": "The share of the year's profit paid out as dividends. Near or over 100% leaves little room if profit falls.",
  "Analyst target": "The average price analysts expect in about a year. Their opinion, often optimistic and often wrong; the app doesn't forecast prices.",
  "Consensus": "Analysts' average rating, from strong buy to sell.",
  "YTD": "Year to date: since 1 January.",
  "Money-weighted": "The return on your own money: it counts when each amount went in and came out, so money added before a rise counts more.",
  "Rank IC": "How well the score's order matched the order of what came next, from -1 to 1: 0 is no better than chance, 1 perfect, below 0 backwards. 0.05 is already useful in practice.",
  "p": "The chance of a result at least this good if the score ranked no better than chance. Smaller is stronger evidence: under 0.025 counts as working here, under 0.16 as suggestive.",
  "Months right": "The share of months in which the score ranked what came next better than chance (an IC above 0).",
  "Top third vs bottom": "On average, how the third of stocks with the highest score did over the months that followed, against the lowest third, each against its own country's average. For Calm, how much less the top third swung.",
  "IC 1 m / 12 m": "The same rank IC, judged on what came next over 1 month and over 12 months instead.",
  "Checks": "Whether the verdict holds up: in each stock's own currency, with statements taken as public 120 days after the year end, and in each half of the period on its own (t above about 2 is strong).",
};
const term = (label, key = label) => GLOSSARY[key] ? `${label} ${infoIcon(GLOSSARY[key])}` : label;
// Why a factor has no score, in words, instead of a bare "n/a"
const ACCOUNTS = ["value", "quality", "growth"];
const KIND = { ETFs: "funds", Crypto: "crypto", Other: "indexes, currencies and futures" };
function factorGap(info, name) {
  if (ACCOUNTS.includes(name) && info.assetClass !== "Stocks") return `Doesn't apply to ${KIND[info.assetClass] || "this kind of asset"}: there are no company accounts to measure.`;
  if (ACCOUNTS.includes(name)) return "Yahoo has none of the figures this uses for this company.";
  return "Needs more price history than Yahoo has for this symbol.";
}
// What the overall score is built from, or why there isn't one
function compositeBasis(info, scores) {
  if (info.assetClass === "Other") return ["not given to market indicators", "Indexes, currencies and futures get no overall score, because they aren't something you hold. Their momentum and calm scores are still shown below for context."];
  if (info.assetClass !== "Stocks") return ["trend & calm only", `${KIND[info.assetClass] === "crypto" ? "Crypto has" : "Funds have"} no company accounts, so value, quality and growth don't apply. The score is the momentum and calm factors only, so compare it with other ${KIND[info.assetClass]}, not with a stock's.`];
  const missing = ACCOUNTS.concat(["momentum", "risk"]).filter((k) => !isNum(scores.factors[k]));
  return [null, missing.length ? `Built from the factors that have data. Left out: ${missing.join(", ")}.` : null];
}
function mkChart(id, cfg) {
  state.charts[id]?.destroy();
  const ctx = document.getElementById(id);
  const title = ctx.closest(".card")?.querySelector("h3, h4")?.textContent;
  ctx.setAttribute("role", "img"); if (title) ctx.setAttribute("aria-label", `Chart: ${title}`);
  state.charts[id] = new Chart(ctx, cfg);
  return state.charts[id];
}

/* Generic sortable table. cols: {k,label,fmt(v,row),num,sort} */
function table(el, cols, rows, { stock, empty = "Nothing here yet.", sort } = {}) {
  if (!rows.length) { el.innerHTML = `<div class="muted">${empty}</div>`; return { afterDraw() {} }; }
  let sortK = sort?.k ?? null, dir = sort?.dir ?? -1, after = () => {};
  const draw = () => {
    const data = [...rows];
    if (sortK) data.sort((a, b) => { const x = a[sortK], y = b[sortK]; if (x == null) return 1; if (y == null) return -1; return (x > y ? 1 : x < y ? -1 : 0) * dir; });
    el.innerHTML = `<table><thead><tr>${cols.map((c) => `<th class="${c.num ? "num" : ""}" data-k="${c.k}">${c.label}${sortK === c.k ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>
      <tbody>${data.map((r, i) => `<tr class="${stock ? "click" : ""}" data-i="${rows.indexOf(r)}"${stock ? ` data-stock="${esc(stock(r))}" tabindex="0"` : ""}>${cols.map((c) => `<td class="${c.num ? "num" : ""}" data-c="${c.k}">${c.fmt ? c.fmt(r[c.k], r) : esc(r[c.k])}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    $$("th", el).forEach((th) => th.onclick = (e) => { if (e.target.closest(".info")) return; const k = th.dataset.k; if (sortK === k) dir = -dir; else { sortK = k; dir = -1; } draw(); });
    after();
  };
  draw();
  // Sorting rebuilds the rows, so anything bound to them has to be bound again each time
  return { afterDraw(fn) { after = fn; fn(); } };
}
// A price Yahoo couldn't refresh is marked wherever it shows, so an old number isn't read as today's
const oldMark = (r) => r?.stale ? ` <span class="pill warn sm" title="Yahoo isn't responding, so this is the last price it gave${r.asOf ? `, from ${esc(r.asOf)}` : ""}.">old price</span>` : "";
// A company's logo, saved by the app (logos.py), over its first letter, which stays when there's no logo
const logoOf = (t, name, cls = "") => {
  const letter = (String(name || t || "?").replace(/^[^A-Za-z0-9]+/, "")[0] || "?").toUpperCase();
  const img = /^[A-Za-z0-9][A-Za-z0-9.\-]*$/.test(t || "") ? `<img src="/api/logo/${encodeURIComponent(t)}" alt="" loading="lazy" decoding="async">` : "";
  return `<span class="logo ${cls}" data-l="${esc(letter)}" aria-hidden="true">${img}</span>`;
};
document.addEventListener("load", (e) => { if (e.target.matches?.(".logo img")) e.target.parentNode.classList.add("has"); }, true);
document.addEventListener("error", (e) => { if (e.target.matches?.(".logo img")) e.target.remove(); }, true);
// A model's markdown as HTML with nothing that loads or runs: no images (an image's address could carry data out),
// no styles, forms or embedded content; links open in a new tab
const safeHtml = (md, links) => {
  const html = DOMPurify.sanitize(marked.parse(md || ""), { FORBID_TAGS: ["img", "svg", "math", "style", "form", "input", "button", "iframe", "video", "audio", "picture", "source"], FORBID_ATTR: ["style", "srcset"] });
  if (!links) return html;
  // Model text keeps only the links its sources gave it (and the app's own pages): a page it read could have told it to
  // link an address carrying the investor's holdings out. Any other link stays as its words, not clickable.
  const norm = (u) => String(u).trim().replace(/[.,;]+$/, "").replace(/\/$/, "");
  const ok = new Set(links.map(norm));
  const box = document.createElement("template"); box.innerHTML = html;
  box.content.querySelectorAll("a").forEach((a) => {
    const h = a.getAttribute("href") || "";
    if (/^#research\/[\w.^=-]+$/.test(h)) return;
    if (/^https?:\/\//i.test(h) && ok.has(norm(h))) { a.target = "_blank"; a.rel = "noopener noreferrer"; return; }
    a.replaceWith(document.createTextNode(a.textContent));
  });
  return box.innerHTML;
};
const symLogo = (t, name) => `<span class="symwrap">${logoOf(t, name, "sm")}<span class="sym">${esc(t)}</span></span>`;
const symCell = (v, r) => `<span class="symwrap">${logoOf(v, r.name)}<span><span class="sym">${esc(v)}</span>${oldMark(r)}<span class="sub">${esc(r.name || "")}</span></span></span>`;

function closeModal() {
  if ($("#modal").classList.contains("hidden")) return;
  $("#modal").classList.add("hidden");
  if (history.state?.modal) history.back();  // the step added for it is taken away again
}
window.addEventListener("popstate", () => { if (!history.state?.modal) $("#modal").classList.add("hidden"); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.defaultPrevented) closeModal(); });
function modal(html, onSubmit) {
  const m = $("#modal"); $("#modalCard").innerHTML = html; m.classList.remove("hidden");
  if (!history.state?.modal) history.pushState({ modal: true }, "", location.href);  // so Back closes it and stays here
  const close = () => closeModal();
  m.onclick = (e) => { if (e.target === m) close(); };
  $$("[data-close]", m).forEach((b) => b.onclick = close);
  const f = $("form", m);
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    if (f.dataset.busy) return;  // a double click or a second Enter mustn't send it twice
    f.dataset.busy = "1"; $$("button:not([data-close])", f).forEach((b) => { b.disabled = true; });
    try { await onSubmit(new FormData(f)); close(); } catch (err) { toast(err.message); }
    finally { delete f.dataset.busy; $$("button", f).forEach((b) => { b.disabled = false; }); }
  };
}

/* ---------------------------------------------------------------- routing */
// Six places in the menu (and Ask). A place with several screens shows them as sub-tabs under the search bar; each
// screen keeps its own address, so links and Back work as before. Portfolio's first four are tabs of one page.
const GROUPS = {
  portfolio: [["portfolio/overview", "Overview"], ["portfolio/invest", "Invest"], ["portfolio/performance", "Performance"], ["portfolio/records", "Records & tax"], ["backtest", "Simulate"]],
  research: [["research", "Research"], ["compare", "Compare"]],
  discover: [["screener", "Screener"], ["opportunities", "Opportunities"], ["scorecheck", "Score check"]],
};
const GROUP_OF = { portfolio: "portfolio", backtest: "portfolio", research: "research", compare: "research", screener: "discover", opportunities: "discover", scorecheck: "discover" };
const PF_TABS = ["overview", "invest", "performance", "records"];
function renderSubnav(view) {
  const g = GROUPS[GROUP_OF[view]], here = view === "portfolio" ? `portfolio/${state.pfTab}` : view;
  $("#subnav").classList.toggle("hidden", !g);
  if (!g) return;
  $("#subnav").innerHTML = g.map(([r, label]) => {
    const href = r === "research" && state.ticker ? `#research/${state.ticker}` : `#${r}`;
    return `<a href="${href}" data-route="${r}"${r === here ? ' class="on" aria-current="page"' : ""}>${esc(label)}</a>`;
  }).join("");
}
$("#subnav").addEventListener("click", (e) => {
  const a = e.target.closest("a[data-route]");
  if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  const r = a.dataset.route;
  // Another tab of the Portfolio page already open: just show it (its figures are already loaded)
  if (r.startsWith("portfolio/") && !$("#view-portfolio").classList.contains("hidden")) setPfTab(r.split("/")[1], true);
  else if (r === "research" && state.ticker) openStock(state.ticker); else show(r);
});
// Portfolio's tabs: one page, four panels; a chart drawn while its panel was hidden is resized when it shows
function setPfTab(tab, push = false) {
  state.pfTab = PF_TABS.includes(tab) ? tab : "overview";
  $$("#view-portfolio .pf-panel").forEach((el) => el.classList.toggle("hidden", el.dataset.pftab !== state.pfTab));
  Object.values(state.charts).forEach((c) => { if (c?.canvas && $(`#view-portfolio .pf-panel[data-pftab="${state.pfTab}"]`)?.contains(c.canvas)) c.resize(); });
  const target = `#portfolio/${state.pfTab}`;
  if (push && decodeURIComponent(location.hash) !== target) history.pushState(null, "", target);
  if (GROUP_OF[(location.hash.slice(1).split("/")[0]) || ""] === "portfolio") renderSubnav("portfolio");
}
function show(route, push = true) {
  const [view, sub] = String(route).split("/");
  const el = view === "scorecheck" ? "backtest" : view;  // Score check is the score research's screen, listed under Discover
  const other = $(`#view-${el}`).classList.contains("hidden") || (el === "backtest" && state.btRoute !== (view === "scorecheck" ? "score" : "sim"));
  $$(".view").forEach((v) => v.classList.add("hidden"));
  $(`#view-${el}`).classList.remove("hidden");
  if (other) window.scrollTo(0, 0);
  const group = GROUP_OF[view] || view;
  $$("#nav a").forEach((a) => { a.classList.toggle("active", a.dataset.group === group); a.toggleAttribute("aria-current", a.dataset.group === group); });
  if (view === "research" && state.redrawResearch && state.stock) redrawResearch();
  if (view === "portfolio") setPfTab(sub || state.pfTab || "overview");
  if (el === "backtest") state.btRoute = view === "scorecheck" ? "score" : "sim";
  if (push) {
    const target = view === "research" && state.ticker ? `#research/${state.ticker}` : view === "portfolio" ? `#portfolio/${state.pfTab}` : `#${view}`;
    if (decodeURIComponent(location.hash) !== target) history.pushState(null, "", target); // so Back and Forward move between screens
  }
  renderSubnav(view);
  ({ dashboard: loadDashboard, portfolio: loadPortfolio, journal: loadJournal, settings: loadSettings, opportunities: () => loadOpportunities(false), ask: renderAskSetup, backtest: loadBacktestView, compare: startCompare,
     research: () => { if (!state.ticker) renderResearchStart(); } }[el] || (() => {}))();
}
$$("#nav a").forEach((a) => a.onclick = (e) => { if (e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); show(a.dataset.view); });

// Anything marked data-stock opens that stock: a plain click here, a middle click or Ctrl/Cmd+click in a new tab.
// Buttons and links inside a row keep their own job.
const openInNewTab = (t) => window.open(`#research/${encodeURIComponent(t)}`, "_blank", "noopener");
const stockTarget = (e) => (e.target.closest("button, a, input, select, label") ? null : e.target.closest("[data-stock]"));
document.addEventListener("click", (e) => {
  const el = e.button === 0 && stockTarget(e);
  if (!el) return;
  if (e.ctrlKey || e.metaKey) openInNewTab(el.dataset.stock); else openStock(el.dataset.stock);
});
document.addEventListener("auxclick", (e) => {
  const el = e.button === 1 && stockTarget(e);
  if (el) { e.preventDefault(); openInNewTab(el.dataset.stock); }
});
// Windows starts scroll mode on a middle press; on a stock it should only open the tab
document.addEventListener("mousedown", (e) => { if (e.button === 1 && stockTarget(e)) e.preventDefault(); });
document.addEventListener("click", (e) => {
  const g = e.target.closest("[data-goto]");
  if (!g || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return; // let the browser open those in a new tab
  e.preventDefault();
  show(g.dataset.goto);
});

/* ---------------------------------------------------------------- the day's first downloads */
// The first Screener, Opportunities or sector ranking of the day downloads every stock in the regions you follow,
// which can take a minute or more. The loader shows real progress from /api/progress: how many stocks of how many,
// region by region, about how long is left, and when Yahoo has asked for a pause. A quick load (the data already kept)
// shows only the small spinner: the loader appears once a download is actually under way.
const DL_TITLE = { screener: "Scanning the stocks", opportunities: "Scoring the stocks", ranks: "Ranking the stocks within their sectors" };
const DL_NOTE = "The first time downloads every stock in the regions you follow; after that the last results show at once. You can adjust your regions in the Settings page.";
function dlEta(j, pause) {
  if (pause > 0) return `Yahoo asked for a short pause. Carrying on in ${Math.ceil(pause)} s…`;
  if (j.done >= j.total) return "Finishing…";
  if (j.done < 10 || j.elapsed < 3) return "Working out how long it takes…";
  const left = (j.total - j.done) / (j.done / j.elapsed);
  return left < 5 ? "Almost done…" : `About ${left < 60 ? `${Math.max(5, Math.round(left / 5) * 5)} s` : `${Math.round(left / 60)} min`} left`;
}
const dlRegions = (j) => Object.entries(j.regions).map(([r, [d, t]]) =>
  `<span class="dl-reg${d >= t ? " done" : d ? " busy" : ""}" style="--p:${t ? (d / t).toFixed(3) : 0}">${esc(r)} <b>${d >= t ? "✓" : `${d}/${t}`}</b></span>`).join("");
function dlRender(box, j, pause, kind) {
  let l = box.querySelector(".dl-loader");
  if (!l) {
    box.innerHTML = `<div class="dl-loader" role="status" aria-live="polite">
      <div class="dl-head"><span class="dl-mark" aria-hidden="true">◆</span><b>${esc(DL_TITLE[kind] || "Getting today's data")}</b><span class="dl-count"></span></div>
      <div class="dl-bar"><i></i></div><div class="dl-regions"></div>
      <div class="dl-foot"><span class="dl-eta"></span><span class="muted">${esc(DL_NOTE)}</span></div></div>`;
    l = box.querySelector(".dl-loader");
  }
  l.classList.toggle("paused", pause > 0);
  $(".dl-count", l).textContent = `${j.done.toLocaleString()} of ${j.total.toLocaleString()} stocks`;
  $(".dl-bar i", l).style.width = `${(100 * j.done / Math.max(j.total, 1)).toFixed(1)}%`;  // the same element, so it glides
  $(".dl-regions", l).innerHTML = dlRegions(j);
  $(".dl-eta", l).textContent = dlEta(j, pause);
}
// Shows `quick` with a spinner in `el` and, while that's still there and a scoring of `kind` is under way, the loader.
// It stops on its own once the caller puts the results (or an error) in `el`.
function dlLoader(el, kind, quick = "Loading…") {
  if (!el.querySelector(".dl-loader")) el.innerHTML = `<div class="muted dl-wait"><span class="spinner"></span>${quick}</div>`;
  const token = el._dl = {};
  let last = null;
  const waiting = () => el._dl === token && el.isConnected && el.querySelector(".dl-wait, .dl-loader");
  const tick = async () => {
    if (!waiting()) return;
    let p = null;
    try { p = await api("/api/progress"); } catch { /* the next check tries again */ }
    if (!waiting()) return;  // the results came while we asked
    const job = p?.jobs.filter((j) => j.kind === kind).at(-1);
    if (job) { last = job; dlRender(el, job, p.pause, kind); }
    // The download is done but the page is still working the results out (the portfolio fit, the ranks): shown complete
    else if (p && last && el.querySelector(".dl-loader")) {
      const full = Object.fromEntries(Object.entries(last.regions).map(([r, [, t]]) => [r, [t, t]]));
      dlRender(el, { ...last, done: last.total, regions: full }, 0, kind);
    }
    setTimeout(tick, 800);
  };
  setTimeout(tick, 350);
}
// The background scoring (soon after the app starts, then every six hours) shows as a small badge in the top bar while
// it runs, so a page that seems slow says why. Checked every few seconds; every second or so while it runs.
async function watchBackground() {
  let p = null;
  try { p = await api("/api/progress"); } catch { /* tried again shortly */ }
  const j = p?.jobs.find((x) => x.kind === "ranks"), b = $("#bgProgress");
  b.classList.toggle("hidden", !j);
  if (j) {
    const share = j.done / Math.max(j.total, 1);
    if (!b.querySelector("i")) b.innerHTML = `<span class="dl-mark" aria-hidden="true">◆</span><span class="bg-text"></span><i></i>`;
    $(".bg-text", b).textContent = `Preparing today's data · ${Math.round(share * 100)}%`;
    $("i", b).style.width = `${(share * 100).toFixed(1)}%`;
    b.dataset.tip = `Scoring every stock in the regions you follow in the background (${j.done} of ${j.total}), so sector ranks, the Screener and Opportunities are quick. ${dlEta(j, p.pause)}`;
  }
  setTimeout(watchBackground, j ? 1500 : 8000);
}

// Research: the overall score opens its make-up, the Factor scores card, which lights up briefly to show where it is
function toFactors() {
  const card = $("#rFactorsCard");
  card.scrollIntoView({ behavior: "smooth", block: "start" });
  card.classList.remove("flash"); void card.offsetWidth; card.classList.add("flash");  // restart the glow on a second click
}
$("#rScoreBox").onclick = (e) => { if (!e.target.closest(".info")) toFactors(); };
$("#rScoreBox").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toFactors(); } };

/* ---------------------------------------------------------------- search */
(() => {
  const inp = $("#globalSearch"), dd = $("#searchResults");
  let hits = [], hitsFor = "", sel = 0, timer;
  const render = () => {
    dd.innerHTML = hits.map((h, i) => `<div data-i="${i}" class="${i === sel ? "sel" : ""}">${h.screen ? `<b>${esc(h.name)}</b><span>“${esc(h.ticker)}”</span>` : `${logoOf(h.ticker, h.name, "sm")}<b>${esc(h.ticker)}</b><span>${esc(h.name)}</span>`}<span class="muted sm" style="margin-left:auto">${esc(h.market)}</span></div>`).join("");
    dd.classList.toggle("hidden", !hits.length);
    $$("div", dd).forEach((d) => d.onmousedown = (e) => {
      const h = hits[+d.dataset.i];
      if (e.button === 1 || e.ctrlKey || e.metaKey) { e.preventDefault(); if (h && !h.screen) openInNewTab(h.ticker); return; }
      if (e.button === 0) pick(h);
    });
  };
  const screen = (text) => { show("screener"); $("#scrQuery").value = text; $("#btnScrQuery").click(); };
  const pick = (h) => { if (!h) return; inp.value = ""; hits = []; hitsFor = ""; render(); h.screen ? screen(h.ticker) : openStock(h.ticker); };
  // Enter takes the chosen result; a sentence that matches no stock is a screener question, run there instead of
  // asking Yahoo for a symbol
  const enter = (text) => {
    if (hits[sel] || !/\s/.test(text)) { pick(hits[sel] || { ticker: text.toUpperCase() }); return; }
    inp.value = ""; hits = []; hitsFor = ""; render(); screen(text);
  };
  inp.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const text = inp.value.trim();
      const found = text ? await api(`/api/search?q=${encodeURIComponent(text)}`) : [];
      if (text !== inp.value.trim()) return; // Yahoo can take a moment, and you may have typed more by now
      hits = found; hitsFor = text; sel = 0; render();
    }, 250);
  };
  inp.onkeydown = (e) => {
    if (e.key === "ArrowDown") { sel = Math.min(sel + 1, hits.length - 1); render(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { sel = Math.max(sel - 1, 0); render(); e.preventDefault(); }
    else if (e.key === "Enter") {
      const text = inp.value.trim();
      if (!text) return;
      // Results shown for shorter text (Enter pressed before the search caught up) are fetched afresh, so "CHEAP" typed
      // fast isn't taken for the symbol the first letters matched
      if (hitsFor !== text) { clearTimeout(timer); api(`/api/search?q=${encodeURIComponent(text)}`).then((found) => {
        if (text !== inp.value.trim()) return;
        hits = found; hitsFor = text; sel = 0; enter(text);
      }); return; }
      enter(text);
    }
    else if (e.key === "Escape") { hits = []; hitsFor = ""; render(); }
  };
  inp.onblur = () => setTimeout(() => { hits = []; hitsFor = ""; render(); }, 150);
})();

// Anything that fails without its own handling still tells you
window.addEventListener("unhandledrejection", (e) => { e.preventDefault(); toast(e.reason?.message || "Something went wrong."); });

/* ---------------------------------------------------------------- alerts in the tab title and notifications */
let firedSeen = null;
async function checkFiredAlerts() {
  const all = await api("/api/alerts").catch(() => null);
  if (!all) return;
  const fired = all.filter((a) => a.triggered && !a.dismissed);
  document.title = fired.length ? `(${fired.length}) ClearYield` : "ClearYield";
  if (firedSeen && window.Notification?.permission === "granted") {
    fired.filter((a) => !firedSeen.has(a.id)).forEach((a) => new Notification("ClearYield alert", { body: a.message }));
  }
  firedSeen = new Set(all.filter((a) => a.triggered).map((a) => a.id));
}

/* ---------------------------------------------------------------- dashboard */
function spark(vals, up) {
  if (!(vals?.length > 1)) return "";
  const mn = Math.min(...vals), mx = Math.max(...vals), w = 120, h = 26;
  const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * w},${h - ((v - mn) / (mx - mn || 1)) * (h - 2) - 1}`).join(" ");
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline fill="none" stroke="${up ? C("--up") : C("--down")}" stroke-width="1.5" points="${pts}"/></svg>`;
}
// Below the snapshot's figures: the core share against your target, which opens the Portfolio page
function snapshotExtras(p) {
  const out = [], cs = p.coreSatellite;
  if (cs && isNum(cs.core)) {
    const core = Math.max(0, Math.min(1, cs.core)), target = Math.max(0, Math.min(1, cs.target));
    out.push(`<div class="snap-block" data-goto="portfolio" title="Core: broad index funds. Satellite: everything else. The mark is your target, set in Settings.">
      <div class="snap-h"><span>Core ${pct(core, 0, false)} · Satellite ${pct(1 - core, 0, false)}</span><span class="muted">target ${pct(target, 0, false)} core</span></div>
      <div class="cs-bar"><i class="core" style="width:${core * 100}%"></i><i class="sat" style="width:${(1 - core) * 100}%"></i><b style="left:${target * 100}%"></b></div></div>`);
  }
  return out.join("");
}
// The first-run checklist: each step is ticked from what's saved, so it can't disagree with the data. It goes once
// every needed step is done, or when hidden (Settings' Data card can bring it back)
async function loadSetup() {
  const card = $("#setupCard");
  try {
    const s = await api("/api/setup");
    state.setup = s;
    card.classList.toggle("hidden", !s.show);
    const back = $("#setupShow");
    if (back) back.classList.toggle("hidden", !(s.dismissed && s.left > 0));
    if (!s.show) return;
    $("#setupLeft").textContent = `${s.needed - s.left} of ${s.needed} done`;
    $("#setupSteps").innerHTML = s.steps.map((x) => `<li class="${x.done ? "done" : ""}" data-step="${esc(x.key)}">
      <span class="tick" aria-hidden="true">${x.done ? "✓" : ""}</span>
      <div><div class="st-t">${esc(x.title)}${x.optional ? ' <span class="muted sm">(optional)</span>' : ""}</div>
      <div class="st-w muted sm">${esc(x.why)}</div>
      ${x.done ? '<span class="muted sm">Done</span>' : `<a href="#${esc(x.goto)}" class="btn ghost sm" data-setup-go="${esc(x.key)}">${x.key === "ai" ? "How" : "Do it"} →</a>`}</div></li>`).join("");
    $$("[data-setup-go]").forEach((a) => a.onclick = (e) => {
      e.preventDefault();
      const x = s.steps.find((y) => y.key === a.dataset.setupGo);
      show(x.goto);
      const go = () => { const el = x.target && $(x.target); if (el) { (el.closest(".card") || el).scrollIntoView({ block: "start" }); if (el.matches("input, select")) el.focus({ preventScroll: true }); } };
      [250, 900].forEach((ms) => setTimeout(go, ms));
    });
  } catch { card.classList.add("hidden"); }
}
$("#btnSetupShow").onclick = async () => { await api("/api/setup/dismiss", { method: "POST", body: { dismissed: false } }); location.hash = "#dashboard"; };
$("#setupHide").onclick = async () => { await api("/api/setup/dismiss", { method: "POST", body: { dismissed: true } }); loadSetup(); toast("Hidden. Settings' Data card can show it again."); };

// This month: what you have, whether it beat the benchmark, and the one thing to do now with its button. The rest of
// what's waiting is listed under it. The same figures as Invest this month (plan.this_month), so they always agree.
async function loadMonth() {
  const el = $("#monthBody");
  if (!el.children.length) loading(el, "Looking at your month…");
  let d;
  try { d = await api("/api/month"); } catch (e) { el.innerHTML = `<div class="muted">${esc(e.message)}</div>`; return; }
  const b = d.base, [first, ...rest] = d.todo, clash = targetClash(state.meta?.settings?.targets, state.meta?.settings?.core_target);
  const about = isNum(d.ahead) && Math.abs(d.ahead) < Math.max(1, d.value * 0.005);
  const unsure = d.missingDividends > 0 && isNum(d.ahead) && d.missingDividends > Math.abs(d.ahead) * 0.1;
  const vs = !isNum(d.ahead) ? "" : unsure ? `Can't say yet if you beat ${esc(d.benchmark)}: about ${money(d.missingDividends, b, 0)} of dividends isn't recorded` : about ? `About level with the same money in ${esc(d.benchmark)}` : `<b class="${cls(d.ahead)}">${money(Math.abs(d.ahead), b, 0)} ${d.ahead > 0 ? "ahead of" : "behind"}</b> the same money in ${esc(d.benchmark)}`;
  const have = d.held ? `<div class="month-have"><div class="l">You have</div><div class="month-v">${money(d.value + Math.max(0, d.cash || 0), b, 0)}</div>
      <div class="s">${isNum(d.gain) ? `<b class="${cls(d.gain)}">${money(d.gain, b, 0)}</b> total gain` : ""}${d.cash >= 1 ? ` · includes ${money(d.cash, b, 0)} cash` : ""}</div>${vs ? `<div class="s">${vs}</div>` : ""}</div>`
    : `<div class="month-have"><div class="l">You have</div><div class="month-v">Nothing yet</div><div class="s muted">Your first purchase starts here.</div></div>`;
  const btn = (t, main) => `<a class="btn${main ? "" : " ghost sm"}" href="#${esc(t.goto)}" data-month="${esc(t.key)}">${esc(t.button)}</a>`;
  const day = new Date(`${d.next}T00:00`).toLocaleDateString(undefined, { day: "numeric", month: "long" });
  el.innerHTML = `${have}<div class="month-do"><div class="l">${esc(d.month)}${first ? ` · ${d.todo.length} thing${d.todo.length > 1 ? "s" : ""} to do` : ""}</div>
    ${first ? `<div class="month-first"><span>${esc(first.text)}</span>${btn(first, true)}</div>` : `<div class="month-first"><span>✓ Nothing to do until ${esc(day)}.</span></div>`}
    ${rest.length || clash ? `<ul class="month-rest">${rest.map((t) => `<li><span>${esc(t.text)}</span>${btn(t)}</li>`).join("")}${clash ? `<li><span>Your two kinds of target disagree, so advice would too.</span><span class="month-match">${clashButtons(clash)}</span></li>` : ""}</ul>` : ""}</div>`;
  $$("[data-month]", el).forEach((a) => a.onclick = (e) => {
    if (e.ctrlKey || e.metaKey || e.button) return;
    e.preventDefault();
    const t = d.todo.find((x) => x.key === a.dataset.month);
    location.hash = `#${t.goto}`;
    const at = { invest: "#ordCard", place: "#ordOpen", plan: "#planCard", deposit: "#cashCard", dividends: "#divMissCard" }[t.key];
    setTimeout(() => {
      if (t.key === "invest") { $("#ordMoney").value = +t.amount.toFixed(2); $("#ordMoney").dataset.auto = $("#ordMoney").value; prepareOrders(); }
      if (at) $(at).scrollIntoView({ block: "start" });
    }, 600);
  });
  loadFirstFund(!d.held);
  if (clash) bindClashButtons(el, clash, loadMonth);
}
// Nothing held yet: a few broad funds, what each holds and costs, and how to make the first purchase
async function loadFirstFund(show_) {
  $("#firstFund").classList.toggle("hidden", !show_);
  if (!show_) return;
  const d = await api("/api/first-funds").catch(() => null);
  if (!d) { $("#firstFund").classList.add("hidden"); return; }
  $("#firstFundBody").innerHTML = `<p class="ff-why">A world fund buys a small piece of thousands of companies at once, so no single company can sink you. Its price still falls in bad years: in 2008 world shares lost about half. Only use money you won't need for many years.</p>
    <div class="tablewrap"><table><thead><tr><th>Fund</th><th>What it holds</th><th>Traded in</th><th class="num">Cost a year</th><th class="num">On 1,000</th><th>Based in</th><th></th></tr></thead><tbody>
    ${d.funds.map((f) => `<tr class="click" data-stock="${esc(f.ticker)}" tabindex="0"><td><b>${esc(f.ticker)}</b></td><td class="ff-holds">${esc(f.holds)}</td><td>${esc(f.currency)}</td><td class="num">${pct(f.cost, 2, false)}</td><td class="num">${num(f.cost * 1000, 2)}</td><td>${esc(f.base)}</td><td><button type="button" class="btn ghost sm" data-ff="${esc(f.ticker)}">Use this one</button></td></tr>`).join("")}</tbody></table></div>
    <ol class="ff-steps"><li><b>Pick one.</b> One is enough. Choose one traded in a currency your broker handles cheaply.</li><li><b>Check the country.</b> US-based funds can mean extra US taxes if you live outside the US. Irish-based ones usually avoid most of them.</li><li><b>Buy it at your broker,</b> then record it here.</li></ol>
    <div class="form-row"><a class="btn" href="#portfolio/invest">Plan my first order</a><a class="btn ghost" href="#portfolio/records">I've bought one: record it</a></div>
    <p class="muted sm">Costs checked ${esc(d.checked)}; confirm on the fund's own page before buying.</p>`;
  $$("[data-ff]").forEach((btn) => { btn.onclick = () => {
    $("#investSum").innerHTML = "";
    location.hash = "#portfolio/invest";
    let tries = 0;
    const when = setInterval(() => {  // once the page has loaded the amount (loading it clears earlier choices)
      if (!$("#investSum").children.length && ++tries < 60) return;
      clearInterval(when);
      ordPicks = { ETFs: btn.dataset.ff };
      $("#ordCard").scrollIntoView({ block: "start" });
      if (Number($("#ordMoney").value) > 0) prepareOrders(); else { toast(`${btn.dataset.ff} chosen. Enter the amount to invest, then Prepare orders.`, 6000); $("#ordMoney").focus(); }
    }, 250);
  }; });
}
// A rising fear index isn't good news, and a yield or a currency moving is neither: no green or red that says otherwise
const tileMove = (t, v, d = 1) => t === "^VIX" ? `<span class="${cls(-v)}">${pct(v, d)}</span>` : /^\^(TNX|TYX|FVX|IRX)$|=X$|^DX-/.test(t) ? `<span>${pct(v, d)}</span>` : cpct(v, d);
async function loadDashboard() {
  loadSetup(); loadMonth();
  const strip = $("#macroStrip");
  if (!strip.children.length) loading(strip, "Loading markets…");
  api("/api/macro").then((m) => {
    if (!m.length) { strip.innerHTML = `<div class="muted">No market tiles chosen. <a data-goto="settings">Pick some in Settings →</a></div>`; return; }
    strip.innerHTML = m.map((x) => `<div class="mcard" data-t="${esc(x.ticker)}" data-stock="${esc(x.ticker)}"><div class="t">${esc(x.name)}${oldMark(x)}</div><div class="v">${num(x.price, x.price > 1000 ? 0 : 2)}</div><div class="sm">${tileMove(x.ticker, x.day, 2)} <span class="muted">1D</span> · ${tileMove(x.ticker, x.ret1m)} <span class="muted">1M</span></div>${spark(x.spark, (x.ret1m || 0) >= 0 === (x.ticker !== "^VIX"))}</div>`).join("");
  }).catch((e) => strip.innerHTML = `<div class="muted">${esc(e.message)}</div>`);

  api("/api/portfolio").then((p) => {
    $("#dashIncomplete").classList.toggle("hidden", !p.incomplete);
    if (p.incomplete) $("#dashIncomplete").innerHTML = missingNote(p);
    // Everything gained: what's still held, what was sold, and the dividends. Only the parts that aren't zero are
    // listed, so a portfolio that has never sold or been paid reads "open" alone instead of two "€0"s.
    const parts = [[p.pnl, "open", "from open positions"], [p.realised, "sold", "from sales"], [p.dividends, "dividends", "from dividends"]].filter(([v]) => Math.abs(v) >= 0.5);
    // One part alone would repeat the figure above it, so it just says where the gain is
    const gainParts = parts.length === 1 ? `<span class="muted">${parts[0][2]}</span>`
      : parts.map(([v, w]) => `<span class="${cls(v)}">${money(v, p.base, 0)}</span> ${w}`).join(" · ");
    // No income isn't missing data: say why, since a fund that reinvests (accumulates) pays nothing out
    const noIncome = p.annualIncome ? "" : p.positions.some((r) => r.assetClass === "ETFs") ? "Reinvested by your funds" : "None paid in the past year";
    $("#dashPortfolio").innerHTML = p.positions.length ? [
      ["Holdings", money(p.total, p.base, 0), ""], [dayChange(p)[0], money(p.dayPnl, p.base, 0), cls(p.dayPnl), esc(dayChange(p)[1])],
      ["Total gain", money(p.totalGain, p.base, 0), cls(p.totalGain), gainParts],
      ["Est. income / yr", money(p.annualIncome, p.base, 0), "", noIncome && `<span class="muted">${noIncome}</span>`],
    ].map(([l, v, c, s]) => `<div class="kpi"><div class="l">${l}</div><div class="v ${c}">${v}</div>${s ? `<div class="s">${s}</div>` : ""}</div>`).join("")
      : `<div class="muted">No holdings yet. <a data-goto="portfolio">Add your first position →</a></div>`;
    $("#dashExtras").innerHTML = p.positions.length ? snapshotExtras(p) : "";
  }).catch(() => {});

  loadDigest();
  // Only once it's in sight: it's the last thing on the page, and scoring every stock would slow the rest
  const oppEl = $("#dashOpp");
  const oppOff = (() => { try { return localStorage.getItem("dashOppHidden") === "1"; } catch { return false; } })();
  $(".opp-dash", oppEl).classList.toggle("hidden", oppOff); $("#dashOppHide").textContent = oppOff ? "Show" : "Hide";
  $("#dashOppHide").onclick = (e) => { e.stopPropagation(); try { localStorage.setItem("dashOppHidden", oppOff ? "0" : "1"); } catch { /* not remembered */ } loadDashboard(); };
  oppEl._watch?.disconnect();
  oppEl._watch = new IntersectionObserver((es) => { if (es.some((x) => x.isIntersecting)) { oppEl._watch.disconnect(); loadDashOpp(); } }, { rootMargin: "300px" });
  if (!oppOff) oppEl._watch.observe(oppEl);
  const wt = $("#watchTable");
  if (!wt.innerHTML) loading(wt);
  try {
    const w = await api("/api/watchlist");
    table(wt, [
      { k: "ticker", label: "Ticker", fmt: symCell }, { k: "price", label: "Price", num: 1, fmt: priceOf },
      { k: "day", label: "1D", num: 1, fmt: (v) => cpct(v, 2) }, { k: "ret1m", label: "1M", num: 1, fmt: (v) => cpct(v) },
      { k: "ret1y", label: "1Y", num: 1, fmt: (v) => cpct(v) }, { k: "rsi", label: "RSI", num: 1, fmt: (v) => num(v, 0) },
      { k: "composite", label: "Score", num: 1, fmt: (v) => `${num(v, 0)}` }, { k: "stance", label: "Stance", fmt: badge },
      { k: "ticker", label: "", fmt: (v) => `<button class="btn danger" data-rm="${esc(v)}">Remove</button>` },
    ], w, { stock: (r) => r.ticker, empty: "Your watchlist is empty. Research a ticker and click “+ Watchlist”." })
    .afterDraw(() => $$("[data-rm]", wt).forEach((b) => b.onclick = async () => { await api(`/api/watchlist/${encodeURIComponent(b.dataset.rm)}`, { method: "DELETE" }); loadDashboard(); }));
  } catch (e) { wt.innerHTML = `<div class="muted">${esc(e.message)}</div>`; }
}
const DIGEST_RULES = "Each line is a rule with its figures. The Long-term switch leaves out the short-term lines (a day's moves, RSI, stance changes, the portfolio's day and market moves) and keeps the rest. In order: your alerts, journal reminders and approved orders not yet marked done; your portfolio's latest-day change, its core share against your target, any warnings, this month's planned money not yet invested and dividends Yahoo lists while you held a holding that aren't recorded; holdings and watchlist names that moved 3% or more in a day, have an RSI over 70 or under 30, report earnings or go ex-dividend soon, score Weak or change stance; dashboard tiles that moved more than usual for their kind (indexes 2% in a day or 8% in a month, bitcoin 5% or 15%, currencies 1% or 3%, the VIX 15% or 30%, yields 0.15 or 0.40 percentage points); and headlines from the past 3 days that name a stock or coin you hold or watch (funds left out: their feed is general news). When none of yours has any, the day's market headlines take their place, marked as such.";
$("#digestInfo").innerHTML = infoIcon(DIGEST_RULES);
// Two tabs: Highlights (alerts, journal, portfolio, holdings and watchlist, market moves) and News (headlines naming your
// stocks). The choice is remembered; switching only redraws, it doesn't ask the server again.
const digestTab = () => { try { return localStorage.getItem("digestTab") === "news" ? "news" : "highlights"; } catch { return "highlights"; } };
// Long-term: a quieter Highlights for buy-and-hold, without the lines about a day or a week (the server marks them
// `short`). News stays as it is. Remembered; flipping only redraws.
const digestLong = () => { try { return localStorage.getItem("digestLong") === "1"; } catch { return false; } };
function renderDigest() {
  const ul = $("#digestList"), d = state.digest, tab = digestTab();
  if (!d) return;
  const long = digestLong(), hidden = long ? d.items.filter((i) => i.short).length : 0;
  const news = d.items.filter((i) => i.kind === "news"), mine = d.items.filter((i) => i.kind !== "news" && !(long && i.short));
  $$("#digestTabs button").forEach((b) => {
    b.classList.toggle("on", b.dataset.tab === tab);
    b.textContent = `${b.dataset.tab === "news" ? "News" : "Highlights"} (${(b.dataset.tab === "news" ? news : mine).length})`;
  });
  const shown = tab === "news" ? news : mine;
  // Market headlines stand in when none of your stocks or coins has any: said at the top, so it's clear why
  const marketNote = tab === "news" && shown.length && shown.every((i) => i.market)
    ? '<li class="muted sm">None of the stocks or coins you hold or watch has headlines from the past 3 days, so these are headlines about the market as a whole.</li>' : "";
  // A headline links to its source; the link keeps its own job inside a row that opens the stock
  const text = (i) => i.url ? `<a href="${esc(i.url)}" target="_blank" rel="noopener noreferrer">${esc(i.text)}</a>` : esc(i.text);
  ul.innerHTML = shown.length ? marketNote + shown.map((i) => `<li class="t${i.tone}${i.kind ? ` k-${esc(i.kind)}` : ""}" data-t="${esc(i.ticker || "")}"${i.ticker ? ` data-stock="${esc(i.ticker)}"` : i.kind === "portfolio" ? ` data-goto="portfolio"` : ""}>${text(i)}${i.alertId ? ` <button class="btn ghost sm" data-dismiss="${i.alertId}">Dismiss</button>` : ""}</li>`).join("")
    : `<li>${tab === "news" ? "No headlines from the past 3 days name a stock you hold or watch." : long ? "Nothing to act on for a long-term investor today." : "Quiet day — nothing notable on your names."}</li>`;
  if (tab !== "news" && hidden) ul.insertAdjacentHTML("beforeend", `<li class="muted sm digest-hidden">Long-term view: ${hidden} short-term line${hidden > 1 ? "s" : ""} (a day's moves, RSI, stance changes, markets) left out.</li>`);
  $$("[data-dismiss]", ul).forEach((b) => b.onclick = async (e) => {
    e.stopPropagation(); await api(`/api/alerts/${b.dataset.dismiss}/dismiss`, { method: "POST" });
    d.items = d.items.filter((i) => String(i.alertId) !== b.dataset.dismiss); renderDigest(); checkFiredAlerts();
  });
}
// The first load shows a spinner. A refresh keeps the current list in place, faded, and swaps in the new one in a
// single step, so nothing jumps or flickers; if it fails, the old list stays and a message says so.
async function loadDigest() {
  const ul = $("#digestList"), btn = $("#refreshDigest"), had = !!state.digest;
  if (had) { ul.classList.add("refreshing"); btn.disabled = true; btn.textContent = "Refreshing…"; }
  else loading(ul, "Scanning your portfolio, watchlist and markets…");
  try { state.digest = await api("/api/digest"); renderDigest(); }
  catch (e) { if (had) toast(`The digest couldn't be refreshed: ${e.message}`); else ul.innerHTML = `<li>${esc(e.message)}</li>`; }
  finally { ul.classList.remove("refreshing"); btn.disabled = false; btn.textContent = "Refresh"; }
}
$$("#digestTabs button").forEach((b) => b.onclick = () => {
  try { localStorage.setItem("digestTab", b.dataset.tab); } catch { /* not remembered, but still shown */ }
  if (state.digest) renderDigest(); else $$("#digestTabs button").forEach((x) => x.classList.toggle("on", x === b));
});
$$("#digestTabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === digestTab()));
$("#digestLong").checked = digestLong();
$("#digestLong").onchange = (e) => {
  try { localStorage.setItem("digestLong", e.target.checked ? "1" : "0"); } catch { /* not remembered, but still shown */ }
  renderDigest();
};
$("#refreshDigest").onclick = loadDigest;

// Research's advanced tools stay folded unless you opened them last time
(() => {
  const adv = $("#rAdvanced");
  try { adv.open = localStorage.getItem("rAdvanced") === "1"; } catch { /* closed */ }
  adv.addEventListener("toggle", () => { try { localStorage.setItem("rAdvanced", adv.open ? "1" : "0"); } catch { /* not remembered */ } });
  // The fold names the tools this asset has (a fund has no DCF or ownership), kept in step as cards show or hide
  const cards = [["#dcfCard", "DCF valuation"], ["#rOwnCard", "ownership"], ["#ptCard", "pre-trade check"]];
  const name = () => {
    const shown = cards.filter(([id]) => !$(id).classList.contains("hidden")).map(([, n]) => n);
    $("#rAdvList").textContent = shown.length ? shown.join(", ").replace(/^./, (c) => c.toUpperCase()) : "";
  };
  const watch = new MutationObserver(name);
  cards.forEach(([id]) => watch.observe($(id), { attributes: true, attributeFilter: ["class"] }));
  name();
})();

/* ---------------------------------------------------------------- research */
// The range is how far back the chart goes; bars is how much time each candle covers
const chartUrl = () => `/api/stock/${encodeURIComponent(state.ticker)}?period=${state.period}&bars=${state.bars}`;
// ---- Research's start page: before a stock is chosen, a search and quick picks (recently viewed, your holdings, your
// watchlist, the day's most traded), each with its logo; a click opens the stock
const RECENT_MAX = 8;
function recentStocks() { try { return JSON.parse(localStorage.getItem("recentStocks") || "[]").filter((x) => x && x.t); } catch { return []; } }
function rememberStock(t, name) {
  try { localStorage.setItem("recentStocks", JSON.stringify([{ t, n: name || "" }, ...recentStocks().filter((x) => x.t !== t)].slice(0, RECENT_MAX))); } catch { /* this visit only */ }
}
function rsChips(list) {
  return list.map((x) => `<button type="button" class="rs-chip" data-stock="${esc(x.t)}" title="Research ${esc(x.n || x.t)}">${logoOf(x.t, x.n, 28)}<span><b>${esc(x.t)}</b><small>${esc(x.n || "")}</small></span></button>`).join("");
}
async function renderResearchStart() {
  $("#researchStart").classList.remove("hidden"); $("#researchBody").classList.add("hidden"); $("#researchEmpty").classList.add("hidden");
  // Ready to type: the search box at the top takes the cursor (and shows its outline)
  requestAnimationFrame(() => $("#globalSearch").focus({ preventScroll: true }));
  const box = $("#rsGroups");
  const group = (key, title, list, note) => list.length ? `<section class="rs-group" data-g="${key}"><h4>${esc(title)}${note ? ` <span class="muted">${esc(note)}</span>` : ""}</h4><div class="rs-chips">${rsChips(list)}</div></section>` : "";
  const groups = { recent: group("recent", "Recently viewed", recentStocks()) };
  const draw = () => { box.innerHTML = ["recent", "held", "watch", "popular"].map((k) => groups[k] || "").join(""); };
  draw();
  const [pf, wl, pop] = await Promise.all([api("/api/portfolio").catch(() => null), api("/api/watchlist").catch(() => []), api("/api/compare/start").catch(() => null)]);
  if (state.ticker) return;  // a stock was opened meanwhile
  groups.held = group("held", "Your holdings", (pf?.positions || []).map((r) => ({ t: r.ticker, n: r.name })));
  groups.watch = group("watch", "Your watchlist", (wl || []).map((r) => ({ t: r.ticker, n: r.name })));
  groups.popular = group("popular", "Most traded today", (pop?.popular || []).map((t) => ({ t, n: pop.names?.[t] && pop.names[t] !== t ? pop.names[t] : "" })), "large companies, on Yahoo");
  draw();
}
// The quick picks are buttons, which the page-wide stock click leaves alone: they open their stock here (Ctrl/Cmd or
// a middle click opens a new tab, as elsewhere)
$("#rsGroups").addEventListener("click", (e) => { const c = e.target.closest(".rs-chip"); if (!c) return; if (e.ctrlKey || e.metaKey) openInNewTab(c.dataset.stock); else openStock(c.dataset.stock); });
$("#rsGroups").addEventListener("auxclick", (e) => { const c = e.button === 1 && e.target.closest(".rs-chip"); if (c) { e.preventDefault(); openInNewTab(c.dataset.stock); } });
async function openStock(t, period) {
  if (state.ticker !== t.toUpperCase()) window.scrollTo(0, 0);  // another stock starts at the top too, also from Research itself
  state.ticker = t.toUpperCase(); state.period = period || state.period;
  show("research");
  $("#researchEmpty").classList.add("hidden"); $("#researchStart").classList.add("hidden");
  const body = $("#researchBody");
  body.classList.remove("hidden"); body.style.opacity = 0.5;
  const request = ++state.stockRequest; // a slower reply for an earlier stock must not overwrite this one
  try {
    const s = await api(chartUrl());
    if (request !== state.stockRequest) return;
    state.stock = s; body.style.opacity = 1;
    rememberStock(state.ticker, s.info?.name);
    renderHeader(s); renderPrice(s); renderFactors(s); renderStats(s); renderFin(s);
    loadPeers(state.ticker, request);
    $("#briefOut").innerHTML = "Combines scores, price action, fundamentals and headlines into a bull/bear summary.";
    $("#briefOut").classList.add("muted");
    // Said as it is: written by the AI when one is set up, from the app's own rules otherwise
    const ai = !!state.meta?.ai;
    $("#btnBriefLabel").textContent = ai ? "Generate AI brief" : "Generate brief";
    $("#btnBrief").title = ai ? `Written by ${state.meta.aiInfo?.model || "the AI"}, with every figure checked against the data`
      : "No AI is set up, so the brief is written from the app's own rules. Set an AI model in .env for a written one.";
    $("#rAbout").textContent = s.info.longBusinessSummary || "No description available.";
    $("#ptOut").innerHTML = ""; ["#ptAmount", "#ptStop", "#ptRisk"].forEach((id) => $(id).value = "");
    $("#ptEntry").value = s.stats.price.toFixed(2);
    $("#ptAmountLabel").textContent = `Amount (${state.meta.settings.base_currency})`;
    $("#ptRiskLabel").textContent = `Most I'd lose (${state.meta.settings.base_currency})`;
    // The default growth: revenue a year over three years where there are the statements, else the latest quarter
    const g = isNum(s.info.revenueGrowth3y) ? s.info.revenueGrowth3y : s.info.revenueGrowth; $("#dGrowth").value = isNum(g) ? Math.min(Math.max(g * 100, 0), 15).toFixed(1) : 5;
    $("#dDisc").value = ""; $("#dTerm").value = "";  // the statement currency's rates, filled in by the first run
    if (hasDcf(s)) runDcf();
    loadNews(); loadEarnings(); loadFund(s); loadOwnership(s); renderHistory(s);
  } catch (e) {
    if (request !== state.stockRequest) return;
    body.style.opacity = 1; body.classList.add("hidden"); $("#researchEmpty").classList.remove("hidden");
    $("#researchEmpty").textContent = e.message;
  }
}
function renderHeader(s) {
  const i = s.info, st = s.stats;
  $("#rSym").textContent = s.ticker; $("#rName").textContent = i.name || ""; $("#rLogo").innerHTML = logoOf(s.ticker, i.name, "lg");
  const when = (iso, days) => (iso ? `${iso} (${days === 0 ? "today" : `in ${days}d`})` : null);
  $("#rTags").innerHTML = [i.assetClass, i.region, i.sector, i.currency].filter(Boolean).map((x) => `<span class="pill">${esc(x)}</span>`).join("")
    + (s.events.earnings ? `<span class="pill warn">Earnings ${esc(when(s.events.earnings, s.events.earningsDays))}</span>` : "")
    + (s.events.exDividend ? `<span class="pill warn">Ex-dividend ${esc(when(s.events.exDividend, s.events.exDividendDays))}</span>` : "");
  $("#rPrice").textContent = priceOf(st.price, i);
  $("#rFresh").innerHTML = st.stale ? `<span class="pill warn">Old data from ${esc(st.asOf)}: Yahoo isn't responding</span>` : `<span class="muted sm">Prices to ${esc(st.asOf)}</span>`;
  $("#rChange").innerHTML = `<span class="${cls(st.change)}">${st.change > 0 ? "+" : ""}${num(st.change)} (${pct(st.changePct, 2)})</span> <span class="muted sm">1D</span>`;
  const sc = s.scores.composite;
  $("#rScore").textContent = num(sc, 0);
  $("#rScore").style.background = `conic-gradient(${scoreColor(sc)} ${(sc || 0) * 3.6}deg, ${C("--line")} 0)`;
  const w = state.meta.settings.weights;
  const [kind, why] = compositeBasis(i, s.scores);
  const basis = kind || (Object.values(w).every((v) => Math.abs(v - 0.2) < 0.005) ? "balanced"
    : Object.entries(w).map(([k, v]) => `${factorTitle(k)[0]} ${Math.round(v * 100)}`).join(" · "));
  const note = s.scores.stanceNote ? `${s.scores.stanceNote} ${why || ""}`.trim() : why;
  $("#rStance").innerHTML = `${badge(s.scores.stance)}<div class="muted sm">Composite (${esc(basis)})${note ? ` ${infoIcon(note)}` : ""}</div>`;
  $("#btnWatch").textContent = s.watched ? "✓ Watching" : "+ Watchlist";
}
// The mouse wheel scrolls the page, as everywhere else; Ctrl (or Cmd) + wheel zooms the chart around the pointer.
// Dragging still pans and a touchpad pinch still zooms.
function lwChart(el, height) {
  const chart = LightweightCharts.createChart(el, {
    height, layout: { background: { color: "transparent" }, attributionLogo: false, textColor: C("--muted"), fontFamily: "IBM Plex Mono" },
    grid: { vertLines: { color: C("--grid") }, horzLines: { color: C("--grid") } }, rightPriceScale: { borderColor: C("--line") },
    timeScale: { borderColor: C("--line") }, crosshair: { mode: 0 }, autoSize: true,
    handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
    handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
  });
  el._lw = chart;
  if (!el.dataset.ctrlZoom) {  // the element outlives its charts, so the listener is added once
    el.dataset.ctrlZoom = "1";
    el.addEventListener("wheel", (e) => {
      if (!(e.ctrlKey || e.metaKey) || !el._lw) return;  // a plain wheel scrolls the page
      e.preventDefault();  // and Ctrl + wheel zooms this chart, not the whole page
      const ts = el._lw.timeScale(), r = ts.getVisibleLogicalRange();
      if (!r) return;
      const at = ts.coordinateToLogical(e.clientX - el.getBoundingClientRect().left) ?? (r.from + r.to) / 2;
      const f = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      if (f < 1 && r.to - r.from < 10) return;  // close enough: a few bars across
      ts.setVisibleLogicalRange({ from: at - (at - r.from) * f, to: at + (r.to - at) * f });
    }, { passive: false });
  }
  return chart;
}
const series = (c, k) => c.time.map((t, i) => (isNum(c[k][i]) ? { time: t, value: c[k][i] } : null)).filter(Boolean);
function renderPrice(s) {
  state.lw.forEach((c) => c.remove()); state.lw = [];
  const c = s.candles, intraday = c.intraday;
  $("#indPanes").classList.toggle("hidden", !!intraday || !indOpen());
  $("#indFold").classList.toggle("hidden", !!intraday); $("#indFold").open = indOpen();
  $("#barSeg").classList.toggle("hidden", !!intraday);
  // Moving averages and Bollinger bands come from daily prices, so 1D/5D (minute candles) can't draw them: their boxes
  // are hidden there rather than greyed out still ticked, which read as a setting stuck on. Your choice is kept.
  ["#tSma", "#tBb"].forEach((id) => { $(id).closest("label").classList.toggle("hidden", !!intraday); });
  $("#tVol").closest(".toggles").title = intraday ? "Moving averages and Bollinger bands use daily prices, so they show from 1M" : "";
  $$("#barSeg button").forEach((x) => x.classList.toggle("on", x.dataset.b === c.bars));
  $("#chartNote").textContent = c.note ? c.note
    : intraday ? `${intraday.replace("m", "-minute")} candles, in the market's local time. Moving averages, RSI and MACD use daily prices, so they appear from 1M.`
    : c.bars === "week" ? "One candle per week. The lines are still daily (SMA 50 is 50 days), taken at each week's last close." : "";
  const main = lwChart($("#priceChart"), 400);
  state.lw = [main];
  if (intraday) main.applyOptions({ timeScale: { timeVisible: true, secondsVisible: false } });
  drawPrice(main, c);
  if ($("#tVol").checked) {
    const v = main.addHistogramSeries({ priceFormat: { type: "volume" }, priceScaleId: "vol" });
    main.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    v.setData(c.time.map((t, i) => ({ time: t, value: c.volume[i], color: c.close[i] >= c.open[i] ? tint("--up", "44") : tint("--down", "44") })));
  }
  if (!intraday && $("#tSma").checked) {
    main.addLineSeries({ color: C("--accent"), lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false, title: "SMA50" }).setData(series(c, "sma50"));
    main.addLineSeries({ color: C("--accent2"), lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false, title: "SMA200" }).setData(series(c, "sma200"));
  }
  if (!intraday && $("#tBb").checked) {
    for (const k of ["bbUpper", "bbLower"]) main.addLineSeries({ color: tint("--violet", "99"), lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false }).setData(series(c, k));
  }
  if (!intraday) drawIndicators(c);
  main.timeScale().fitContent();
  // keep the panes in sync
  let syncing = false;
  state.lw.forEach((src) => src.timeScale().subscribeVisibleLogicalRangeChange((rng) => {
    if (syncing || !rng) return; syncing = true;
    state.lw.forEach((dst) => dst !== src && dst.timeScale().setVisibleLogicalRange(rng)); syncing = false;
  }));
}
// Candles show each period's open, high, low and close; area and line show only the close,
// coloured by whether the price rose or fell over the range on screen
function drawPrice(chart, c) {
  const ohlc = c.time.map((t, i) => ({ time: t, open: c.open[i], high: c.high[i], low: c.low[i], close: c.close[i] }));
  const closes = c.time.map((t, i) => ({ time: t, value: c.close[i] }));
  const tone = c.close.at(-1) >= c.close[0] ? C("--up") : C("--down");
  if (state.kind === "line") chart.addLineSeries({ color: tone, lineWidth: 2 }).setData(closes);
  else if (state.kind === "area") chart.addAreaSeries({ lineColor: tone, topColor: `${tone}55`, bottomColor: `${tone}05`, lineWidth: 2 }).setData(closes);
  else chart.addCandlestickSeries({ upColor: C("--up"), downColor: C("--down"), borderVisible: false, wickUpColor: C("--up"), wickDownColor: C("--down") }).setData(ohlc);
}
// RSI and MACD stay folded until you open them; the choice is remembered
function indOpen() { try { return localStorage.getItem("indOpen") === "1"; } catch { return false; } }
$("#indFold summary").onclick = (e) => {
  e.preventDefault();
  try { localStorage.setItem("indOpen", indOpen() ? "0" : "1"); } catch { /* not remembered */ }
  if (state.stock) renderPrice(state.stock);
};
function drawIndicators(c) {
  if (!indOpen()) return;
  const rsi = lwChart($("#rsiChart"), 110), macd = lwChart($("#macdChart"), 110);
  state.lw.push(rsi, macd);
  const r = rsi.addLineSeries({ color: C("--violet"), lineWidth: 1.5, priceLineVisible: false });
  r.setData(series(c, "rsi"));
  r.createPriceLine({ price: 70, color: tint("--down", "88"), lineStyle: 2, axisLabelVisible: false });
  r.createPriceLine({ price: 30, color: tint("--up", "88"), lineStyle: 2, axisLabelVisible: false });
  macd.addHistogramSeries({ priceLineVisible: false }).setData(c.time.map((t, i) => (isNum(c.macdHist[i]) ? { time: t, value: c.macdHist[i], color: c.macdHist[i] >= 0 ? tint("--up", "88") : tint("--down", "88") } : null)).filter(Boolean));
  macd.addLineSeries({ color: C("--accent"), lineWidth: 1, priceLineVisible: false, lastValueVisible: false }).setData(series(c, "macd"));
  macd.addLineSeries({ color: C("--accent2"), lineWidth: 1, priceLineVisible: false, lastValueVisible: false }).setData(series(c, "macdSignal"));
}
// A new period only changes the chart, so your brief, DCF inputs and pre-trade check stay as they are
async function reloadChart() {
  const request = ++state.stockRequest;
  const s = await api(chartUrl());
  if (request === state.stockRequest) { state.stock = s; renderPrice(s); }
}
// Long ranges start with weekly candles, because a thousand daily ones are too crowded to read
$$("#periodSeg button").forEach((b) => b.onclick = () => {
  $$("#periodSeg button").forEach((x) => x.classList.toggle("on", x === b));
  state.period = b.dataset.p;
  state.bars = ["2y", "5y"].includes(state.period) ? "week" : "day";
  reloadChart();
});
$$("#barSeg button").forEach((b) => b.onclick = () => { state.bars = b.dataset.b; reloadChart(); });
// The chart type only changes the drawing, so it needs no new data, and it's remembered for next time
const markKind = () => $$("#kindSeg button").forEach((x) => x.classList.toggle("on", x.dataset.k === state.kind));
try { state.kind = localStorage.getItem("chartKind"); } catch { state.kind = null; }
if (!["candle", "area", "line"].includes(state.kind)) state.kind = "candle"; // also covers a type that no longer exists
markKind();
$$("#kindSeg button").forEach((b) => b.onclick = () => {
  state.kind = b.dataset.k; markKind();
  try { localStorage.setItem("chartKind", state.kind); } catch { /* private window: just not remembered */ }
  if (state.stock) renderPrice(state.stock);
});
// The chart's layers start on and keep your choice, like the range and candle style
(() => {
  let saved = {}; try { saved = JSON.parse(localStorage.getItem("chartLayers") || "{}") || {}; } catch { /* all on */ }
  ["#tSma", "#tBb", "#tVol"].forEach((id) => {
    if (typeof saved[id] === "boolean") $(id).checked = saved[id];
    $(id).onchange = () => {
      try { localStorage.setItem("chartLayers", JSON.stringify(Object.fromEntries(["#tSma", "#tBb", "#tVol"].map((x) => [x, $(x).checked])))); } catch { /* this visit only */ }
      if (state.stock) renderPrice(state.stock);
    };
  });
})();

function fmtBound(v, fmt) {
  if (fmt === "pct") return `${+(v * 100).toFixed(1)}%`;
  return fmt === "x" ? `${v}x` : `${v}`;
}
function fmtPart(p) {
  if (p.fmt === "loss") return "loss";
  if (p.fmt === "negative equity") return "negative equity";
  if (p.fmt === "pct") return pct(p.value, 1, false);
  if (p.fmt === "x") return isNum(p.value) ? `${num(p.value, 2)}x` : "—";
  return num(p.value, 2);
}
// With Settings' "Within the sector", a factor's line says what its score is and gives the fixed-threshold one
function basisLine(b, n) {
  if (b?.kind !== "sector" || !["value", "quality", "growth"].includes(n)) return "";
  if (b.pending) return `<div class="basis muted sm">On the fixed thresholds while the sector table is prepared</div>`;
  const w = b.within?.[n];
  if (!w) return "";
  return w.beats == null ? `<div class="basis muted sm">Fixed thresholds: only ${w.of} other ${esc(b.sector)} stock${w.of === 1 ? " has" : "s have"} this score</div>`
    : `<div class="basis muted sm">Within ${esc(b.sector)}: beats ${pct(w.beats, 0, false)} of ${w.of} · ${num(w.fixed, 0)} on the fixed thresholds</div>`;
}
function renderFactors(s) {
  const f = s.scores.factors, names = ["value", "quality", "growth", "momentum", "risk"];
  const b = s.scores.basis;
  $("#rCoverage").innerHTML = `Data coverage ${Math.round(s.scores.coverage * 100)}% (${s.scores.metricsScored} of ${s.scores.metricsTotal} metrics)`
    + (b?.kind === "sector" && !b.pending ? ` · value, quality and growth within the sector${isNum(b.fixedComposite) ? `; ${num(b.fixedComposite, 0)} overall on the fixed thresholds` : ""} ${infoIcon(BASIS_INFO)}` : "");
  mkChart("radar", {
    type: "radar",
    data: { labels: names.map(factorTitle), datasets: [{ data: names.map((n) => f[n]), spanGaps: true, backgroundColor: tint("--accent", "33"), borderColor: C("--accent"), pointBackgroundColor: C("--accent") }] },
    options: { maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { r: { min: 0, max: 100, ticks: { display: false, stepSize: 25 }, grid: { color: C("--line") }, angleLines: { color: C("--line") }, pointLabels: { color: C("--text"), font: { size: 12 } } } } },
  });
  $("#factorList").innerHTML = names.map((n) => `<div class="factor"><div class="fh"><span>${factorName(n)} ▸ ${factorInfo(n)}</span><span style="color:${scoreColor(f[n])}">${isNum(f[n]) ? num(f[n], 0) : "—"}</span></div>${isNum(f[n]) ? bar(f[n]) : `<div class="gap">${esc(s.scores.thin?.[n] || factorGap(s.info, n))}</div>`}${basisLine(s.scores.basis, n)}<div class="peer" data-peer="${n}"></div>
    <div class="parts">${(s.scores.breakdown[n] || []).map((p) => `<div><span>${esc(p.label)}<small>0 at ${fmtBound(p.bad, p.fmt === "loss" ? "num" : p.fmt === "negative equity" ? "x" : p.fmt)}, 100 at ${fmtBound(p.good, p.fmt === "loss" ? "num" : p.fmt === "negative equity" ? "x" : p.fmt)}</small></span><span>${fmtPart(p)}</span><span style="color:${scoreColor(p.score)}"${p.note ? ` title="${esc(p.note)}"` : ""}>${isNum(p.score) ? num(p.score, 0) : p.note ? "not used" : "n/a"}</span></div>${p.note && p === (s.scores.breakdown[n] || []).find((x) => x.note) ? `<div class="part-note">${esc(p.note)}</div>` : ""}`).join("") || '<div><span>No data for this factor</span></div>'}</div></div>`).join("");
  $$(".factor .fh").forEach((h) => h.onclick = (e) => { if (!e.target.closest(".info")) h.parentElement.classList.toggle("open"); });
  $("#signalList").innerHTML = s.scores.signals.map((x) => `<li class="t${x.tone}">${esc(x.text)}</li>`).join("") || "<li>No notable signals.</li>";
}
// Where each score stands among the other stocks of its sector, from every market in the list. It loads after the
// page, since the first ranking of the hour scores the whole list.
const PEER_INFO = "Ranks compare a score with the other stocks in the same sector, from every market in ClearYield's list. 50% is the "
  + "sector's middle. The score itself is on one fixed scale for every stock, so a bank and a software company meet the same limits; "
  + "the rank says how it compares with its own kind. A sector with fewer than 8 others isn't ranked.";
async function loadPeers(t, request, tries = 0) {
  const stock = state.stock?.info?.assetClass === "Stocks";
  if (!tries || !$("#rPeers .dl-loader")) $("#rPeers").innerHTML = stock ? '<span class="muted">Comparing with its sector…</span>' : "";
  $$(".factor .peer").forEach((el) => { el.textContent = ""; });
  if (!stock) return;
  let r;
  try { r = await api(`/api/stock/${encodeURIComponent(t)}/peers`); } catch { r = null; }
  if (request !== state.stockRequest) return;
  if (!r) { $("#rPeers").innerHTML = ""; return; }
  if (r.pending) {  // the first ranking of the followed regions is being built in the background: look again shortly
    dlLoader($("#rPeers"), "ranks", "Sector ranks are being prepared: the first ranking downloads every stock in the regions you follow…");
    if (tries < 180) setTimeout(() => { if (request === state.stockRequest) loadPeers(t, request, tries + 1); }, 5000);  // up to 15 minutes, as long as the build may wait on Yahoo
    return;
  }
  const where = Object.entries(r.regions).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(k)} ${v}`).join(", ");
  const line = (k) => {
    const x = r.ranks[k];
    if (state.stock?.scores?.basis?.within?.[k]?.beats != null) return "";  // already the score itself, said above
    if (!isNum(state.stock?.scores?.factors?.[k]) && k !== "composite") return "";  // no score of its own: nothing to rank
    if (x.beats == null) return x.of ? `only ${x.of} other ${esc(r.sector)} stock${x.of === 1 ? " has" : "s have"} this score: too few to rank` : "";
    return `${x.beats < 0.45 ? '<b class="peer-low">below its sector</b>: ' : x.beats > 0.55 ? "" : "about average for its sector: "}better than <b>${pct(x.beats, 0, false)}</b> of ${x.of} ${esc(r.sector)} stocks · their middle: ${num(x.median, 0)}`;
  };
  const c = r.ranks.composite;
  $("#rPeers").innerHTML = (c.beats == null
    ? `<span class="muted">${r.others} other ${esc(r.sector)} stock${r.others === 1 ? "" : "s"} in the list: too few to rank against</span>`
    : `In its sector: the overall score is better than <b>${pct(c.beats, 0, false)}</b> of ${c.of} other ${esc(r.sector)} stocks <span class="muted">(${where})</span>`) + ` ${infoIcon(PEER_INFO)}`;
  $$(".factor .peer").forEach((el) => { el.innerHTML = line(el.dataset.peer); });
}
// A large amount in its currency, compactly ("€490.33B", "KWD 8.05B"): a market cap in the main unit, never pence or fils
function bigMoney(v, cur) {
  if (!isNum(v)) return "—";
  try { return new Intl.NumberFormat(undefined, { style: "currency", currency: cur, notation: "compact", maximumFractionDigits: 2 }).format(v); }
  catch { return `${big(v)} ${esc(cur || "")}`.trim(); }
}
function renderStats(s) {
  const i = s.info, st = s.stats, cur = i.currency;
  const rows = [
    [term("Market cap"), bigMoney(i.marketCap, MAIN_UNIT[i.currency] || i.currency)], ["52w high", priceOf(st.high52, i)], ["52w low", priceOf(st.low52, i)], [term("RSI (14)", "RSI"), num(st.rsi, 0)],
    ["1M", cpct(st.ret1m)], ["3M", cpct(st.ret3m)], [term("YTD"), cpct(st.ytd)], ["1Y", cpct(st.ret1y)], [term("5Y CAGR", "CAGR"), cpct(st.ret5yCagr)],
    [term("Volatility 1Y", "Volatility"), pct(st.vol1y, 1, false)], [term("Max drop 1Y", "Drawdown"), cpct(st.maxDD1y)], [term("Sharpe 1Y", "Sharpe"), num(st.sharpe1y)],
    [term("Beta (2Y vs bench)", "Beta"), num(st.betaCalc)], [term("P/E"), num(i.trailingPE, 1)], [term("Fwd P/E"), num(i.forwardPE, 1) + (i.forwardNote ? ` ${infoIcon(i.forwardNote)}` : "")], [term("P/B"), num(i.priceToBook, 1)],
    [term("EV/EBITDA"), num(i.enterpriseToEbitda, 1)], [term("ROE"), pct(i.returnOnEquity, 1, false)],
    [term("Op. margin"), pct(i.operatingMargins, 1, false)], [term("Net margin"), pct(i.profitMargins, 1, false)], [term("Debt/Equity"), isNum(i.debtToEquity) ? num(i.debtToEquity) + "x" : "—"],
    [term("Rev. growth, last quarter", "Rev. growth"), cpct(i.revenueGrowth)], [term("EPS growth, last quarter", "EPS growth"), cpct(i.earningsGrowth)], [term("Div. yield"), `${pct(i.dividendYield, 2, false)}${i.dividendNote ? infoIcon(i.dividendNote) : ""}`],
    [term("Payout ratio"), pct(i.payoutRatio, 0, false)], [term("Analyst target"), money(i.targetMeanPrice, cur)], [term("Consensus"), esc((i.recommendationKey || "—").replace("_", " "))],
  ];
  const shown = i.assetClass === "Stocks" ? rows : rows.filter(([, v]) => String(v).replace(/<[^>]+>/g, "") !== "—"); // funds have no fundamentals
  // The dates come after the figures, on a line of their own: they're events, not statistics
  const dates = i.assetClass === "Stocks" ? `<p class="stat-dates sm"><span class="muted">Next earnings</span> ${esc(s.events.earnings || "not announced")}<span class="muted">·</span><span class="muted">Ex-dividend</span> ${esc(s.events.exDividend || "not announced")}</p>` : "";
  $("#statGrid").innerHTML = shown.map(([k, v]) => `<div><span>${k}</span><span>${v}</span></div>`).join("");
  $("#statDates").innerHTML = dates;
}
// Company statements and a cash-flow valuation only mean something for a company: for a fund, crypto, an index or a
// currency both cards are hidden and their neighbours take the full row
const isCompany = (s) => s.info.assetClass === "Stocks";
// A bank's free cash flow follows its deposits and loans, so a cash-flow valuation and FCF bars would mislead
const isBank = (s) => /bank/i.test(s.info.industry || "");
const isFinancial = (s) => isBank(s) || /insurance|capital markets|asset management|financial data|stock exchange|financial conglomerate/i.test(s.info.industry || "");
const hasDcf = (s) => isCompany(s) && !isFinancial(s);
function renderFin(s) {
  $("#finCard").classList.toggle("hidden", !isCompany(s)); $("#dcfCard").classList.toggle("hidden", !hasDcf(s));
  const f = s.financials || [];
  $("#finEmpty").classList.toggle("hidden", !!f.length); $("#finChart").classList.toggle("hidden", !f.length);
  if (!f.length) return;
  mkChart("finChart", {
    type: "bar",
    data: { labels: f.map((x) => x.year), datasets: [
      { label: "Revenue", data: f.map((x) => x.revenue), backgroundColor: tint("--accent2", "aa") },
      { label: "Net income", data: f.map((x) => x.netIncome), backgroundColor: tint("--accent", "aa") },
      ...(isFinancial(s) ? [] : [{ label: "Free cash flow", data: f.map((x) => x.fcf), backgroundColor: tint("--violet", "aa") }])] },
    options: { plugins: { tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${big(c.raw)}` } } }, scales: { y: { beginAtZero: true, ticks: { callback: (v) => big(v) } } } },
  });
}
async function runDcf() {
  const ticker = state.ticker;
  const out = $("#dcfOut"); const q = new URLSearchParams({ growth: $("#dGrowth").value / 100, years: $("#dYears").value });
  if ($("#dDisc").value !== "") q.set("discount", $("#dDisc").value / 100);
  if ($("#dTerm").value !== "") q.set("terminal", $("#dTerm").value / 100);
  try {
    const d = await api(`/api/dcf/${encodeURIComponent(ticker)}?${q}`);
    if (ticker !== state.ticker) return;
    if (d.error) { out.innerHTML = `<div class="muted">${esc(d.error)}</div>`; return; }
    const cur = state.stock.info.currency, r = d.rates;
    if ($("#dDisc").value === "") $("#dDisc").value = +(d.discount * 100).toFixed(2);
    if ($("#dTerm").value === "") $("#dTerm").value = +(d.terminal * 100).toFixed(2);
    const own = r && (Math.abs(d.discount - r.discount) > 1e-9 || Math.abs(d.terminal - r.terminal) > 1e-9);
    const ratesNote = !r ? "" : own ? ` Your own rates; for ${esc(r.currency)} cash flows the starting ones are ${pct(r.discount, 1, false)} and ${pct(r.terminal, 1, false)}.`
      : r.known ? ` Rates for cash flows in ${esc(r.currency)}: about its 10-year government yield plus 5 points, and long-run growth near its inflation. Type your own to change them.`
      : ` No rates kept for ${esc(r.currency)}, so these are the dollar's: set ones that fit ${esc(r.currency)}'s yields and inflation.`;
    // What the price assumes comes first: it needs no growth guess. The fair value follows as the central figure and
    // the range across the grid, since a single number looks more precise than a model this sensitive can be.
    const vals = d.grid.fairValue.flat().filter(isNum), lo = Math.min(...vals), hi = Math.max(...vals);
    out.innerHTML = `<p class="sm dcf-lead"><b>What the price assumes:</b> ${isNum(d.impliedGrowth) ? `free cash flow growing <b>${pct(d.impliedGrowth, 1, false)} a year</b> for ${d.years} years, at this discount and terminal rate. Compare it with the growth you think is realistic.` : "no growth rate from -50% to +100% a year reaches today's price with these rates."}</p>
      <div class="dcf-big"><div>${money(d.fairValue, cur)}<small>Fair value at ${pct(d.growth, 1, false)} growth</small></div><div>${vals.length ? `${money(lo, cur, 0)}–${money(hi, cur, 0)}` : "—"}<small>Range across the grid</small></div><div>${money(d.price, cur)}<small>Price</small></div><div class="${cls(d.marginOfSafety)}">${pct(d.marginOfSafety)}<small>Upside at the central figure</small></div></div>
      <div class="muted sm">Starting FCF ${big(d.startFcf)} ${esc(d.statementCurrency || "")} · Terminal value is ${pct(d.terminalShare, 0, false)} of the total, so the result is very sensitive to the discount and terminal rates. Net cash ${big(d.netCash)} ${esc(d.statementCurrency || "")}.${ratesNote}${d.statementCurrency && !cur.startsWith(d.statementCurrency.slice(0, 2)) ? ` Fair value is converted from ${esc(d.statementCurrency)} at today's rate.` : ""}</div>
      <div class="tablewrap"><table class="grid"><tr><th>Growth ↓ · Discount →</th>${d.grid.discount.map((x) => `<th class="num">${pct(x, 1, false)}</th>`).join("")}</tr>${d.grid.fairValue.map((row, r) => `<tr><th>${pct(d.grid.growth[r], 1, false)}</th>${row.map((v) => `<td class="num ${isNum(v) ? cls(v - d.price) : ""}">${money(v, cur, 0)}</td>`).join("")}</tr>`).join("")}</table></div>
      <p class="muted sm">Fair value at each pair of rates. Green is above today's price, red below.</p>`;
  } catch (e) { out.innerHTML = `<div class="muted">${esc(e.message)}</div>`; }
}
$("#btnDcf").onclick = runDcf;
const eps = (v) => num(v, isNum(v) && Math.abs(v) < 0.1 ? 4 : 2);  // 0.0175 against 0.0100, not "0.02 vs 0.01"
async function loadEarnings() {
  const ticker = state.ticker, el = $("#rEarnings"); el.innerHTML = "";
  const e = await api(`/api/stock/${encodeURIComponent(ticker)}/earnings`).catch(() => []);
  if (ticker !== state.ticker || !e.length) return;
  el.innerHTML = `<h4>Earnings against expectations</h4><table><tr><th>Quarter to</th><th class="num">Reported</th><th class="num">Expected</th><th>Result</th></tr>${e.map((q) => `<tr><td>${esc(q.quarter)}</td><td class="num">${eps(q.actual)}</td><td class="num">${eps(q.estimate)}</td><td class="${cls(q.surprise)}">${isNum(q.surprise) ? `${q.surprise >= 0 ? "Beat" : "Missed"} by ${pct(Math.abs(q.surprise), 1, false)}` : "—"}</td></tr>`).join("")}</table>`;
}
// Insiders and institutions. A trade counts as buying or selling only when it was at a price on the market: Yahoo's
// own "purchases" include share awards and option exercises, which are pay, not a decision to buy.
const OWN_INFO = "Only trades at a price on the market count as buying or selling. Share awards, option exercises, gifts and conversions are "
  + "part of pay or planning, so they're listed but not counted (Yahoo's own summary counts them as purchases). Insiders sell far more often "
  + "than they buy, often for routine reasons; buying with their own money is the rarer and stronger sign. Yahoo has these records mainly "
  + "for US and Canadian companies.";
const OWN_KIND = { buy: ["Bought", "up"], sell: ["Sold", "down"], other: ["Award, exercise or gift", "muted"] };
async function loadOwnership(s) {
  const ticker = state.ticker, card = $("#rOwnCard"), el = $("#rOwn");
  card.classList.toggle("hidden", s.info.assetClass !== "Stocks");
  el.innerHTML = "";
  if (s.info.assetClass !== "Stocks") return;
  el.innerHTML = '<span class="muted">Loading…</span>';
  const o = await api(`/api/stock/${encodeURIComponent(ticker)}/ownership`).catch(() => null);
  if (ticker !== state.ticker) return;
  if (!o) { el.innerHTML = '<div class="muted">Yahoo has no ownership data for this company. It has it mainly for US and Canadian companies.</div>'; return; }
  const cur = o.currency, sm = o.summary;
  const kpis = [["Held by insiders", pct(o.insiderPct, 2, false)], ["Held by institutions", pct(o.institutionPct, 1, false)],
    ["Institutions", isNum(o.institutionCount) ? num(o.institutionCount, 0) : "—"],
    [`Insider buys, ${sm.months} months`, `${sm.buys}${sm.buys ? ` · ${money(sm.buyValue, cur, 0)}` : ""}`],
    [`Insider sales, ${sm.months} months`, `${sm.sells}${sm.sells ? ` · ${money(sm.sellValue, cur, 0)}` : ""}`]];
  const trades = o.insiders.slice(0, 12);
  const holders = (rows, title) => rows.length ? `<h4>${title}</h4><div class="tablewrap"><table><tr><th>Holder</th><th class="num">Owns</th><th class="num">Change</th><th>Reported</th></tr>${rows.slice(0, 8).map((h) =>
    `<tr><td><span class="clip-wide" title="${esc(h.holder)}">${esc(h.holder)}</span></td><td class="num">${pct(h.pct, 2, false)}</td><td class="num">${cpct(h.change)}</td><td class="muted">${esc(h.reported || "")}</td></tr>`).join("")}</table></div>` : "";
  el.innerHTML = `<p class="own-head">${esc(sm.headline)} ${infoIcon(OWN_INFO)}</p>
    <div class="kpis">${kpis.map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div class="v sm-v">${v}</div></div>`).join("")}</div>
    <div class="grid2 own-grid">
      <div>${trades.length ? `<h4>Insider trades, past year</h4><div class="tablewrap"><table><tr><th>Date</th><th>Who</th><th>Trade</th><th class="num">Shares</th><th class="num">Value</th></tr>${trades.map((t) => {
        const [label, tone] = OWN_KIND[t.kind] || OWN_KIND.other;
        return `<tr><td>${esc(t.date)}</td><td><span class="clip-wide" title="${esc(`${t.insider}, ${t.position}`)}">${esc(t.insider)}</span><span class="sub">${esc(t.position)}</span></td>
          <td class="${tone}" title="${esc(t.text || "")}">${label}</td><td class="num">${num(t.shares, 0)}</td><td class="num">${isNum(t.value) && t.kind !== "other" ? money(t.value, cur, 0) : "—"}</td></tr>`; }).join("")}</table></div>`
        : '<div class="muted">No insider trades reported in the past year.</div>'}</div>
      <div>${holders(o.institutions, "Largest institutions") || '<div class="muted">Yahoo lists no institutions for this company.</div>'}${holders(o.funds, "Largest funds")}</div>
    </div>`;
}
async function loadFund(s) {
  const ticker = state.ticker, card = $("#rFundCard");
  card.classList.toggle("hidden", s.info.assetClass !== "ETFs");
  $("#rFund").innerHTML = "";
  if (s.info.assetClass !== "ETFs") return;
  const f = await api(`/api/stock/${encodeURIComponent(ticker)}/fund`).catch(() => null);
  if (ticker !== state.ticker || !f) return;
  const sectors = Object.entries(f.sectors).sort((a, b) => b[1] - a[1]);
  $("#rFund").innerHTML = `<div class="statgrid"><div><span>Yearly cost</span><span>${isNum(f.expenseRatio) ? `${pct(f.expenseRatio, 2, false)} <span class="muted sm">${f.costFrom === "you" ? "your figure" : "from Yahoo"}</span>` : '<span class="muted sm">not on Yahoo: set it in the Portfolio\'s Fund costs</span>'}</span></div></div>
    ${sectors.length ? `<h4>Sectors</h4><div class="statgrid">${sectors.map(([k, v]) => `<div><span>${esc(k)}</span><span>${pct(v, 1, false)}</span></div>`).join("")}</div>` : `<p class="muted sm">Yahoo has no sector data for this fund.</p>`}
    ${f.holdings.length ? `<h4>Top holdings</h4><div class="statgrid">${f.holdings.map((h) => `<div><span>${esc(h.ticker)}</span><span>${pct(h.weight, 1, false)}</span></div>`).join("")}</div>` : ""}`;
}
// The overall score day by day since the stock was first held or watched, as a chart filling the rest of the Signals
// card: a scale of at least 10 points (a 1.7-point move mustn't look like a cliff), the first and latest values with
// the change above it, each day's score on hover
function renderHistory(s) {
  const h = (s.scoreHistory || []).filter((x) => isNum(x.composite)), el = $("#rHistory");
  state.charts.rHist?.destroy(); delete state.charts.rHist;
  if (!h.length) { el.innerHTML = s.watched ? "" : '<span class="muted sm">Score history builds up daily for what you hold or watch.</span>'; return; }
  const first = h[0], last = h[h.length - 1], d = last.composite - first.composite;
  const tip = infoIcon("The overall score worked out each day for what you hold or watch, so you can see whether its case is getting better or worse. It moves with prices (momentum, calm, valuation) and with new statements.");
  const change = h.length > 1 ? `${num(first.composite, 1)} → <b>${num(last.composite, 1)}</b> <span class="${d > 0.05 ? "up" : d < -0.05 ? "down" : "muted"}">(${d >= 0 ? "+" : ""}${num(d, 1)})</span>` : `<b>${num(last.composite, 1)}</b> <span class="muted">one day so far</span>`;
  el.innerHTML = `<div class="hist-h"><h4>Overall score since ${esc(first.date)}</h4>${tip}<span class="hist-v">${change}</span></div>${h.length > 1 ? '<div class="hist-box"><canvas id="rHist"></canvas></div>' : ""}`;
  if (h.length < 2) return;
  const vals = h.map((x) => x.composite), mn = Math.min(...vals), mx = Math.max(...vals), mid = (mn + mx) / 2, half = Math.max((mx - mn) / 2 + 1, 5);
  const col = d > 0.05 ? C("--up") : d < -0.05 ? C("--down") : C("--muted");
  mkChart("rHist", { type: "line",
    data: { labels: h.map((x) => x.date), datasets: [{ label: "Overall score", data: vals, borderColor: col, borderWidth: 2, pointRadius: h.length > 40 ? 0 : 3, pointHoverRadius: 5, tension: 0.25, fill: false }] },
    options: { maintainAspectRatio: false, animation: false, interaction: { mode: "index", intersect: false },
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `Overall score ${num(c.parsed.y, 1)}` } } },
      scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 6, maxRotation: 0, callback(v) { return this.getLabelForValue(v).slice(5); } } },
                y: { min: Math.max(0, Math.floor((mid - half) / 5) * 5), max: Math.min(100, Math.ceil((mid + half) / 5) * 5), ticks: { stepSize: 5, precision: 0 }, grid: { color: C("--line") } } } } });
}
async function loadNews() {
  const ticker = state.ticker;
  const ul = $("#newsList"); loading(ul);
  const n = await api(`/api/stock/${encodeURIComponent(ticker)}/news`).catch(() => []);
  if (ticker !== state.ticker) return;
  ul.innerHTML = n.length ? n.map((x) => `<li>${/^https?:\/\//i.test(x.url || "") ? `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.title)}</a>` : esc(x.title)}<div class="meta">${esc(x.publisher || "")} · ${x.time ? new Date(x.time).toLocaleString() : ""}</div></li>`).join("") : "<li class='muted'>No recent headlines.</li>";
}
$("#btnBrief").onclick = async () => {
  const ticker = state.ticker;
  const b = $("#btnBrief"), out = $("#briefOut"); b.disabled = true; loading(out, state.meta?.ai ? "The AI is writing the brief…" : "Writing brief…");
  try { const r = await api(`/api/stock/${encodeURIComponent(ticker)}/brief`, { method: "POST" }); if (ticker !== state.ticker) return; out.classList.remove("muted"); out.innerHTML = markFigures(safeHtml(r.text, r.sources || []), r.check) + briefFooter(r); briefSections(out); }
  catch (e) { out.textContent = e.message; } finally { b.disabled = false; }
};
// The brief's sections, each a heading with what follows it, so the two columns never part a heading from its text;
// a section holding a table is marked wide (it runs across both). The footer stays below, across the card.
function briefSections(out) {
  const kids = [...out.children], head = (n) => /^H[1-6]$/.test(n.tagName);
  if (kids.filter(head).length < 2) return;
  const cols = document.createElement("div"), foot = []; cols.className = "brief-cols"; let sec = null;
  for (const n of kids) {
    if (n.matches(".brief-check, p.muted")) { foot.push(n); continue; }
    if (head(n) || !sec) { sec = document.createElement("section"); cols.appendChild(sec); }
    sec.appendChild(n);
    if (n.matches("table") || n.querySelector("table")) sec.classList.add("wide");
  }
  out.replaceChildren(cols, ...foot);
}
// Who wrote the brief, and whether every figure in it could be found in the data it was given (or worked out from
// figures that were)
function briefFooter(r) {
  if (!r.by) return "";
  const c = r.check, by = `Written by ${esc(r.by)}.`;
  if (!c || !c.checked) return `<p class="muted sm">${by}</p>`;
  const own = c.suggested?.length ? ` The triggers use ${c.suggested.length === 1 ? "a level" : `${c.suggested.length} levels`} of the model's own, not from the data: ${c.suggested.map(esc).join(", ")}.` : "";
  const facts = c.checked - (c.suggested?.length || 0), worked = c.derived?.length || 0;
  const how = worked ? ` ${worked === 1 ? "One is" : `${worked} are`} worked out from the others (underlined; hover to see how).` : "";
  const fixed = r.revised?.fixed ? ` The model corrected ${r.revised.fixed === 1 ? "one figure or quote" : `${r.revised.fixed} figures or quotes`} that weren't in the data.` : "";
  const quotes = c.quotes?.length ? ` ${c.quotes.length === 1 ? "A quotation isn't" : `${c.quotes.length} quotations aren't`} in the sources word for word (marked).` : "";
  // What the tick means, said plainly: each number appears in the data; the sentence around it isn't checked. Figures
  // found only on a web page, or only in your own question, are named apart: neither is ClearYield's data.
  const many = (n, one, more) => n === 1 ? one : more.replace("#", n);
  const web = c.web?.length ? ` ${many(c.web.length, "One is", "# are")} only on a web page (dotted; the page may be about another company or date): ${c.web.map(esc).join(", ")}.` : "";
  const asked = c.asked?.length ? ` ${many(c.asked.length, "One comes", "# come")} only from your question, so ${c.asked.length === 1 ? "it isn't" : "they aren't"} checked: ${c.asked.map(esc).join(", ")}.` : "";
  const inData = facts - (c.web?.length || 0) - (c.asked?.length || 0);
  const scope = " Whether they're used correctly isn't checked.";
  const all = `${inData === facts ? `All ${facts}` : `${inData} of ${facts}`} numbers appear in ClearYield's data.`;
  if (!c.unmatched.length && !quotes) return `<p class="brief-check ${web || asked ? "warn" : "plain"}">${all}${web}${asked}${how}${fixed}${own}${scope} ${by}</p>`;
  if (!c.unmatched.length) return `<p class="brief-check warn">${all}${web}${asked}${quotes}${how}${fixed}${own}${scope} ${by}</p>`;
  // A figure that's in the data but described going the wrong way ("rose 6.6%" when it fell) is told apart
  const turned = (c.direction || []).filter((d) => c.unmatched.includes(d.figure));
  const missing = c.unmatched.filter((f) => !turned.some((d) => d.figure === f));
  const wrongWay = turned.length ? ` ${turned.length === 1 ? "A figure goes" : `${turned.length} figures go`} the wrong way (marked): ${turned.map((d) => `<b>${esc(d.figure)}</b> is said to go ${d.says}, but the data has it ${d.data}`).join("; ")}.` : "";
  const notIn = missing.length ? `${missing.length} of ${facts} figures aren't in the data and can't be worked out from it (marked): <b>${missing.map(esc).join(", ")}</b>.` : "";
  return `<p class="brief-check warn">${notIn}${wrongWay} Check ${c.unmatched.length === 1 ? "it" : "them"} before relying on ${c.unmatched.length === 1 ? "it" : "them"}.${web}${asked}${quotes}${how}${fixed}${own}${scope} ${by}</p>`;
}
// Marks figures inside rendered text: unsupported ones highlighted, worked-out ones underlined with how. A figure is
// matched however the model wrote its separators (a narrow space or a comma between thousands, a typographic minus).
function markFigures(html, c) {
  if (!c || (!c.unmatched?.length && !c.derived?.length && !c.quotes?.length && !c.web?.length && !c.asked?.length)) return html;
  const pattern = (f) => f.split("").map((ch) => /[,   ]/.test(ch) ? "[,\\u202f\\u00a0\\u2009]" : /[-−‑–]/.test(ch) ? "[-\\u2212\\u2011\\u2013]" : /\s/.test(ch) ? "\\s*" : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
  const marks = [...(c.unmatched || []).map((f) => ({ f, cls: "fig-bad", title: "Not in the data, and can't be worked out from it" })),
                 ...(c.quotes || []).map((f) => ({ f, cls: "fig-bad", title: "Not in the sources word for word" })),
                 ...(c.derived || []).map((d) => ({ f: d.figure, cls: "fig-worked", title: `Worked out: ${d.how}` })),
                 ...(c.web || []).map((f) => ({ f, cls: "fig-web", title: "Only on a web page, not in ClearYield's data: check the page" })),
                 ...(c.asked || []).map((f) => ({ f, cls: "fig-web", title: "From your question: not checked" }))]
    .filter((m) => m.f).sort((a, b) => b.f.length - a.f.length);
  if (!marks.length) return html;
  // Not inside a longer number: "40" mustn't light up in "1,400" or "40.5"
  const re = new RegExp(marks.map((m) => `(?<![\\d.,])(${pattern(m.f)})(?![\\d]|[.,]\\d)`).join("|"), "g");
  const box = document.createElement("div"); box.innerHTML = html;
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT), nodes = [];
  while (walker.nextNode()) if (!walker.currentNode.parentElement.closest("code, pre, mark")) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const s = node.nodeValue; re.lastIndex = 0; if (!re.test(s)) continue;
    const frag = document.createDocumentFragment(); let at = 0; re.lastIndex = 0;
    for (const m of s.matchAll(re)) {
      const m_ = marks[m.slice(1).findIndex((g) => g !== undefined)];
      frag.append(s.slice(at, m.index));
      const el = document.createElement("mark"); el.className = m_.cls; el.title = m_.title; el.textContent = m[0]; frag.append(el);
      at = m.index + m[0].length;
    }
    frag.append(s.slice(at)); node.replaceWith(frag);
  }
  return box.innerHTML;
}
$("#btnWatch").onclick = async () => {
  if (state.stock.watched) { await api(`/api/watchlist/${encodeURIComponent(state.ticker)}`, { method: "DELETE" }); state.stock.watched = false; }
  else { await api("/api/watchlist", { method: "POST", body: { ticker: state.ticker } }); state.stock.watched = true; }
  $("#btnWatch").textContent = state.stock.watched ? "✓ Watching" : "+ Watchlist";
  toast(state.stock.watched ? `${state.ticker} added to watchlist` : `${state.ticker} removed`);
};
$("#btnHold").onclick = () => modal(`<h3>Add ${esc(state.ticker)} holding</h3><form><div class="form-row">
  <label>Shares<input name="shares" type="number" step="any" required></label>
  <label>Cost / share (${esc(state.stock.info.currency)})<input name="cost" type="number" step="any" value="${state.stock.stats.price.toFixed(4)}" required></label>
  <label>Date<input name="bought" type="date"></label></div><div class="form-row"><button class="btn">Add</button><button type="button" class="btn ghost" data-close>Cancel</button></div></form>`,
  async (f) => { await api("/api/holdings", { method: "POST", body: { ticker: state.ticker, shares: f.get("shares"), cost: f.get("cost"), bought: f.get("bought") } }); toast("Holding added"); });
const ALERT_DEFAULTS = { rsi_above: 70, rsi_below: 30, day_move: 5, score_below: 45 };
$("#btnAlert").onclick = () => { modal(`<h3>Alert on ${esc(state.ticker)}</h3><form><div class="form-row">
  <label>Condition<select name="kind">${Object.entries(state.meta.alertKinds).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select></label>
  <label>Value<input name="value" type="number" step="any" value="${(state.stock.stats.price * 1.1).toFixed(2)}" required></label></div>
  <p class="muted sm">The price is ${priceOf(state.stock.stats.price, state.stock.info)} now; a price alert starts 10% away from it.</p>
  <div class="form-row"><button class="btn">Create</button><button type="button" class="btn ghost" data-close>Cancel</button></div></form>`,
  async (f) => { await api("/api/alerts", { method: "POST", body: { ticker: state.ticker, kind: f.get("kind"), value: f.get("value"), check: true } }); toast("Alert created"); });
  const kind = $("#modalCard select[name='kind']");
  kind.onchange = () => { $("#modalCard input[name='value']").value = ALERT_DEFAULTS[kind.value] ?? (state.stock.stats.price * (kind.value === "price_below" ? 0.9 : 1.1)).toFixed(2); };
};
$("#btnJournal").onclick = () => { show("journal"); $("#jTicker").value = state.ticker; $("#jPrice").value = state.stock.stats.price.toFixed(2); $("#jThesis").focus(); };

$("#btnPretrade").onclick = async () => {
  const b = $("#btnPretrade"), out = $("#ptOut"); b.disabled = true; loading(out, "Checking against your portfolio…");
  try {
    const r = await api("/api/pretrade", { method: "POST", body: { ticker: state.ticker, amount: $("#ptAmount").value, entry: $("#ptEntry").value, stop: $("#ptStop").value, risk: $("#ptRisk").value } });
    const change = (k) => (r.before ? `${pct(r.before[k], 1, false)} → <b>${pct(r.after[k], 1, false)}</b>` : "withheld");
    const rows = [
      ["Position", `${num(r.shares, r.shares < 1 ? 4 : 2)} shares at ${money(r.price, r.currency)}`], ["Value", money(r.value, r.base, 0)],
      ...(isNum(r.maxLoss) ? [["Loss at the stop", money(r.maxLoss, r.base, 0)]] : []),
      ...(isNum(r.sizedShares) ? [["Size from your risk", `${num(r.sizedShares, r.sizedShares < 1 ? 4 : 2)} shares`]] : []),
      ["Weight of this asset", change("position")], [`Sector: ${esc(r.sector || "Unknown")}`, change("sector")],
      [`Region: ${esc(r.region || "Unknown")}`, change("region")], [`Currency: ${esc(r.currency)}`, change("currencyWeight")],
      ["Portfolio beta", r.before ? `${num(r.before.beta)} → <b>${num(r.after.beta)}</b>` : "withheld"],
    ];
    out.innerHTML = `${r.incomplete ? `<div class="alertbar"><b>Incomplete:</b> no current data for ${esc(r.missing.join(", "))}, so weights and beta are withheld.</div>` : ""}
      <div class="statgrid">${rows.map(([k, v]) => `<div><span>${k}</span><span>${v}</span></div>`).join("")}</div>
      ${r.newWarnings.length ? `<h4>New warnings from this purchase</h4><ul class="signals">${r.newWarnings.map((w) => `<li class="t-1">${esc(w)}</li>`).join("")}</ul>` : ""}
      ${r.correlations.length ? `<h4>Moves with your holdings (weekly returns)</h4><div class="statgrid">${r.correlations.map((c) => `<div><span>${esc(c.ticker)}</span><span>${num(c.correlation, 2)}</span></div>`).join("")}</div>` : ""}
      <div class="form-row"><button class="btn ghost sm" id="btnPtJournal">Record in journal</button></div>`;
    $("#btnPtJournal").onclick = () => {
      const stop = $("#ptStop").value, entry = $("#ptEntry").value;
      show("journal"); $("#jTicker").value = state.ticker; $("#jPrice").value = entry; $("#jStop").value = stop; $("#jThesis").focus();
    };
  } catch (e) { out.innerHTML = `<div class="muted">${esc(e.message)}</div>`; } finally { b.disabled = false; }
};

/* ---------------------------------------------------------------- compare */
// The first time Compare opens: today's most traded large companies, compared at once (My holdings shows yours). Anything you type stays: the list is only filled in while you haven't changed it.
let cmpStarted = false, cmpTouched = false;
$("#cmpTickers").addEventListener("input", () => { cmpTouched = true; $("#cmpStartNote").classList.add("hidden"); });
async function startCompare() {
  if (cmpStarted || cmpTouched) return;
  cmpStarted = true;
  let s;
  try { s = await api("/api/compare/start"); } catch { return; }
  if (cmpTouched || !s.tickers.length) return;
  $("#cmpTickers").value = s.tickers.join(",");
  const note = $("#cmpStartNote");
  note.textContent = s.popular.length ? "Today's most traded large companies on Yahoo. My holdings shows yours; or type any symbols."
    : `Yahoo's most traded list isn't available, so this starts with your benchmark (${s.benchmark}). My holdings shows yours.`;
  note.classList.remove("hidden");
  $("#btnCompare").click();
}
// Your holdings, largest first, as the list to compare
$("#cmpMine").onclick = async () => {
  try {
    const p = await api("/api/portfolio");
    const ts = [...p.positions].sort((a, b) => b.value - a.value).slice(0, 8).map((r) => r.ticker);
    if (!ts.length) { toast("You hold nothing yet: add a purchase on the Portfolio page."); return; }
    $("#cmpTickers").value = ts.join(","); cmpTouched = true; $("#cmpStartNote").classList.add("hidden");
    $("#btnCompare").click();
  } catch (e) { toast(e.message); }
};
// The currency choice names your base currency, which can change in Settings
const cmpBaseLabel = () => { $("#cmpBaseOpt").textContent = `In ${state.meta?.settings?.base_currency || "your base currency"}`; };
const PERIOD_WORDS = { "3mo": "3 months", "6mo": "6 months", "1y": "1 year", "2y": "2 years", "5y": "5 years" };
$("#btnCompare").onclick = async () => {
  const b = $("#btnCompare"); b.disabled = true;
  try {
    const per = $("#cmpPeriod").value, words = PERIOD_WORDS[per] || per;
    const d = await api(`/api/compare?tickers=${encodeURIComponent($("#cmpTickers").value)}&period=${per}&currency=${$("#cmpCcy").value}`);
    const ts = Object.keys(d.series);
    if (!ts.length) { toast("No data for those tickers"); return; }
    // Each line starts at 100, so its value less 100 is the change in percent since its own first day: written at the
    // end of each line for the whole period (spaced apart where lines end close together), and in the hover so far
    const chg = (v) => `${v >= 100 ? "+" : ""}${(v - 100).toFixed(1)}%`;
    const info = Object.fromEntries(d.meta.map((m) => [m.ticker, m]));
    // At the end of each line: the latest price in the chart's currency, and the gain over the period in brackets
    const endText = (t, v) => `${info[t] && isNum(info[t].last) ? `${money(info[t].last, info[t].currency)} ` : ""}(${chg(v)})`;
    const lastOf = (t) => d.series[t].findLast((v) => v != null && v === v);
    const labelFont = `600 11px ${getComputedStyle(document.body).fontFamily}`;
    const measure = document.createElement("canvas").getContext("2d"); measure.font = labelFont;
    const labelRoom = Math.ceil(Math.max(0, ...ts.filter((t) => lastOf(t) != null).map((t) => measure.measureText(endText(t, lastOf(t))).width))) + 12;
    const endLabels = {
      id: "endLabels",
      afterDatasetsDraw(chart) {
        const { ctx, chartArea } = chart, gap = 13;
        const ends = chart.data.datasets.map((ds, i) => {
          const meta = chart.getDatasetMeta(i);
          if (meta.hidden) return null;
          const k = ds.data.findLastIndex((v) => v != null && v === v);
          return k < 0 ? null : { y: meta.data[k].y, t: ds.ticker, v: ds.data[k], color: ds.borderColor };
        }).filter(Boolean).sort((a, b) => a.y - b.y);
        ends.forEach((e, i) => { if (i && e.y - ends[i - 1].y < gap) e.y = ends[i - 1].y + gap; });  // no label on top of another
        const over = ends.length ? ends.at(-1).y - chartArea.bottom : 0;
        if (over > 0) ends.forEach((e) => { e.y -= over; });
        ctx.save(); ctx.font = labelFont; ctx.textBaseline = "middle";
        ends.forEach((e) => { ctx.fillStyle = e.color; ctx.fillText(endText(e.t, e.v), chartArea.right + 6, e.y); });
        ctx.restore();
      },
    };
    // The legend names each one: ticker and company, a long name shortened
    const legendName = (t) => { if (innerWidth <= 700) return t; const n = info[t]?.name || ""; return n && n !== t ? `${t} · ${n}` : t; };  // the full name: the legend wraps onto more rows
    mkChart("cmpChart", {
      type: "line", data: { labels: d.dates, datasets: ts.map((t, i) => ({ label: legendName(t), ticker: t, data: d.series[t], borderColor: PALETTE[i % PALETTE.length], borderWidth: 1.6, pointRadius: 0, tension: 0.1, spanGaps: true })) },
      options: { maintainAspectRatio: innerWidth > 700, interaction: { mode: "index", intersect: false }, layout: { padding: { right: innerWidth <= 700 ? 4 : labelRoom } },
        scales: { x: { ticks: { maxTicksLimit: 10 } } },
        plugins: { tooltip: { callbacks: { label: (c) => ` ${c.dataset.ticker}: ${c.parsed.y.toFixed(1)} (${chg(c.parsed.y)})` } } } },
      plugins: innerWidth <= 700 ? [] : [endLabels],  // a phone has no room beside the lines: the table below has the figures
    });
    // Which currency the returns are in, said once above the chart and the table
    const inBase = d.mode === "base", ccyNote = inBase ? `In ${d.base}, at each day's exchange rate${d.own.length ? `; ${d.own.join(", ")} in ${d.own.length > 1 ? "their" : "its"} own currency (no rate history)` : ""}.`
      : "Each in its own trading currency: currency moves are left out.";
    $("#cmpChartNote").textContent = ccyNote;
    $("#cmpNote").textContent = `Over ${words}. ${ccyNote}`;
    const F = ["value", "quality", "growth", "momentum", "risk"];
    table($("#cmpTable"), [
      { k: "ticker", label: "Ticker", fmt: symCell },
      { k: "periodReturn", label: `Return ${infoIcon(`Over ${words}, dividends included${inBase ? `, in ${d.base}` : ""}.`)}`, num: 1, fmt: (v) => cpct(v) },
      { k: "perYear", label: `Per year ${infoIcon("The yearly rate over the period (CAGR). Shown from a year: annualising a shorter period exaggerates it.")}`, num: 1, fmt: (v) => cpct(v) },
      { k: "vol", label: `Volatility ${infoIcon(`How much it swung, as a yearly figure, over ${words}.`)}`, num: 1, fmt: (v) => pct(v, 1, false) },
      { k: "maxDD", label: `Max drop ${infoIcon(`The deepest fall from a high over ${words}.`)}`, num: 1, fmt: (v) => cpct(v) },
      { k: "sharpe", label: `Sharpe ${infoIcon(`Return above cash for each unit of swing, over ${words}. Higher is better; above 1 is good.`)}`, num: 1, fmt: (v) => num(v) },
      { k: "costRatio", label: `Fund cost ${infoIcon("A fund's yearly cost, already taken out of its price. Set your own figure in the Portfolio's Fund costs card.")}`, num: 1, fmt: (v, r) => r.assetClass !== "ETFs" ? '<span class="muted">—</span>' : isNum(v) ? `${pct(v, 2, false)}${r.costFrom === "you" ? ' <span class="muted sm">yours</span>' : ""}` : '<span class="muted sm">no figure</span>' },
      { k: "pe", label: "P/E", num: 1, fmt: (v) => num(v, 1) }, { k: "divYield", label: "Yield", num: 1, fmt: (v) => pct(v, 2, false) },
      ...F.map((f) => ({ k: `f_${f}`, label: `${{ value: "Val", quality: "Qual", growth: "Grow", momentum: "Mom", risk: "Calm" }[f]} ${infoIcon(FACTOR_INFO[f] || f)}`, num: 1, fmt: (v) => isNum(v) ? `<span style="color:${scoreColor(v)}">${num(v, 0)}</span>` : '<span class="muted">—</span>' })),
      { k: "composite", label: "Score", num: 1, fmt: (v, r) => isNum(v) ? `<b style="color:${scoreColor(v)}">${num(v, 0)}</b><span class="sub">${esc(r.stance || "")}</span>` : '<span class="muted">—</span>' },
    ], d.meta.map((m) => ({ ...m, ...Object.fromEntries(F.map((f) => [`f_${f}`, m.factors?.[f]])) })), { stock: (r) => r.ticker });
    const cm = d.correlation;
    const col = (v) => v >= 0 ? `rgba(239,91,91,${v * 0.7})` : `rgba(79,179,191,${-v * 0.7})`;
    $("#cmpCorr").innerHTML = `<table><tr><th></th>${cm.tickers.map((t) => `<th class="num">${esc(t)}</th>`).join("")}</tr>${cm.matrix.map((row, i) => `<tr><th>${symLogo(cm.tickers[i])}</th>${row.map((v) => `<td class="num" style="background:${col(v)}">${num(v, 2)}</td>`).join("")}</tr>`).join("")}</table>
      <p class="muted sm">High correlation (red) means the assets tend to move together and add little diversification. It uses weekly returns on shared dates, because markets open at different hours and on different days. Short periods have few weeks, so read those with care; "—" means too few.</p>
      ${d.short.length ? `<p class="muted sm">Started later than the rest, so shown from its first day: ${esc(d.short.join(", "))}.</p>` : ""}
      ${d.failed.length ? `<p class="muted sm">No data for: ${esc(d.failed.join(", "))}.</p>` : ""}`;
  } catch (e) { toast(e.message); } finally { b.disabled = false; }
};

/* ---------------------------------------------------------------- screener */
const FILTER_LABELS = { max_pe: ["Max P/E", (v) => v], min_div_yield: ["Min yield", (v) => pct(v, 1, false)], min_rev_growth: ["Min revenue growth", (v) => pct(v, 0, false)],
  max_de: ["Max debt/equity", (v) => v], min_roe: ["Min ROE", (v) => pct(v, 0, false)], min_score: ["Min score", (v) => v], min_momentum: ["Min momentum", (v) => v],
  max_vol: ["Max volatility", (v) => pct(v, 0, false)], sector: ["Sector", (v) => esc(v)], sort: ["Sorted by", (v) => esc(factorName(v))], markets: ["Markets", (v) => esc(v.join(", "))],
  countries: ["Countries", (v) => { const g = Object.entries(state.meta.countryGroups || {}).find(([, cs]) => cs.length === v.length && cs.every((c) => v.includes(c)));
    return g ? `${esc(g[0])} (${esc(v.join(", "))})` : esc(v.join(", ")); }] };
// The filters under "More filters": key, label, how the box's number becomes the filter's (a share as %, dollars in bn)
const MORE_FILTERS = [
  ["min_mcap", "Min market cap $bn", 1e9], ["max_mcap", "Max market cap $bn", 1e9], ["max_pb", "Max price/book", 1],
  ["min_ret1y", "Min 1Y return %", 0.01], ["max_ret1y", "Max 1Y return %", 0.01], ["min_ytd", "Min YTD return %", 0.01], ["max_ytd", "Max YTD return %", 0.01],
  ["min_off_high", "Min % below 52w high", 0.01], ["max_off_high", "Max % below 52w high", 0.01], ["max_above_low", "Max % above 52w low", 0.01],
  ["min_rsi", "Min RSI", 1], ["max_rsi", "Max RSI", 1],
  ["min_value", "Min value score", 1], ["min_quality", "Min quality score", 1], ["min_growth", "Min growth score", 1], ["min_momentum", "Min momentum score", 1], ["min_risk", "Min calm score", 1],
];
$("#scrMoreFields").innerHTML = MORE_FILTERS.map(([k, label]) => `<label>${label}<input type="number" name="more-${k}" data-more="${k}"></label>`).join("");
const moreCount = () => { const n = $$("#scrMoreFields input").filter((i) => i.value !== "").length; $("#scrMoreCount").textContent = n ? `(${n} set)` : ""; };
$("#scrMoreFields").oninput = moreCount;
const bn = (v) => `$${num(v / 1e9, v >= 1e10 ? 0 : 1)}bn`;
Object.assign(FILTER_LABELS, {
  min_mcap: ["Min market cap", bn], max_mcap: ["Max market cap", bn], max_pb: ["Max P/B", (v) => v],
  min_ret1y: ["Min 1Y return", (v) => pct(v, 0)], max_ret1y: ["Max 1Y return", (v) => pct(v, 0)], min_ytd: ["Min YTD", (v) => pct(v, 0)], max_ytd: ["Max YTD", (v) => pct(v, 0)],
  min_off_high: ["Below 52w high by ≥", (v) => pct(v, 0, false)], max_off_high: ["Below 52w high by ≤", (v) => pct(v, 0, false)], max_above_low: ["Above 52w low by ≤", (v) => pct(v, 0, false)],
  min_rsi: ["Min RSI", (v) => v], max_rsi: ["Max RSI", (v) => v],
  min_value: ["Min value", (v) => v], min_quality: ["Min quality", (v) => v], min_growth: ["Min growth", (v) => v], min_risk: ["Min calm score", (v) => v],
});
const filterChips = (f) => Object.entries(FILTER_LABELS).filter(([k]) => isNum(f[k]) && f[k] !== "").map(([k, [label, show]]) => `<span class="pill">${label}: ${show(f[k])}</span>`).join("");
function fillFilterForm(f) {
  const set = (id, v, scale = 1) => { $(id).value = isNum(v) ? +(v * scale).toFixed(4) : ""; };
  set("#fPe", f.max_pe); set("#fDiv", f.min_div_yield, 100); set("#fGrowth", f.min_rev_growth, 100); set("#fDe", f.max_de);
  set("#fRoe", f.min_roe, 100); set("#fScore", f.min_score); set("#fVol", f.max_vol, 100);
  if (f.sort && $(`#fSort option[value="${f.sort}"]`)) $("#fSort").value = f.sort;
  MORE_FILTERS.forEach(([k, , scale]) => { const i = $(`#scrMoreFields [data-more="${k}"]`); i.value = isNum(f[k]) ? +(f[k] / scale).toFixed(2) : ""; });
  moreCount();
  if ($("#scrMoreCount").textContent) $("#scrMore").open = true;  // a screen read from a sentence shows what it set
}
function screenerFilters() {
  const v = (id, scale = 1) => ($(id).value === "" ? undefined : Number($(id).value) / scale);
  return { max_pe: v("#fPe"), min_div_yield: v("#fDiv", 100), min_rev_growth: v("#fGrowth", 100), max_de: v("#fDe"), min_roe: v("#fRoe", 100),
           min_score: v("#fScore"), max_vol: v("#fVol", 100), sort: $("#fSort").value, ...($("#fCountry").value ? { countries: [$("#fCountry").value] } : {}),
           ...Object.fromEntries(MORE_FILTERS.map(([k, , scale]) => [k, $(`#scrMoreFields [data-more="${k}"]`).value]).filter(([, x]) => x !== "").map(([k, x]) => [k, Number(x) * MORE_FILTERS.find((m) => m[0] === k)[2]])) };
}
async function runScreen(body) {
  const el = $("#scrTable"); dlLoader(el, "screener", "Scanning the stocks…");
  $$("#btnScr,#btnScrQuery").forEach((b) => b.disabled = true);
  try {
    const d = await api("/api/screener", { method: "POST", body });
    const f = d.filters;
    if (body.query) fillFilterForm(f);
    // Yahoo's industry names, shortened where several share a start ("Insurance - Life", "Insurance - Diversified": Insurance)
    const inds = (v) => (Array.isArray(v) ? [...new Set(v.map((n) => n.split(" - ")[0]))] : [v]).join(", ");
    const kinds = [f.industry ? `${inds(f.industry)} only` : f.sector ? `${f.sector} only` : "", f.exclude_sector ? `Not ${[].concat(f.exclude_sector).join(", ")}` : "", f.exclude_industry ? `Not ${inds(f.exclude_industry)}` : ""].filter(Boolean).map((x) => `<span class="pill">${esc(x)}</span>`).join("");
    // Hand-offs to Ask: a sentence with parts no filter can express goes there whole; the matches can be asked about
    const aiOn = state.meta?.aiInfo?.on, top = d.rows.slice(0, 5).map((r) => r.ticker);
    const handoff = aiOn ? [f.ignored?.length && body.query ? '<button class="btn ghost sm" id="scrToAsk" title="Ask can reason about what the filters can\'t express">Ask ClearYieldAI instead</button>' : "",
      d.rows.length ? '<button class="btn ghost sm" id="scrAskAbout" title="Opens Ask with a question about these matches, ready to edit">Ask about these</button>' : ""].join("") : "";
    if (innerWidth <= 700) $("#scrInfo").scrollIntoView({ block: "start", behavior: "smooth" });
    $("#scrInfo").innerHTML = `${esc(scannedAt(d))}${d.rows.length} matches out of ${d.scanned} scanned. ${kinds}${filterChips(f)}${(d.notes || []).map((n) => `<br>${esc(n)}`).join("")}${f.ignored?.length ? `<br><b>Not understood, so not applied:</b> ${esc(f.ignored.join(", "))}` : ""}${d.failed.length ? ` · No data: ${esc(d.failed.join(", "))}` : ""}${f.sort === "composite" ? "<br>Ranked within each asset class: ETFs and crypto are scored on trend and risk only, so their composite isn't comparable with a stock's." : ""}${handoff ? `<div class="scr-handoff">${handoff}</div>` : ""}`;
    $("#scrToAsk")?.addEventListener("click", () => askWith(body.query, true));
    $("#scrAskAbout")?.addEventListener("click", () => askWith(`Of the Screener's ${d.rows.length} matches${body.query ? ` for "${body.query}"` : ""} (best first: ${top.join(", ")}), which would suit my portfolio best, and why?`));
    table(el, [
      { k: "ticker", label: "Ticker", fmt: symCell }, { k: "country", label: "Country", fmt: (v, r) => `<span class="clip" title="${esc(v || r.region)}">${esc(v || r.region)}</span>` }, { k: "sector", label: "Sector", fmt: (v, r) => `<span class="clip" title="${esc(v || r.assetClass)}">${esc(v || r.assetClass)}</span>` },
      { k: "price", label: "Price", num: 1, fmt: priceOf }, { k: "ret1y", label: "1Y", num: 1, fmt: (v) => cpct(v) },
      { k: "pe", label: "P/E", num: 1, fmt: (v) => num(v, 1) }, { k: "divYield", label: "Yield", num: 1, fmt: (v) => pct(v, 2, false) },
      { k: "revGrowth", label: "Rev g.", num: 1, fmt: (v) => cpct(v) }, { k: "roe", label: "ROE", num: 1, fmt: (v) => pct(v, 0, false) },
      { k: "f_value", label: `Val ${factorInfo("value")}`, num: 1, fmt: (v) => num(v, 0) }, { k: "f_quality", label: `Qual ${factorInfo("quality")}`, num: 1, fmt: (v) => num(v, 0) },
      { k: "f_growth", label: `Grow ${factorInfo("growth")}`, num: 1, fmt: (v) => num(v, 0) }, { k: "f_momentum", label: `Mom ${factorInfo("momentum")}`, num: 1, fmt: (v) => num(v, 0) },
      { k: "f_risk", label: `Calm ${factorInfo("risk")}`, num: 1, fmt: (v) => num(v, 0) },
      { k: "composite", label: `Score ${infoIcon("Below the score: the share of the other stocks in the same sector, from every market in the list, whose overall score this one beats. 50% is the sector's middle; a sector with fewer than 8 others isn't ranked.")}`,
        num: 1, fmt: (v, r) => `<b>${num(v, 0)}</b>${isNum(r.sectorBeats) ? `<span class="sub" title="Better than ${pct(r.sectorBeats, 0, false)} of ${r.sectorOf} other ${esc(r.sector)} stocks">beats ${pct(r.sectorBeats, 0, false)}</span>` : ""}` },
      { k: "stance", label: "Stance", fmt: (v, r) => `${badge(v)}${r.scoredOn !== "All factors" ? `<span class="sub">${esc(r.scoredOn)}</span>` : ""}` },
    ], d.rows, { stock: (r) => r.ticker, empty: "No matches — loosen the filters." });
  } catch (e) { el.innerHTML = `<div class="muted">${esc(e.message)}</div>`; } finally { $$("#btnScr,#btnScrQuery").forEach((b) => b.disabled = false); }
}
const selectedMarkets = () => $$("#scrMarkets input:checked").map((i) => i.value);
$("#btnScr").onclick = () => (selectedMarkets().length ? runScreen({ markets: selectedMarkets(), filters: screenerFilters() }) : toast("Tick at least one market."));
$("#btnScrQuery").onclick = () => $("#scrQuery").value.trim() && runScreen({ markets: selectedMarkets(), query: $("#scrQuery").value });
$("#scrQuery").onkeydown = (e) => { if (e.key === "Enter") $("#btnScrQuery").click(); };

/* ---------------------------------------------------------------- ask */
// A question goes to the AI, which uses the app's read-only tools in a loop and answers. Each answer shows how it was
// worked out (every tool it used) and the check of its figures. Answers stay on the page for this visit only.
const ASK_STEP = {
  get_portfolio: () => "Read your portfolio", get_stock: (a) => `Looked up ${a.ticker}`,
  screen: (a) => `Ran the screener${a.question ? `: "${a.question}"` : a.filters ? ` with ${Object.keys(a.filters).join(", ")}` : ""}`,
  get_opportunities: (a) => `Opened Opportunities${a.markets ? ` (${a.markets.join(", ")})` : ""}`, compare: (a) => `Compared ${(a.tickers || []).join(", ")}`,
  pretrade: (a) => `Pre-trade check: ${a.amount} of ${a.ticker}`, search: (a) => `Searched for "${a.text}"`, get_news: (a) => `Read headlines about ${a.ticker}`,
  get_analysts: (a) => `Read analysts' views on ${a.ticker}`, get_ownership: (a) => `Looked at who owns ${a.ticker}`, get_earnings: (a) => `Checked ${a.ticker}'s earnings`, get_dividends: (a) => `Read ${a.ticker}'s dividend history`,
  get_price_history: (a) => `Looked at ${a.ticker} from ${a.start} to ${a.end || "today"}`, get_fund: (a) => `Looked inside ${a.ticker}`, get_market: () => "Checked the markets",
  web_search: (a) => `Searched the web: "${a.query}"`, get_stress: () => "Ran the stress test", draft_orders: (a) => `Drafted orders for ${num(a.amount, 0)}`,
};
// The pages a web search found, to open and check (Groq's search lists none, and says so)
function webLinks(s) {
  if (s.tool !== "web_search" || !s.ok) return "";
  const safe = (s.links || []).filter((l) => /^https?:\/\//.test(l.url || ""));
  if (!safe.length) return ` <span class="muted">(${esc(s.source || "web")}: no list of pages)</span>`;
  return `<ul class="web-links">${safe.map((l) => `<li><a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.title || l.site)}</a> <span class="muted">${esc(l.site || "")}${l.date ? ` · ${esc(l.date.slice(0, 10))}` : ""}</span></li>`).join("")}</ul>`;
}
function renderAskSetup() {
  const a = state.meta?.aiInfo;
  requestAnimationFrame(() => $("#askInput").focus({ preventScroll: true }));  // ready to type, as in a chat
  if (!a?.on) $("#askStatus").textContent = a?.problem ? `AI isn't set up: ${a.problem}` : "The AI is off, so it can't answer yet. For what to do this month, see the first card on the Dashboard. (To turn it on: AI_PROVIDER in .env.)";
  // Where the question and what Ask looks up go, said before the first question
  const hidden = !!state.meta?.settings?.ai_privacy;
  $("#askWhere").innerHTML = !a?.on ? "" : `Your question and what Ask looks up for it go to <b>${esc(a.model)}</b> on ${esc(a.server)}. `
    + (hidden ? 'Your amounts are hidden from it (<a href="#settings">Settings › AI privacy</a>).' : 'That includes your amounts: you can hide them in <a href="#settings">Settings › AI privacy</a>.');
}
// A step as the page lists it, with its pages for a web search
const askStepLi = (s) => `<li class="${s.ok ? "" : "warn"}">${esc((ASK_STEP[s.tool] || (() => s.tool))(s.args || {}))}${s.ok ? "" : ` <span class="muted">(${esc(s.error || "failed")})</span>`}${webLinks(s)}</li>`;
// What a running question is doing now, from its latest event
function askPhase(ev) {
  if (!ev) return "Starting…";
  if (ev.phase === "waiting") return "Still working…";  // a pause for the provider's limits: the details aren't the investor's concern
  if (ev.phase === "checking") return "Checking every figure against the data…";
  if (ev.phase === "revising") return `Correcting ${ev.problems === 1 ? "a figure" : `${ev.problems} figures`} that the data doesn't have…`;
  if (ev.looking) return `Looking up: ${ev.looking.map((s) => esc((ASK_STEP[s.tool] || (() => s.tool))(s.args || {})).replace(/^Looked up /, "")).join(", ")}…`;
  if (ev.phase === "thinking") return ev.round === 1 ? "Reading the data and working out the answer…" : "Working out the answer with what it found…";
  return "Looking things up…";
}
// Tickers the answer's look-ups used become links to Research (a middle click opens a new tab), outside links and code
function linkTickers(root, steps) {
  const tickers = [...new Set(steps.flatMap((s) => [s.args?.ticker, ...(s.args?.tickers || [])]).filter(Boolean).map((t) => String(t).toUpperCase()))];
  if (!tickers.length) return;
  const re = new RegExp(`(?<![\\w.^-])(${tickers.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\w-])`, "g");
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.parentElement.closest("a, code, pre, mark, .fig, .ask-stock") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
  const nodes = []; while (walk.nextNode()) nodes.push(walk.currentNode);
  for (const n of nodes) {
    if (!re.test(n.data)) continue;
    re.lastIndex = 0;
    const span = document.createElement("span");
    span.innerHTML = esc(n.data).replace(re, (t) => `<span class="ask-stock" role="link" tabindex="0" data-stock="${t}" title="Open ${t} in Research">${t}</span>`);
    n.replaceWith(...span.childNodes);
  }
}
// The conversation: follow-ups carry the earlier answers (by their ids, kept on the server with their data); "New
// conversation" clears the page and starts afresh. It reads like a chat: questions and answers in order, the question
// box kept at the bottom of the window (in the middle, with the explanation, before the first question).
state.askThread = [];
function askCard(q, r) {
  const card = document.createElement("div"); card.className = "card ask-answer";
  const secs = r.seconds != null ? `, ${r.seconds} s` : "";
  card.innerHTML = `<div class="ask-q">${r.followed ? '<span class="pill">Follow-up</span> ' : ""}${esc(q)}</div><div class="brief">${markFigures(safeHtml(r.answer, r.sources || []), r.check)}</div>
    <details class="ask-steps"><summary>How it was worked out: ${r.steps.length} look-up${r.steps.length === 1 ? "" : "s"}, ${r.calls} model call${r.calls === 1 ? "" : "s"}${secs}</summary><ol>${r.steps.map(askStepLi).join("") || "<li>Answered without looking anything up.</li>"}</ol></details>
    ${briefFooter({ ...r, check: { ...r.check, suggested: [] } })}`;
  linkTickers($(".brief", card), r.steps);
  // A screen the answer ran opens in the Screener, where every match shows (the answer saw the top ten)
  const screens = r.steps.filter((s) => s.tool === "screen" && s.ok);
  if (screens.length) {
    const row = document.createElement("div"); row.className = "ask-actions";
    screens.forEach((s, i) => {
      const b = document.createElement("button"); b.className = "btn ghost sm";
      b.textContent = `Open ${screens.length > 1 ? `screen ${i + 1}` : "this screen"} in the Screener`;
      b.title = s.args?.question ? `"${s.args.question}"` : "The filters the answer used";
      b.onclick = () => openScreen(s);
      row.append(b);
    });
    $(".ask-steps", card).before(row);
  }
  return card;
}
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  if (e.target.matches?.(".ask-stock, tr[data-stock], [data-stock][tabindex]")) openStock(e.target.dataset.stock);
});
function askThreadEl() {
  let t = $("#askAnswers .ask-thread.current");
  if (!t) { t = document.createElement("div"); t.className = "ask-thread current"; $("#askAnswers").append(t); }
  return t;
}
const askLayout = () => $("#view-ask").classList.toggle("ask-empty", !$("#askAnswers").children.length);
// The box grows with the question, up to a few lines, then scrolls
function askGrow() { const i = $("#askInput"); i.style.height = "auto"; i.style.height = `${Math.min(i.scrollHeight, 200)}px`; }
function newAskConversation() {
  state.askThread = [];
  $("#askAnswers").innerHTML = ""; askLayout(); $("#askStatus").textContent = "";
  $("#askNew").classList.add("hidden"); $("#askInput").placeholder = ASK_PLACEHOLDER; $("#askInput").focus();
}
const ASK_PLACEHOLDER = "e.g. Which European stock would add the most diversification to my portfolio without much risk?";
async function runAsk() {
  const q = $("#askInput").value.trim(), btn = $("#askGo"), status = $("#askStatus");
  if (!q) return toast("Type a question first.");
  if (!state.meta?.aiInfo?.on) return renderAskSetup();
  btn.disabled = true; status.textContent = "";
  const thread = askThreadEl(), live = document.createElement("div");
  live.className = "card ask-live";
  live.innerHTML = `<div class="ask-q">${state.askThread.length ? '<span class="pill">Follow-up</span> ' : ""}${esc(q)}</div><ol class="ask-live-steps"></ol><div class="ask-now"><span class="spinner"></span><span class="ask-now-text">Starting…</span><span class="muted sm ask-clock"></span></div>`;
  thread.append(live); $("#askInput").value = ""; askGrow(); askLayout();
  live.scrollIntoView({ behavior: "smooth", block: "start" });
  const show = (j) => {
    const evs = j.events || [], done = evs.filter((e) => e.step), list = $(".ask-live-steps", live);
    // only the new steps are added, so each fades in once (redrawing the list restarted it and kept them all faint)
    done.slice(list.children.length).forEach((e) => list.insertAdjacentHTML("beforeend", askStepLi(e.step)));
    $(".ask-now-text", live).innerHTML = askPhase([...evs].reverse().find((e) => !e.step));
    $(".ask-clock", live).textContent = `${Math.round(j.elapsed || 0)} s`;
  };
  try {
    const { id } = await api("/api/ask/start", { method: "POST", body: { question: q, follow: state.askThread } });
    let j;
    for (;;) {
      await new Promise((res) => setTimeout(res, 500));
      j = await api(`/api/ask/job/${id}`);
      show(j);
      if (j.status !== "running") break;
    }
    if (j.status === "error") throw new Error(j.error);
    const r = { ...j.result, seconds: Math.round(j.elapsed) };
    const card = askCard(q, r);
    live.replaceWith(card);
    card.scrollIntoView({ behavior: "smooth", block: "start" });  // to where the answer begins: answers are long
    state.askThread = [...state.askThread, r.id].slice(-3);
    $("#askNew").classList.remove("hidden"); $("#askInput").placeholder = "Ask a follow-up, or start a new conversation";
  } catch (e) {
    // The question stays on the page with what stopped it, plainly, and a way to try again; never a silent reset
    const why = !e.message || /Failed to fetch|NetworkError|Load failed|Can't reach/i.test(e.message)
      ? "The app didn't answer (it may have restarted, or the connection dropped). Try again." : e.message;
    live.className = "card ask-live ask-failed";
    live.innerHTML = `<div class="ask-q">${esc(q)}</div><div class="ask-error" role="alert">${esc(why)}</div>
      <div class="form-row"><button class="btn sm ask-retry">Try again</button></div>`;
    $(".ask-retry", live).onclick = () => { live.remove(); if (!thread.children.length) thread.remove(); askLayout(); $("#askInput").value = q; askGrow(); runAsk(); };
    status.textContent = ""; askLayout();
  } finally { btn.disabled = false; }
}
// Opens Ask with a question: sent at once, or left in the box to edit (the Screener's "Ask about these")
function askWith(question, send = false) {
  show("ask");
  if (state.askThread.length) newAskConversation();  // a different subject from the conversation on the page
  $("#askInput").value = question; askGrow();
  requestAnimationFrame(() => { const i = $("#askInput"); i.focus(); i.setSelectionRange(i.value.length, i.value.length); });
  if (send) runAsk();
}
// An answer that ran a screen opens it in the Screener, where every match shows
function openScreen(step) {
  const a = step.args || {};
  show("screener");
  if (a.question) { $("#scrQuery").value = a.question; return runScreen({ markets: selectedMarkets(), query: a.question }); }
  $("#scrQuery").value = "";
  fillFilterForm(a.filters || {});
  runScreen({ markets: a.filters?.markets || selectedMarkets(), filters: a.filters || {} });
}
$("#askGo").onclick = runAsk;
$("#askNew").onclick = newAskConversation;
$("#askInput").onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); runAsk(); } };
$("#askInput").oninput = askGrow;

/* ---------------------------------------------------------------- opportunities */
// One scoring of the stocks feeds the page and the dashboard card. It's kept for five minutes, so moving between
// them doesn't recalculate; Refresh asks again. The first load of the day downloads every stock, about half a minute.
// Every market of single stocks, from the backend's list; until it has arrived, the three the app began with
const OPP_MARKETS_START = ["North America", "Europe", "Latin America", "Middle East & Africa", "Asia-Pacific"];
const oppAll = () => state.meta?.stockMarkets || OPP_MARKETS_START;
// A choice saved under names no longer offered (the old "US", "Gulf", or a region you stopped following) starts again
// from every region you follow, rather than quietly keeping what's left of it
const oppMarkets = () => { try { const m = JSON.parse(localStorage.getItem("oppMarkets")); return Array.isArray(m) && m.length && m.every((x) => oppAll().includes(x)) ? m : oppAll(); } catch { return oppAll(); } };
async function getOpportunities(force) {
  const key = oppMarkets().join(",");
  if (!force && state.opp?.key === key && Date.now() - state.opp.at < 5 * 60e3) return state.opp.data;
  if (!force && state.oppPending?.key === key) return state.oppPending.promise;  // the page and the card share one request
  const promise = api(`/api/opportunities?markets=${encodeURIComponent(key)}`);
  state.oppPending = { key, promise };
  try { const data = await promise; state.opp = { key, data, at: Date.now() }; return data; } finally { if (state.oppPending?.promise === promise) state.oppPending = null; }
}
const oppName = (r) => `${r.name || r.ticker} (${r.ticker})`;
const oppTip = (r, extra = []) => [oppName(r), `Score ${num(r.composite, 0)} · ${r.stance}`, ...extra, ...(r.reasons || [])];
// The map: value across, momentum up, quality as size, overall score as colour; the "cheap and rising" corner shaded
// The map's full extent: a little room past 0 and 100, so a stock at the edge isn't cut in half
const MAP_LO = -6, MAP_HI = 106, MAP_MIN_SPAN = 6;
function oppMapChart(id, rows, zone, small) {
  // Both maps show only the corner (cheap and rising: value and momentum both at `zone` or more), all of it shaded,
  // from just under its edge so a dot on the edge isn't cut; the table under the big one lists every stock
  rows = rows.filter((r) => r.f_value >= zone && r.f_momentum >= zone);
  const from = zone - 2;
  const shade = { id: "zone", beforeDatasetsDraw(c) {
    const { ctx, chartArea: a } = c;
    ctx.save(); ctx.fillStyle = tint("--up", "1c"); ctx.fillRect(a.left, a.top, a.right - a.left, a.bottom - a.top);
    ctx.restore();
  } };
  // The stocks in the corner are named on the map (zoomed in, every stock in view), best score first, each to the right
  // of its dot or else to the left; a name that would overlap one already placed is left for the hover, so nothing is
  // written over anything
  const names = { id: "names", afterDatasetsDraw(c) {
    const { ctx, chartArea: a, scales: { x, y } } = c, pts = c.getDatasetMeta(0).data, h = small ? 11 : 13, placed = [];
    const zoomedIn = x.max - x.min < 100 || y.max - y.min < 100;
    ctx.save(); ctx.textBaseline = "middle";
    if (!small) {
      ctx.font = "600 11px IBM Plex Sans"; ctx.fillStyle = C("--up"); ctx.textAlign = "left";
      const tx = a.left + 6, ty = a.top + 10, tw = ctx.measureText("Cheap and rising").width;
      ctx.fillText("Cheap and rising", tx, ty); placed.push({ l: tx, r: tx + tw, t: ty - h / 2, b: ty + h / 2 });
    }
    ctx.font = `600 ${small ? 10 : 11}px IBM Plex Sans`; ctx.fillStyle = C("--text");
    const corner = c.data.datasets[0].data.map((d, i) => ({ d, pt: pts[i] })).filter(({ d }) => (zoomedIn ? d.x >= x.min && d.x <= x.max && d.y >= y.min && d.y <= y.max : d.x >= zone && d.y >= zone)).sort((p, q) => q.d.row.composite - p.d.row.composite);
    // The dots themselves are obstacles too, so a name doesn't sit on another stock
    corner.forEach(({ d, pt }) => placed.push({ l: pt.x - d.r, r: pt.x + d.r, t: pt.y - d.r, b: pt.y + d.r, dot: d.row.ticker }));
    const short = (t) => (/^\d/.test(t) ? t : t.replace(/\.[A-Z]+$/, ""));
    // Each stock keeps its own name, as close to its dot as there's room: right, left, above, below, then the
    // diagonals, a little further out each round; one set apart from its dot gets a faint line to it
    c.$named = [];
    corner.forEach(({ d, pt }) => {
      const t = d.row.ticker, label = short(t), w = ctx.measureText(label).width;
      const others = placed.filter((p) => p.dot !== t);
      const fits = (b) => b.l >= a.left && b.r <= a.right && b.t >= a.top && b.b <= a.bottom && !others.some((p) => b.l < p.r && b.r > p.l && b.t < p.b && b.b > p.t);
      const at = (cx, cy) => ({ l: cx - w / 2, r: cx + w / 2, t: cy - h / 2, b: cy + h / 2 });
      let box = null, gap = 3;
      for (const g of [3, 8, 14, 22]) {
        const e = d.r + g;
        const tries = [at(pt.x + e + w / 2, pt.y), at(pt.x - e - w / 2, pt.y), at(pt.x, pt.y - e - h / 2), at(pt.x, pt.y + e + h / 2),
          at(pt.x + e * 0.7 + w / 2, pt.y - e * 0.7 - h / 2), at(pt.x + e * 0.7 + w / 2, pt.y + e * 0.7 + h / 2),
          at(pt.x - e * 0.7 - w / 2, pt.y - e * 0.7 - h / 2), at(pt.x - e * 0.7 - w / 2, pt.y + e * 0.7 + h / 2)];
        box = tries.find(fits);
        if (box) { gap = g; break; }
      }
      if (!box) return;  // no room anywhere near: the hover still names it
      if (gap > 3) {  // a short line from the dot's edge to the name, so it's clear whose it is
        const nx = Math.max(box.l, Math.min(pt.x, box.r)), ny = Math.max(box.t, Math.min(pt.y, box.b)), dist = Math.hypot(nx - pt.x, ny - pt.y) || 1;
        ctx.save(); ctx.strokeStyle = C("--muted"); ctx.globalAlpha = 0.6; ctx.lineWidth = 1; ctx.beginPath();
        ctx.moveTo(pt.x + (nx - pt.x) / dist * d.r, pt.y + (ny - pt.y) / dist * d.r); ctx.lineTo(nx, ny); ctx.stroke(); ctx.restore();
      }
      ctx.textAlign = "left"; ctx.fillText(label, box.l, (box.t + box.b) / 2); placed.push(box);
      c.$named.push(t);  // which dots have their name on the map (the walk checks it)
    });
    ctx.restore();
  } };
  // Axis marks every 20 points, finer as you zoom in
  const marks = (ax) => {
    const span = ax.max - ax.min, step = span > 60 ? 20 : span > 30 ? 10 : span > 12 ? 5 : 2;
    ax.ticks = [];
    for (let v = Math.ceil(Math.max(0, ax.min) / step) * step; v <= Math.min(100, ax.max); v += step) ax.ticks.push({ value: v });
  };
  const chart = mkChart(id, {
    type: "bubble", plugins: [shade, names],
    data: { datasets: [{ data: rows.map((r) => ({ x: r.f_value, y: r.f_momentum, r: small ? 5 : 8, row: r })),
      backgroundColor: rows.map((r) => scoreColor(r.composite) + "cc"), borderColor: rows.map((r) => scoreColor(r.composite)), borderWidth: 1, clip: 0 }] },
    options: { maintainAspectRatio: false, animation: false, plugins: { legend: { display: false },
      tooltip: { callbacks: { label: (c) => (small ? oppTip(c.raw.row).slice(0, 3) : oppTip(c.raw.row)) } } },
      // every dot under the pointer, so one hidden under another still shows on hover
      interaction: { mode: "point", intersect: true },
      // A little room past 0 and 100, so a stock at the edge isn't cut in half
      scales: { x: { min: from, max: MAP_HI, title: { display: true, text: small ? "cheaper →" : "Value score — cheaper →", font: { size: small ? 10 : 12 } },
                     ticks: { display: !small }, afterBuildTicks: marks },
                y: { min: from, max: MAP_HI, title: { display: true, text: small ? "stronger trend →" : "Momentum score — stronger trend →", font: { size: small ? 10 : 12 } },
                     ticks: { display: !small }, afterBuildTicks: marks } },
      onClick: small ? undefined : (e, els, c) => { if (c.$dragged) { c.$dragged = false; return; } if (!els[0]) return;
        // By touch the first tap shows what it is and the second opens it; a mouse has the hover for that
        const t = c.data.datasets[0].data[els[0].index].row.ticker, touch = e.native?.pointerType === "touch" || matchMedia("(hover: none)").matches;
        if (touch && c.$tapped !== t) { c.$tapped = t; return; }
        openStock(t); },
      onHover: (e, els, c) => { if (!c.$drag) e.native.target.style.cursor = els.length || small ? "pointer" : c.$zoomed?.() ? "grab" : "default"; } },
  });
  chart.$lo = from;
  if (!small) oppZoom(chart, $("#oppMapReset"));
  return chart;
}
// The big map zooms: Ctrl + wheel in and out around the pointer (a plain wheel scrolls the page, as on Research),
// a drag moves around once zoomed in, and a double-click or "Reset zoom" shows it all again
function oppZoom(chart, reset) {
  // Chart.js builds its options afresh on each update, so they're looked up every time rather than kept
  const cv = chart.canvas, ax = (k) => chart.options.scales[k];
  const LO = chart.$lo ?? MAP_LO;  // where the map starts: just under the corner's edge
  const zoomed = chart.$zoomed = () => ax("x").min > LO || ax("x").max < MAP_HI || ax("y").min > LO || ax("y").max < MAP_HI;
  const place = (k, lo, hi) => {  // keep the window inside the map, at the same size
    const span = Math.min(MAP_HI - LO, Math.max(MAP_MIN_SPAN, hi - lo));
    lo = Math.min(Math.max(lo, LO), MAP_HI - span);
    ax(k).min = lo; ax(k).max = lo + span;
  };
  // Not zoomed, a swipe scrolls the page; zoomed, it moves the map
  const redraw = () => { chart.update("none"); reset.classList.toggle("hidden", !zoomed()); cv.style.touchAction = zoomed() ? "none" : "pan-y"; };
  const all = () => { place("x", LO, MAP_HI); place("y", LO, MAP_HI); redraw(); };
  reset.onclick = all;
  cv.ondblclick = all;
  cv.onwheel = (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();  // not the browser's own page zoom
    const f = e.deltaY < 0 ? 0.8 : 1.25, { x, y } = chart.scales;
    const at = { x: x.getValueForPixel(e.offsetX), y: y.getValueForPixel(e.offsetY) };
    for (const [k, sc, v] of [["x", x, at.x], ["y", y, at.y]]) {
      const lo = sc.min, hi = sc.max, span = Math.min(MAP_HI - LO, Math.max(MAP_MIN_SPAN, (hi - lo) * f));
      const share = (v - lo) / (hi - lo);  // the point under the pointer stays under it
      place(k, v - share * span, v + (1 - share) * span);
    }
    redraw();
  };
  cv.onpointerdown = (e) => {
    chart.$dragged = false;
    if (!zoomed() || e.button !== 0) return;
    const { x, y } = chart.scales;
    chart.$drag = { x: e.clientX, y: e.clientY, sx: [x.min, x.max], sy: [y.min, y.max] };
    cv.setPointerCapture(e.pointerId);
  };
  cv.onpointermove = (e) => {
    const d = chart.$drag;
    if (!d) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y, a = chart.chartArea;
    if (!chart.$dragged && Math.hypot(dx, dy) < 4) return;  // a small wobble is still a click
    chart.$dragged = true; cv.style.cursor = "grabbing";
    const vx = dx * (d.sx[1] - d.sx[0]) / (a.right - a.left), vy = dy * (d.sy[1] - d.sy[0]) / (a.bottom - a.top);
    place("x", d.sx[0] - vx, d.sx[1] - vx); place("y", d.sy[0] + vy, d.sy[1] + vy);
    redraw();
  };
  cv.onpointerup = cv.onpointercancel = () => { chart.$drag = null; cv.style.cursor = zoomed() ? "grab" : "default"; };
  reset.classList.add("hidden"); cv.style.touchAction = "pan-y";
}

async function loadOpportunities(force) {
  const status = $("#oppStatus");
  $("#oppMarkets").innerHTML = oppAll().map((m) => `<label><input type="checkbox" name="oppMarket" value="${m}" ${oppMarkets().includes(m) ? "checked" : ""}> ${m}</label>`).join("");
  $$("#oppMarkets input").forEach((i) => i.onchange = () => {
    const picked = $$("#oppMarkets input:checked").map((x) => x.value);
    if (!picked.length) { i.checked = true; toast("Pick at least one market."); return; }
    try { localStorage.setItem("oppMarkets", JSON.stringify(picked)); } catch { /* kept for this visit only */ }
    loadOpportunities();
  });
  dlLoader(status, "opportunities", "Scoring the stocks…");
  $("#oppRefresh").disabled = true;
  let d;
  try { d = await getOpportunities(force); } catch (e) { status.textContent = e.message; return; } finally { $("#oppRefresh").disabled = false; }
  const R = d.rules, base = d.satellite?.base || state.meta?.settings?.base_currency || "USD";
  status.textContent = `${scannedAt(d)}${d.map.length} stocks scored in ${d.markets.join(", ")}${d.failed.length ? `; no data for ${d.failed.join(", ")}` : ""}.`;
  const inZone = d.map.filter((r) => r.f_value >= R.zone && r.f_momentum >= R.zone);
  oppMapChart("oppMap", d.map, R.zone, false);
  $("#oppMapNote").textContent = `${inZone.length} of ${d.map.length} stocks are cheap and rising`;
  const touch = matchMedia("(hover: none)").matches;
  $("#oppMapHelp").textContent = `Only the stocks with a value and a momentum score both ${R.zone} or more: cheap and with a rising price. Further right is cheaper, higher has a stronger trend, and the colour is the overall score. The table below lists every stock. ${touch ? "Tap a dot to see it, tap again to open it." : "Ctrl + scroll zooms in; drag to move around, double-click to see it all."}`;
  oppTable(d);
}
// The table under the map: every scored stock in one place, best overall score first, in views that match the rules
// (cheap and rising, fits your portfolio); a column header sorts, a row opens the stock, hovering a
// row lights up its dot on the map. 25 rows, then Show all. The view is remembered.
const OPP_PAGE = 25;
let oppAllRows = false;
function oppTable(d) {
  const R = d.rules, sat = d.satellite;
  const rank = new Map([...d.map].sort((a, b) => b.composite - a.composite).map((r, i) => [r.ticker, i + 1]));
  const fitOf = new Map(d.fit.map((r) => [r.ticker, r]));
  const views = {
    best: { label: "Highest scores", rows: d.map, help: `Every stock scored, highest overall score first (the five factors, weighted as in Settings).` },
    corner: { label: "Cheap & rising", rows: d.map.filter((r) => r.f_value >= R.zone && r.f_momentum >= R.zone),
      help: `The map's shaded corner: value and momentum scores both ${R.zone} or more.` },
    fit: { label: "Fits your portfolio", rows: d.fit,
      help: d.holdings.length ? `The ${d.fit.length} best by the average of the overall score and how little each moved with what you hold now (100 = independently, 0 = in step), in your base currency over the past ${d.fitWeeks} weeks${d.fitWeeks < 26 ? ", a short period, so a rough guide" : ""}. Stocks you hold are left out.${sat && isNum(sat.core) ? ` Satellite is ${pct(1 - sat.core, 0, false)} of your portfolio (your limit ${pct(1 - sat.target, 0, false)}).` : ""}`
        : "Add your holdings on the Portfolio page to see which stocks would fit them.",
      empty: d.holdings.length ? "Not enough shared price history with your portfolio yet: it needs about two months." : "Add your holdings on the Portfolio page to see which stocks would fit them." },
  };
  let view; try { view = localStorage.getItem("oppView"); } catch { view = null; }
  if (!views[view]) view = "best";
  $("#oppTabs").innerHTML = Object.entries(views).map(([k, v]) => `<button data-view="${k}" class="${k === view ? "on" : ""}">${esc(v.label)} <span class="muted">${v.rows.length}</span></button>`).join("");
  $$("#oppTabs button").forEach((b) => b.onclick = () => { try { localStorage.setItem("oppView", b.dataset.view); } catch { /* this visit only */ } oppAllRows = false; oppTable(d); });
  $("#oppTableInfo").innerHTML = infoIcon(`Every stock scored, in views by the same rules as the map. Each column's "i" says what it means; click a column to sort by it, a row to open the stock. Scores rate today's figures, not future prices.`);
  const v = views[view];
  $("#oppTableHelp").textContent = v.help;
  const rows = [...v.rows].sort((a, b) => b.composite - a.composite).map((r) => ({ ...r, rank: rank.get(r.ticker), fit: fitOf.get(r.ticker)?.fit ?? r.fit ?? null }));
  const shown = oppAllRows ? rows : rows.slice(0, OPP_PAGE);
  const chip = (x) => (isNum(x) ? `<span class="fchip" style="color:${scoreColor(x)};background:${scoreColor(x)}24">${num(x, 0)}</span>` : `<span class="muted">—</span>`);
  const head = (label, tip) => `${label} ${infoIcon(tip)}`;
  const cols = [
    { k: "rank", label: head("Rank", "Its place among every stock scored, by overall score (1 is the highest; it says nothing about what the price will do)."), num: 1, fmt: (x) => `<span class="muted">${x}</span>` },
    { k: "ticker", label: "Stock", fmt: symCell },
    ...(innerWidth <= 700 ? [] : [{ k: "sector", label: "Sector", fmt: (x) => `<span class="sm">${esc(x || "—")}</span>` }]),
    { k: "composite", label: head("Overall score", "The five factor scores combined with your weights from Settings, 0 to 100. 70+ is Strong, 58+ Favorable, 45+ Neutral, 35+ Caution, below that Weak. It rates today's figures, not future prices."), num: 1,
      fmt: (x, r) => `<b style="color:${scoreColor(x)}">${num(x, 0)}</b> ${badge(r.stance)}` },
    ...(view === "fit" ? [{ k: "fit", label: head("Fit", "The average of the overall score and how little it moved with what you hold (100 = independently of it)."), num: 1, fmt: (x) => chip(x) }] : []),
    { k: "f_value", label: head("Value", FACTOR_INFO.value), num: 1, fmt: chip },
    { k: "f_quality", label: head("Quality", FACTOR_INFO.quality), num: 1, fmt: chip },
    { k: "f_growth", label: head("Growth", FACTOR_INFO.growth), num: 1, fmt: chip },
    { k: "f_momentum", label: head("Trend", FACTOR_INFO.momentum), num: 1, fmt: chip },
    { k: "f_risk", label: head("Calm", FACTOR_INFO.risk), num: 1, fmt: chip },
    { k: "pe", label: head("P/E", "Price to earnings: what you pay for each unit of yearly profit. Lower is cheaper; none when the company made a loss."), num: 1, fmt: (x) => (isNum(x) && x > 0 ? `${num(x, 1)}x` : "—") },
    { k: "ret1y", label: head("1-year return", "The price change over the past year, in the stock's own currency."), num: 1, fmt: (x) => (isNum(x) ? cpct(x) : "—") },
    { k: "fromHigh", label: head("Below high", "How far the price is under its highest point of the past year (0% = at the high)."), num: 1, fmt: (x) => (!isNum(x) ? "—" : Math.abs(x) < 0.005 ? "0%" : pct(x, 0)) },  // never "-0%"
    { k: "corr", label: head("Moves with you", "How closely its weekly moves followed your portfolio's over the past year, in your base currency. 100% = in step; lower spreads your risk more."), num: 1, fmt: (x) => (isNum(x) ? pct(x, 0, false) : "—") },
    { k: "reasons", label: head("Why", `Its strongest factors (${R.reasonAt} or more), with their figures. Hover for all of them.`), fmt: (x) => { const l = x || []; return l.length ? `<span class="opp-why" title="${esc(l.join(" · "))}">${esc(l[0])}${l.length > 1 ? ` <span class="muted">+${l.length - 1}</span>` : ""}</span>` : `<span class="muted">—</span>`; } },
  ];
  table($("#oppTable"), cols, shown, { stock: (r) => r.ticker, empty: esc(v.empty || "No stock here today."), sort: { k: "composite", dir: -1 } })
    .afterDraw(() => $$("#oppTable tbody tr").forEach((tr) => {
      tr.onmouseenter = () => oppSpot(tr.dataset.stock);
      tr.onmouseleave = () => oppSpot(null);
    }));
  const more = $("#oppMore");
  more.classList.toggle("hidden", rows.length <= OPP_PAGE);
  more.textContent = oppAllRows ? `Show the first ${OPP_PAGE}` : `Show all ${rows.length}`;
  more.onclick = () => { oppAllRows = !oppAllRows; oppTable(d); };
}
// Lights up a stock's dot on the map (or none), with its tooltip, from the table
function oppSpot(ticker) {
  const c = state.charts.oppMap;
  if (!c) return;
  const i = ticker ? c.data.datasets[0].data.findIndex((p) => p.row?.ticker === ticker) : -1;
  const active = i >= 0 ? [{ datasetIndex: 0, index: i }] : [];
  c.setActiveElements(active);
  c.tooltip.setActiveElements(active, active.length ? { x: c.getDatasetMeta(0).data[i].x, y: c.getDatasetMeta(0).data[i].y } : { x: 0, y: 0 });
  c.update("none");
}
$("#oppRefresh").onclick = () => loadOpportunities(true);
// The dashboard's card: the map in small, and the top of the "cheap and rising" corner. Loaded after the rest.
// Scores kept from a little earlier say so; they're being worked out again behind the page
const scannedAt = (d) => d.scannedAt && Date.now() / 1000 - d.scannedAt > 900 ? `Scores from ${new Date(d.scannedAt * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}, being updated in the background. ` : "";
async function loadDashOpp() {
  const list = $("#dashOppList"), wrap = list.parentElement;
  if (!state.opp) { wrap.classList.add("loading"); dlLoader(list, "opportunities", "Scoring the stocks…"); }
  let d;
  try { d = await getOpportunities(false); } catch (e) { wrap.classList.add("loading"); list.innerHTML = `<div class="muted sm">${esc(e.message)}</div>`; return; }  // an error, centred too
  wrap.classList.remove("loading");  // the map comes back beside the list
  oppMapChart("dashOppChart", d.map, d.rules.zone, true);
  const zone = d.map.filter((r) => r.f_value >= d.rules.zone && r.f_momentum >= d.rules.zone).sort((a, b) => b.composite - a.composite).slice(0, 7);
  list.innerHTML = `<div class="muted sm">Cheap and rising, best first</div>` + (zone.length ? zone.map((r) => `<div class="opp-row"><b>${logoOf(r.ticker, r.name)}<span title="${esc(r.ticker)}">${esc(r.ticker)}</span></b><span class="muted">${esc((r.reasons || [])[0] || "")}</span><b style="color:${scoreColor(r.composite)}">${num(r.composite, 0)}</b></div>`).join("")
    : `<div class="muted sm">No stock is in the corner today.</div>`);
}

/* ---------------------------------------------------------------- portfolio */
async function loadPortfolio() {
  const t = $("#pfTable"); loading(t);
  loadTax($("#taxYear").value || "");  // alongside, keeping the year shown
  // What the funds cost a year, taken from their prices: shown only when you hold a fund
  const fundCostKpi = (p) => {
    const c = p.fundCosts;
    if (!c || (!c.funds.length && !c.unknown.length)) return null;
    // Short lines on the card; which fund costs most and which have no figure go in the "i"
    const dearest = c.funds[0], n = c.unknown.length;
    const lines = [c.funds.length ? `${pct(c.ofPortfolio, 2, false)} of portfolio` : "", n ? (c.funds.length ? `${n} fund${n > 1 ? "s" : ""} without a figure` : `no figure for ${esc(c.unknown[0].ticker)}${n > 1 ? ` +${n - 1}` : ""}`) : ""].filter(Boolean);
    const info = ["What your funds charge a year (their ongoing cost) on what you hold. It's already taken out of their prices, so it isn't a bill; stocks have none.",
      c.funds.length > 1 && dearest ? `Most from ${dearest.ticker} (${pct(dearest.ratio, 2, false)} a year).` : "",
      n ? `No figure on Yahoo for ${c.unknown.map((u) => u.ticker).join(", ")}, so ${n > 1 ? "they're" : "it's"} left out: Set costs lets you enter ${n > 1 ? "them" : "it"}.` : ""].filter(Boolean).join(" ");
    return ["Fund costs / yr", c.funds.length ? money(c.perYear, p.base, 0) : "—", `${lines.join("<br>")}<a href="#" id="pfCostEdit" class="kpi-link">Set costs</a>`, info];
  };
  // The transactions and the cash at your broker are fetched alongside the portfolio, not after it
  const txWanted = api("/api/transactions").catch(() => []), cashWanted = loadCash().catch(() => {});
  let p;
  try { p = await api("/api/portfolio"); } catch (e) { t.innerHTML = esc(e.message); return; }
  const b = p.base;
  $("#ordBase").textContent = `(${b})`;
  ordDraft = null; ordPicks = {}; $("#ordPlan").innerHTML = "";  // a draft from before this change in holdings is out of date
  loadOrders(); loadPlan(); loadDivMiss(); loadStress();
  await cashWanted;
  $("#pfIncomplete").classList.toggle("hidden", !p.incomplete);
  if (p.incomplete) $("#pfIncomplete").innerHTML = missingNote(p);
  // One answer to "am I doing well": your own return with timing, and what the same money in the benchmark would be
  // worth now. The other measures (time-weighted, core against satellite) are under Performance, each said for what it is.
  const gainParts = [[p.pnl, "open"], [p.realised, "sold"], [p.dividends, "dividends"]].filter(([v]) => Math.abs(v) >= 0.5);
  const sm = p.sameMoney, ahead = sm ? p.total - sm.value : null;
  $("#pfKpis").innerHTML = [
    ["Holdings value", money(p.total, b, 0), `${money(p.cost, b, 0)} paid; cash not included`],
    ["Total gain", `<span class="${cls(p.totalGain)}">${money(p.totalGain, b, 0)}</span>`, gainParts.length > 1 ? gainParts.map(([v, w]) => `<span class="${cls(v)}">${money(v, b, 0)}</span> ${w}`).join(" · ") : pct(p.pnlPct),
      "Everything gained: on what you still hold, on what you sold, and the dividends paid."],
    [dayChange(p)[0], `<span class="${cls(p.dayPnl)}">${money(p.dayPnl, b, 0)}</span>`, esc(dayChange(p)[1])],
    // Under a year, the return so far (not annualised); from a year, the annual return with timing
    isNum(p.xirr) ? ["Your return", cpct(p.xirr), "a year, with timing", "Your money's return a year, counting when each amount went in and came out (money-weighted, XIRR). The figure to judge your own investing by."]
      : /^Shown after a year/.test(p.xirrWhy || "") && isNum(p.returnSoFar) ? ["Your return", cpct(p.returnSoFar), "so far, not annualised", "Your return since the first purchase. It becomes a yearly figure once there's a year of history: annualising less than a year exaggerates it."]
      : ["Your return", "—", esc(p.xirrWhy || "")],
    ...(sm ? [[`vs ${esc(sm.ticker)}`, `<span class="${cls(ahead)}">${ahead >= 0 ? "+" : "−"}${money(Math.abs(ahead), b, 0)}</span>`, ahead >= 0 ? "ahead of the same money in it" : "behind the same money in it",
      `Had every purchase gone into ${sm.ticker} on the same date (and every sale and dividend come out of it), it would be worth ${money(sm.value, b, 0)} now; you have ${money(p.total, b, 0)}. This answers "was choosing my own worth it?" better than any percentage.`]] : []),
    ["Est. income / yr", money(p.annualIncome, b, 0), "past year", "Estimated dividend income a year: what each share you hold actually paid over the past year, times the shares you hold now. Accumulating funds (like VWCE) reinvest instead, so they count as 0."],
    ...(fundCostKpi(p) ? [fundCostKpi(p)] : []),
    state.cash?.balance ? ["Cash at broker", money(state.cash.balance.balance, b, 0), `<a href="#portfolio/invest" class="kpi-link">Invest it</a>`, "Recorded deposits less withdrawals, less what you bought, plus sales and dividends since your first deposit. Not included in the total value."]
      : ["Positions", p.positions.length],
  ].map(([l, v, s, info]) => `<div class="kpi"><div class="l">${l}${info ? ` ${infoIcon(info)}` : ""}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ""}</div>`).join("");
  if ($("#pfCostEdit")) $("#pfCostEdit").onclick = (e) => { e.preventDefault(); editFundCosts(p.fundCosts); };
  // Nothing bought or sold yet: no row of zeros that looks like a result
  if (!p.positions.length && !p.closed.length && !p.missing.length) $("#pfKpis").innerHTML = `<div class="muted">No transactions yet. Add a purchase above, or paste your broker's export.</div>`;
  table(t, [
    { k: "ticker", label: "Ticker", fmt: symCell }, { k: "shares", label: "Shares", num: 1, fmt: (v) => num(v, v < 1 ? 4 : 2) },
    { k: "avgCost", label: "Avg cost", num: 1, fmt: (v, r) => money(v, r.currency) }, { k: "price", label: "Price", num: 1, fmt: (v, r) => money(v, r.currency) },
    { k: "dayPct", label: "1D", num: 1, fmt: (v) => cpct(v, 2) }, { k: "value", label: `Value (${esc(b)})`, num: 1, fmt: (v) => money(v, b, 0) },
    { k: "pnl", label: "P&L", num: 1, fmt: (v) => `<span class="${cls(v)}">${money(v, b, 0)}</span>` }, { k: "pnlPct", label: "P&L %", num: 1, fmt: (v) => cpct(v) },
    { k: "weight", label: "Weight", num: 1, fmt: (v) => pct(v, 1, false) },
    { k: "bucket", label: "Bucket", fmt: (v, r) => `<button class="btn ghost bucket ${v === "core" ? "core" : "satellite"}" data-bucket="${esc(r.ticker)}" title="${v === r.bucketDefault ? "The default for this holding." : "Chosen by you."} Click to make it ${v === "core" ? "satellite" : "core"}.">${v === "core" ? "Core" : "Satellite"}</button>` },
    { k: "ticker", label: "", fmt: (v) => `<button class="btn danger" data-lots="${esc(v)}">Lots</button>` },
  ], p.positions, { stock: (r) => r.ticker, empty: "No holdings yet. Record your first purchase under Records & tax." })
  .afterDraw(() => {
    $$("[data-bucket]", t).forEach((btn) => btn.onclick = async () => {
      const pos = p.positions.find((x) => x.ticker === btn.dataset.bucket);
      btn.disabled = true;
      try { await api("/api/buckets", { method: "POST", body: { ticker: pos.ticker, bucket: pos.bucket === "core" ? "satellite" : "core" } }); loadPortfolio(); }
      catch (e) { btn.disabled = false; toast(e.message); }
    });
    $$("[data-lots]", t).forEach((btn) => btn.onclick = () => {
    const pos = p.positions.find((x) => x.ticker === btn.dataset.lots);
    modal(`<h3>${esc(pos.ticker)} lots</h3><table><tr><th>Date</th><th class="num">Shares</th><th class="num">Cost</th><th>Note</th><th></th></tr>${pos.lots.map((l) => `<tr><td>${esc(l.bought || "—")}${l.split && l.split !== 1 ? `<div class="muted sm">Restated for splits since: ×${num(l.split, l.split < 1 ? 4 : 0)} shares</div>` : ""}</td><td class="num">${num(l.shares, 4)}</td><td class="num">${money(l.cost, pos.currency)}</td><td>${esc(l.note)}</td><td><button class="btn danger" data-del="${l.id}">Delete</button></td></tr>`).join("")}</table><div class="modal-actions"><button class="btn danger" data-delall title="Every transaction of this holding: purchases, sales and dividends">Delete all</button><button class="btn ghost" data-close>Close</button></div>`);
    $$("[data-del]", $("#modal")).forEach((d) => d.onclick = async () => { if (!confirm("Delete this lot?")) return; await api(`/api/holdings/${d.dataset.del}`, { method: "DELETE" }); $("#modal").classList.add("hidden"); loadPortfolio(); });
    // The whole holding, sales and dividends included, so nothing is left without the purchase it came from
    $("[data-delall]", $("#modal")).onclick = async () => {
      try {
        const mine = (await api("/api/transactions")).filter((x) => x.ticker === pos.ticker);
        const count = (k, word) => { const n = mine.filter((x) => (x.kind || "buy") === k).length; return n ? [`${n} ${word}${n > 1 ? "s" : ""}`] : []; };
        const parts = [...count("buy", "purchase"), ...count("sell", "sale"), ...count("dividend", "dividend")];
        if (!confirm(`Delete all ${mine.length} transactions of ${pos.ticker} (${parts.join(", ")})? This can't be undone.`)) return;
        const r = await api(`/api/transactions/ticker/${encodeURIComponent(pos.ticker)}`, { method: "DELETE" });
        closeModal(); toast(`Deleted ${r.deleted} transactions of ${pos.ticker}.`); loadPortfolio();
      } catch (e) { toast(e.message); }
    };
    });
  });
  renderCoreSatellite(p);
  if (p.errors?.length) toast(p.errors.join(" · "));
  const tx = await txWanted;
  const curOf = Object.fromEntries(p.positions.map((x) => [x.ticker, x.currency]));
  table($("#txTable"), [
    { k: "date", label: "Date", fmt: (v) => esc(v || "no date") }, { k: "ticker", label: "Ticker", fmt: (v, r) => symLogo(v, r.name) }, { k: "kind", label: "Type", fmt: (v) => esc(v) },
    { k: "shares", label: "Shares", num: 1, fmt: (v) => (isNum(v) ? num(v, v < 1 ? 4 : 2) : "") },
    { k: "price", label: "Price or amount", num: 1, fmt: (v, r) => (r.kind === "dividend" ? money(r.amount, MAIN_UNIT[curOf[r.ticker]] || (curOf[r.ticker] ?? null)) + (r.withheld ? ` <span class="muted sm">after ${money(r.withheld, MAIN_UNIT[curOf[r.ticker]] || (curOf[r.ticker] ?? null))} withheld</span>` : "") : money(v, curOf[r.ticker] ?? null)) }, { k: "note", label: "Note", fmt: (v) => esc(v || "") },
    { k: "id", label: "", fmt: (v) => `<span class="row-actions"><button class="btn ghost sm" data-tedit="${v}">Edit</button> <button class="btn danger" data-tdel="${v}">Delete</button></span>` },
  ], tx, { empty: "Nothing recorded yet." })
  .afterDraw(() => {
    $$("[data-tedit]", $("#txTable")).forEach((d) => { d.onclick = () => editTransaction(tx.find((r) => r.id === +d.dataset.tedit), curOf); });
    $$("[data-tdel]", $("#txTable")).forEach((d) => d.onclick = async () => {
    if (!confirm("Delete this transaction?")) return;
    try { await api(`/api/transactions/${d.dataset.tdel}`, { method: "DELETE" }); loadPortfolio(); } catch (e) { toast(e.message); }
    });
  });
  $("#pfClosed").innerHTML = p.closed.length ? `<h4>Closed positions</h4><div class="statgrid">${p.closed.map((c) => `<div><span>${esc(c.ticker)}</span><span class="${cls(c.realised + c.dividends)}">${money(c.realised + c.dividends, b, 0)}</span></div>`).join("")}</div>` : "";
  $("#pfNote").textContent = p.note;
  if (!p.performance) { state.charts.pfPerf?.destroy(); delete state.charts.pfPerf; }
  if (p.performance) {
    const ds = [{ label: "Portfolio", data: p.performance.portfolio, borderColor: C("--accent"), borderWidth: 2, pointRadius: 0 }];
    if (p.performance.benchmark) ds.push({ label: p.performance.benchmarkName, data: p.performance.benchmark, borderColor: C("--muted"), borderWidth: 1.5, borderDash: [4, 3], pointRadius: 0 });
    mkChart("pfPerf", { type: "line", data: { labels: p.performance.dates, datasets: ds }, options: { interaction: { mode: "index", intersect: false }, scales: { x: { ticks: { maxTicksLimit: 8 } } } } });
  }
  const r = p.risk;
  // The swings of today's holdings; the returns measured other ways are explained together, each for what it answers
  const since = r.since ? new Date(r.since).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";
  $("#pfRisk").innerHTML = [
    [term("Volatility"), pct(r.volatility, 1, false)], [term("Max drop", "Drawdown"), cpct(r.maxDrawdown)], [term("Sharpe"), num(r.sharpe)], [term("Sortino"), num(r.sortino)], [term("Beta"), num(r.beta)]]
    .map(([k, v]) => `<div><span>${k}</span><span>${v}</span></div>`).join("");
  $("#pfHow").innerHTML = `<details class="how-returns" open><summary class="sm">How returns are measured</summary><ul class="caveats sm">
      <li><b>Your return</b> (Overview): ${isNum(p.xirr) ? `${cpct(p.xirr)} a year` : isNum(p.returnSoFar) ? `${cpct(p.returnSoFar)} so far` : "not yet"}, money-weighted: it counts when each amount went in, so it's the return on <i>your</i> money.</li>
      ${sm ? `<li><b>Same money in ${esc(sm.ticker)}</b>: ${money(sm.value, b, 0)}, against your ${money(p.total, b, 0)}: every purchase had it gone into the benchmark on the same date.</li>` : ""}
      <li><b>Time-weighted</b>: ${cpct(r.return1y)} since ${esc(since || "your first dated trade")}, against ${cpct(r.benchmarkReturn)} for ${esc(p.performance?.benchmarkName || "the benchmark")} in ${esc(b)} over the same days. How the holdings themselves did, whatever you added when: early months with a small position count as much as later ones, so it can read very differently from your return.</li>
      <li><b>Core and satellite</b> (below): each bucket's time-weighted return over the days both were held.</li>
      <li>Volatility, drawdown, Sharpe, Sortino and beta apply today's holdings to the past year.</li></ul></details>`;
  $("#pfWarn").innerHTML = p.warnings.map((w) => `<li class="t-1">${esc(w)}</li>`).join("") || (p.positions.length ? `<li class="t1">No concentration warnings.</li>` : "");
  const pie = (id, obj) => mkChart(id, { type: "doughnut", data: { labels: Object.keys(obj), datasets: [{ data: Object.values(obj), backgroundColor: PALETTE, borderColor: C("--panel"), borderWidth: 2 }] },
    options: { cutout: "62%", plugins: { legend: { position: "bottom", labels: { boxWidth: 10, font: { size: 11 } } }, tooltip: { callbacks: { label: (c) => `${c.label}: ${pct(c.raw / p.total, 1, false)}` } } } } });
  pie("aAsset", p.allocation.assetClass); pie("aRegion", p.allocation.region); pie("aSector", p.allocation.sectorLookThrough); pie("aCur", p.allocation.currencyLookThrough);
  // Which funds were opened up, and what the chart would say by trading currency alone
  const opened = p.allocation.currencyOpened || [];
  $("#aCurNote").textContent = opened.length ? `${opened.join(", ")} counted by the currencies of the companies ${opened.length > 1 ? "they hold" : "it holds"} (approximate index weights). By the currency ${opened.length > 1 ? "they trade" : "it trades"} in: ${Object.entries(p.allocation.currency).map(([k, v]) => `${k} ${pct(v / p.total, 0, false)}`).join(", ")}.` : "";
  table($("#pfRebal"), [
    { k: "assetClass", label: "Asset class" }, { k: "target", label: "Target", num: 1, fmt: (v) => pct(v, 1, false) }, { k: "actual", label: "Actual", num: 1, fmt: (v) => pct(v, 1, false) },
    // Plain, not green and red: over target isn't a gain and under it isn't a loss (the suggestion carries the colour)
    { k: "drift", label: "Drift", num: 1, fmt: (v) => pct(v) }, { k: "action", label: "Status", fmt: (v) => `<b class="${v === "Add" ? "up" : "muted"}">${v === "Add" ? "Under target" : v}</b>` },
    { k: "newMoney", label: `New money (${esc(b)})`, num: 1, fmt: (v) => (isNum(v) && v >= 0.5 ? money(v, b, 0) : "—") },
    { k: "trade", label: `Or by selling (${esc(b)})`, num: 1, fmt: (v, row) => row.action === "Hold" ? "—" : `${v > 0 ? "buy" : "sell"} ${money(Math.abs(v), b, 0)}` },
  ], p.rebalance, { empty: p.incomplete ? "Withheld until every holding has data." : "Add holdings to see rebalancing suggestions." });
  // New money first: rebalancing by what you add costs nothing; selling has fees and may be taxed
  const nm = p.rebalanceNewMoney;
  setTimeout(() => { if (clash) bindClashButtons($("#pfRebalNote"), clash); });
  const clash = targetClash(state.meta?.settings?.targets, state.meta?.settings?.core_target);
  $("#pfRebalNote").innerHTML = (clash ? `<span class="tgt-clash">${esc(clash.text)} ${clashButtons(clash)}</span> ` : "") + esc(!p.rebalance.length ? "" : nm === null ? "Something you hold has a 0% target, so only selling would reach the targets. Selling has costs and may be taxed."
    : nm < 0.5 ? "On target: nothing to do." : `Without selling anything: about ${money(nm, b, 0)} of new money, split as in the New money column, reaches every target. Selling instead has costs and may be taxed.`);
}
// The two kinds of target say the same thing only if what's outside ETFs (stocks, crypto) is about the satellite share
// the core target leaves. ETFs 100 with core 80 asked Rebalancing and Orders to sell every satellite while Core &
// satellite said "on target". The match keeps the split between the other classes, or 3:1 stocks to crypto.
function targetClash(targets, core) {
  const t = Object.fromEntries(Object.entries(targets || {}).map(([k, v]) => [k, Number(v) || 0]));
  const sum = Object.values(t).reduce((a, b) => a + b, 0);
  if (!sum || !isNum(core) || !("ETFs" in t)) return null;
  const outside = 100 * (sum - t.ETFs) / sum, room = 100 - core;
  if (Math.abs(outside - room) <= 5) return null;
  const others = Object.keys(t).filter((k) => k !== "ETFs"), was = others.reduce((a, k) => a + t[k], 0);
  const match = { ETFs: core };
  others.forEach((k) => { match[k] = was ? (t[k] / was) * room : room * (k === "Stocks" ? 1 : 0); });  // never crypto you didn't ask for
  Object.keys(match).forEach((k) => { match[k] = Math.round(match[k]); });
  match.ETFs += 100 - Object.values(match).reduce((a, b) => a + b, 0);  // whole numbers adding to 100
  return { outside, room, match, coreTo: Math.round(100 - outside),
    text: `Your asset class targets put ${num(outside, 0)}% outside ETFs, but your core target of ${num(core, 0)}% leaves ${num(room, 0)}% for satellites. Rebalancing and Orders follow the class targets, so they'd steer you to ${num(outside, 0)}%${outside < room ? " and suggest selling satellites" : ""}.` };
}
function showTargetClash() {
  const c = targetClash(Object.fromEntries($$("[data-tgt]").map((i) => [i.dataset.tgt, Number(i.value)])), Number($("#sCore").value)), el = $("#tgtClash");
  el.classList.toggle("hidden", !c);
  if (!c) return;
  el.innerHTML = `${esc(c.text)} <button type="button" class="btn ghost sm" id="tgtCore">Core target ${c.coreTo}%</button> <button type="button" class="btn ghost sm" id="tgtMatch">Class targets ${esc(Object.entries(c.match).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}%`).join(", "))}</button>`;
  $("#tgtCore").onclick = () => { $("#sCore").value = c.coreTo; $("#sCore").dispatchEvent(new Event("input", { bubbles: true })); showTargetClash(); };
  $("#tgtMatch").onclick = () => { $$("[data-tgt]").forEach((i) => { if (i.dataset.tgt in c.match) { i.value = c.match[i.dataset.tgt]; i.dispatchEvent(new Event("input", { bubbles: true })); } }); showTargetClash(); };
}
// A ring split into core (from the top, clockwise) and satellite, with an optional tick at the core target and two
// lines in the middle. Drawn in SVG so it is sharp at any size and takes the theme's colours.
function csRing({ core, target, label, tip, center, sub, legend }) {
  const R = 46, W = 14, L = 2 * Math.PI * R, c = Math.min(Math.max(core ?? 0, 0), 1), gap = c > 0 && c < 1 ? 1.2 : 0;
  const arc = (from, len, color, cls) => len <= 0 ? "" : `<circle class="${cls}" cx="60" cy="60" r="${R}" fill="none" stroke="${color}" stroke-width="${W}" stroke-dasharray="${Math.max(len * L - gap, 0.01)} ${L}" stroke-dashoffset="${-from * L}" transform="rotate(-90 60 60)"/>`;
  let tick = "";
  if (isNum(target)) {
    const ang = target * 2 * Math.PI - Math.PI / 2, p = (rad) => `${(60 + rad * Math.cos(ang)).toFixed(2)} ${(60 + rad * Math.sin(ang)).toFixed(2)}`;
    tick = `<path d="M ${p(R - W / 2 - 1)} L ${p(R + W / 2 + 4)}" stroke="${C("--text")}" stroke-width="2.5" stroke-linecap="round"/>`;
  }
  return `<div class="cs-ring"><div class="cs-ring-h"><h4>${esc(label)}</h4>${infoIcon(tip)}</div>
    <svg viewBox="0 0 120 120" role="img" aria-label="${esc(label)}: core ${Math.round(c * 100)}%, satellite ${Math.round((1 - c) * 100)}%">
      <circle cx="60" cy="60" r="${R}" fill="none" stroke="${C("--panel2")}" stroke-width="${W}"/>${arc(0, c, C("--accent2"), "arc-core")}${arc(c, 1 - c, C("--accent"), "arc-sat")}${tick}
      <text x="60" y="60" text-anchor="middle" class="cs-ring-v">${esc(center)}</text><text x="60" y="76" text-anchor="middle" class="cs-ring-s">${esc(sub)}</text>
    </svg><div class="split-legend">${legend}</div></div>`;
}
function renderCoreSatellite(p) {
  const cs = p.coreSatellite, b = p.base;
  $("#csCard").classList.toggle("hidden", !cs);
  if (!cs) return;
  const target = `${Math.round(cs.target * 100)}/${Math.round((1 - cs.target) * 100)}`;
  const advice = cs.action === undefined ? "No suggestion until every holding has data."
    : cs.action === "Hold" ? `Within 2 points of your ${target} target.`
    : cs.action === "Above core target" ? `More in core than your ${target} target: the lower-risk side, so nothing needs selling. If you want satellite holdings, about ${money(cs.newMoney, b, 0)} of new money there would reach ${target}.`
    : `Satellite is above its share: the riskier side. About ${money(cs.newMoney, b, 0)} of new money into core would bring it back to ${target} without selling, or moving about ${money(cs.amount, b, 0)} from satellite to core (selling has costs and may be taxed).`;
  const r = cs.riskShare, share = (v) => pct(Math.abs(v ?? 0) < 0.005 ? 0 : v, 0, false); // no "-0%"
  const risk = !r ? "Risk shares need two or more holdings with a few weeks of prices."
    : `Satellite is ${pct(cs.satellite, 0, false)} of the money and ${share(r.satellite)} of the portfolio's day-to-day swings; core ${pct(cs.core, 0, false)} and ${share(r.core)}. (Past year, today's holdings.)`;
  const pf = cs.performance;
  const judge = !pf ? "Hold both core and satellite for a while to compare how they did."
    : `${pf.pastYearOnly ? `Over the past year (your purchases have no dates), from ${esc(pf.start)}` : `Since ${esc(pf.start)}, while you held both`}: core ${cpct(pf.core)}, satellite ${cpct(pf.satellite)}. `
      + `Your satellites ${pf.edge >= 0 ? "are ahead of" : "trail"} the core by ${num(Math.abs(pf.edge) * 100, 1)} points`
      + (pf.days < 60 ? `, but ${pf.days} trading days is too short to judge.` : ".");
  // Two rings side by side: the money split against the target, and each bucket's share of the day-to-day swings,
  // so a satellite that is a fifth of the money and a third of the risk shows at a glance
  const money_ = csRing({ core: cs.core, target: cs.target, label: "Money", tip: `Core and satellite as shares of what the portfolio is worth today. The tick is your ${target} target.`,
    center: pct(cs.core, 1, false), sub: `core · target ${Math.round(cs.target * 100)}%`,
    legend: `<span class="cs-core">Core ${pct(cs.core, 1, false)}</span><span class="cs-sat">Satellite ${pct(cs.satellite, 1, false)}</span>` });
  const rc = r ? Math.min(Math.max(r.core ?? 0, 0), 1) : null;
  const risk_ = r ? csRing({ core: rc, label: "Day-to-day swings", tip: "Each bucket's share of how much the portfolio's value moves from day to day (its share of the variance), over the past year with today's holdings. The two add up to 100%.",
    center: share(r.satellite), sub: "from satellite", legend: `<span class="cs-core">Core ${share(r.core)}</span><span class="cs-sat">Satellite ${share(r.satellite)}</span>` })
    : `<div class="cs-ring empty"><div class="muted sm">Risk shares need two or more holdings with a few weeks of prices.</div></div>`;
  $("#csSplit").innerHTML = `<div class="cs-rings">${money_}${risk_}</div>
    <div class="cs-lines"><p>${advice}</p><p>${risk}</p><p>${judge}</p></div>`;
  $("#csPerfNote").textContent = pf ? "Each bucket's time-weighted return from the first day both were held, at 100. Lots without a date count from your first dated trade; closed positions count in the bucket they're in now." : "";
  if (!pf) { state.charts.csPerf?.destroy(); delete state.charts.csPerf; $("#csPerf").classList.add("hidden"); return; }
  $("#csPerf").classList.remove("hidden");
  const line = (label, data, color) => ({ label, data, borderColor: color, borderWidth: 2, pointRadius: 0, spanGaps: false });
  mkChart("csPerf", { type: "line", data: { labels: pf.dates, datasets: [line("Core", pf.coreLine, C("--accent2")), line("Satellite", pf.satelliteLine, C("--accent"))] },
    options: { interaction: { mode: "index", intersect: false }, scales: { x: { ticks: { maxTicksLimit: 6 } } } } });
}
// Change a recorded trade or dividend: its ticker and type stay, the rest is checked as when it was recorded
function editTransaction(r, curOf) {
  const div = r.kind === "dividend", cur = curOf[r.ticker] || "", unit = (c) => (c ? ` (${esc(c)})` : ""), v = (x) => (isNum(x) ? +Number(x).toFixed(8) : "");
  modal(`<h3>Edit ${esc(r.kind)} of ${esc(r.ticker)}</h3><form><div class="form-row">
    ${div ? `<label>Total received${unit(MAIN_UNIT[cur] || cur)}<input type="number" name="amount" step="any" min="0" value="${v(r.amount)}" required></label>
      <label>Tax withheld${unit(MAIN_UNIT[cur] || cur)}<input type="number" name="withheld" step="any" min="0" value="${v(r.withheld)}"></label>`
    : `<label>Shares<input type="number" name="shares" step="any" min="0" value="${v(r.shares)}" required></label>
      <label>Price / share${unit(cur)}<input type="number" name="price" step="any" min="0" value="${v(r.price)}" required></label>`}
    <label>Date<input type="date" name="date" value="${esc(r.date || "")}" max="${new Date().toLocaleDateString("en-CA")}"></label></div>
    <label class="block">Note<input name="note" value="${esc(r.note || "")}"></label>
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn">Save</button></div></form>`,
  async (f) => {
    const body = Object.fromEntries(f.entries()), path = `/api/transactions/${r.id}`;
    const got = await api(path, { method: "PATCH", body: { ...body, check: true } });
    if (got.ask) {
      if (!confirm(`${got.ask.join("\n\n")}\n\nNothing is saved yet. Save it anyway?`)) throw new Error("Not saved");
      await api(path, { method: "PATCH", body });
    }
    toast("Saved"); loadPortfolio();
  });
}
// Stocks quoted in a fraction of a currency: prices are in that fraction, dividends in the main currency
const MINOR = { GBp: 100, GBX: 100, ZAc: 100, ILA: 100, KWF: 1000 };
const MAIN_UNIT = { GBp: "GBP", GBX: "GBP", ZAc: "ZAR", ILA: "ILS", KWF: "KWD" };
let formQuote = null;
$("#hTicker").onchange = async () => {
  const hint = $("#hHint"), t = $("#hTicker").value.trim();
  formQuote = null; hint.textContent = "";
  if (!t) return;
  const q = await api(`/api/quote/${encodeURIComponent(t)}`).catch(() => null);
  if (!q || $("#hTicker").value.trim() !== t) return;
  formQuote = q;
  const unit = { GBp: " (pence, 1/100 of a pound)", GBX: " (pence, 1/100 of a pound)", ZAc: " (cents, 1/100 of a rand)", ILA: " (agorot, 1/100 of a shekel)", KWF: " (fils, 1/1000 of a dinar)" }[q.currency] || "";
  const pay = MAIN_UNIT[q.currency];
  hint.textContent = `${q.ticker} trades in ${q.currency}${unit}. Latest price ${num(q.price)}.` + (pay ? ` Enter prices in ${q.currency} and dividends in ${pay}, as your broker pays them.` : "");
  $("#hKind").onchange(); // the dividend label names the currency too
  hTotal();
};
$("#btnPaste").onclick = async () => {
  const btn = $("#btnPaste");
  try {
    btn.disabled = true;
    const text = $("#hPaste").value;
    let r = await api("/api/transactions/import", { method: "POST", body: { text, check: true } });
    if (r.ask) {
      if (!confirm(`${r.ask.slice(0, 6).join("\n\n")}${r.ask.length > 6 ? `\n\n…and ${r.ask.length - 6} more.` : ""}\n\nNothing is saved yet. Add these lines anyway?`)) return;
      r = await api("/api/transactions/import", { method: "POST", body: { text } });
    }
    $("#hPaste").value = ""; toast(`Added ${r.added} transaction${r.added === 1 ? "" : "s"}`); loadPortfolio();
  } catch (e) { toast(e.message); } finally { btn.disabled = false; }
};
$("#hKind").onchange = () => {
  const dividend = $("#hKind").value === "dividend";
  $("#hSharesWrap").classList.toggle("hidden", dividend);
  $("#hWithheldWrap").classList.toggle("hidden", !dividend);
  $("#hFeeWrap").classList.toggle("hidden", dividend);
  $("#hFeeLabel").textContent = `Fee${formQuote ? ` (${MAIN_UNIT[formQuote.currency] || formQuote.currency})` : ""}`;
  const pay = formQuote && (MAIN_UNIT[formQuote.currency] || formQuote.currency);
  $("#hCostLabel").textContent = dividend ? `Total received${pay ? ` (${pay})` : ""}` : "Price / share";
  $("#hWithheldLabel").textContent = `Tax withheld${pay ? ` (${pay})` : ""}`;
};
$("#btnAddHolding").onclick = async () => {
  const kind = $("#hKind").value, value = $("#hCost").value;
  const fee = kind === "dividend" ? "" : $("#hFee").value;
  const figures = kind === "dividend" ? { amount: value, withheld: $("#hWithheld").value } : { shares: $("#hShares").value, price: value };
  // A price far from the market is often the wrong unit, such as pounds for a stock quoted in pence
  if (kind !== "dividend" && formQuote && value && (Number(value) > formQuote.price * 5 || Number(value) < formQuote.price / 5)
      && !confirm(`${value} is far from the latest price of ${num(formQuote.price)} ${formQuote.currency}. Save it anyway?`)) return;
  const btn = $("#btnAddHolding"); btn.disabled = true;  // a double click records it once
  try {
    const body = { ticker: $("#hTicker").value, kind, date: $("#hDate").value, note: $("#hNote").value, fee, ...figures };
    let saved = await api("/api/transactions", { method: "POST", body: { ...body, check: true } });
    if (saved.ask) {
      if (!confirm(`${saved.ask.join("\n\n")}\n\nNothing is saved yet. Save it anyway?`)) return;
      saved = await api("/api/transactions", { method: "POST", body });
    }
    ["#hTicker", "#hShares", "#hCost", "#hFee", "#hDate", "#hNote", "#hWithheld"].forEach((id) => $(id).value = ""); $("#hHint").textContent = ""; formQuote = null; toast("Transaction recorded"); loadPortfolio();
  } catch (e) { toast(e.message); } finally { btn.disabled = false; hTotal(); }
};
// What you're about to record, in money, so a slipped decimal shows before it's saved
function hTotal() {
  const n = Number($("#hShares").value), p = Number($("#hCost").value), cur = formQuote?.currency;
  $("#hTotal").textContent = $("#hKind").value === "dividend" || !(n > 0) || !(p > 0) ? "" : `${sharesFmt(n)} × ${cur ? money(p, cur) : num(p)} = ${cur ? money(n * p / (MINOR[cur] || 1), MAIN_UNIT[cur] || cur) : num(n * p)}`;
}
["#hShares", "#hCost"].forEach((s) => $(s).addEventListener("input", hTotal));

/* ---------------------------------------------------------------- backtest */
// One asset, all at once or monthly: whether spreading the money out helped over this history. The timing rules that
// were here (crossovers, RSI) were removed after the independent review.
$("#btnBt").onclick = async () => {
  const b = $("#btnBt"); b.disabled = true;
  try {
    const d = await api("/api/backtest", { method: "POST", body: { ticker: $("#bTicker").value, strategy: $("#bStrat").value, period: $("#bPeriod").value, cost_bps: $("#bCost").value } });
    $$(".bt-out").forEach((el) => el.classList.remove("hidden"));
    mkChart("btChart", { type: "line", data: { labels: d.dates, datasets: [
      { label: d.label, data: d.equity, borderColor: C("--accent"), borderWidth: 2, pointRadius: 0 },
      { label: "All at once", data: d.buyHold, borderColor: C("--muted"), borderWidth: 1.5, borderDash: [4, 3], pointRadius: 0 }] },
      options: { interaction: { mode: "index", intersect: false }, scales: { x: { ticks: { maxTicksLimit: 10 } } } } });
    const m = [["Total return", "totalReturn", (v) => cpct(v)], [term("Per year", "CAGR"), "cagr", (v) => cpct(v)], [term("Volatility"), "volatility", (v) => pct(v, 1, false)],
      [term("Sharpe"), "sharpe", (v) => num(v)], [term("Max drop", "Drawdown"), "maxDrawdown", (v) => cpct(v)], ["Purchases", "trades", (v) => num(v, 0)]];
    $("#btTable").innerHTML = `<table><tr><th>Metric</th><th class="num">${esc(d.label)}</th><th class="num">All at once</th></tr>${m.map(([l, k, f]) => `<tr><td>${l}</td><td class="num">${f(d.strategy[k])}</td><td class="num">${f(d.benchmark[k])}</td></tr>`).join("")}</table>`;
    $("#btCaveats").innerHTML = d.caveats.map((c) => `<li>${esc(c)}</li>`).join("");
  } catch (e) { toast(e.message); } finally { b.disabled = false; }
};

/* ---------------------------------------------------------------- portfolio backtest and futures */
// One mix feeds both: how it did (a day-by-day backtest) and what it might do (paths drawn from its own months).
const PM = { loaded: false, base: "USD" };
const BT_HINT = { single: "One asset: investing all at once, or monthly in equal parts.", portfolio: "A mix of assets: how it did, and a range of what it might do.",
  score: "Whether each score ranked the stocks you follow by what came next, month by month, and which changes would help." };
function setBtMode(mode, load = true) {
  $$("#btMode button").forEach((b) => b.classList.toggle("on", b.dataset.mode === mode));
  $("#btSingle").classList.toggle("hidden", mode !== "single");
  $("#btPortfolio").classList.toggle("hidden", mode !== "portfolio");
  $("#btScore").classList.toggle("hidden", mode !== "score");
  $("#btModeHint").textContent = BT_HINT[mode];
  if (mode !== "score") { try { localStorage.setItem("btMode", mode); } catch { /* not remembered, but still shown */ } }
  if (mode === "portfolio" && load) pmLoad().catch((e) => toast(e.message));
  if (mode === "score" && load) loadScoreCheck();
}
$$("#btMode button").forEach((b) => b.onclick = () => setBtMode(b.dataset.mode));
function btMode() { try { const m = localStorage.getItem("btMode"); return m === "single" ? m : "portfolio"; } catch { return "portfolio"; } }
setBtMode(btMode(), false);
// Simulate (under Portfolio): a mix, or one asset all at once or monthly. Score check (under Discover) is the same
// screen's score research, without the switch.
function loadBacktestView() {
  const score = state.btRoute === "score";
  $(".bt-switch").classList.toggle("hidden", score);
  if (score) { setBtMode("score", false); try { localStorage.setItem("btMode", "single"); } catch { /* fine */ } loadScoreCheck(); return; }
  const m = btMode(); setBtMode(m, false);
  if (m === "portfolio") pmLoad().catch((e) => toast(e.message));
}

/* ---------------------------------------------------------------- tax year */
// A calendar year's sales (gains and losses, first in, first out) and dividends, in the base currency (tax.py)
// Tax year: with no residence chosen, the plain arithmetic (first in, first out, in the base currency); with one, its
// rules from taxlaw.py: each line with its rate and rule, the forms and boxes, allowances, deadlines, what the sources
// didn't settle, and for the year under way what's worth knowing before it ends. Report opens a printable page.
const TAX_KIND = { equity: "Equity fund", mixed: "Mixed fund", bond: "Bond fund", other: "Other (gold, commodities)" };
const TAX_DOM = { EU: "EU (UCITS)", US: "United States", other: "Elsewhere" };
let taxYearShown = null;
function taxResOptions(sel, chosen) {
  const list = state.meta.taxCountries || [];
  sel.innerHTML = `<option value="" data-sub="">Not chosen</option>` + list.map((c) => `<option value="${esc(c.code)}" data-sub="${esc(c.currency)}">${esc(c.name)}</option>`).join("")
    + `<option value="other" data-sub="plain arithmetic">Somewhere else</option>`;
  sel.value = chosen || "";
  picker(sel, { placeholder: "Search countries…", empty: "No country matches. Choose “Somewhere else” for the plain arithmetic." });
}

// A searchable picker over a <select>: a button showing the choice, and a panel with a search box and the options,
// filtered as you type (ignoring accents and case), moved through with the arrow keys, chosen with Enter or a click.
// The <select> stays the source of truth, kept in the page but out of sight: its value is what's saved, a change on it
// fires as before, and setting it from code is shown on the button by calling picker() again.
// A suggestion list under a text box, in the picker's style: it opens on focus, narrows as you type (code or name,
// accents and case ignored), arrow keys move, Enter or a click puts the choice in the box and calls `done`; Enter with
// nothing listed calls `done` too, so the caller can say what's wrong.
function suggest(input, items, done) {
  const fold = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  let panel = null, ul = null, shown = [], at = 0;
  const close = () => { panel?.remove(); panel = null; input.setAttribute("aria-expanded", "false"); };
  const mark = () => { [...ul.children].forEach((li, n) => li.classList.toggle("on", n === at)); const li = ul.children[at];
    if (li) { if (li.offsetTop < ul.scrollTop) ul.scrollTop = li.offsetTop; else if (li.offsetTop + li.offsetHeight > ul.scrollTop + ul.clientHeight) ul.scrollTop = li.offsetTop + li.offsetHeight - ul.clientHeight; } };
  const place = () => {
    const r = input.getBoundingClientRect();
    panel.style.width = `${Math.min(Math.max(r.width, 320), innerWidth - 32)}px`;
    panel.style.left = `${Math.max(16, Math.min(r.left, innerWidth - 16 - panel.offsetWidth))}px`;
    const below = innerHeight - r.bottom;
    panel.style.top = panel.style.bottom = "";
    if (below < 300 && r.top > below) panel.style.bottom = `${innerHeight - r.top + 6}px`; else panel.style.top = `${r.bottom + 6}px`;
  };
  const draw = () => {
    if (!panel) {
      panel = document.createElement("div");
      panel.className = "pick-panel pick-suggest";
      panel.innerHTML = `<ul class="pick-list" role="listbox"></ul>`;
      document.body.append(panel);
      ul = panel.querySelector("ul");
      ul.onmousedown = (e) => e.preventDefault();  // the box keeps the focus
      ul.onclick = (e) => { const li = e.target.closest("li[data-n]"); if (li) choose(shown[Number(li.dataset.n)]); };
      ul.onmousemove = (e) => { const li = e.target.closest("li[data-n]"); if (li && Number(li.dataset.n) !== at) { at = Number(li.dataset.n); mark(); } };
      input.setAttribute("aria-expanded", "true");
    }
    const q = fold(input.value.trim());
    shown = items.filter((i) => !q || fold(`${i.code} ${i.label}`).includes(q));
    // an exact code first: "eur" is the euro before every name with "eur" in it
    shown.sort((a, b) => (fold(b.code) === q) - (fold(a.code) === q));
    at = 0;
    ul.innerHTML = shown.length ? shown.map((i, n) => `<li role="option" data-n="${n}"><span class="pick-code">${esc(i.code)}</span><span class="pick-l">${esc(i.label)}</span></li>`).join("")
      : `<li class="pick-empty">No currency matches. Try its code or part of its name.</li>`;
    ul.scrollTop = 0; mark(); place();
  };
  const choose = (i) => { input.value = i.value; close(); done(); };
  input.setAttribute("autocomplete", "off");
  input.addEventListener("focus", () => setTimeout(draw, 0));  // after the box clears itself for typing
  input.addEventListener("input", draw);
  input.addEventListener("blur", () => setTimeout(close, 0));
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (!panel) draw(); else if (shown.length) { at = (at + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length; mark(); } }
    else if (e.key === "Enter") { e.preventDefault(); if (panel && shown[at] && input.value.trim()) choose(shown[at]); else { close(); done(); } }
    else if (e.key === "Escape" && panel) { e.preventDefault(); e.stopPropagation(); close(); }
  });
  addEventListener("resize", () => panel && place());
}

function picker(sel, opts = {}) {
  const fold = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  let p = sel._picker;
  if (!p) {
    sel.classList.add("pick-native"); sel.tabIndex = -1;
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "pick-btn"; btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-label", sel.getAttribute("aria-label") || sel.closest("label")?.firstChild?.textContent?.trim() || "Choose");
    sel.after(btn);
    p = sel._picker = { btn };
    sel.addEventListener("change", () => draw());
    btn.onclick = (e) => { e.preventDefault(); open(); };
    btn.onkeydown = (e) => { if (["ArrowDown", "ArrowUp"].includes(e.key)) { e.preventDefault(); open(); } };
  }
  const items = () => [...sel.options].map((o) => ({ value: o.value, label: o.textContent, sub: o.dataset.sub || "" }));
  function draw() {
    const cur = items().find((i) => i.value === sel.value) || items()[0];
    p.btn.innerHTML = `<span class="pick-l">${esc(cur?.label || "")}</span>${cur?.sub ? `<span class="pick-sub">${esc(cur.sub)}</span>` : ""}<span class="pick-caret" aria-hidden="true"></span>`;
  }
  function open() {
    document.querySelector(".pick-panel")?.remove();
    const panel = document.createElement("div"), id = `pick${Math.random().toString(36).slice(2, 8)}`;
    panel.className = "pick-panel";
    panel.innerHTML = `<input class="pick-search" name="pick-search" type="search" role="combobox" aria-expanded="true" aria-controls="${id}" aria-label="${esc(opts.placeholder || "Search")}" placeholder="${esc(opts.placeholder || "Search…")}" autocomplete="off" spellcheck="false">
      <ul class="pick-list" role="listbox" id="${id}"></ul>`;
    document.body.append(panel);
    const r = p.btn.getBoundingClientRect(), w = Math.max(r.width, 340);
    panel.style.width = `${Math.min(w, innerWidth - 32)}px`;
    panel.style.left = `${Math.max(16, Math.min(r.left, innerWidth - 16 - panel.offsetWidth))}px`;
    const below = innerHeight - r.bottom;
    if (below < 320 && r.top > below) panel.style.bottom = `${innerHeight - r.top + 6}px`; else panel.style.top = `${r.bottom + 6}px`;
    const input = panel.querySelector("input"), ul = panel.querySelector("ul");
    let shown = [], at = 0;
    const opened = Date.now();
    const reveal = (li) => { if (!li) return; if (li.offsetTop < ul.scrollTop) ul.scrollTop = li.offsetTop; else if (li.offsetTop + li.offsetHeight > ul.scrollTop + ul.clientHeight) ul.scrollTop = li.offsetTop + li.offsetHeight - ul.clientHeight; };
    const list = () => {
      const q = fold(input.value.trim());
      shown = items().filter((i) => !q || fold(`${i.label} ${i.sub} ${i.value}`).includes(q));
      at = Math.max(0, shown.findIndex((i) => i.value === sel.value));
      if (q) at = 0;
      ul.innerHTML = shown.length ? shown.map((i, n) => `<li role="option" data-v="${esc(i.value)}" aria-selected="${i.value === sel.value}" class="${n === at ? "on" : ""}">
        <span class="pick-l">${esc(i.label)}</span>${i.sub ? `<span class="pick-sub">${esc(i.sub)}</span>` : ""}${i.value === sel.value ? '<span class="pick-tick" aria-hidden="true">✓</span>' : ""}</li>`).join("")
        : `<li class="pick-empty">${esc(opts.empty || "Nothing matches.")}</li>`;
      reveal(ul.querySelector(".on"));
    };
    const move = (d) => { if (!shown.length) return; at = (at + d + shown.length) % shown.length; [...ul.children].forEach((li, n) => li.classList.toggle("on", n === at)); reveal(ul.children[at]); };
    const choose = (v) => { close(); p.btn.focus(); if (v !== sel.value) { sel.value = v; sel.dispatchEvent(new Event("change", { bubbles: true })); } draw(); };
    const close = () => { panel.remove(); document.removeEventListener("mousedown", outside, true); removeEventListener("resize", close); document.removeEventListener("scroll", onScroll, true); };
    const outside = (e) => { if (!panel.contains(e.target) && e.target !== p.btn && !p.btn.contains(e.target)) close(); };
    const onScroll = (e) => { if (!panel.contains(e.target) && Date.now() - opened > 400) close(); };  // the page moving away closes it
    input.oninput = list;
    input.onkeydown = (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
      else if (e.key === "Enter") { e.preventDefault(); if (shown[at]) choose(shown[at].value); }
      else if (e.key === "Escape") { e.preventDefault(); close(); p.btn.focus(); }
      else if (e.key === "Tab") close();
    };
    ul.onmousedown = (e) => e.preventDefault();  // keeps the focus in the search box
    ul.onclick = (e) => { const li = e.target.closest("li[data-v]"); if (li) choose(li.dataset.v); };
    ul.onmousemove = (e) => { const li = e.target.closest("li[data-v]"); if (!li) return; const n = [...ul.children].indexOf(li); if (n !== at) { at = n; [...ul.children].forEach((x, k) => x.classList.toggle("on", k === at)); } };
    document.addEventListener("mousedown", outside, true); addEventListener("resize", close); document.addEventListener("scroll", onScroll, true);
    list(); input.focus({ preventScroll: true });
  }
  draw();
}
async function saveTaxSettings(body, msg) {
  state.meta.settings = await api("/api/settings", { method: "POST", body });
  if (msg) toast(msg);
  loadTax(taxYearShown); loadSetup();
}
async function loadTax(year) {
  let t;
  try { t = await api(`/api/tax${year ? `?year=${year}` : ""}`); } catch (e) { $("#taxKpis").innerHTML = `<div class="muted">${esc(e.message)}</div>`; return; }
  const r = t.residence;
  taxResOptions($("#taxRes"), t.residenceCode);
  $("#taxRes").onchange = () => saveTaxSettings({ tax_residence: $("#taxRes").value }, "Tax residence saved");
  ["#taxLines", "#taxExtra", "#taxForms", "#taxPlan", "#taxSources", "#taxIntro"].forEach((id) => { $(id).innerHTML = ""; });
  $("#taxReport").classList.toggle("hidden", !r);
  $("#taxSetup").classList.toggle("hidden", !r);
  if (!r) {
    $("#taxWhere").textContent = "";
    $("#taxIntro").innerHTML = t.residenceCode === "other" ? "Your country's rules aren't in the app: below is the plain arithmetic, first in, first out, in your base currency."
      : "Choose your tax residence to apply its rules: how sales are matched, rates, allowances, losses carried forward, funds' special rules and where each figure goes on the return.";
    return loadTaxPlain(t, year);
  }
  const cur = r.currency, res = r.result, c = r.residence;
  taxYearShown = r.year;
  $("#taxWhere").textContent = `${c.name}, ${r.label}`;
  $("#taxYear").innerHTML = r.years.map((y) => `<option value="${y}" ${y === r.year ? "selected" : ""}>${esc(c.year === "uk" ? `${y}/${String(y + 1).slice(2)}` : String(y))}</option>`).join("");
  $("#taxYear").onchange = () => loadTax($("#taxYear").value);
  picker($("#taxYear"), { placeholder: "Search years…", empty: "No tax year matches." });
  $("#taxCsv").href = `/api/tax.csv?year=${r.year}`;
  $("#taxReport").href = `/api/tax/report?year=${r.year}`;
  const net = r.sales.reduce((a, p) => a + p.gain, 0), gross = r.dividends.reduce((a, d) => a + d.gross, 0);
  const left = res.allowances.filter((x) => !/Box 3/.test(x.name)).map((x) => `${money(x.left, cur, 0)} of ${esc(x.name.toLowerCase())}`).join("; ");
  $("#taxKpis").innerHTML = [["Estimated tax", money(res.tax, cur, 0), r.end >= localDay(Date.now() / 1000) ? "so far this year" : ""],
    ["Net gains on sales", `<span class="${cls(net)}">${money(net, cur, 0)}</span>`, `${new Set(r.sales.map((p) => p.saleId)).size} sale(s)`],
    ["Dividends (gross)", money(gross, cur, 0), r.dividends.some((d) => d.estimated) ? "some withholding assumed" : ""],
    ["Allowance left", left ? left.split(";")[0] : "—", left.includes(";") ? left.split(";").slice(1).join(";") : ""]]
    .map(([l, v, s]) => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ""}</div>`).join("");
  $("#taxPlan").innerHTML = r.planning.length ? `<div class="tax-plan"><h4>Before the year ends</h4><ul class="signals">${r.planning.map((p) => `<li>${esc(p.text)}</li>`).join("")}</ul></div>` : "";
  const rate = (v) => (v === null || v === undefined ? "" : `${(v * 100).toFixed(v * 100 % 1 ? 2 : 0)}%`);
  $("#taxLines").innerHTML = `<h4>The calculation</h4><table><tr><th>Line</th><th class="num">Amount</th><th class="num">Rate</th><th class="num">Tax</th><th>Rule</th></tr>
    ${res.lines.map((x) => `<tr class="${x.kind === "info" ? "muted" : ""}"><td>${esc(x.label)}${x.form ? `<div class="muted sm">${esc(x.form)}</div>` : ""}</td><td class="num">${x.base === null ? "" : money(x.base, cur, 0)}</td>
      <td class="num">${rate(x.rate)}</td><td class="num">${x.kind === "info" ? '<span class="muted sm">shown only</span>' : x.tax === null ? "" : money(x.tax, cur, 0)}</td><td class="sm">${esc(x.rule)}</td></tr>`).join("")}
    <tr class="tax-total"><td>Estimated tax</td><td></td><td></td><td class="num">${money(res.tax, cur, 0)}</td><td></td></tr></table>`;
  table($("#taxSales"), [
    { k: "date", label: "Sold" }, { k: "ticker", label: "Ticker", fmt: symCell }, { k: "shares", label: "Shares", num: 1, fmt: (v) => num(v, v < 1 ? 4 : 2) },
    { k: "bought", label: "Bought", fmt: (v) => v ? esc(v) : `<span class="muted">pool</span>` },
    { k: "cost", label: `Cost (${esc(cur)})`, num: 1, fmt: (v) => money(v, cur, 0) }, { k: "proceeds", label: `Proceeds (${esc(cur)})`, num: 1, fmt: (v) => money(v, cur, 0) },
    { k: "gain", label: "Gain", num: 1, fmt: (v, p) => `<span class="${cls(v)}">${money(v, cur, 0)}</span>${p.exact && p.exactCost !== false ? "" : ' <span class="pill warn" title="A date\'s rate was missing: today\'s rate was used">approx.</span>'}` },
    { k: "rule", label: "Matched", fmt: (v) => `<span class="muted sm">${esc(v)}</span>` },
  ], r.sales, { stock: (p) => p.ticker, empty: `No sales in ${esc(r.label)}.` });
  $("#taxDivs").innerHTML = r.dividends.length ? `<h4>Dividends</h4><table><tr><th>Paid</th><th>Ticker</th><th>From</th><th class="num">Received</th><th class="num">Withheld abroad</th><th class="num">Gross</th></tr>
    ${r.dividends.map((d) => `<tr><td>${esc(d.date)}</td><td>${esc(d.ticker)}</td><td>${esc(d.country || "")}</td><td class="num">${money(d.net, cur, 2)}</td>
      <td class="num">${money(d.withheldEst, cur, 2)}${d.withheldKnown ? "" : ' <span class="pill warn" title="Not entered: the source country\'s usual treaty rate was assumed. Record the dividend with what your statement shows.">assumed</span>'}</td>
      <td class="num">${money(d.gross, cur, 2)}</td></tr>`).join("")}</table>` : "";
  const extra = [["vorabpauschale", "Vorabpauschale (deemed income of funds)"], ["deemedIncome", "Deemed income of non-reporting funds"], ["deemedDisposals", "Deemed disposals: 8 years after each purchase"], ["cryptoSales", "Crypto sales (global portfolio formula)"]];
  $("#taxExtra").innerHTML = extra.filter(([k]) => (res[k] || []).length).map(([k, title]) => {
    const rows = res[k], cols = Object.keys(rows[0]).filter((x) => !["kind", "year"].includes(x));
    return `<h4>${esc(title)}</h4><table><tr>${cols.map((x) => `<th>${esc(x)}</th>`).join("")}</tr>${rows.map((row) => `<tr>${cols.map((x) => `<td class="${typeof row[x] === "number" ? "num" : ""}">${typeof row[x] === "number" ? num(row[x], 2) : esc(String(row[x] ?? ""))}</td>`).join("")}</tr>`).join("")}</table>`;
  }).join("");
  $("#taxForms").innerHTML = res.forms.length ? `<h4>Where the figures go</h4><table><tr><th>Form</th><th>Box</th><th>What</th><th class="num">Amount</th></tr>
    ${res.forms.map((f) => `<tr><td>${esc(f.form)}</td><td>${esc(f.box)}</td><td>${esc(f.label)}${f.note ? `<div class="muted sm">${esc(f.note)}</div>` : ""}</td><td class="num">${f.amount === null ? "" : money(f.amount, cur, 2)}</td></tr>`).join("")}</table>` : "";
  // The country's questions, saved as you change them
  const saved = (state.meta.settings.tax_options || {})[c.code] || {};
  $("#taxOpts").innerHTML = c.options.map((o) => {
    const v = saved[o.key] ?? o.default;
    if (o.type === "bool") return `<label class="ord-opt"><span class="switch"><input type="checkbox" data-topt="${esc(o.key)}" role="switch" ${v ? "checked" : ""}><span></span></span><span>${esc(o.label)}</span></label>`;
    if (o.type === "select") return `<label>${esc(o.label)}<select data-topt="${esc(o.key)}">${o.choices.map(([k, l]) => `<option value="${esc(String(k))}" ${String(k) === String(v) ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></label>`;
    return `<label>${esc(o.label)}<input type="number" step="any" data-topt="${esc(o.key)}" value="${esc(String(v))}" ${o.min !== undefined ? `min="${o.min}"` : ""} ${o.max !== undefined ? `max="${o.max}"` : ""}></label>`;
  }).join("") || '<span class="muted sm">No questions for this country.</span>';
  $$("[data-topt]").forEach((el) => el.onchange = () => {
    const o = c.options.find((x) => x.key === el.dataset.topt);
    const val = o.type === "bool" ? el.checked : o.type === "number" ? Number(el.value) : (typeof o.default === "number" ? Number(el.value) : el.value);
    const all = { ...(state.meta.settings.tax_options || {}) };
    all[c.code] = { ...(all[c.code] || {}), [o.key]: val };
    saveTaxSettings({ tax_options: all }, "Saved").catch((e) => toast(e.message));
  });
  $("#taxFunds").innerHTML = r.funds.length ? `<table><tr><th>Fund</th><th>Kind</th><th>Domicile</th><th></th></tr>${r.funds.map((f) => `<tr><td>${symCell(f.ticker, f)}</td>
    <td><select data-fkind="${esc(f.ticker)}">${Object.entries(TAX_KIND).map(([k, l]) => `<option value="${k}" ${k === f.kind ? "selected" : ""}>${l}</option>`).join("")}</select></td>
    <td><select data-fdom="${esc(f.ticker)}">${Object.entries(TAX_DOM).map(([k, l]) => `<option value="${k}" ${k === f.domicile ? "selected" : ""}>${l}</option>`).join("")}</select></td>
    <td class="muted sm">${f.assumed ? "guessed from its name and listing: check the factsheet" : "as you set it"}</td></tr>`).join("")}</table>` : "";
  $$("[data-fkind], [data-fdom]").forEach((el) => el.onchange = () => {
    const tk = el.dataset.fkind || el.dataset.fdom, all = { ...(state.meta.settings.fund_tax || {}) };
    all[tk] = { kind: $(`[data-fkind="${tk}"]`).value, domicile: $(`[data-fdom="${tk}"]`).value };
    saveTaxSettings({ fund_tax: all }, `${tk} saved`).catch((e) => toast(e.message));
  });
  const methods = [...new Set(Object.values(c.methods))].map((m) => r.methodNames[m]).join("; ");
  $("#taxNotes").innerHTML = [`Sales matched by: ${methods}. Amounts in ${cur}, each at its own date's rate.`,
    ...res.deadlines.map((d) => `Deadline: ${d}`), ...res.notes,
    ...(r.leftOut.length ? [`Left out: ${r.leftOut.join(", ")}, for want of an exchange rate to ${cur}.`] : []),
    ...(r.approximate.length ? [`Approximate for ${r.approximate.join(", ")}: a date's rate was missing, so today's was used.`] : []),
    ...res.unsure.map((u) => `Not settled by the sources: ${u}`), ...r.caveats].map((x) => `<li>${esc(x)}</li>`).join("");
  $("#taxSources").innerHTML = `Rules checked ${esc(r.verified)} from: ${c.sources.map((u) => `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(new URL(u).hostname.replace(/^www\./, ""))}</a>`).join(", ")}.`;
}
function loadTaxPlain(t, year) {
  const b = t.base, years = t.years.length ? t.years : [t.year];
  $("#taxYear").innerHTML = years.map((y) => `<option ${y === t.year ? "selected" : ""}>${esc(y)}</option>`).join("");
  $("#taxYear").onchange = () => loadTax($("#taxYear").value);
  picker($("#taxYear"), { placeholder: "Search years…", empty: "No tax year matches." });
  $("#taxCsv").href = `/api/tax.csv?year=${encodeURIComponent(t.year)}`;
  if (!t.sales.length && !t.dividends.length) {
    $("#taxKpis").innerHTML = `<div class="muted">No sales or dividends in ${esc(t.year)}.</div>`;
    ["#taxSales", "#taxDivs", "#taxNotes"].forEach((id) => { $(id).innerHTML = ""; });
    return;
  }
  $("#taxKpis").innerHTML = [["Gains", money(t.gains, b, 0)], ["Losses", money(t.losses, b, 0)], ["Net realised", `<span class="${cls(t.net)}">${money(t.net, b, 0)}</span>`,
    t.sales.some((r) => r.long) ? `${money(t.longNet, b, 0)} on holdings over a year` : ""], ["Dividends received", money(t.dividendTotal, b, 0)]]
    .map(([l, v, s]) => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ""}</div>`).join("");
  table($("#taxSales"), [
    { k: "date", label: "Sold" }, { k: "ticker", label: "Ticker", fmt: symCell }, { k: "shares", label: "Shares", num: 1, fmt: (v) => num(v, v < 1 ? 4 : 2) },
    { k: "bought", label: "Bought", fmt: (v) => v ? esc(v) : `<span class="muted">unknown</span>` },
    { k: "costBase", label: `Cost (${esc(b)})`, num: 1, fmt: (v) => money(v, b, 0) }, { k: "proceeds", label: `Proceeds (${esc(b)})`, num: 1, fmt: (v) => money(v, b, 0) },
    { k: "gain", label: "Gain", num: 1, fmt: (v, r) => `<span class="${cls(v)}">${money(v, b, 0)}</span>${r.exact ? "" : ' <span class="pill warn" title="A date\'s rate was missing: today\'s rate was used">approx.</span>'}` },
  ], t.sales, { stock: (r) => r.ticker, empty: `No sales in ${esc(t.year)}.` });
  $("#taxDivs").innerHTML = t.dividendsByCountry.length ? `<table><tr><th>Dividends from</th><th>Holdings</th><th class="num">Received (${esc(b)})</th><th>Usually withheld at source</th></tr>
    ${t.dividendsByCountry.map((c) => `<tr><td>${esc(c.country)}</td><td>${esc(c.tickers.join(", "))}</td><td class="num">${money(c.amount, b, 0)}</td>
      <td class="muted sm">${esc(c.withholding || "Check with your broker what was withheld")}</td></tr>`).join("")}</table>` : "";
  $("#taxNotes").innerHTML = [...((t.leftOut || []).length ? [`Left out: ${t.leftOut.join(", ")}, because no exchange rate to ${t.base} is available right now. Their sales and dividends aren't in these totals; try again later.`] : []),
    ...(t.approximate.length ? [`Approximate for ${t.approximate.join(", ")}: a date's exchange rate was missing, so today's was used.`] : []), ...t.caveats]
    .map((c) => `<li>${esc(c)}</li>`).join("");
}

/* ---------------------------------------------------------------- orders */
// Prepared from your targets (orders.py), approved by you, placed by you at your broker, then marked done with the
// price you got, which records it in the ledger. Nothing here trades.
const ORDER_RULES = "How orders are prepared: new money goes to the asset classes below target, each in proportion to how far below it is (none to a class at or over target). Rebalancing by selling, only if you tick it, brings every class to its target once one has drifted over 2 points (inside that, nothing is sold). Buys never spend more than the new money plus what the sales bring in. Within a class, money goes to what you already hold there, in proportion to its value; a class with nothing held gets an order only once you enter what to buy there (it must be of that class; the app never picks one for you). Shares round down to whole ones unless you allow fractions (crypto is always fractional), and orders under 1 of your currency are dropped. Orders you approved and haven't marked done count as if filled, so preparing again doesn't repeat them. The limit price is the latest close: change it to what you want to pay.";
// Quantities in full (crypto to 6 or more places), never rounded up past what was planned or held
const sharesFmt = (v) => (isNum(v) ? Number(v).toLocaleString(undefined, { maximumFractionDigits: 8 }) : "—");
const localDay = (ts) => new Date(ts * 1000).toLocaleDateString("en-CA");
let ordDraft = null, ordPicks = {};  // ordPicks: {asset class: ticker} for classes you hold nothing in
async function prepareOrders() {
  const el = $("#ordPlan");
  if (!(Number($("#ordMoney").value) > 0) && !$("#ordSell").checked) { ordDraft = null; el.innerHTML = `<div class="muted">Enter the amount to invest.</div>`; $("#ordMoney").focus(); return; }
  loading(el, "Working out orders…");
  try {
    ordDraft = await api("/api/orders/plan", { method: "POST", body: { new_money: Number($("#ordMoney").value || 0), sell: $("#ordSell").checked, fractional: $("#ordFrac").checked, picks: ordPicks } });
  } catch (e) { el.innerHTML = `<div class="muted">${esc(e.message)}</div>`; return; }
  renderDraft();
}
function renderDraft() {
  const d = ordDraft, el = $("#ordPlan"), b = d.base;
  const clash = targetClash(state.meta?.settings?.targets, state.meta?.settings?.core_target);
  const clashHtml = clash ? `<div class="tgt-clash ord-clash">${esc(clash.text)} ${clashButtons(clash)}</div>` : "";
  const bindClash = () => bindClashButtons(el, clash);
  const notes = d.notes.map((n) => `<li>${esc(n)}</li>`).join("");
  // A class under target with nothing held: you name what to buy there, then the draft is worked out again
  const picks = (d.empty || []).length ? `<div class="ord-picks">${d.empty.map((e) => `<div class="form-row inline">
      <label>${esc(e.assetClass)}: about ${money(e.amount, b, 0)}, and you hold nothing there. Buy
        <input class="ord-pick" name="pick-${esc(e.assetClass)}" data-class="${esc(e.assetClass)}" value="${esc(e.pick || "")}" placeholder="${e.assetClass === "Crypto" ? "e.g. BTC-USD" : e.assetClass === "ETFs" ? "e.g. VWCE.DE" : "ticker"}" aria-label="Ticker to buy for ${esc(e.assetClass)}" autocomplete="off" spellcheck="false"></label>
      <button type="button" class="btn ghost sm ord-pick-go">${e.pick ? "Change" : "Use it"}</button></div>`).join("")}
    <div class="muted sm">Your choice: the app doesn't pick one for you. Look one up with the search box, Opportunities or the Screener.</div></div>` : "";
  const bindPicks = () => {
    const go = () => {
      ordPicks = Object.fromEntries($$(".ord-pick", el).map((i) => [i.dataset.class, i.value.trim().toUpperCase()]).filter(([, t]) => t));
      prepareOrders();
    };
    $$(".ord-pick-go", el).forEach((btn) => { btn.onclick = go; });
    $$(".ord-pick", el).forEach((i) => { i.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); go(); } }; });
  };
  if (!d.orders.length) {
    el.innerHTML = `${clashHtml}${picks}<ul class="signals">${notes || "<li>Nothing to do.</li>"}</ul><div class="ord-actions"><button type="button" class="btn ghost ord-discard">Discard</button></div>`;
    bindPicks(); bindClash(); $(".ord-discard", el).onclick = discardDraft; return;
  }
  const gain = (o) => !o.gain ? "" : `<div class="ord-gain">gain about <span class="${cls(o.gain.amount)}">${priceOf(o.gain.amount, o)}</span>${o.gain.heldOverYear ? ", held over a year" : o.gain.heldOverYear === false ? ", held under a year" : ""}</div>`;
  el.innerHTML = `${clashHtml}<p class="muted sm">${esc(d.rule)} ${infoIcon(ORDER_RULES)}</p>
    <div class="tablewrap"><table class="ord-table"><thead><tr><th></th><th>Order</th><th>Ticker</th><th class="num">Shares</th><th class="num">Limit price</th><th class="num">About (${esc(b)})</th><th class="num">Fee</th><th>Why</th></tr></thead><tbody>
    ${d.orders.map((o, i) => `<tr data-i="${i}"><td><input type="checkbox" class="ord-on" name="include-${i}" checked aria-label="Include this order"></td>
      <td><b class="${o.side === "buy" ? "up" : "down"}">${o.side === "buy" ? "Buy" : "Sell"}</b></td>
      <td data-stock="${esc(o.ticker)}"><span class="symwrap">${logoOf(o.ticker, o.name)}<span><span class="sym">${esc(o.ticker)}</span>${o.stale ? ' <span class="pill warn">old price</span>' : ""}<span class="sub">${esc(o.name || "")}</span></span></span></td>
      <td class="num"><input type="number" class="ord-shares" name="shares-${i}" min="0" step="any" value="${o.shares}" aria-label="Shares"></td>
      <td class="num"><input type="number" class="ord-limit" name="limit-${i}" min="0" step="any" value="${+o.limitPrice.toFixed(4)}" aria-label="Limit price"> <span class="muted sm">${esc(o.currency)}</span></td>
      <td class="num"><span class="ord-value">${money(o.value, b, 0)}</span>${gain(o)}</td><td class="num ord-fee">${o.fee ? money(o.fee, b, 2) : "—"}</td><td class="sm">${esc(o.reason)}</td></tr>`).join("")}
    </tbody></table></div>
    <div class="ord-after muted sm">After these: ${d.classes.filter((c) => c.target > 0 || c.now > 0 || c.after > 0).map((c) => `${esc(c.assetClass)} ${pct(c.now, 0, false)} → ${pct(c.after, 0, false)} (target ${pct(c.target, 0, false)})`).join(" · ")}.
      ${d.left >= 0.5 ? `About ${money(d.left, b, 0)} of ${d.orders.some((o) => o.side === "sell") ? "the new money and the sales" : "the new money"} is left unspent.` : ""}
      ${d.orders.some((o) => o.side === "sell") && d.orders.some((o) => o.side === "buy") ? "Place the sales first if the buys need their cash." : ""}</div>
    ${notes ? `<ul class="signals">${notes}</ul>` : ""}${picks}
    <div class="ord-actions"><span class="muted sm">Approving saves them here to place at your broker. ${d.fees ? `Fees about ${money(d.fees, b, 2)}, from your costs in Settings.` : "Set your broker's fees in Settings to see what each order costs."} Sales may be taxed.</span>
      <button type="button" class="btn ghost ord-discard">Discard</button><button class="btn" id="ordApprove">Approve ticked orders</button></div>`;
  // The amounts follow what you type; the reasons and the classes below are for the draft as prepared
  $$("tbody tr", el).forEach((tr) => {
    const o = d.orders[+tr.dataset.i], per = o.value / (o.shares * o.limitPrice), c = d.costs || {}, fx = o.fee > (c.fixed || 0) + (c.pct || 0) * o.value + 0.005 ? c.fx_pct || 0 : 0;
    const redo = () => {
      const v = Number($(".ord-shares", tr).value) * Number($(".ord-limit", tr).value) * per, fee = (c.fixed || 0) + ((c.pct || 0) + fx) * v;
      $(".ord-value", tr).textContent = money(v, b, 0); $(".ord-fee", tr).textContent = fee ? money(fee, b, 2) : "—";
      tr.classList.toggle("ord-edited", Math.abs(v - o.value) > 0.5);
      $(".ord-after", el).classList.toggle("muted-more", $$(".ord-edited, .ord-off", el).length > 0);
    };
    $(".ord-shares", tr).oninput = $(".ord-limit", tr).oninput = redo;
  });
  $("#ordApprove").onclick = approveOrders;
  $(".ord-discard", el).onclick = discardDraft;
  bindPicks(); bindClash();
}
// Both kinds of target made to agree, saved, and whatever is on show worked out again with them
const clashButtons = (c) => `<button type="button" class="btn ghost sm" data-match="core">Keep my class targets: core ${c.coreTo}%</button>
  <button type="button" class="btn ghost sm" data-match="classes">Keep my core target: ${esc(Object.entries(c.match).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}%`).join(", "))}</button>`;
function bindClashButtons(el, c, then) {
  $$("[data-match]", el).forEach((b) => { b.onclick = async () => { await matchTargets(b.dataset.match === "core" ? { core_target: c.coreTo } : { targets: c.match }); if (then) then(); }; });
}
async function matchTargets(body) {
  try { state.meta.settings = await api("/api/settings", { method: "POST", body }); } catch (e) { toast(e.message); return; }
  const again = !!ordDraft;
  toast("Targets matched"); await loadPortfolio();
  if (again) prepareOrders();
}
// Back to where you started: the suggestion is dropped (nothing was saved), the amount and switches stay
function discardDraft() { ordDraft = null; ordPicks = {}; $("#ordPlan").innerHTML = ""; }
async function approveOrders() {
  const picked = $$("#ordPlan tbody tr").filter((tr) => $(".ord-on", tr).checked).map((tr) => {
    const o = ordDraft.orders[+tr.dataset.i];
    return { ticker: o.ticker, side: o.side, shares: Number($(".ord-shares", tr).value), limitPrice: Number($(".ord-limit", tr).value), reason: o.reason };
  });
  if (!picked.length) { toast("Tick at least one order to approve."); return; }
  if (!confirm(`Approve ${picked.length} order${picked.length > 1 ? "s" : ""}? Nothing is traded: you place ${picked.length > 1 ? "them" : "it"} at your broker.`)) return;
  const btn = $("#ordApprove"); btn.disabled = true;  // a second click can't approve them twice
  try {
    const r = await api("/api/orders", { method: "POST", body: { orders: picked, check: true } });
    if (r.ask) {
      if (!confirm(`${r.ask.join("\n\n")}\n\nApprove anyway?`)) { btn.disabled = false; return; }
      await api("/api/orders", { method: "POST", body: { orders: picked } });
    }
  } catch (e) { btn.disabled = false; toast(e.message); return; }
  ordDraft = null; $("#ordPlan").innerHTML = ""; $("#ordMoney").value = ""; toast("Orders approved"); loadOrders(); refreshInvest();
}
async function loadOrders() {
  const el = $("#ordOpen");
  let d;
  try { d = await api("/api/orders"); } catch (e) { el.innerHTML = `<div class="muted">${esc(e.message)}</div>`; return; }
  const open = d.open.length ? `<h4>Approved, to place at your broker <a class="btn ghost sm" href="/api/orders.csv" download>Download CSV</a></h4>
    <div class="tablewrap"><table class="ord-table"><thead><tr><th>Approved</th><th>Order</th><th>Ticker</th><th class="num">Shares</th><th class="num">Limit</th><th class="num">Now</th><th></th></tr></thead><tbody>
    ${d.open.map((o) => `<tr><td>${esc(o.approvedOn)}</td><td><b class="${o.side === "buy" ? "up" : "down"}">${o.side === "buy" ? "Buy" : "Sell"}</b></td>
      <td data-stock="${esc(o.ticker)}">${symLogo(o.ticker)}</td><td class="num">${sharesFmt(o.fillShares)}${o.split !== 1 ? ` <span class="pill warn" title="Split since you approved: ${sharesFmt(o.shares)} then">split</span>` : ""}</td><td class="num">${priceOf(o.fillPrice, o)}</td>
      <td class="num">${o.price != null ? priceOf(o.price, o) : "—"}${o.moved ? ` <span class="pill warn" title="The price has moved more than ${pct(d.movedAt, 0, false)} since you approved: check the limit">${pct(o.move)}</span>` : ""}</td>
      <td class="row-actions"><button class="btn sm ord-done" data-id="${o.id}">Done</button> <button class="btn ghost sm ord-cancel" data-id="${o.id}">Cancel</button></td></tr>`).join("")}
    </tbody></table></div>` : "";
  const closed = d.closed.length ? `<details class="ord-closed"><summary class="muted sm">Recent done and cancelled (${d.closed.length})</summary><table><tbody>
    ${d.closed.map((o) => `<tr><td>${esc(o.status === "done" ? o.fill_date : localDay(o.closed))}</td><td>${o.side === "buy" ? "Buy" : "Sell"} ${esc(o.ticker)}</td>
      <td class="num">${o.status === "done" ? `${sharesFmt(o.fill_shares)} at ${priceOf(o.fill_price, o)}` : `${sharesFmt(o.shares)}`}</td><td class="muted sm">${o.status === "done" ? "done, in the ledger" : "cancelled"}</td></tr>`).join("")}
    </tbody></table></details>` : "";
  el.innerHTML = open + closed;
  $$(".ord-done", el).forEach((btn) => { btn.onclick = () => markOrderDone(d.open.find((o) => o.id === +btn.dataset.id)); });
  $$(".ord-cancel", el).forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm("Cancel this order? Do it at your broker too if you placed it.")) return;
      try { await api(`/api/orders/${btn.dataset.id}/cancel`, { method: "POST" }); } catch (e) { toast(e.message); return; }
      discardDraft(); loadOrders(); refreshInvest();
    };
  });
}
function markOrderDone(o) {
  const today = new Date().toLocaleDateString("en-CA");
  modal(`<h3>${o.side === "buy" ? "Bought" : "Sold"} ${esc(o.ticker)}</h3><p class="muted sm">What your broker filled. It goes into your transactions; a fee is added to a purchase's cost or taken from a sale's proceeds.</p>
    <form><div class="form-row"><label>Shares <input type="number" name="shares" min="0" step="any" value="${o.fillShares}" required></label>
      <label>Price (${esc(o.currency)}) <input type="number" name="price" min="0" step="any" value="${+o.fillPrice.toFixed(6)}" required></label></div>
    <div class="form-row"><label>Date <input type="date" name="date" value="${today}" min="${esc(o.approvedOn)}" max="${today}" required></label>
      <label>Fee (${esc(o.currency ? (MAIN_UNIT[o.currency] || o.currency) : "")}) <input type="number" name="fee" min="0" step="any" placeholder="0"></label></div>
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn">Record</button></div></form>`,
  async (f) => {
    const path = `/api/orders/${o.id}/done`, body = { shares: f.get("shares"), price: f.get("price"), date: f.get("date"), fee: f.get("fee") };
    const rest = o.fillShares - Number(body.shares);
    if (rest > 1e-6 && confirm(`Only ${sharesFmt(Number(body.shares))} of ${sharesFmt(o.fillShares)} shares filled. Keep the other ${sharesFmt(+rest.toFixed(6))} as an open order?`)) body.keep_rest = true;
    const r = await api(path, { method: "POST", body: { ...body, check: true } });
    if (r.same) {
      const t = r.same, seen = `You already recorded ${o.side === "buy" ? "buying" : "selling"} ${sharesFmt(t.shares)} ${o.ticker} on ${t.date}.`;
      if (confirm(`${seen}\n\nOK: it's the same one. Close this order and record nothing more.\nCancel: it's another one.`)) await api(path, { method: "POST", body: { recorded: t.id } });
      else if (confirm("Record it as a second trade?")) await api(path, { method: "POST", body });
      else throw new Error("Nothing changed");
    }
    toast("Recorded in your transactions"); discardDraft(); loadPortfolio();
  });
}

$("#ordForm").onsubmit = (e) => { e.preventDefault(); prepareOrders(); };
// The transaction form sits beside the list of transactions; this takes you there from Positions
$("#pfToRecord").onclick = (e) => { e.preventDefault(); setPfTab("records", true); $("#recordCard").scrollIntoView({ behavior: "smooth", block: "start" }); $("#hTicker").focus({ preventScroll: true }); };

// ---- Cash at your broker (cash.py): deposits and withdrawals, and what they leave to invest
async function loadCash() {
  let d;
  try { d = await api("/api/cash"); } catch (e) { $("#cashSum").innerHTML = `<p class="muted sm">${esc(e.message)}</p>`; return; }
  state.cash = d;
  const b = d.base, c = d.balance;
  if (!$("#cashCur").options.length || $("#cashCur").dataset.base !== b) {
    const curs = [...new Set([b, "EUR", "USD", "GBP", "QAR", "CHF", ...Object.keys(state.meta?.currencies || {})])].filter((x) => /^[A-Z]{3}$/.test(x));
    $("#cashCur").innerHTML = curs.map((x) => `<option${x === b ? " selected" : ""}>${esc(x)}</option>`).join(""); $("#cashCur").dataset.base = b;
  }
  if (!$("#cashDate").value) $("#cashDate").value = new Date().toLocaleDateString("en-CA");
  $("#cashSum").innerHTML = !c ? `<p class="muted sm">Record the money you pay into your broker account, and the app keeps the cash left to invest: deposits, less what you buy, plus what you sell and the dividends paid. Optional.</p>`
    : `<div class="plan-big ${c.balance < -0.5 ? "down" : ""}">${money(c.balance - (c.reserved || 0), b, 0)}<small>free to invest, since ${esc(c.since)}${c.approximate ? " (approximate)" : ""}${c.reserved >= 0.5 ? `; ${money(c.reserved, b, 0)} more is in approved orders` : ""}</small></div>
       <p class="sm muted">Paid in ${money(c.moves.deposits, b, 0)}${c.moves.withdrawals ? ` · taken out ${money(c.moves.withdrawals, b, 0)}` : ""} · bought ${money(c.moves.bought, b, 0)} · sold ${money(c.moves.sold, b, 0)} · dividends ${money(c.moves.dividends, b, 0)}${c.undated.length ? ` · left out, no date: ${esc(c.undated.join(", "))}` : ""}</p>`;
  $("#cashListBox").classList.toggle("hidden", !d.entries.length);
  $("#cashCount").textContent = d.entries.length ? `(${d.entries.length})` : "";
  table($("#cashList"), [
    { k: "date", label: "Date" }, { k: "kind", label: "Type", fmt: (v) => (v === "deposit" ? "Deposit" : "Withdrawal") },
    { k: "amount", label: "Amount", num: 1, fmt: (v, r) => money(v, r.currency) }, { k: "note", label: "Note", fmt: (v) => esc(v || "") },
    { k: "id", label: "", fmt: (v) => `<button class="btn danger sm" data-cdel="${v}">Delete</button>` },
  ], d.entries, { empty: "None recorded." }).afterDraw(() => $$("[data-cdel]", $("#cashList")).forEach((btn) => btn.onclick = async () => {
    if (!confirm("Delete this cash entry?")) return;
    try { await api(`/api/cash/${btn.dataset.cdel}`, { method: "DELETE" }); refreshInvest(); } catch (e) { toast(e.message); }
  }));
}
// Cash changed: the cash card, then the plan's figures and the headline (they show the cash too)
async function refreshInvest() { await loadCash(); loadPlan(); }
$("#cashForm").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("/api/cash", { method: "POST", body: { kind: $("#cashKind").value, amount: Number($("#cashAmount").value), currency: $("#cashCur").value, date: $("#cashDate").value } });
    $("#cashAmount").value = ""; toast("Recorded"); refreshInvest();
  } catch (err) { toast(err.message); }
};

// ---- Your plan: this month's money and the goal (plan.py)
async function loadPlan() {
  const el = $("#planOut");
  let p;
  try { p = await api("/api/plan"); } catch (e) { el.innerHTML = `<div class="muted">${esc(e.message)}</div>`; return; }
  const b = p.base, m = p.thisMonth, g = p.goalCheck;
  $$(".planBase").forEach((s) => s.textContent = `(${b})`);
  const fill = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  fill("#planMonthly", p.monthly || ""); fill("#planGoal", p.goal || ""); fill("#planBy", p.by || "");
  fill("#planExp", +(p.expected * 100).toFixed(2)); fill("#planInfl", +(p.inflation * 100).toFixed(2));
  let goal;
  if (!p.goal || !p.by) goal = `<p class="muted sm">Set a goal and its date, and this shows the chance of reaching it with what you hold and invest each month.</p>`;
  else if (g.error) goal = `<p class="muted sm">${esc(g.error)}</p>`;
  else {
    goal = `${isNum(g.chance) ? `<div class="plan-big ${g.chance >= 0.75 ? "up" : g.chance >= 0.5 ? "" : "down"}">${pct(g.chance, 0, false)}<small>chance of ${money(p.goal, b, 0)} by ${esc(p.by)}${infoIcon(`${g.caveat} ${g.mix ? `The mix: ${g.mix.map((x) => `${x.ticker} ${x.weight}%`).join(", ")}, rebalanced yearly, history from ${g.historyFrom}${g.standIns.length ? ` (${g.standIns.map((u) => `${u.standIn} before ${u.ticker}`).join(", ")})` : ""}.` : ""}`)}</small></div>
      <p class="sm">Typical outcome ${money(g.median, b, 0)} in today's money; 1 future in 10 ends under ${money(g.p10, b, 0)}, 1 in 10 over ${money(g.p90, b, 0)}.</p>` : ""}
      ${g.monthlyFor ? `<p class="sm">To reach it: <b>${money(g.monthlyFor["50"], b, 0)}</b> a month gives an even chance, <b>${money(g.monthlyFor["75"], b, 0)}</b> a 75% chance${p.monthly ? ` (you plan ${money(p.monthly, b, 0)})` : ""}.${g.cashCounted >= 1 ? ` Counts your ${money(g.cashCounted, b, 0)} of cash.` : ""}</p>` : ""}
      <p class="muted sm">If markets grew by exactly ${pct(g.realYearly, 1, false)} a year after inflation, which they never do, and you paid the same amount every month, ${g.needed > 0 ? `${money(g.needed, b, 0)} a month would be enough.` : "what you hold would be enough."}</p>
      ${g.note ? `<p class="muted sm">${esc(g.note)}</p>` : ""}`;
  }
  el.innerHTML = `<h4>On track?</h4>${goal}`;
  renderInvestSum(p);
}
// The top of Invest this month: what there is to invest (this month's plan, and the cash at your broker when you
// record it), and one click to draft the orders for it
function renderInvestSum(p) {
  const b = p.base, m = p.thisMonth, c = p.cash;
  const suggest = p.suggest || 0;  // the dashboard's amount too; approved orders waiting are already taken off
  const waiting = m.reserved >= 0.5 ? ` · ${money(m.reserved, b, 0)} in approved orders` : "";
  const parts = [];
  if (p.monthly) parts.push(`<div class="inv-fig"><span class="l">This month's plan</span><span class="v">${money(m.left, b, 0)}</span><span class="s">still to go in of ${money(p.monthly, b, 0)}${m.trades ? ` · ${money(m.invested, b, 0)} in so far` : ""}${waiting}</span></div>`);
  if (c) parts.push(`<div class="inv-fig"><span class="l">Cash at your broker ${infoIcon("Your recorded deposits less withdrawals, less what you bought, plus sales and dividends, since the first deposit" + (c.approximate ? "; some at today's exchange rate" : "") + ".")}</span><span class="v ${c.balance < 0 ? "down" : ""}">${money(c.balance, b, 0)}</span><span class="s">${c.balance < -0.5 ? "more bought than recorded: add a deposit" : m.reserved >= 0.5 ? `${money(c.free, b, 0)} free after approved orders` : "to invest"}</span></div>`);
  if (!parts.length) parts.push(`<p class="muted sm">Set what you invest each month in Your plan, or record a deposit under Cash at your broker: the amount to invest then fills in here.</p>`);
  $("#investSum").innerHTML = `<div class="inv-figs">${parts.join("")}</div>`;
  // The amount to invest starts as what there is: the cash at your broker, or what's left of this month's plan
  // and follows it, unless you've typed an amount of your own
  const box = $("#ordMoney");
  if (document.activeElement !== box && (!box.value || box.value === box.dataset.auto)) { box.value = suggest >= 1 ? +suggest.toFixed(2) : ""; box.dataset.auto = box.value; }
  $("#ordForm button").disabled = false;
}
$("#planForm").onsubmit = async (e) => {
  e.preventDefault();
  const n = (id) => Number($(id).value || 0);
  try {
    await api("/api/settings", { method: "POST", body: { plan: { monthly: n("#planMonthly"), goal: n("#planGoal"), by: $("#planBy").value, expected: n("#planExp") / 100, inflation: n("#planInfl") / 100 } } });
    document.activeElement?.blur?.(); toast("Plan saved"); loadPlan();
  } catch (err) { toast(err.message); }
};

// ---- Dividends Yahoo lists while you held the shares, with none recorded near them
// The stress test (stress.py): today's mix bought before each past fall and held, in the base currency
const yearsOr = (m) => (m == null ? null : m < 18 ? `${Math.round(m)} month${Math.round(m) === 1 ? "" : "s"}` : `${(m / 12).toFixed(1)} years`);
async function loadStress() {
  const el = $("#stressTable"); loading(el);
  let d;
  try { d = await api("/api/stress"); } catch (e) { el.innerHTML = `<div class="muted">${esc(e.message)}</div>`; $("#stressSum").innerHTML = ""; return; }
  $("#stressCard").classList.toggle("hidden", !!d.empty);
  if (d.empty) return;
  const b = d.base, rows = d.scenarios, plan = d.monthly > 0;
  const done = rows.filter((r) => r.enough), worst = rows.find((r) => r.key === d.worst);
  const deepest = Math.min(...done.map((r) => r.fall), ...done.map((r) => r.world ?? 0), -0.01);
  const bar = (v, cls = "") => `<span class="stress-bar ${cls}"><i style="width:${Math.min(100, (v / deepest) * 100).toFixed(1)}%"></i></span>`;
  // A holding with no prices then, named under the fall it's left out of
  const left = (r) => r.missing.length ? `<br><span class="muted sm stress-left">Left out: ${r.missing.map((m) => `${esc(m.ticker)} ${pct(m.weight, 0, false)}${m.from ? `, prices from ${esc(m.from.slice(0, 4))}` : ""}`).join("; ")}</span>` : "";
  const when = (r) => `<span class="muted sm">${esc(r.peak.slice(0, 7))} → ${esc(r.low.slice(0, 7))}${r.fallMonths >= 1 ? `, ${yearsOr(r.fallMonths)} down` : ""}</span>`;
  $("#stressSum").innerHTML = worst ? `<div class="stress-head"><div class="stress-big down">${pct(worst.fall, 0)}</div><div>
      <b>Worst of these: ${esc(worst.name)}.</b> Held through it, today's holdings would have fallen ${pct(-worst.fall, 0, false)} from peak to low:
      about <b>${money(-worst.loss, b, 0)}</b> of today's ${money(d.value, b, 0)}${plan ? `, or ${Math.round(-worst.loss / d.monthly)} months of your ${money(d.monthly, b, 0)} plan` : ""}.
      ${worst.recoverMonths != null ? `Back to the peak after ${yearsOr(worst.recoverMonths)}` : "Not yet back to the peak"}${plan && worst.planBackMonths != null ? `; with your monthly amount still going in, back above everything put in after ${yearsOr(worst.planBackMonths)}` : ""}.</div></div>` : `<div class="muted">Not enough history for any of these falls.</div>`;
  table(el, [
    { k: "name", label: "Fall", fmt: (v, r) => `<b>${esc(v)}</b>${infoIcon(r.what)}<br>${r.enough ? when(r) : `<span class="muted sm">${esc(r.from.slice(0, 7))} → ${esc(r.to.slice(0, 7))}</span>`}${left(r)}` },
    { k: "fall", label: `Your holdings${infoIcon("Today's mix bought at the start of the window and held: its own worst fall inside it, peak to low, in " + b + " at each day's rate.")}`, num: true,
      fmt: (v, r) => r.enough ? `<span class="down">${pct(v)}</span>${bar(v)}` : `<span class="muted sm">${pct(r.coverage, 0, false)} has prices then</span>` },
    { k: "world", label: `World${infoIcon("An all-world index fund (VT, before 2008 Vanguard's US and international index funds) over the same window, in " + b + ".")}`, num: true,
      fmt: (v) => isNum(v) ? `<span class="muted">${pct(v)}</span>${bar(v, "world")}` : "—" },
    { k: "loss", label: "Loss today", num: true, fmt: (v, r) => r.enough ? money(v, b, 0) : "—" },
    ...(plan ? [{ k: "months", label: `Months of plan${infoIcon(`The loss as months of your ${money(d.monthly, b, 0)} monthly amount.`)}`, num: true, fmt: (_, r) => r.enough ? String(Math.round(-r.loss / d.monthly)) : "—" }] : []),
    { k: "recoverMonths", label: `Back to peak${infoIcon("From the peak until the holdings were worth as much again, adding nothing.")}`, num: true,
      fmt: (v, r) => !r.enough ? "—" : v != null ? yearsOr(v) : "not yet" },
    ...(plan ? [{ k: "planBackMonths", label: `With your plan${infoIcon(`With ${money(d.monthly, b, 0)} still going in each month at the same weights: from the peak until the value was back above everything put in. Buying while prices are low is why this is often sooner.`)}`, num: true,
      fmt: (v, r) => !r.enough ? "—" : v != null ? yearsOr(v) : "not yet" }] : []),
  ], rows);
  const stand = [...new Map(d.standIns.map((s) => [s.ticker + s.standIn, s])).values()];
  $("#stressNote").innerHTML = [
    stand.length ? `Before their own prices begin: ${stand.map((s) => `${esc(s.ticker)} uses ${esc(s.standIn)} until ${esc(s.until.slice(0, 7))}`).join("; ")} (checked against the funds' own falls).` : "",
    rows.some((r) => r.missing.length) ? `A holding with no prices that far back is left out and the rest scaled up to 100%; under ${pct(d.minCover, 0, false)} covered, the fall isn't worked out.` : "",
    "Past falls aren't a forecast: the next one will differ in size, length and what falls most. Each window runs from 45 days before the world market's peak to 45 days after its low.",
  ].filter(Boolean).join(" ");
}
// Every listed dividend at once: untick any, say what tax was kept, and all are saved or none
function recordAllDividends(rows) {
  modal(`<h3>Record ${rows.length} dividends</h3><p class="muted sm">Saved with Yahoo's amounts and ex-dividend dates, which can differ a little from what your broker paid. You can edit each one later.</p>
    <form><label>Tax kept before you were paid (%) <input type="number" name="tax" min="0" max="60" step="0.1" value="0"></label>
    <div class="tablewrap div-all"><table><tbody>${rows.map((r, i) => `<tr><td><input type="checkbox" name="d${i}" checked aria-label="Record this dividend"></td><td><b>${esc(r.ticker)}</b></td><td>${esc(r.exDate)}</td><td class="num">${money(r.gross, r.currency)}</td></tr>`).join("")}</tbody></table></div>
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn">Record them</button></div></form>`,
  async (f) => {
    const tax = Math.min(60, Math.max(0, Number(f.get("tax") || 0))) / 100, picked = rows.filter((_, i) => f.get(`d${i}`));
    if (!picked.length) throw new Error("Tick at least one.");
    const n = (x) => x.toFixed(6).replace(/\.?0+$/, "");
    const text = picked.map((r) => [r.ticker, "", n(r.gross * (1 - tax)), r.exDate, "dividend", "from Yahoo's list", tax ? n(r.gross * tax) : ""].join(",")).join("\n");
    const got = await api("/api/transactions/import", { method: "POST", body: { text } });
    toast(`Recorded ${got.added} dividends`); loadPortfolio();
  });
}
async function loadDivMiss() {
  let rows;
  try { rows = await api("/api/dividends/unrecorded"); } catch { rows = []; }
  $("#divMissCard").classList.toggle("hidden", !rows.length);
  if (!rows.length) return;
  table($("#divMiss"), [
    { k: "ticker", label: "Holding", fmt: (v) => symCell(v, {}) }, { k: "exDate", label: "Ex-dividend" },
    { k: "perShare", label: "Per share", num: true, fmt: (v, r) => money(v, r.currency) }, { k: "shares", label: "Shares held", num: true, fmt: (v) => num(v) },
    { k: "gross", label: "Before tax", num: true, fmt: (v, r) => money(v, r.currency) },
    { k: "i", label: "", fmt: (_, r) => `<button type="button" class="btn ghost sm" data-divrec="${rows.indexOf(r)}">Record</button>` },
  ], rows);
  $("#divAll").classList.toggle("hidden", rows.length < 2);
  $("#divAll").onclick = () => recordAllDividends(rows);
  $$("[data-divrec]").forEach((btn) => btn.onclick = () => {
    const r = rows[+btn.dataset.divrec];
    $("#hKind").value = "dividend"; $("#hTicker").value = r.ticker; $("#hTicker").onchange();
    $("#hCost").value = +r.gross.toFixed(2); $("#hDate").value = r.exDate; $("#hNote").value = "";
    $("#hKind").onchange();
    $("#recordCard").scrollIntoView({ behavior: "smooth", block: "start" }); $("#hCost").focus({ preventScroll: true });
    toast("Filled in before tax: change it to what your broker paid, and the date it arrived");
  });
}
// A switch acts at once: a draft on show is worked out again, so it never disagrees with the switches
["#ordFrac", "#ordSell"].forEach((s) => { $(s).onchange = () => { if (ordDraft) prepareOrders(); }; });

/* ---------------------------------------------------------------- fund costs */
// Each fund's yearly cost: yours, from its factsheet, stands over Yahoo's (which is missing for many European funds)
function editFundCosts(c) {
  const mine = state.meta.settings.fund_costs || {};
  const rows = [...c.funds, ...c.unknown].sort((a, b) => a.ticker.localeCompare(b.ticker));
  modal(`<h3>Fund costs</h3><p class="muted sm">The yearly cost from each fund's factsheet ("ongoing charges" or TER). Leave a box empty to use Yahoo's figure.</p>
    <form><div class="cost-rows">${rows.map((f) => `<label><span><b>${esc(f.ticker)}</b> <span class="muted sm">${esc(f.name || "")}</span></span>
      <span class="cost-in"><input type="number" name="${esc(f.ticker)}" min="0" max="5" step="0.01" value="${mine[f.ticker] != null ? +(mine[f.ticker] * 100).toFixed(4) : ""}"
        placeholder="${f.from === "Yahoo" ? `Yahoo ${(f.ratio * 100).toFixed(2)}` : "e.g. 0.20"}"> %</span></label>`).join("")}</div>
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn">Save</button></div></form>`,
  async (f) => {
    const costs = { ...mine };
    rows.forEach((r) => { const v = String(f.get(r.ticker) ?? "").trim(); if (v === "") delete costs[r.ticker]; else costs[r.ticker] = Number(v) / 100; });
    state.meta.settings = await api("/api/settings", { method: "POST", body: { fund_costs: costs } });
    toast("Fund costs saved"); loadPortfolio();
  });
}

/* ---------------------------------------------------------------- score check */
// The score research (scorecheck.py, docs/score-research.md): each score's rank IC against what followed, and the
// changes tested against today's scores on a discovery half and a hold-out half of the months
const SC = { data: null, kind: "momentum" };
const SC_TONE = { works: "on", suggestive: "", "no evidence": "warn", "works backwards": "warn", "not enough data": "" };
const tStat = (t) => (isNum(t) ? t.toFixed(1) : "—");
const pOf = (p) => (isNum(p) ? (p < 0.001 ? "<0.001" : p.toFixed(3)) : "—");
const icOf = (v) => (isNum(v) ? (v >= 0 ? "+" : "") + v.toFixed(3) : "—");
async function loadScoreCheck() {
  if (SC.loading) return;
  SC.loading = true;
  if (!SC.data) { ["#scCaveats", "#scCands", "#scRegions"].forEach((id) => { $(id).innerHTML = ""; }); $("#scMethod").textContent = ""; }
  let d;
  try { d = await api("/api/scorecheck"); } catch (e) { $("#scTable").innerHTML = `<div class="muted">${esc(e.message)}</div>`; return; } finally { SC.loading = false; }
  // Built in the background the first time: say how far it's got, and look again while the tab is open
  if (d.building) {
    const what = { starting: "Starting", downloading: "Downloading ten years of prices and four years of statements", scoring: "Scoring every month", judging: "Judging" }[d.stage] || "Preparing";
    $("#scTable").innerHTML = d.error ? `<div class="muted">${esc(d.error)} It will try again in a few minutes.</div>`
      : `<div class="muted"><span class="spinner"></span>${what}: ${d.done} of ${d.total} stocks${d.elapsed ? ` · ${Math.round(d.elapsed / 60)} min so far` : ""}. The first run takes a while, waiting whenever Yahoo asks for a pause; it carries on if you leave the page.</div>`;
    clearTimeout(SC.poll);
    SC.poll = setTimeout(() => { if (!$("#btScore").classList.contains("hidden") && !$("#view-backtest").classList.contains("hidden")) loadScoreCheck(); }, 5000);
    return;
  }
  SC.data = d;
  if (d.error) { $("#scTable").innerHTML = `<div class="muted">${esc(d.error)}</div>`; return; }
  const h = String(d.primaryHorizon), dec = d.decideRegions.join(" & "), con = d.confirmRegions.join(", ");
  const byReg = Object.entries(d.stocksByRegion || {}).map(([r, n]) => `${r} ${n}`).join(", ");
  $("#scMeta").textContent = `${d.stocks} stocks · ${d.from.slice(0, 7)} to ${d.to.slice(0, 7)}${d.checked ? ` · run ${d.checked.slice(0, 10)}` : ""}`
    + (d.frozen ? " · the decision run, kept as it is" : d.complete === false ? " · incomplete: evidence only, no decision" : "");
  $("#scMethod").textContent = `Every month of the past ten years, every stock in the list (${byReg}) was scored as it stood that day, by today's rules, using only what was public then. `
    + `Each score is judged by how well it ranked what came next over ${h} months: the rank IC is 0 for no better than chance and 1 for perfect (0.05 is already useful in practice), worked out within each group of regions every month. `
    + `The p-value is the chance of an IC this high if the score ranked no better than chance, allowing for the months overlapping: under 0.025 counts as working, under 0.16 as suggestive. `
    + `Calm is judged on the swings that followed, not the return. Company figures go back four years, prices ten.`;
  if (d.factors.risk) d.factors.risk.label = "Calm";  // the kept research still calls it Risk (calm)
  const rows = Object.entries(d.factors);
  const same = (f) => [f.local, f.lag120].filter(Boolean).every((x) => x.verdict === f.verdict);
  const pill = (v) => `<span class="pill ${SC_TONE[v] || ""}">${esc(v)}</span>`;
  $("#scTable").innerHTML = `<table class="sc-fit"><tr><th>Score</th><th>Everywhere ${infoIcon("The verdict with every region together.")}</th><th class="num">${term(`Rank IC, ${h} m`, "Rank IC")}</th><th class="num">${term("p")}</th><th class="num">${term("Months right")}</th>
      <th class="num">${term("Top third vs bottom")}</th><th>${esc(dec)} ${infoIcon("Where each change was decided: the verdict on these regions alone.")}</th><th>${esc(con)} ${infoIcon("Where each change had to be confirmed: the verdict on these regions alone.")}</th></tr>
    ${rows.map(([k, f]) => { const s = f.horizons[h];
      return `<tr><td>${esc(f.label)}</td><td>${pill(f.verdict)}</td><td class="num">${icOf(s.meanIC)}</td><td class="num">${pOf(s.p)}</td>
        <td class="num">${isNum(s.positive) ? pct(s.positive, 0, false) : "—"}${s.n ? ` <span class="muted sm">of ${s.n}</span>` : ""}</td>
        <td class="num">${isNum(s.spread) ? (k === "risk" ? `${pct(s.spread, 1, false)} calmer` : cpct(s.spread)) : "—"}</td>
        <td>${pill(f.decide.verdict)} <span class="muted sm">${icOf(f.decide.meanIC)}</span></td><td>${pill(f.confirm.verdict)} <span class="muted sm">${icOf(f.confirm.meanIC)}</span></td></tr>`; }).join("")}</table>
    <p class="muted sm">${d.withStatements} of ${d.stocks} stocks had published statements for the latest month (${d.withValue} with a value score: share counts that don't fit a listing are left out).
      Loaded: ${Object.entries(d.counts || {}).map(([r, c]) => `${esc(r)} ${c.loaded} of ${c.listed}${c.short ? ` (${c.short} under a year old)` : ""}${c.failed ? `, ${c.failed} failed` : ""}${c.skipped ? `, ${c.skipped} skipped` : ""}`).join("; ")}.</p>`;
  // Other horizons and the robustness checks, in their own fold: as two more columns the table ran off the card
  $("#scChecks").innerHTML = `<table class="sc-fit"><tr><th>Score</th><th class="num">${term("IC 1 m / 12 m")}</th><th>${term("Checks")}</th></tr>
    ${rows.map(([, f]) => `<tr><td>${esc(f.label)}</td><td class="num">${icOf(f.horizons["1"].meanIC)} / ${icOf(f.horizons["12"].meanIC)}</td>
      <td class="muted sm">${same(f) ? "same in local currency" + (f.lag120 ? " and at 120 days" : "") : `local currency: ${esc(f.local.verdict)}${f.lag120 ? `; 120 days: ${esc(f.lag120.verdict)}` : ""}`}; first half / second half t ${tStat(f.discovery.t)} / ${tStat(f.holdout.t)}</td></tr>`).join("")}</table>`;
  const regs = Object.keys(rows[0][1].regions);
  $("#scRegions").innerHTML = `<table class="sc-fit"><tr><th>Score</th>${regs.map((r) => `<th>${esc(r)}</th>`).join("")}</tr>
    ${rows.map(([, f]) => `<tr><td>${esc(f.label)}</td>${regs.map((r) => `<td>${pill(f.regions[r].verdict)} <span class="muted sm">${icOf(f.regions[r].meanIC)}</span></td>`).join("")}</tr>`).join("")}</table>`;
  const candTable = (cands) => `<table class="sc-fit"><tr><th>Change</th><th>Compared with</th><th class="num">Its own IC, everywhere</th><th class="num">Gain, ${esc(dec)}</th><th class="num">p</th>
      <th>On its own, ${esc(con)}</th><th class="num">Gain there</th><th class="num">p</th><th>Result</th></tr>
    ${cands.map((c) => `<tr><td>${esc(c.label)}</td><td>${esc(c.against)}</td><td class="num">${icOf(c.own.meanIC)}</td>
      <td class="num">${icOf(c.decide.meanDiff)}</td><td class="num">${pOf(c.decide.p)}</td><td>${pill(c.ownConfirm.verdict)}</td>
      <td class="num">${icOf(c.confirm.meanDiff)}</td><td class="num">${pOf(c.confirm.p)}</td>
      <td><span class="pill ${c.adopted ? "on" : ""}">${c.adopted ? "adopted" : "not adopted"}</span> <span class="muted sm">${esc(c.why)}</span></td></tr>`).join("")}</table>`;
  $("#scCands").innerHTML = candTable(d.candidates);
  // Round 3 (within the sector) is its own run, kept once complete; shown when there is one
  api("/api/scorecheck?round=3").then((r3) => {
    const done = r3 && !r3.building && !r3.error && r3.candidates;
    $("#scR3Wrap").classList.toggle("hidden", !done);
    if (!done) return;
    const cs = r3.compositeSector, today = r3.factors.composite.horizons[h];
    $("#scR3").innerHTML = candTable(r3.candidates) + (cs ? `<p class="muted sm">For information (not a test): the overall score with all three within the sector has an IC of ${icOf(cs.own.meanIC)} (p ${pOf(cs.own.p)}),
      against ${icOf(today.meanIC)} for today's overall score on the same run; ${cs.vsToday.meanDiff < 0 ? "worse" : "better"} by ${Math.abs(cs.vsToday.meanDiff).toFixed(3)} on the same stocks and months.
      ${r3.stocks} stocks, ${r3.from.slice(0, 7)} to ${r3.to.slice(0, 7)}${r3.frozen ? ", the decision run, kept as it is" : r3.complete === false ? ", incomplete: evidence only" : ""}.</p>` : "");
  }).catch(() => $("#scR3Wrap").classList.add("hidden"));
  $("#scKind").innerHTML = rows.map(([key, f]) => `<button data-sc="${key}" class="${key === SC.kind ? "on" : ""}">${esc(f.label)}</button>`).join("");
  $$("#scKind button").forEach((b) => b.onclick = () => { SC.kind = b.dataset.sc; $$("#scKind button").forEach((x) => x.classList.toggle("on", x === b)); scChart(); });
  $("#scCaveats").innerHTML = d.caveats.map((c) => `<li>${esc(c)}</li>`).join("");
  scChart();
}
// Month by month: each date's rank IC for one score, green above zero and red below
function scChart() {
  const f = SC.data?.factors[SC.kind];
  if (!f?.byDate.length) return;
  mkChart("scChart", { type: "bar", data: { labels: f.byDate.map((r) => r.date.slice(0, 7)), datasets: [{ label: `${f.label}: rank IC over the next ${SC.data.primaryHorizon} months`,
    data: f.byDate.map((r) => r.ic), backgroundColor: f.byDate.map((r) => (r.ic >= 0 ? C("--up") : C("--down"))) }] },
    options: { plugins: { tooltip: { callbacks: { label: (c) => `IC ${icOf(c.parsed.y)}` } } }, scales: { y: { ticks: { callback: (v) => v.toFixed(2) } } } } });
}

function pmRow(ticker = "", weight = "") {
  const row = document.createElement("div");
  row.className = "form-row inline pm-row";
  row.innerHTML = `<label>Asset<input class="pm-t" name="mixTicker" value="${esc(ticker)}" placeholder="e.g. VWCE.DE" autocomplete="off"></label>
    <label>Weight (%)<input class="pm-w" name="mixWeight" type="number" min="0" max="100" step="0.1" value="${esc(String(weight))}"></label>
    <button class="btn ghost sm pm-del" title="Remove this asset" aria-label="Remove">✕</button>`;
  row.querySelector(".pm-del").onclick = () => { row.remove(); pmTotal(); };
  row.querySelectorAll("input").forEach((i) => { i.oninput = () => pmTotal(); });
  $("#pmRows").append(row);
}
function pmMix() {
  return $$("#pmRows .pm-row").map((r) => ({ ticker: r.querySelector(".pm-t").value.trim().toUpperCase(), weight: Number(r.querySelector(".pm-w").value || 0) }))
    .filter((m) => m.ticker);
}
function pmTotal() {
  const t = pmMix().reduce((s, m) => s + m.weight, 0), good = Math.abs(t - 100) <= 0.05;
  $("#pmTotal").innerHTML = `Weights add up to <b class="${good ? "up" : "down"}">${t.toFixed(2)}%</b>${good ? "" : " (they must make 100%)"}`;
  return good;
}
async function pmLoad(fromHoldings = false) {
  if (PM.loaded && !fromHoldings) return;
  const d = await api("/api/simulate/mix");
  PM.base = d.base;
  if (!PM.loaded) {
    $("#pmRebal").innerHTML = Object.entries(d.rebalance).map(([k, v]) => `<option value="${k}" ${k === "yearly" ? "selected" : ""}>${esc(v)}</option>`).join("");
    [["#pmStartLabel", "Start amount"], ["#pmMonthlyLabel", "Add each month"], ["#mcStartLabel", "Start amount"], ["#mcMonthlyLabel", "Add each month"], ["#mcGoalLabel", "Goal, in today's money"]]
      .forEach(([id, text]) => { $(id).firstChild.textContent = `${text} (${d.base})`; });
  }
  PM.loaded = true;
  $("#pmRows").innerHTML = "";
  const mix = d.mix.length ? d.mix : [{ ticker: "VWCE.DE", weight: 80 }, { ticker: "SPY", weight: 20 }];
  mix.forEach((m) => pmRow(m.ticker, m.weight));
  pmTotal();
  if (fromHoldings && !d.mix.length) toast("You hold nothing yet, so an example mix is shown.");
}
$("#pmMine").onclick = () => pmLoad(true).catch((e) => toast(e.message));
$("#pmAdd").onclick = () => { pmRow(); pmTotal(); };
function pmBody() {
  if (!pmTotal()) throw new Error("The weights must add up to 100%.");
  return { mix: pmMix(), rebalance: $("#pmRebal").value, cost_bps: Number($("#pmCost").value || 0), stand_ins: $("#pmStand").checked };
}
const pmMoney = (v) => money(v, PM.base, 0);

$("#pmRunPast").onclick = async () => {
  const b = $("#pmRunPast"); b.disabled = true;
  try {
    const d = await api("/api/simulate/backtest", { method: "POST", body: { ...pmBody(), period: $("#pmPeriod").value, start_value: Number($("#pmStart").value || 0), monthly: Number($("#pmMonthly").value || 0) } });
    const p = d.portfolio, bm = d.benchmark, adding = Number($("#pmMonthly").value || 0) > 0;
    $("#pmPastOut").classList.remove("hidden");
    $("#pmKpis").innerHTML = [
      ["Yearly return", cpct(p.cagr), `${d.start} to ${d.end}`],
      ["Worst fall", cpct(p.maxDrawdown), `from a high to a later low`],
      ["Longest below a high", `${Math.round(p.longestUnderwaterDays / 30.4)} months`, p.underwaterNow ? "still going on now" : "before a new high"],
      ["Final value", pmMoney(p.finalValue), `${pmMoney(p.invested)} put in`],
    ].map(([l, v, s]) => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div><div class="s muted">${esc(s)}</div></div>`).join("");
    mkChart("pmPastChart", { type: "line", data: { labels: d.dates, datasets: [
      { label: "The mix (growth of 100)", data: d.growth, borderColor: C("--accent"), borderWidth: 2, pointRadius: 0 },
      ...(bm ? [{ label: `${bm.ticker} held throughout`, data: bm.growth, borderColor: C("--muted"), borderWidth: 1.5, borderDash: [4, 3], pointRadius: 0 }] : [])] },
      options: { interaction: { mode: "index", intersect: false }, scales: { x: { ticks: { maxTicksLimit: 10 } } } } });
    const rows = [[term("Yearly return", "CAGR"), "cagr", (v) => cpct(v)], ["Total return", "totalReturn", (v) => cpct(v)], [term("Volatility"), "volatility", (v) => pct(v, 1, false)],
      [term("Worst fall", "Drawdown"), "maxDrawdown", (v) => cpct(v)], [term("Sharpe"), "sharpe", (v) => num(v)], ["Best full year", "bestYear", (v) => v ? `${cpct(v.return)} <span class="muted">${v.year}</span>` : "—"],
      ["Worst full year", "worstYear", (v) => v ? `${cpct(v.return)} <span class="muted">${v.year}</span>` : "—"],
      ...(adding ? [[term("Return on the money added", "Money-weighted"), "moneyWeightedReturn", (v) => cpct(v)]] : [])];
    $("#pmPastTable").innerHTML = `<table><tr><th>Measure</th><th class="num">The mix</th>${bm ? `<th class="num">${esc(bm.ticker)}</th>` : ""}</tr>
      ${rows.map(([l, k, f]) => `<tr><td>${l}</td><td class="num">${f(p[k])}</td>${bm ? `<td class="num">${f(bm[k])}</td>` : ""}</tr>`).join("")}
      <tr><td>Rebalanced</td><td class="num">${Object.keys(d.weights).length > 1 ? `${esc(d.rebalance)} (${p.rebalances} times)` : "not needed: one asset"}</td>${bm ? `<td class="num">never</td>` : ""}</tr></table>`;
    const bmYear = Object.fromEntries((bm?.yearly || []).map((y) => [y.year, y.return]));
    $("#pmYears").innerHTML = `<table><tr><th>Year</th><th class="num">The mix</th>${bm ? `<th class="num">${esc(bm.ticker)}</th>` : ""}</tr>
      ${p.yearly.map((y) => `<tr><td>${y.year}${y.partial ? ' <span class="muted sm">(part)</span>' : ""}</td><td class="num">${cpct(y.return)}</td>${bm ? `<td class="num">${cpct(bmYear[y.year])}</td>` : ""}</tr>`).join("")}</table>`;
    $("#pmPastCaveats").innerHTML = d.caveats.map((c) => `<li>${esc(c)}</li>`).join("");
  } catch (e) { toast(e.message); } finally { b.disabled = false; }
};

$("#mcRun").onclick = async () => {
  const b = $("#mcRun"); b.disabled = true;
  const opt = (id, scale = 1) => ($(id).value === "" ? null : Number($(id).value) * scale);
  try {
    const d = await api("/api/simulate/future", { method: "POST", body: { ...pmBody(), period: "max", years: Number($("#mcYears").value || 10),
      start_value: Number($("#mcStart").value || 0), monthly: Number($("#mcMonthly").value || 0), expected: opt("#mcExpected", 0.01),
      inflation: (opt("#mcInfl", 0.01) || 0), goal: opt("#mcGoal") } });
    const a = d.assumption, f = d.final, real = !!d.real, show = real ? d.real : d.nominal, word = real ? "in today's money" : "";
    $("#mcOut").classList.remove("hidden");
    $("#mcKpis").innerHTML = [
      ["Middle outcome", pmMoney(real ? f.medianReal : f.median), `after ${d.years[d.years.length - 1]} years ${word}`.trim()],
      ["Bad 1 in 10", pmMoney(show["10"].at(-1)), "or worse"],
      ["Good 1 in 10", pmMoney(show["90"].at(-1)), "or better"],
      ["Put in", pmMoney((real ? d.investedReal : d.invested).at(-1)), `${real ? "in today's money; " : ""}ends below it in ${pct(f.belowInvested, 1, false)} of futures`],
      ...(d.goal ? [["Reaches the goal", pct(f.reachGoal, 0, false), `of futures reach ${pmMoney(d.goal)}`]] : []),
      ["A fall of 30%+ on the way", pct(d.falls.worseThan30, 0, false), `of futures; the middle one's worst fall ${pct(d.falls.median, 0)}`],
    ].map(([l, v, s]) => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div><div class="s muted">${esc(s)}</div></div>`).join("");
    const band = (k) => show[k], none = { borderWidth: 0, pointRadius: 0 };
    mkChart("mcChart", { type: "line", data: { labels: d.years.map((y) => `${y}y`), datasets: [
      { label: "10th percentile", data: band("10"), ...none, fill: false },
      { label: "10th to 90th", data: band("90"), ...none, fill: 0, backgroundColor: tint("--accent", "1f") },
      { label: "25th percentile", data: band("25"), ...none, fill: false },
      { label: "25th to 75th", data: band("75"), ...none, fill: 2, backgroundColor: tint("--accent", "3d") },
      { label: "Middle (50th)", data: band("50"), borderColor: C("--accent"), borderWidth: 2, pointRadius: 0 },
      { label: "Put in", data: real ? d.investedReal : d.invested, borderColor: C("--muted"), borderWidth: 1.5, borderDash: [4, 3], pointRadius: 0 }] },
      options: { interaction: { mode: "index", intersect: false },
        plugins: { legend: { labels: { filter: (item) => !/percentile$/.test(item.text) } },
          tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${pmMoney(c.parsed.y)}` } } },
        scales: { y: { ticks: { callback: (v) => pmMoney(v) } } } } });
    $("#mcLegend").textContent = `Shaded: the middle half of futures (25th to 75th percentile) and 8 in 10 (10th to 90th). Assumes ${pct(a.usedYearly, 1)} a year`
      + `${a.expected == null ? ` as in its history${a.historicalYearly > 0.1 ? ": high for planning, since a short history with crypto or single stocks rarely repeats; 5-7% is a prudent figure for a mix mostly in shares" : ""}` : ` (its history: ${pct(a.historicalYearly, 1)})`}, with history's swings (volatility ${pct(a.historicalVolatility, 1, false)}, worst month ${pct(a.worstMonth, 1)}).`
      + ` ${a.paths.toLocaleString()} futures${real ? `, ${pct(a.inflation, 1, false)} inflation taken out` : ""}.`;
    $("#mcCaveats").innerHTML = d.caveats.map((c) => `<li>${esc(c)}</li>`).join("");
  } catch (e) { toast(e.message); } finally { b.disabled = false; }
};

/* ---------------------------------------------------------------- journal & alerts */
function renderScorecard(card) {
  const s = card.summary;
  if (!s.counted) { $("#jScore").innerHTML = `<div class="muted">Record a buy or add decision and check back after a day or more to see how it compares with the benchmark.</div>`; return; }
  const kpis = [["Decisions judged", s.counted], [`Beat ${esc(s.benchmarks.join(", "))}`, pct(s.hitRate, 0, false)], ["Average return", cpct(s.avgReturn)], ["Average vs benchmark", cpct(s.avgExcess)]];
  $("#jScore").innerHTML = `<div class="kpis">${kpis.map(([l, v]) => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div></div>`).join("")}</div>
    ${s.counted < 20 ? `<p class="muted sm">Only ${s.counted} decision${s.counted === 1 ? "" : "s"} so far. That's too few to conclude anything yet.</p>` : ""}
    <div class="tablewrap" id="jBands"></div>`;
  table($("#jBands"), [
    { k: "stance", label: "Stance when recorded", fmt: badge }, { k: "n", label: "Decisions", num: 1 }, { k: "hitRate", label: "Beat benchmark", num: 1, fmt: (v) => pct(v, 0, false) },
    { k: "avgReturn", label: "Avg return", num: 1, fmt: (v) => cpct(v) }, { k: "avgExcess", label: "Avg vs benchmark", num: 1, fmt: (v) => cpct(v) },
  ], s.byStance);
}
function entryResult(r) {
  if (!r) return "";
  if (r.error) return `<span class="pill warn" title="${esc(r.error)}">no data</span>`;
  const vs = isNum(r.excess) ? ` · <span class="${cls(r.excess)}">${pct(r.excess)} vs ${esc(r.benchmark)}</span>` : "";
  const flag = r.status === "Stop hit" || r.status === "Target reached" ? `<span class="pill warn">${esc(r.status)}</span>` : "";
  return `<span class="pill">since entry <span class="${cls(r.returnSince)}">${pct(r.returnSince)}</span>${vs}</span>${flag}${r.stance ? `<span class="muted sm">${esc(r.stance)} when recorded (${num(r.score, 0)})</span>` : ""}`;
}
async function loadJournal() {
  const [j, a, card] = await Promise.all([api("/api/journal"), api("/api/alerts"), api("/api/journal/scorecard").catch(() => null)]);
  const results = Object.fromEntries((card?.entries || []).map((r) => [r.id, r]));
  if (card) renderScorecard(card); else $("#jScore").innerHTML = `<div class="muted">The scorecard couldn't be loaded.</div>`;
  $("#journalList").innerHTML = j.length ? j.map((e) => `<div class="jentry"><div class="jh">${logoOf(e.ticker, null, "sm")}<span class="sym" style="font-family:var(--mono);font-weight:600">${esc(e.ticker)}</span>
    <span class="pill ${e.action === "buy" || e.action === "add" ? "on" : "warn"}">${esc(e.action)}</span><span class="muted sm">${new Date(e.ts * 1000).toLocaleDateString()} ${e.price ? "@ " + num(e.price) : ""}</span>
    ${e.stop_price ? `<span class="pill">stop ${num(e.stop_price)}</span>` : ""}${e.target_price ? `<span class="pill">target ${num(e.target_price)}</span>` : ""}${e.review_date ? `<span class="pill">review ${esc(e.review_date)}</span>` : ""}
    ${entryResult(results[e.id])}<span style="margin-left:auto"></span><button class="btn ghost sm" data-jedit="${e.id}">Edit</button><button class="btn ghost sm" data-out="${e.id}" data-text="${esc(e.outcome || "")}">${e.outcome ? "Edit outcome" : "Record outcome"}</button><button class="btn danger" data-jdel="${e.id}">Delete</button></div>
    ${e.thesis ? `<p><b>Thesis:</b> ${esc(e.thesis)}</p>` : ""}${e.invalidation ? `<p class="muted"><b>Wrong if:</b> ${esc(e.invalidation)}</p>` : ""}${e.outcome ? `<p class="up"><b>Outcome:</b> ${esc(e.outcome)}</p>` : ""}</div>`).join("")
    : `<div class="muted">No entries yet. A decision journal is the best way to learn from your own track record.</div>`;
  $$("[data-jedit]").forEach((b) => { b.onclick = () => editEntry(j.find((e) => e.id === +b.dataset.jedit)); });
  $$("[data-jdel]").forEach((b) => b.onclick = async () => { if (confirm("Delete this entry?")) { await api(`/api/journal/${b.dataset.jdel}`, { method: "DELETE" }); loadJournal(); } });
  $$("[data-out]").forEach((b) => b.onclick = async () => { const o = prompt("What happened, and what did you learn?", b.dataset.text); if (o !== null) { await api(`/api/journal/${b.dataset.out}`, { method: "PATCH", body: { outcome: o } }); loadJournal(); } });
  table($("#alertTable"), [
    { k: "ticker", label: "Ticker", fmt: (v) => symLogo(v) }, { k: "kind", label: "Condition", fmt: (v) => esc(state.meta.alertKinds[v] || v) },
    { k: "value", label: "Value", num: 1, fmt: (v) => num(v) }, { k: "active", label: "Status", fmt: (v, r) => v ? `<span class="pill on">active</span>` : `<span class="pill warn" title="${esc(r.message)}">triggered</span>` },
    { k: "message", label: "Last trigger", fmt: (v) => `<span class="muted sm">${esc(v || "")}</span>` }, { k: "id", label: "", fmt: (v) => `<span class="row-actions"><button class="btn ghost sm" data-aedit="${v}">Edit</button> <button class="btn danger" data-adel="${v}">Delete</button></span>` },
  ], a, { empty: "No alerts yet." })
  .afterDraw(() => {
    $$("[data-adel]").forEach((b) => b.onclick = async () => { if (!confirm("Delete this alert?")) return; await api(`/api/alerts/${b.dataset.adel}`, { method: "DELETE" }); loadJournal(); });
    $$("[data-aedit]").forEach((b) => { b.onclick = () => {
      const x = a.find((r) => r.id === +b.dataset.aedit);
      modal(`<h3>Edit alert for ${esc(x.ticker)}</h3><form><div class="form-row"><label>${esc(state.meta.alertKinds[x.kind] || x.kind)}<input type="number" name="value" step="any" min="0" value="${x.value}" required></label></div>
        <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn">Save</button></div></form>`,
      async (f) => { await api(`/api/alerts/${x.id}`, { method: "PATCH", body: { value: f.get("value"), check: true } }); toast("Saved"); loadJournal(); });
    }; });
  });
}
function editEntry(e) {
  const v = (x) => (isNum(x) ? x : "");
  modal(`<h3>Edit journal entry: ${esc(e.action)} ${esc(e.ticker)}</h3><form><div class="form-row">
    <label>Price<input type="number" name="price" step="any" min="0" value="${v(e.price)}"></label><label>Stop price<input type="number" name="stop_price" step="any" min="0" value="${v(e.stop_price)}"></label>
    <label>Target price<input type="number" name="target_price" step="any" min="0" value="${v(e.target_price)}"></label><label>Review on<input type="date" name="review_date" value="${esc(e.review_date || "")}"></label></div>
    <label class="block">Thesis<textarea name="thesis" rows="3">${esc(e.thesis || "")}</textarea></label><label class="block">What would prove me wrong<textarea name="invalidation" rows="2">${esc(e.invalidation || "")}</textarea></label>
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn">Save</button></div></form>`,
  async (f) => { await api(`/api/journal/${e.id}`, { method: "PATCH", body: Object.fromEntries(f.entries()) }); toast("Saved"); loadJournal(); });
}
// A half-written entry survives a reload or a lost connection
const DRAFT = ["#jTicker", "#jPrice", "#jThesis", "#jInval", "#jStop", "#jTarget", "#jReview"];
function keepDraft(clear) { try { if (clear) localStorage.removeItem("journalDraft"); else localStorage.setItem("journalDraft", JSON.stringify(DRAFT.map((id) => $(id).value))); } catch { /* not kept */ } }
DRAFT.forEach((id) => $(id).addEventListener("input", () => keepDraft(false)));
try { (JSON.parse(localStorage.getItem("journalDraft") || "[]")).forEach((v, i) => { if (v && !$(DRAFT[i]).value) $(DRAFT[i]).value = v; }); } catch { /* none kept */ }
$("#btnJournalAdd").onclick = async () => {
  if (!$("#jTicker").value.trim()) return toast("Ticker is required");
  try { await api("/api/journal", { method: "POST", body: { ticker: $("#jTicker").value, action: $("#jAction").value, price: $("#jPrice").value, thesis: $("#jThesis").value,
    invalidation: $("#jInval").value, stop_price: $("#jStop").value, target_price: $("#jTarget").value, review_date: $("#jReview").value } }); } catch (e) { toast(e.message); return; }
  keepDraft(true);
  ["#jTicker", "#jPrice", "#jThesis", "#jInval", "#jStop", "#jTarget", "#jReview"].forEach((id) => $(id).value = ""); toast("Journal entry saved"); loadJournal();
};
$("#btnAlertAdd").onclick = async () => {
  try { await api("/api/alerts", { method: "POST", body: { ticker: $("#aTicker").value, kind: $("#aKind").value, value: $("#aValue").value, check: true } }); toast("Alert created"); loadJournal(); }
  catch (e) { toast(e.message); }
};
$("#btnCheckAlerts").onclick = async () => { const f = await api("/api/alerts/check", { method: "POST" }); toast(f.length ? f.map((x) => x.message).join(" · ") : "No alerts triggered"); loadJournal(); checkFiredAlerts(); };
$("#btnNotify").onclick = async () => {
  if (!window.Notification) return toast("This browser doesn't support notifications.");
  const answer = await Notification.requestPermission();
  toast(answer === "granted" ? "Notifications are on." : "Notifications are off. You can change this in the browser's site settings.");
};

/* ---------------------------------------------------------------- settings */
function loadSettings(force) {
  if (force !== true && $("#view-settings").dataset.ready && $(".save-card").classList.contains("dirty")) return;  // never over your unsaved changes
  $("#view-settings").dataset.ready = "1";
  loadSetup();  // whether to offer the hidden checklist back
  const s = state.meta.settings;
  taxResOptions($("#sTaxRes"), s.tax_residence);
  $("#weightSliders").innerHTML = Object.entries(wholeShares(s.weights)).map(([k, v]) => `<div class="wrow"><label>${esc(factorName(k))} ${factorInfo(k)}</label><input type="range" name="weight-${esc(k)}" min="0" max="100" value="${v}" data-w="${esc(k)}"><span>${v}%</span><button type="button" class="lock" data-lock="${esc(k)}"></button></div>`).join("");
  weightMix = { ...wholeShares(s.weights) }; weightLast = { ...weightMix };
  $$("[data-w]").forEach((r) => { r.oninput = () => moveWeight(r.dataset.w, Number(r.value)); });
  $$("[data-lock]").forEach((b) => { b.onclick = () => lockWeight(b.dataset.lock); });
  showLocks();
  $("#sBase").value = s.base_currency; $("#sRf").value = (s.risk_free_rate * 100).toFixed(2); $("#sBench").value = s.benchmark;
  $("#targetInputs").innerHTML = Object.entries(s.targets).map(([k, v]) => `<label>${esc(k)} %<input type="number" name="target-${esc(k)}" data-tgt="${esc(k)}" value="${esc(v)}"></label>`).join("");
  $("#sCore").value = s.core_target;
  const co = s.costs || {};
  $("#sMaxHold").value = s.max_holding ?? 10; $("#sFeeBase").textContent = `(${s.base_currency})`;
  setBasis(s.score_basis || "fixed");
  // What the score research found, from its kept run, so the choice is made knowing it
  api("/api/scorecheck?round=3").then((r3) => {
    const cs = r3?.compositeSector, today = r3?.factors?.composite?.horizons?.[String(r3?.primaryHorizon)];
    if (!cs || r3.building || !today) { $("#sBasisNote").textContent = ""; return; }
    const adopted = r3.candidates.filter((c) => c.adopted).map((c) => c.label.split(" ")[0].toLowerCase());
    $("#sBasisNote").innerHTML = `Score check, round 3: within the sector, the overall score ranked what followed ${cs.vsToday.meanDiff < 0 ? "worse" : "better"} than on the fixed thresholds (rank IC ${icOf(cs.own.meanIC)} against ${icOf(today.meanIC)}), and ${adopted.length ? `${adopted.join(", ")} passed the adoption rule` : "none of the three passed the adoption rule"}. <a href="#scorecheck">See it</a>.`;
  }).catch(() => { $("#sBasisNote").textContent = ""; });
  $("#sFeeFixed").value = co.fixed || ""; $("#sFeePct").value = co.pct ? +(co.pct * 100).toFixed(4) : ""; $("#sFeeFx").value = co.fx_pct ? +(co.fx_pct * 100).toFixed(4) : "";
  $("#sFeeDrag").value = +((co.max_drag ?? 0.01) * 100).toFixed(3);
  showTargetClash();
  $("#targetInputs").oninput = $("#sCore").oninput = () => showTargetClash();
  $("#sRegions").innerHTML = state.meta.regions.map((r) => `<label><input type="checkbox" name="region" value="${esc(r)}" data-region="${esc(r)}" ${(s.regions || state.meta.regions).includes(r) ? "checked" : ""}> ${esc(r)}</label>`).join("");
  renderTileChoices(new Set(s.dashboard_tiles));
  $("#sEmail").value = s.alert_email || ""; $("#sEmailOn").checked = !!s.email_alerts;
  emailSwitched(); renderEmailStatus(); markUnsaved();
  const ab = state.meta.autoBackup;
  $("#autoBackupNote").textContent = ab ? `Backed up automatically every day to ${ab.folder.split(/[\\/]/).slice(-2).join("\\")}, the last ${ab.keep} kept${ab.last ? ` · latest ${ab.last}` : ""}. A restore saves what it replaces there first.` : "";
  $("#sBackupCopy").value = s.backup_copy_dir || "";
  if (!state.fpWarm) { state.fpWarm = true; api("/api/folders").catch(() => {}); }  // so Browse opens at once
  $("#sAiPrivacy").checked = !!s.ai_privacy; privacySwitched();
  // Same disk only, until a second folder is set: a failed or stolen disk would take the backups with it
  const cn = $("#backupCopyNote");
  cn.className = `sm ${ab?.copyError ? "down" : ab?.copyFolder ? (sameDrive(ab.copyFolder, ab.folder) ? "amber" : "up") : "muted"}`;
  cn.textContent = !ab ? "" : ab.copyError ? `The copy failed: ${ab.copyError}. Check the folder exists and can be written to.`
    : ab.copyFolder && sameDrive(ab.copyFolder, ab.folder) ? `Copied there too, but it's on the same drive (${ab.copyFolder.slice(0, 2).toUpperCase()}) as the app's data, so a failed disk would take both: a USB drive or another disk is safer.`
    : ab.copyFolder ? `Copied there too${ab.copyLast ? ` · latest ${ab.copyLast}` : ""}, with the frozen score research.`
    : "Only on this disk for now: set a second folder so a failed disk doesn't take the backups with it.";
  const st = state.meta.startup;
  $("#startupOpt").classList.toggle("hidden", !st?.supported); $("#sStartup").checked = !!st?.enabled;
}
// Applies at once, like the theme: a shortcut in Windows' Startup folder runs the app in the background at sign-in
$("#sStartup").onchange = async () => {
  const want = $("#sStartup").checked;
  try {
    state.meta.startup = await api("/api/startup", { method: "POST", body: { enabled: want } });
    toast(want ? "ClearYield will start in the background when you sign in to Windows, so alerts keep working with this page closed."
      : "ClearYield won't start with Windows any more.");
  } catch (e) { $("#sStartup").checked = !want; toast(e.message); }
};
// What Save would change, compared in the form's own units (whole-percent sliders, sets for ticked boxes), so the save
// card can say when something is unsaved. Theme, custom tiles and backups apply at once and aren't part of it.
// Two paths on the same Windows drive (C:\\... and C:\\...): a backup copy there doesn't survive the disk failing
const sameDrive = (a, b) => /^[a-z]:/i.test(a || "") && (a || "").slice(0, 2).toLowerCase() === (b || "").slice(0, 2).toLowerCase();
// Factor weights always add up to 100%: the one you move stays where you put it, and the others share what's left,
// keeping their sizes relative to each other (one at 0 stays at 0)
let weightMix = {}, weightLast = {};  // the mix on show, unrounded; and the last sizes, for when one takes everything
function wholeShares(w) {  // whole percentages that add up to exactly 100
  const sum = Object.values(w).reduce((a, b) => a + b, 0) || 1, parts = Object.entries(w).map(([k, v]) => ({ k, x: (v / sum) * 100 }));
  return roundTo(parts, 100);
}
function roundTo(parts, total) {  // rounded down, then the largest remainders take the points still missing
  const out = Object.fromEntries(parts.map(({ k, x }) => [k, Math.floor(x + 1e-9)]));
  const short = Math.round(total - Object.values(out).reduce((a, b) => a + b, 0));
  [...parts].sort((a, b) => (b.x - out[b.k]) - (a.x - out[a.k])).slice(0, Math.max(0, short)).forEach(({ k }) => { out[k] += 1; });
  return out;
}
// A locked weight keeps its number while the others move; with only one left unlocked there's nothing to share with
let weightLocks = new Set();
const lockedSum = (but) => [...weightLocks].reduce((a, k) => a + (k === but ? 0 : weightMix[k]), 0);
function moveWeight(key, value) {
  value = Math.min(value, 100 - lockedSum(key));  // the locked ones keep theirs
  const others = Object.keys(weightMix).filter((k) => k !== key && !weightLocks.has(k)), left = 100 - value - lockedSum(key);
  if (!others.length) { showWeights(); return; }
  let from = weightMix, sum = others.reduce((a, k) => a + from[k], 0);
  if (sum <= 0) { from = weightLast; sum = others.reduce((a, k) => a + (from[k] || 0), 0); }
  const next = { ...weightMix, [key]: value };
  others.forEach((k) => { next[k] = sum > 0 ? (left * (from[k] || 0)) / sum : left / others.length; });
  if (left > 0) weightLast = { ...next };
  weightMix = next;
  showWeights(key);
}
function showWeights(moved) {  // the moved and locked ones exactly as set; the others rounded to share exactly what's left
  const kept = Object.fromEntries(Object.entries(weightMix).filter(([k]) => k === moved || weightLocks.has(k)));
  const parts = Object.entries(weightMix).filter(([k]) => !(k in kept)).map(([k, x]) => ({ k, x }));
  const shown = { ...roundTo(parts, 100 - Object.values(kept).reduce((a, x) => a + x, 0)), ...kept };
  $$("[data-w]").forEach((r) => { r.value = shown[r.dataset.w]; r.nextElementSibling.textContent = `${shown[r.dataset.w]}%`; });
}
function lockWeight(key) {
  weightMix = Object.fromEntries($$("[data-w]").map((r) => [r.dataset.w, Number(r.value)]));  // as shown, so a locked one is a whole number
  if (Object.values(weightMix).some((x) => x > 0)) weightLast = { ...weightMix };
  if (!weightLocks.delete(key)) weightLocks.add(key);
  showLocks();
}
function showLocks() {
  const free = Object.keys(weightMix).filter((k) => !weightLocks.has(k));
  $$("[data-lock]").forEach((b) => {
    const k = b.dataset.lock, on = weightLocks.has(k);
    b.setAttribute("aria-pressed", on);
    b.setAttribute("aria-label", `${on ? "Unlock" : "Lock"} ${factorName(k)}`);
    b.title = on ? "Locked: keeps its number while the others move. Click to unlock" : "Lock: keeps its number while the others move";
    b.innerHTML = `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5" fill="${on ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.4"/><path d="${on ? "M5 7V5a3 3 0 0 1 6 0v2" : "M5 7V4.5a3 3 0 0 1 5.8-1.1"}" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  });
  $$("[data-w]").forEach((r) => { r.disabled = weightLocks.has(r.dataset.w) || free.length < 2; });
  $("#lockNote").textContent = free.length < 2 && weightLocks.size ? "Unlock one more to move anything: the five must add up to 100%." : "";
}
function settingsShown() {
  const num = (v) => (String(v).trim() === "" ? null : Math.round(Number(v) * 1e6) / 1e6), set = (a) => [...a].sort();
  return { base: $("#sBase").value, rf: num($("#sRf").value), bench: $("#sBench").value.trim().toUpperCase() || "SPY",
    w: $$("[data-w]").map((r) => Number(r.value)), tg: $$("[data-tgt]").map((i) => num(i.value)), core: num($("#sCore").value),
    regions: set($$("[data-region]").filter((i) => i.checked).map((i) => i.dataset.region)),
    tiles: set($$("[data-tile]").filter((i) => i.checked).map((i) => i.dataset.tile)),
    email: $("#sEmail").value.trim(), emailOn: $("#sEmailOn").checked, taxRes: $("#sTaxRes").value, copyDir: $("#sBackupCopy").value.trim(), privacy: $("#sAiPrivacy").checked,
    maxHold: num($("#sMaxHold").value), fees: ["#sFeeFixed", "#sFeePct", "#sFeeFx", "#sFeeDrag"].map((id) => num($(id).value || 0)), basis: $("#basisSeg .on")?.dataset.basis || "fixed" };
}
function settingsSaved() {
  const s = state.meta.settings, num = (v) => Math.round(Number(v) * 1e6) / 1e6;
  return { base: s.base_currency, rf: num((s.risk_free_rate * 100).toFixed(2)), bench: s.benchmark,
    w: Object.values(wholeShares(s.weights)), tg: Object.values(s.targets).map(num), core: num(s.core_target),
    regions: [...(s.regions || state.meta.regions)].sort(), tiles: [...s.dashboard_tiles].sort(),
    email: s.alert_email || "", emailOn: !!s.email_alerts, taxRes: s.tax_residence || "", copyDir: s.backup_copy_dir || "", privacy: !!s.ai_privacy,
    maxHold: num(s.max_holding ?? 10), fees: [s.costs?.fixed || 0, (s.costs?.pct || 0) * 100, (s.costs?.fx_pct || 0) * 100, (s.costs?.max_drag ?? 0.01) * 100].map(num), basis: s.score_basis || "fixed" };
}
// How value, quality and growth are scored: on one fixed scale for every company, or against the stock's own sector
const BASIS_INFO = "Fixed thresholds: every company meets the same limits (a P/E of 15 scores the same for a bank and a software company). "
  + "Within the sector: each of the three becomes the share of the other stocks in its sector, from every market in the list, that it beats "
  + "on the fixed-threshold score, so a bank is compared with banks. Momentum and calm stay on the fixed scale. Research shows both.";
function setBasis(b) {
  $$("#basisSeg button").forEach((x) => { x.classList.toggle("on", x.dataset.basis === b); x.setAttribute("aria-checked", x.dataset.basis === b); });
}
$$("#basisSeg button").forEach((x) => x.onclick = () => { setBasis(x.dataset.basis); markUnsaved(); });
$("#sBasisInfo").innerHTML = infoIcon(BASIS_INFO);
function markUnsaved() {
  const dirty = JSON.stringify(settingsShown()) !== JSON.stringify(settingsSaved()), msg = $("#settingsMsg");
  $(".save-card").classList.toggle("dirty", dirty);
  $("#btnDiscard").classList.toggle("hidden", !dirty);
  if (dirty) msg.textContent = "Unsaved changes";
  else if (!/^Saved/.test(msg.textContent)) msg.textContent = "No unsaved changes";
}
$("#view-settings").addEventListener("input", markUnsaved);
$("#view-settings").addEventListener("change", markUnsaved);
$("#btnDiscard").onclick = () => { $("#settingsMsg").textContent = ""; loadSettings(true); toast("Changes discarded"); };
// Says whether email can go out at all (the mail server is in .env) and whether it's on
// The line under the address shows only a test's result
function renderEmailStatus(note) {
  $("#emailStatus").textContent = note || "";
}
// The address and test only matter while the switch is on
function emailSwitched() {
  const on = $("#sEmailOn").checked;
  $(".email-row").classList.toggle("off", !on);
  $("#sEmail").disabled = $("#btnTestEmail").disabled = !on;
}
$("#sEmailOn").onchange = () => { emailSwitched(); renderEmailStatus(); if ($("#sEmailOn").checked && !$("#sEmail").value) $("#sEmail").focus(); };
$("#btnTestEmail").onclick = async () => {
  const to = $("#sEmail").value.trim(), b = $("#btnTestEmail");
  if (!to) return toast("Enter the address to send to.");
  b.disabled = true; renderEmailStatus(`Sending a test email to ${to}…`);
  try { await api("/api/email/test", { method: "POST", body: { to } }); renderEmailStatus(`Test sent to ${to}. Not there in a minute? Look in spam.`); }
  catch (err) { renderEmailStatus(err.message); }
  finally { b.disabled = false; }
};
// Ticks you haven't saved yet are kept when a custom tile is added or removed
function renderTileChoices(shown) {
  $("#tileChoices").innerHTML = state.meta.tiles.map((t) => `<label title="${esc(t.ticker)}"><input type="checkbox" name="tile" value="${esc(t.ticker)}" data-tile="${esc(t.ticker)}" ${shown.has(t.ticker) ? "checked" : ""}> ${esc(t.name)}${t.custom ? ` <button class="rm" data-rmtile="${esc(t.ticker)}" title="Remove this custom tile">×</button>` : ""}</label>`).join("");
  $$("[data-rmtile]").forEach((b) => b.onclick = async (e) => {
    e.preventDefault(); // inside a label: don't tick the box
    const ticked = new Set($$("[data-tile]").filter((i) => i.checked).map((i) => i.dataset.tile));
    try { tilesChanged(await api(`/api/tiles/${encodeURIComponent(b.dataset.rmtile)}`, { method: "DELETE" }), ticked); toast("Tile removed"); }
    catch (err) { toast(err.message); }
  });
}
function tilesChanged(r, ticked) {
  state.meta.tiles = r.tiles;
  state.meta.settings.custom_tiles = r.settings.custom_tiles; state.meta.settings.dashboard_tiles = r.settings.dashboard_tiles;
  const known = new Set(r.tiles.map((t) => t.ticker));
  renderTileChoices(new Set([...ticked].filter((t) => known.has(t)))); // a removed tile drops out; a new one arrives ticked
  markUnsaved();
}
$("#btnAddTile").onclick = async () => {
  const ticker = $("#ctTicker").value.trim();
  if (!ticker) return toast("Enter a Yahoo symbol.");
  const btn = $("#btnAddTile"), ticked = new Set($$("[data-tile]").filter((i) => i.checked).map((i) => i.dataset.tile));
  btn.disabled = true; $("#ctMsg").textContent = `Checking ${ticker.toUpperCase()} on Yahoo…`;
  try {
    const r = await api("/api/tiles", { method: "POST", body: { ticker, name: $("#ctName").value } });
    const added = r.tiles.find((t) => t.custom && !state.meta.tiles.some((x) => x.ticker === t.ticker));
    tilesChanged(r, new Set([...ticked, ...(added ? [added.ticker] : [])]));
    $("#ctTicker").value = ""; $("#ctName").value = "";
    $("#ctMsg").textContent = added ? `Added "${added.name}". It's on the dashboard now.` : "";
  } catch (err) { $("#ctMsg").textContent = err.message; }
  finally { btn.disabled = false; }
};
["#ctTicker", "#ctName"].forEach((id) => $(id).onkeydown = (e) => { if (e.key === "Enter") $("#btnAddTile").click(); });
$("#btnBalanced").onclick = () => { weightMix = Object.fromEntries(Object.keys(weightMix).map((k) => [k, 20])); weightLast = { ...weightMix }; weightLocks.clear(); showWeights(); showLocks(); markUnsaved(); };
// The sidebar's status icons: lit green when a service is in use, greyed when it isn't. The logos are files in
// frontend/icons, so the real ones can replace the stand-ins without touching the code.
const statusIcon = (on, img, alt, tip) => `<span class="st ${on ? "on" : "off"}" role="img" aria-label="${esc(tip)}" data-tip="${esc(tip)}" data-icon="${esc(alt)}"><i style="--icon: url('/static/icons/${img}')"></i></span>`;
const currencySymbol = (code) => {
  try { return new Intl.NumberFormat("en", { style: "currency", currency: code }).formatToParts(0).find((x) => x.type === "currency").value; }
  catch { return code; }
};
function aiStatus(a) {
  const tip = a?.on ? `AI: ${a.model} via ${a.server}${a.thinking === "off" ? ", thinking off" : a.thinking === "on" ? ", thinking on" : ["low", "medium", "high"].includes(a.thinking) ? `, thinking ${a.thinking}` : ""}. Writes research briefs and reads screener questions.`
    : a?.problem ? `AI isn't set up: ${a.problem}` : "AI is off. Set AI_PROVIDER in .env (see .env.example) for AI-written briefs.";
  // A click opens Ask ClearYieldAI, where the model answers questions with the app's tools
  return `<span class="st txt ai ${a?.on ? "on" : "off"}" role="button" tabindex="0" data-goto="ask" aria-label="${esc(tip)} Opens Ask ClearYieldAI." data-tip="${esc(tip)} Click to ask it a question." data-icon="AI">AI</span>`;
}
// The quote icon shows one of these at random on each hover, never the same twice in a row.
const QUOTES = [
  "“The greatest wealth is to live content with little.” Plato",
  "“The love of money is the metropolis of all evils.” Diogenes",
  "“Nothing is enough for the man to whom enough is too little.” Epicurus",
  "“Misers have not got wealth; wealth has got them.” Bion of Borysthenes",
  "“It is not the man who has too little, but the man who craves more, that is poor.” Seneca",
  "“Wealth is the slave of a wise man, the master of a fool.” Seneca",
  "“Not to be greedy is wealth; not to be a compulsive buyer is income.” Cicero",
  "“Endless money is the sinews of war.” Cicero",
  "“Money amassed either serves us or rules us.” Horace",
  "“The love of money grows as the money itself grows.” Juvenal",
  "“Money alone rules all things.” Publilius Syrus",
  "“Time is money.” Benjamin Franklin",
  "“That man is the richest whose pleasures are the cheapest.” Thoreau",
  "“Price is what you pay. Value is what you get.” Warren Buffett",
];
const QUOTE = QUOTES[0];
const nextQuote = (el) => {
  const others = QUOTES.filter((q) => q !== el.dataset.tip);
  const q = others[Math.floor(Math.random() * others.length)];
  el.dataset.tip = q; el.setAttribute("aria-label", q);
};
function renderModeBadge() {
  const m = state.meta, cur = m.settings.base_currency;
  $("#modeBadge").innerHTML = `<div class="status">
    ${statusIcon(!m.demo, "column.svg", "Yahoo Finance", `${m.demo ? "Demo data: made-up prices, Yahoo Finance is off." : "Prices: live from Yahoo Finance."} Click to open Yahoo Finance (the stock's page when you're on one).`).replace('class="st ', 'class="st yahoo ').replace('role="img"', 'role="link" tabindex="0"')}
    <span class="st cur" role="button" tabindex="0" data-currency="${esc(cur)}" aria-label="Base currency: ${esc(cur)}. Opens the currency converter." data-tip="Base currency: ${esc(cur)}. Every total is shown in it; change it in Settings. Click to convert between currencies.">${esc(currencySymbol(cur))}</span>
    ${aiStatus(m.aiInfo)}
    <span class="st quote" tabindex="0" aria-label="${esc(QUOTE)}" data-tip="${esc(QUOTE)}"><i style="--icon: url('/static/icons/owl.svg')"></i></span>
  </div>`;
  const icon = $("#modeBadge .st.cur");
  icon.onclick = openConverter;
  icon.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openConverter(); } };
  $("#modeBadge .st.ai").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); show("ask"); } };
  // The Yahoo mark opens Yahoo Finance in a new tab: the open stock's page when on Research, else the front page
  const yahoo = $("#modeBadge .st.yahoo");
  const openYahoo = () => {
    const onStock = !$("#view-research").classList.contains("hidden") && state.ticker;
    window.open(onStock ? `https://finance.yahoo.com/quote/${encodeURIComponent(state.ticker)}/` : "https://finance.yahoo.com/", "_blank", "noopener,noreferrer");
  };
  yahoo.onclick = openYahoo;
  yahoo.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openYahoo(); } };
}
// The converter: today's rate between two currencies, from the same rates the portfolio uses. Every currency in use
// can be picked; each box searches as you type, by code, name or country ("yen", "JPY", "Japanese"). It starts from
// your base currency to the dollar, and remembers the last pair.
const currencies = () => state.meta?.currencies || { EUR: "Euro", USD: "US dollar" };
const currencyLabel = (c) => `${c} — ${currencies()[c] || c}`;
function currencyOf(text) {
  const all = currencies(), t = String(text || "").trim(), code = t.slice(0, 3).toUpperCase();
  if (all[code] && (t.length === 3 || t.slice(3, 6) === " — ")) return code;
  const hits = Object.entries(all).filter(([c, n]) => `${c} ${n}`.toLowerCase().includes(t.toLowerCase()));
  return t && hits.length === 1 ? hits[0][0] : null;  // one match for words typed, e.g. "yen"
}
function openConverter() {
  const base = state.meta?.settings?.base_currency || "EUR";
  let pair; try { pair = JSON.parse(localStorage.getItem("fxPair")); } catch { pair = null; }
  const [from0, to0] = Array.isArray(pair) && pair.every((c) => currencies()[c]) ? pair : [base, base === "USD" ? "EUR" : "USD"];
  modal(`<h3>Currency converter</h3>
    <div class="form-row conv">
      <label>Amount<input type="number" id="cvAmount" value="1000" min="0" step="any"></label>
      <label>From<input id="cvFrom" class="cv-cur" role="combobox" aria-autocomplete="list" value="${esc(currencyLabel(from0))}" autocomplete="off" spellcheck="false" placeholder="Type to search"></label>
      <button type="button" class="btn ghost sm" id="cvSwap" title="Swap">⇄</button>
      <label>To<input id="cvTo" class="cv-cur" role="combobox" aria-autocomplete="list" value="${esc(currencyLabel(to0))}" autocomplete="off" spellcheck="false" placeholder="Type to search"></label>
      <button type="button" class="btn" id="cvGo">Convert</button>
    </div>
    <div id="cvOut" class="conv-out"></div>
    <div class="modal-actions"><span class="muted sm">Today's rate from Yahoo, as the portfolio uses. Your bank or broker will add its own margin.</span><button class="btn ghost" data-close>Close</button></div>`);
  let asked = 0;
  const run = async () => {
    const from = currencyOf($("#cvFrom").value), to = currencyOf($("#cvTo").value), amount = Number($("#cvAmount").value), out = $("#cvOut"), mine = ++asked;
    if (!from || !to) { out.innerHTML = `<span class="muted">Choose the currency to convert ${!from ? "from" : "to"}: type part of its name or code, then pick it in the list.</span>`; return; }
    $("#cvFrom").value = currencyLabel(from); $("#cvTo").value = currencyLabel(to);
    try { localStorage.setItem("fxPair", JSON.stringify([from, to])); } catch { /* kept for this visit */ }
    if (!(amount >= 0)) { out.innerHTML = `<span class="muted">Enter an amount.</span>`; return; }
    try {
      const r = await api(`/api/fx?src=${from}&dst=${to}`);
      if (mine !== asked) return;  // a newer choice is already on its way
      out.innerHTML = `<div class="conv-big">${money(amount, from)} = <b>${money(amount * r.rate, to)}</b></div>
        <div class="muted sm">1 ${from} = ${num(r.rate, r.rate < 0.1 ? 6 : 4)} ${to} · 1 ${to} = ${num(1 / r.rate, 1 / r.rate < 0.1 ? 6 : 4)} ${from}${r.stale ? " · Yahoo isn't answering, so this is the last rate it gave" : ""}</div>`;
    } catch (e) { if (mine === asked) out.innerHTML = `<span class="muted">${esc(e.message)}</span>`; }
  };
  // Converts on the button or Enter; swapping converts straight away
  $("#cvGo").onclick = run;
  $("#cvAmount").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); run(); } };
  const options = Object.entries(currencies()).map(([c, n]) => ({ value: currencyLabel(c), code: c, label: n }));
  $$(".cv-cur").forEach((i) => suggest(i, options, run));
  // Clicking a currency box clears it, so the whole list shows and typing searches it; leaving it empty puts it back
  $$(".cv-cur").forEach((i) => {
    i.onfocus = () => { i.dataset.was = i.value; i.value = ""; };
    i.onblur = () => { if (!i.value.trim()) i.value = i.dataset.was || ""; };
    i.onchange = () => { if (currencyOf(i.value)) run(); };
  });
  $("#cvSwap").onclick = () => { const f = $("#cvFrom").value; $("#cvFrom").value = $("#cvTo").value; $("#cvTo").value = f; run(); };
  run(); $("#cvAmount").select();
}
$("#btnSaveSettings").onclick = async () => {
  if ($("#sRf").value.trim() === "") return toast("Enter a risk-free rate.");
  const core = Number($("#sCore").value);
  if ($("#sCore").value.trim() === "" || !(core >= 0 && core <= 100)) return toast("The core target is a percentage from 0 to 100.");
  if (!$$("[data-w]").some((r) => Number(r.value) > 0)) return toast("Give at least one factor some weight.");
  const w = Object.fromEntries($$("[data-w]").map((r) => [r.dataset.w, Number(r.value)]));
  const tot = Object.values(w).reduce((a, b) => a + b, 0) || 1;
  const body = { weights: Object.fromEntries(Object.entries(w).map(([k, v]) => [k, v / tot])), base_currency: $("#sBase").value,
    risk_free_rate: Number($("#sRf").value) / 100, benchmark: $("#sBench").value.trim().toUpperCase() || "SPY",
    targets: Object.fromEntries($$("[data-tgt]").map((i) => [i.dataset.tgt, Number(i.value)])),
    dashboard_tiles: $$("[data-tile]").filter((i) => i.checked).map((i) => i.dataset.tile),
    core_target: Number($("#sCore").value), regions: $$("[data-region]").filter((i) => i.checked).map((i) => i.dataset.region) };
  if (!body.regions.length) return toast("Follow at least one region.");
  Object.assign(body, { alert_email: $("#sEmail").value.trim(), email_alerts: $("#sEmailOn").checked, backup_copy_dir: $("#sBackupCopy").value.trim(), ai_privacy: $("#sAiPrivacy").checked });
  const maxHold = Number($("#sMaxHold").value);
  if (!(maxHold >= 1 && maxHold <= 100)) return toast("The most in one holding is a percentage from 1 to 100.");
  Object.assign(body, { score_basis: $("#basisSeg .on")?.dataset.basis || "fixed", max_holding: maxHold, costs: { fixed: Number($("#sFeeFixed").value || 0), pct: Number($("#sFeePct").value || 0) / 100,
    fx_pct: Number($("#sFeeFx").value || 0) / 100, max_drag: Number($("#sFeeDrag").value || 1) / 100 } });
  const copyBefore = state.meta.settings.backup_copy_dir || "";
  // Saved only once chosen, so "not chosen" stays visible to the first-run checklist
  if ($("#sTaxRes").value || state.meta.settings.tax_residence) body.tax_residence = $("#sTaxRes").value;
  if (body.email_alerts && !body.alert_email) return toast("Enter the email address to send alerts to.");
  if (body.alert_email && !$("#sEmail").checkValidity()) return toast("The alert email must be an address such as name@example.com.");
  const regionsBefore = (state.meta.settings.regions || []).join();
  state.meta.settings = await api("/api/settings", { method: "POST", body });
  if (state.meta.settings.regions.join() !== regionsBefore) {  // other regions: other markets and countries to offer
    state.meta = await api("/api/meta"); renderMarketChoices(); state.opp = null; cmpBaseLabel();
  } else if ((state.meta.settings.backup_copy_dir || "") !== copyBefore) {
    state.meta = await api("/api/meta");  // whether the copy to the new folder worked
  }
  $("#settingsMsg").textContent = "Saved"; renderModeBadge(); loadSettings(); toast("Settings saved");
};
$("#btnClearCache").onclick = async () => { await api("/api/cache/clear", { method: "POST" }); toast("Everything will refresh on its next use"); };

// The folder picker: the app's own panel over the folders on this computer (GET /api/folders), so it opens at once
// and matches the theme. Drives and the usual places on the left, the folder's subfolders on the right; a click opens a
// folder, "Use this folder" takes the one shown.
const FP_ICON = {
  folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2H19.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" fill="currentColor"/></svg>',
  drive: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="7" width="18" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="17" cy="12" r="1.3" fill="currentColor"/></svg>',
};
async function pickFolder({ title, start }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; closeModal(); $("#modalCard").classList.remove("fp-card"); resolve(v); } };
    modal(`<div class="fp">
      <div class="fp-head"><h3>${esc(title)}</h3><button type="button" class="btn ghost sm" data-fp-cancel aria-label="Close">✕</button></div>
      <div class="fp-bar"><button type="button" class="btn ghost sm" id="fpUp" title="Up one folder" aria-label="Up one folder">↑</button><div class="fp-crumbs" id="fpCrumbs"></div></div>
      <div class="fp-body"><nav class="fp-places" id="fpPlaces" aria-label="Drives and places"></nav><div class="fp-list" id="fpList" aria-label="Folders"></div></div>
      <div class="fp-new hidden" id="fpNewRow"><input id="fpNewName" name="fp-new" placeholder="Name of the new folder" maxlength="120"><button type="button" class="btn sm" id="fpNewMake">Make it</button><button type="button" class="btn ghost sm" id="fpNewCancel">Cancel</button></div>
      <div class="fp-foot"><button type="button" class="btn ghost" id="fpNew">New folder</button><span class="muted sm fp-chosen" id="fpChosen"></span><button type="button" class="btn ghost" data-fp-cancel>Cancel</button><button type="button" class="btn" id="fpUse" disabled>Use this folder</button></div>
    </div>`);
    $("#modalCard").classList.add("fp-card");
    $("#modal").onclick = (e) => { if (e.target === $("#modal")) finish(null); };
    $$("[data-fp-cancel]").forEach((b) => { b.onclick = () => finish(null); });
    let here = "";
    const show = async (path) => {
      $("#fpList").innerHTML = '<div class="muted sm fp-empty">Opening…</div>';
      let d;
      try { d = await api(`/api/folders?path=${encodeURIComponent(path)}`); }
      catch (e) { $("#fpList").innerHTML = `<div class="sm down fp-empty">${esc(e.message)}</div>`; return; }
      here = d.path;
      $("#fpPlaces").innerHTML = d.places.map((p) => `<button type="button" class="fp-place${here && here.toLowerCase().startsWith(p.path.toLowerCase()) && (p.kind === "drive" ? here.length <= p.path.length : true) ? " on" : ""}" data-path="${esc(p.path)}">${FP_ICON[p.kind === "drive" ? "drive" : "folder"]}<span>${esc(p.name)}${p.note && p.note !== "this computer" ? `<small>${esc(p.note)}</small>` : ""}</span></button>`).join("");
      // The path as steps: each one goes back there
      const parts = here ? here.split(/[\\/]/).filter(Boolean) : [];
      $("#fpCrumbs").innerHTML = !here ? '<span class="muted sm">Choose a drive or a place</span>'
        : parts.map((name, i) => { const to = parts.slice(0, i + 1).join("\\") + (i === 0 ? "\\" : ""); return `<button type="button" class="fp-crumb" data-path="${esc(to)}">${esc(name)}</button>`; }).join('<span class="fp-sep">›</span>');
      $("#fpList").innerHTML = !here ? '<div class="muted sm fp-empty">Pick a drive or place on the left. A USB drive or another disk keeps the copy safe if this one fails.</div>'
        : d.folders.length ? d.folders.map((f) => `<button type="button" class="fp-row" data-path="${esc(f.path)}">${FP_ICON.folder}<span>${esc(f.name)}</span></button>`).join("")
        : '<div class="muted sm fp-empty">No folders inside. Use this one, or make a new folder in it.</div>';
      $("#fpUp").disabled = !here; $("#fpUse").disabled = !here; $("#fpNew").disabled = !here;
      $("#fpChosen").textContent = here;
      $$("#modalCard [data-path]").forEach((b) => { b.onclick = () => show(b.dataset.path); });
      $("#fpUp").onclick = () => show(d.parent || "");
      $("#fpList .fp-row")?.focus({ preventScroll: true });
    };
    $("#fpUse").onclick = () => finish(here);
    const newRow = (on) => { $("#fpNewRow").classList.toggle("hidden", !on); if (on) { $("#fpNewName").value = ""; $("#fpNewName").focus(); } };
    $("#fpNew").onclick = () => newRow(true);
    $("#fpNewCancel").onclick = () => newRow(false);
    const make = async () => {
      try { const r = await api("/api/folders", { method: "POST", body: { path: here, name: $("#fpNewName").value } }); newRow(false); await show(r.path); }
      catch (e) { toast(e.message); }
    };
    $("#fpNewMake").onclick = make;
    $("#fpNewName").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); make(); } else if (e.key === "Escape") { e.stopPropagation(); newRow(false); } };
    $("#modalCard").onkeydown = (e) => { if (e.key === "Escape") finish(null); else if (e.key === "Backspace" && e.target.tagName !== "INPUT" && here) { e.preventDefault(); $("#fpUp").click(); } };
    show(start || "");
  });
}
$("#btnBrowseCopy").onclick = async () => {
  const folder = await pickFolder({ title: "Choose a second folder for the backups", start: $("#sBackupCopy").value.trim() });
  if (folder) { $("#sBackupCopy").value = folder; markUnsaved(); toast("Save to start copying backups there"); }
};
$("#btnRestore").onclick = () => $("#restoreFile").click();
$("#restoreFile").onchange = async (e) => {
  const file = e.target.files[0]; e.target.value = "";
  if (!file) return;
  let backup;
  try { backup = JSON.parse(await file.text()); } catch { return toast("That file isn't a ClearYield backup."); }
  const n = (k) => (Array.isArray(backup[k]) ? backup[k].length : 0);
  if (!confirm(`Replace everything in the app with this backup? It has ${n("transactions") + n("holdings")} transactions, ${n("journal")} journal entries, ${n("alerts")} alerts and ${n("watchlist")} watchlist items.`)) return;
  try { const r = await api("/api/backup/restore", { method: "POST", body: backup }); toast("Backup restored"); try { sessionStorage.setItem("restoredNote", `Backup restored. What was here before is saved in the backups folder as ${r.before}.`); } catch {} setTimeout(() => location.reload(), 600); }
  catch (err) { toast(err.message); }
};

/* ---------------------------------------------------------------- info tooltips */
(() => {
  const tip = document.createElement("div");
  tip.id = "tooltip"; tip.setAttribute("role", "tooltip"); tip.className = "hidden";
  document.body.appendChild(tip);
  let current = null;
  const show = (el) => {
    if (el !== current && el.classList.contains("quote")) nextQuote(el);
    current = el; tip.textContent = el.dataset.tip; tip.classList.remove("hidden");
    const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
    const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8);
    const below = r.bottom + 8 + h < innerHeight;
    tip.style.left = `${left}px`; tip.style.top = `${below ? r.bottom + 8 : r.top - h - 8}px`;
  };
  const hide = () => { current = null; tip.classList.add("hidden"); };
  document.addEventListener("mouseover", (e) => { const el = e.target.closest("[data-tip]"); if (el) show(el); });
  document.addEventListener("mouseout", (e) => { if (e.target.closest("[data-tip]") && !e.relatedTarget?.closest?.("[data-tip]")) hide(); });
  document.addEventListener("focusin", (e) => { if (e.target.matches?.("[data-tip]")) show(e.target); });
  document.addEventListener("focusout", (e) => { if (e.target.matches?.("[data-tip]")) hide(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hide(); });
  // While scrolling, the tip follows its icon, and goes once the icon is off screen or gone
  addEventListener("scroll", () => {
    if (!current) return;
    const r = current.getBoundingClientRect();
    if (!current.isConnected || r.bottom < 0 || r.top > innerHeight) hide(); else show(current);
  }, true);
})();

/* ---------------------------------------------------------------- theme */
// Dark, navy, light, or whatever the computer uses (navy when it's dark). The page's colours follow at once; charts
// are redrawn with the new ones.
const THEMES = ["dark", "navy", "light", "system"];
const savedTheme = () => { try { const t = localStorage.getItem("theme"); return THEMES.includes(t) ? t : "navy"; } catch { return "navy"; } };
const lightQuery = matchMedia("(prefers-color-scheme: light)");
function applyTheme() {
  const choice = savedTheme();
  const t = choice === "system" ? (lightQuery.matches ? "light" : "navy") : choice;
  $$("#themeSeg button").forEach((b) => b.classList.toggle("on", b.dataset.theme === choice));
  if (document.documentElement.dataset.theme === t) return;
  document.documentElement.dataset.theme = t;
  Chart.defaults.color = C("--muted"); Chart.defaults.borderColor = C("--line");
  for (const ch of Object.values(state.charts)) {
    for (const sc of Object.values(ch.options.scales || {})) {
      if (sc.grid) sc.grid.color = C("--line");
      if (sc.angleLines) sc.angleLines.color = C("--line");
    }
    if (ch.config.type === "doughnut") ch.data.datasets.forEach((d) => { d.borderColor = C("--panel"); });
    ch.update("none");
  }
  // A chart drawn while its page is hidden has no width, so Research is redrawn when it's next shown
  if (state.stock) { if ($("#view-research").classList.contains("hidden")) state.redrawResearch = true; else redrawResearch(); }
}
function redrawResearch() {
  state.redrawResearch = false;
  renderHeader(state.stock); renderPrice(state.stock); renderFactors(state.stock); renderFin(state.stock);
}
$$("#themeSeg button").forEach((b) => b.onclick = () => {
  try { localStorage.setItem("theme", b.dataset.theme); } catch { /* not remembered, but still applied */ }
  applyTheme();
});
lightQuery.addEventListener("change", applyTheme);
applyTheme();

// The Screener's markets and countries come from the regions you follow, so they're built again when that changes
function renderMarketChoices() {
  const m = state.meta;
  $("#scrMarkets").innerHTML = m.markets.map((x) => `<label><input type="checkbox" name="scrMarket" value="${esc(x)}" ${x !== "Crypto" ? "checked" : ""}> ${esc(x)}</label>`).join("");
  const groups = Object.entries(m.countryGroups || {}).filter(([, cs]) => cs.some((c) => Object.values(m.countries).flat().includes(c)));
  $("#fCountry").innerHTML = '<option value="">Any</option>' + groups.map(([g]) => `<option value="${esc(g)}">${esc(g)} (all)</option>`).join("")
    + Object.entries(m.countries).map(([r, cs]) => `<optgroup label="${esc(r)}">${cs.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("")}</optgroup>`).join("");
}

/* ---------------------------------------------------------------- boot */
(async function boot() {
  state.meta = await api("/api/meta");
  cmpBaseLabel();
  const m = state.meta;
  renderModeBadge();
  checkFiredAlerts(); setInterval(checkFiredAlerts, 60000);
  watchBackground();
  renderMarketChoices();
  $("#bStrat").innerHTML = Object.entries(m.strategies).map(([k, v]) => `<option value="${k}" ${k === "dca" ? "selected" : ""}>${v.label}</option>`).join("");
  $("#aKind").innerHTML = Object.entries(m.alertKinds).map(([k, v]) => `<option value="${k}">${v}</option>`).join("");
  const route = () => {
    const [view, arg] = location.hash.slice(1).split("/");
    if (view === "research" && arg) openStock(decodeURIComponent(arg));
    else if (view === "portfolio" && $("#view-portfolio").classList.contains("hidden") === false && arg) setPfTab(arg);  // a tab of the page already open
    else show(view === "scorecheck" || (view && document.getElementById(`view-${view}`)) ? (view === "portfolio" && arg ? `portfolio/${arg}` : view) : "dashboard", false);
  };
  window.addEventListener("hashchange", () => { if (document.activeElement !== $("#globalSearch")) $("#globalSearch").value = ""; $("#modal").classList.add("hidden"); route(); });  // Back never leaves a pop-up over the next page
  route();
})();
// After a restore the page reloads: say where what it replaced was saved
try { const n = sessionStorage.getItem("restoredNote"); if (n) { sessionStorage.removeItem("restoredNote"); setTimeout(() => toast(n), 800); } } catch {}
// AI privacy: what the switch means, said beside it, and where Ask's data goes
function privacySwitched() {
  const a = state.meta?.aiInfo, on = $("#sAiPrivacy").checked;
  $("#privacyNote").textContent = (on ? "On: questions like \"how much have I made\" are answered in percentages." : "Off: the AI sees your amounts when a question needs them.")
    + (a?.on ? ` Ask uses ${a.model} on ${a.server}.` : "");
}
$("#sAiPrivacy").addEventListener("change", () => { privacySwitched(); markUnsaved(); });
