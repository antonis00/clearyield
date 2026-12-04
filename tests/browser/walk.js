// Walks every screen in Chrome with real clicks. Run through tests/run_all.py, which starts a server with its own database.
// Usage: node walk.js <base> <outDir> <live|demo>
const { chromium } = require("playwright-core");
const fs = require("fs");
const [BASE, OUT, MODE] = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
let pass = 0, fail = 0;
const expect = (name, ok, extra = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra !== "" ? " :: " + String(extra).slice(0, 170) : ""}`); };
const SLOW = process.env.CI ? 400000 : 150000;
// GitHub's machine is slower: the fixed waits are longer there (GitHub sets CI)
const slower = (pg) => { if (process.env.CI) { const wait = pg.waitForTimeout.bind(pg); pg.waitForTimeout = (ms) => wait(ms * 2.5); } return pg; };

(async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true, bypassCSP: true });  // the test tool evaluates its waits as text, which the page's policy forbids
  const p = slower(await ctx.newPage());
  const errs = [], http = [], expected404 = /NOSUCHTICKER|stock\/VWCE\?/;
  p.on("pageerror", (e) => errs.push(e.message));
  p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push("console: " + m.text()); });
  let refusalExpected = null; // a step that provokes an error on purpose names the request here
  p.on("response", (r) => { const u = r.url(); if (u.startsWith(BASE) && r.status() >= 400 && !u.endsWith("favicon.ico") && !expected404.test(u) && !(refusalExpected && refusalExpected.test(u))) http.push(`${r.status()} ${u.replace(BASE, "/")}`); });
  let dialogAnswer = null;
  p.on("dialog", (d) => (d.type() === "prompt" ? d.accept(dialogAnswer ?? "") : d.accept()));
  // A screen in the menu is clicked there; one inside a place (Compare, Opportunities, Simulate, Score check) through
// its place and then the sub-tab, as a person would
const NAV_GROUP = { backtest: "portfolio", compare: "research", opportunities: "screener", scorecheck: "screener" };
const nav = async (v) => {
  if (NAV_GROUP[v]) { await p.click(`#nav [data-view="${NAV_GROUP[v]}"]`); await p.waitForTimeout(250); await p.click(`#subnav [data-route="${v}"]`); }
  else await p.click(`#nav [data-view="${v}"]`);
  await p.waitForTimeout(350);
};
// Portfolio's tabs: each card lives on one
const pfTab = async (t) => { await p.click(`#subnav [data-route="portfolio/${t}"]`); await p.waitForTimeout(300); };
  // Saving settings waits for the save itself, not a fixed time: the server may still be loading what the last page asked for
  const saveSettings = async () => {
    await Promise.all([p.waitForResponse((r) => r.url().endsWith("/api/settings") && r.request().method() === "POST", { timeout: SLOW }), p.click("#btnSaveSettings")]);
    await p.waitForTimeout(200);
  };
  const txt = (s) => p.evaluate((x) => document.querySelector(x)?.innerText?.replace(/\s+/g, " ").trim() ?? null, s);
  const shot = (n) => p.screenshot({ path: `${OUT}/${MODE}_${n}.png`, fullPage: true });
  const canvasDrawn = (s) => p.evaluate((x) => { const c = document.querySelector(x); if (!c) return false; const d = c.getContext("2d")?.getImageData(0, 0, c.width, c.height).data; if (!d) return true; for (let i = 3; i < d.length; i += 4) if (d[i]) return true; return false; }, s);
  const research = async (t) => { await p.fill("#globalSearch", ""); await p.evaluate((x) => { location.hash = `#research/${encodeURIComponent(x)}`; }, t); await p.waitForFunction((x) => { const e = document.querySelector("#researchEmpty"); if (e && !e.classList.contains("hidden") && e.textContent.trim()) return true; return document.querySelector("#rSym")?.textContent === x && document.querySelector("#researchBody").style.opacity === "1" && !document.querySelector("#newsList .spinner"); }, t, { timeout: SLOW }); await p.waitForTimeout(600); };

  // Live: a non-USD base exercises the currency conversions, and two regions keep the run light on Yahoo: every run
  // starts with an empty cache, and downloading all 400 symbols each time gets the computer refused for a while.
  // Set before the first page, whose dashboard would otherwise start scoring every region. Demo covers them all.
  // BASE ends in a slash, so the address is built with URL: `${BASE}/api/...` made "//api/settings", which isn't the
  // route, and every live run quietly followed all five regions and downloaded every stock. It stops at once now.
  if (MODE === "live") {
    const set = await p.request.post(new URL("api/settings", BASE).href, { data: { base_currency: "EUR", regions: ["Europe", "Middle East & Africa"] } });
    const regions = set.ok() ? (await set.json()).regions : null;
    if (JSON.stringify(regions) !== JSON.stringify(["Europe", "Middle East & Africa"])) throw new Error(`live setup: the regions weren't set (${set.status()})`);
  }
  await p.goto(BASE, { waitUntil: "load" }); await p.waitForTimeout(600);
  // Targets that buy stocks as well as funds (the defaults put 80% in funds), so the orders steps have both
  await p.evaluate(async () => { await fetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ targets: { Stocks: 65, ETFs: 30, Crypto: 5 } }) }); });
  await p.reload({ waitUntil: "load" }); await p.waitForTimeout(600);
  await p.reload(); await p.waitForTimeout(600);
  const meta = await p.evaluate(async () => (await fetch("/api/meta")).json());
  expect(`mode is ${MODE}`, meta.demo === (MODE === "demo"), `base ${meta.settings.base_currency}, AI ${meta.ai}`);

  // ---- The first-run checklist: on a fresh app every needed step is open; a step's button goes where it's done; Hide hides it
  await p.waitForFunction(() => document.querySelector("#setupSteps li"), null, { timeout: SLOW });
  const setup = await p.evaluate(() => ({ shown: !document.querySelector("#setupCard").classList.contains("hidden"), left: document.querySelector("#setupLeft").textContent,
    steps: [...document.querySelectorAll("#setupSteps li")].map((li) => ({ key: li.dataset.step, done: li.classList.contains("done"), text: li.innerText })) }));
  expect("dashboard: the first-run checklist lists what to set up", setup.shown && /^0 of 4 done$/.test(setup.left) && setup.steps.length === 6
    && setup.steps.filter((s) => /optional/.test(s.text)).length === 2 && setup.steps.every((s) => !/undefined/.test(s.text)), `${setup.left} | ${setup.steps.map((s) => s.key).join(", ")}`);
  await p.click('[data-setup-go="trade"]'); await p.waitForTimeout(900);
  await p.waitForTimeout(1500);
  const stepLanded = await p.evaluate(() => ({ hash: location.hash, top: document.querySelector("#recordCard").getBoundingClientRect().top, h: innerHeight }));
  expect("dashboard: a checklist step opens where it's done", stepLanded.hash === "#portfolio/records" && stepLanded.top >= 0 && stepLanded.top < stepLanded.h, JSON.stringify(stepLanded));
  await p.goto(`${BASE}#dashboard`, { waitUntil: "load" }); await p.reload();
  await p.waitForFunction(() => !document.querySelector("#setupCard").classList.contains("hidden") && document.querySelector("#setupSteps li"), null, { timeout: SLOW });
  await p.click("#setupHide");
  const hid = await p.waitForFunction(() => document.querySelector("#setupCard").classList.contains("hidden"), null, { timeout: SLOW }).then(() => true, () => false);
  expect("dashboard: the checklist hides", hid, await p.evaluate(async () => JSON.stringify((await (await fetch("/api/setup")).json()).dismissed)));
  await p.evaluate(async () => { await fetch("/api/setup/dismiss", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dismissed: false }) }); });

  // ---- The frame: Ask ClearYieldAI with the app's mark, last and apart at the bottom, by the line; the quote as an icon; a full-width search
  const frame = await p.evaluate(() => {
    const links = [...document.querySelectorAll("nav a")], ask = document.querySelector('nav a[data-view="ask"]');
    const top = document.querySelector("header.top").getBoundingClientRect().width, box = document.querySelector(".searchbox").getBoundingClientRect().width;
    return { ask: ask.innerText.replace("◆", "").trim(), icon: !!ask.querySelector(".nav-mark") && /favicon\.svg$/.test(document.querySelector(".brand img.brand-mark")?.src || ""), last: links[links.length - 1] === ask, gap: ask.getBoundingClientRect().top - links[links.length - 2].getBoundingClientRect().bottom,
             toLine: document.querySelector("#modeBadge").getBoundingClientRect().top - ask.getBoundingClientRect().bottom,
             quote: document.querySelector("#modeBadge .st.quote")?.dataset.tip || "", oldQuote: !!document.querySelector("header .disclaimer"), share: box / top };
  });
  expect("frame: Ask ClearYieldAI with its mark, at the bottom by the line, apart from the rest", frame.ask === "Ask ClearYieldAI" && frame.icon && frame.last && frame.gap > 40 && frame.toLine >= 0 && frame.toLine < 4, JSON.stringify(frame));
  expect("frame: the quote is an icon beside the others, shown on hover", /Plato/.test(frame.quote) && !frame.oldQuote, frame.quote);
  const seen = [];
  for (let i = 0; i < 4; i++) {
    await p.hover("#modeBadge .st.quote"); await p.waitForTimeout(150);
    seen.push(await p.evaluate(() => { const t = document.querySelector("#tooltip"); return t.classList.contains("hidden") ? "" : t.textContent; }));
    await p.mouse.move(700, 450); await p.waitForTimeout(100);
  }
  expect("frame: each hover shows another quote from the pool", seen.every((q) => q && /^“/.test(q)) && seen.every((q, i) => !i || q !== seen[i - 1]), seen.join(" | "));
  expect("frame: the search box takes the top bar's width", frame.share > 0.9, frame.share.toFixed(2));

  // ---- Dashboard
  await nav("dashboard");
  await p.waitForFunction(() => document.querySelectorAll("#macroStrip .mcard").length > 5, null, { timeout: SLOW });
  expect("dashboard: macro strip", (await p.locator("#macroStrip .mcard").count()) >= 10, await p.locator("#macroStrip .mcard").count());
  // A middle click opens the stock in a new tab and leaves this one where it was
  const [tab] = await Promise.all([ctx.waitForEvent("page", { timeout: 15000 }), p.locator("#macroStrip .mcard").first().click({ button: "middle" })]);
  const tile = await p.locator("#macroStrip .mcard").first().getAttribute("data-stock");
  await tab.waitForFunction(() => document.querySelector("#rSym")?.textContent, null, { timeout: SLOW });
  expect("dashboard: middle click opens a new tab", (await tab.evaluate(() => document.querySelector("#rSym").textContent)) === tile && (await p.evaluate(() => location.hash)) !== `#research/${tile}`, tile);
  await tab.close();

  // ---- Research: every kind of asset
  for (const t of (MODE === "live" ? ["AAPL", "AZN.L", "SAP.DE", "QNBK.QA", "2222.SR", "EMAAR.AE", "NBK.KW", "SPY", "BTC-USD", "TSM", "^VIX", "^TASI.SR"] : ["AAPL", "AZN.L", "QNBK.QA", "SPY", "BTC-USD"])) {
    await research(t);
    const r = await p.evaluate(() => ({ price: document.querySelector("#rPrice").textContent, cov: document.querySelector("#rCoverage").textContent, stance: document.querySelector("#rStance").innerText.replace(/\s+/g, " "), charts: document.querySelectorAll("#priceChart canvas").length, stats: document.querySelectorAll("#statGrid > div").length, bad: /undefined|NaN|\[object/.test(document.querySelector("#researchBody").innerText) }));
    if (t === "SPY") { // a fund says why value, quality and growth have no score, instead of a bare "n/a"
      const { gaps, why } = await p.evaluate(() => ({ gaps: [...document.querySelectorAll(".factor .gap")].map((g) => g.textContent), why: document.querySelector("#rStance .info")?.dataset.tip || "" }));
      expect("research: a fund explains its missing factors", gaps.length === 3 && gaps.every((g) => /Doesn't apply to funds/.test(g)) && /momentum and calm/.test(why), gaps[0]);
    }
    expect(`research ${t}`, r.price && r.charts > 0 && r.stats >= 2 && !r.bad, `${r.price} | ${r.stance} | ${r.cov}${r.bad ? " | BAD TEXT" : ""}`);
    if (["AAPL", "SPY"].includes(t)) {  // a stock is ranked within its sector, after the page; a fund isn't
      if (t === "AAPL") await p.waitForFunction(() => /In its sector|too few to rank|being prepared/.test(document.querySelector("#rPeers").innerText), null, { timeout: SLOW });
      const peers = await p.evaluate(() => ({ line: document.querySelector("#rPeers").innerText, factors: [...document.querySelectorAll(".factor .peer")].map((x) => x.innerText).filter(Boolean) }));
      // live runs start with no sector table, so there it's being prepared in the background; demo builds it at once
      const preparing = MODE === "live" && /being prepared/.test(peers.line) && peers.factors.length === 0;
      expect(`research ${t}: ${t === "AAPL" ? "ranked within its sector" : "no sector rank for a fund"}`, t === "AAPL"
        ? (preparing || (/In its sector: the overall score is better than \d+% of \d+ other/.test(peers.line) && peers.factors.length >= 3 && peers.factors.every((x) => /better than \d+% of \d+|too few/.test(x))))
        : (peers.line === "" && peers.factors.length === 0), `${peers.line} | ${peers.factors[0] || ""}`);
      // Ownership: a stock's insiders and institutions, each trade named for what it was; a fund has no such card
      if (t === "AAPL") await p.waitForFunction(() => !/Loading/.test(document.querySelector("#rOwn").innerText), null, { timeout: SLOW });
      const own = await p.evaluate(() => ({ shown: !document.querySelector("#rOwnCard").classList.contains("hidden"), text: document.querySelector("#rOwn").textContent }));
      expect(`research ${t}: ${t === "AAPL" ? "ownership card" : "no ownership card for a fund"}`, t === "AAPL"
        ? (own.shown && /Held by insiders/i.test(own.text) && /Largest institutions/i.test(own.text) && /(Bought|Sold|Award, exercise or gift|No insider trades)/i.test(own.text) && /past 6 months|No insider/.test(own.text) && !/undefined|NaN/.test(own.text))
        : !own.shown, own.text.slice(0, 140));
    }
    if (["AAPL", "SPY", "BTC-USD"].includes(t)) {  // company statements and a DCF only for a company; the neighbour fills the row
      const lay = await p.evaluate(() => ({ cls: document.querySelector("#rTags").innerText, fin: !document.querySelector("#finCard").classList.contains("hidden"), dcf: !document.querySelector("#dcfCard").classList.contains("hidden"),
        statsWide: document.querySelector("#statGrid").closest(".card").getBoundingClientRect().width / document.querySelector("#statGrid").closest(".grid2").getBoundingClientRect().width }));
      const company = t === "AAPL";
      // The advanced tools sit in a fold, closed by default, naming what this asset has
      const fold = await p.evaluate(() => ({ open: document.querySelector("#rAdvanced").open, list: document.querySelector("#rAdvList").textContent,
        inside: ["#dcfCard", "#rOwnCard", "#ptCard"].every((id) => document.querySelector("#rAdvanced").contains(document.querySelector(id))) }));
      expect(`research ${t}: advanced tools folded away, naming ${company ? "DCF, ownership and the pre-trade check" : "only the pre-trade check"}`,
        !fold.open && fold.inside && fold.list === (company ? "DCF valuation, ownership, pre-trade check" : "Pre-trade check"), JSON.stringify(fold));
      // The score's ring shows its colour: nothing laid over the band (an inset shadow once painted it out)
      const ring = await p.evaluate(() => { const c = getComputedStyle(document.querySelector("#rScore")); return { bg: c.backgroundImage, shadow: c.boxShadow }; });
      expect(`research ${t}: the score ring shows its colour`, /conic-gradient/.test(ring.bg) && ring.shadow === "none", JSON.stringify(ring));
      const failedWith = await p.evaluate(() => { const e = document.querySelector("#researchEmpty"); return e && !e.classList.contains("hidden") ? e.textContent : ""; });
      expect(`research ${t}: fundamentals and DCF ${company ? "shown" : "hidden"}`, lay.fin === company && lay.dcf === company && (company ? lay.statsWide < 0.6 : lay.statsWide > 0.99),
        `width ${lay.statsWide.toFixed(2)}${failedWith ? ` | the page failed: ${failedWith}` : ""}`);
    }
  }
  // A yield reads in percent and an index in points, not in dollars
  await research("^TNX");
  expect("research: a yield shows in percent", /^\d[\d,.]*%$/.test(await txt("#rPrice")), await txt("#rPrice"));
  await research("^GSPC");
  expect("research: jargon in the key statistics is explained", await p.evaluate(() => (([...rows]) => rows.length >= 2 && rows.every((d) => d.querySelector(".info")))([...document.querySelectorAll("#statGrid > div")].filter((d) => /Sharpe|P\/E|Volatility|EV\/EBITDA/.test(d.children[0].textContent)))));
  expect("research: an index shows in points", /^\d[\d,.]*$/.test(await txt("#rPrice")) && !/\$/.test(await txt("#statGrid")), await txt("#rPrice"));
  // A question typed in the top search box runs in the Screener, instead of being looked up as a symbol
  await p.fill("#globalSearch", "gulf dividend payers yielding over 4%"); await p.waitForTimeout(700); await p.press("#globalSearch", "Enter");
  await p.waitForFunction(() => !document.querySelector("#view-screener").classList.contains("hidden") && /matches out of/.test(document.querySelector("#scrInfo").innerText), null, { timeout: SLOW });
  expect("search: a question runs in the Screener", (await p.inputValue("#scrQuery")) === "gulf dividend payers yielding over 4%" && /Min yield: 4(\.0)?%/.test(await txt("#scrInfo")), (await txt("#scrInfo")).slice(0, 80));
  await p.reload(); await p.waitForTimeout(500);  // the question filled the screener's filters; later steps start clean
  // One Screener word in capitals, Enter pressed at once (before the search caught up): still a screen, not a symbol
  await p.fill("#globalSearch", "CHEAP"); await p.press("#globalSearch", "Enter");
  await p.waitForFunction(() => !document.querySelector("#view-screener").classList.contains("hidden") && /matches out of/.test(document.querySelector("#scrInfo").innerText), null, { timeout: SLOW });
  expect("search: a Screener word in capitals runs in the Screener", (await p.inputValue("#scrQuery")) === "CHEAP" && /Max P\/E: 18/.test(await txt("#scrInfo")), (await txt("#scrInfo")).slice(0, 80));
  await p.fill("#globalSearch", "cheap"); await p.waitForFunction(() => /Ask the Screener/.test(document.querySelector("#searchResults").textContent), null, { timeout: 15000 });
  expect("search: the dropdown offers the screen first", /^Ask the Screener/.test(await txt("#searchResults div")), await txt("#searchResults div"));
  await p.fill("#globalSearch", ""); await p.reload(); await p.waitForTimeout(500);
  // The day's first downloads: the loader shows real progress, region by region, until the results replace it, and the
  // background scoring shows in the top bar. Mocked here: demo data is never slow enough to see it.
  let fakeDone = 150;
  const fakeJob = (kind) => ({ id: 1, kind, done: fakeDone, total: 400, elapsed: fakeDone / 5, started: 0, regions: { "North America": [Math.min(fakeDone, 150), 150], "Europe": [Math.max(0, fakeDone - 150), 250] } });
  const fakeProgress = (r) => { fakeDone = Math.min(400, fakeDone + 10); r.fulfill({ contentType: "application/json", body: JSON.stringify({ jobs: [fakeJob("screener"), fakeJob("ranks")], pause: 0 }) }); };
  const slowScreen = async (r) => { await new Promise((res) => setTimeout(res, 4000)); r.continue(); };
  await p.route("**/api/progress", fakeProgress); await p.route("**/api/screener", slowScreen);
  await nav("screener"); await p.click("#btnScr");
  await p.waitForSelector("#scrTable .dl-loader", { timeout: 5000 });
  await p.waitForTimeout(900);
  const ld = await p.evaluate(() => ({ count: $("#scrTable .dl-count").textContent, regions: $$("#scrTable .dl-reg").map((x) => `${x.className}: ${x.textContent}`),
    eta: $("#scrTable .dl-eta").textContent, bar: parseFloat($("#scrTable .dl-bar i").style.width) }));
  expect("loader: a long first download shows how far it has got, region by region", /^\d+ of 400 stocks$/.test(ld.count) && ld.regions.length === 2
    && /done: North America ✓/.test(ld.regions[0]) && /busy: Europe \d+\/250/.test(ld.regions[1]) && /s left|Almost/.test(ld.eta) && ld.bar > 37, JSON.stringify(ld));
  await p.waitForSelector("#bgProgress:not(.hidden)", { timeout: 12000 });
  expect("loader: the background scoring shows in the top bar", /Preparing today's data · \d+%/.test(await txt("#bgProgress")) && /Scoring every stock/.test(await p.getAttribute("#bgProgress", "data-tip")), await txt("#bgProgress"));
  await p.waitForFunction(() => /matches out of/.test($("#scrInfo").innerText) && !$("#scrTable .dl-loader"), null, { timeout: SLOW });
  expect("loader: the results replace it", true);
  await p.unroute("**/api/progress", fakeProgress); await p.unroute("**/api/screener", slowScreen);
  await p.waitForSelector("#bgProgress.hidden", { state: "attached", timeout: 12000 });
  expect("loader: the top bar's badge goes when the background scoring ends", true);
  await research("^GSPC");
  // The mouse wheel scrolls the page over a chart; only Ctrl + wheel zooms it (and the RSI and MACD follow)
  const span = () => p.evaluate(() => state.lw.map((c) => { const r = c.timeScale().getVisibleLogicalRange(); return r ? Math.round((r.to - r.from) * 100) / 100 : null; }));
  await p.evaluate(() => window.scrollTo(0, 0));
  const box = await p.locator("#priceChart").boundingBox();
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const before = await span();
  await p.mouse.wheel(0, 300); await p.waitForTimeout(300);
  const plain = { span: await span(), scrolled: await p.evaluate(() => window.scrollY) };
  await p.evaluate(() => window.scrollTo(0, 0)); await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.keyboard.down("Control"); await p.mouse.wheel(0, -300); await p.keyboard.up("Control"); await p.waitForTimeout(300);
  const ctrl = { span: await span(), scrolled: await p.evaluate(() => window.scrollY) };
  expect("research: wheel scrolls the page, Ctrl + wheel zooms the charts", plain.span[0] === before[0] && plain.scrolled > 0
    && ctrl.span[0] < before[0] && ctrl.span.every((s) => s === ctrl.span[0]) && ctrl.scrolled === 0, `${before[0]} bars → plain ${plain.span[0]} (page moved ${plain.scrolled}px) → Ctrl ${ctrl.span.join("/")}`);
  if (MODE === "live") {  // demo mode invents data for any symbol, so there is no unknown ticker there
    await research("NOSUCHTICKER");
    expect("research: unknown ticker explains itself", /No price data|didn't return prices/.test(await txt("#researchEmpty")) && !/Expecting value/.test(await txt("#researchEmpty")), await txt("#researchEmpty"));
  }

  if (MODE === "live") {  // a symbol outside the built-in list, the way you'd really search for it
    await p.fill("#globalSearch", "vwce");
    await p.waitForFunction(() => /VWCE\.DE/.test(document.querySelector("#searchResults").textContent), null, { timeout: 30000 });
    await p.press("#globalSearch", "Enter");
    await p.waitForFunction(() => document.querySelector("#rSym")?.textContent === "VWCE.DE" && document.querySelector("#researchBody").style.opacity === "1", null, { timeout: SLOW });
    await p.waitForTimeout(800);
    expect("research: search finds an ETF outside the built-in list", /ETFs/.test(await txt("#rTags")) && !/undefined|NaN/.test(await txt("#researchBody")), `${await txt("#rName")} | ${await txt("#rPrice")} | ${await txt("#rTags")}`);
    await research("VWCE");
    expect("research: a symbol with no data suggests the right one", /VWCE\.DE/.test(await txt("#researchEmpty")), await txt("#researchEmpty"));
  }
  await research("AAPL");
  for (const per of ["1d", "5d", "1mo", "3mo", "6mo", "ytd", "1y", "2y", "5y"]) {
    const btn = p.locator(`#periodSeg button[data-p="${per}"]`);
    await btn.click(); await p.waitForFunction(() => document.querySelector("#researchBody").style.opacity === "1", null, { timeout: SLOW }); await p.waitForTimeout(250);
  }
  expect("research: all chart periods", (await p.locator("#priceChart canvas").count()) > 0);
  expect("research: long ranges use weekly candles", await p.evaluate(() => state.stock.candles.bars === "week" && document.querySelector('#barSeg [data-b="week"]').classList.contains("on")));
  await p.click('#barSeg [data-b="day"]'); await p.waitForFunction(() => state.stock.candles.bars === "day", null, { timeout: SLOW });
  expect("research: switch back to daily candles", await p.evaluate(() => state.stock.candles.time.length > 1000));
  for (const k of ["area", "line", "candle"]) {
    await p.click(`#kindSeg [data-k="${k}"]`); await p.waitForTimeout(250);
    expect(`research: ${k} chart drawn`, await p.evaluate((x) => document.querySelector(`#kindSeg [data-k="${x}"]`).classList.contains("on"), k) && await canvasDrawn("#priceChart canvas"));
  }
  await p.locator("#periodSeg button[data-p='1d']").click(); await p.waitForFunction(() => state.stock.candles.intraday, null, { timeout: SLOW }); await p.waitForTimeout(300);
  const dailyBoxes = () => p.evaluate(() => ["#tSma", "#tBb"].map((id) => ({ shown: !document.querySelector(id).closest("label").classList.contains("hidden"), off: document.querySelector(id).disabled })));
  const intra = await p.evaluate(() => ({ n: state.stock.candles.time.length, note: state.stock.candles.note, panes: document.querySelector("#indPanes").classList.contains("hidden") }));
  const boxes1d = await dailyBoxes();
  expect("research: 1D shows candles within the day, without the daily indicators or their boxes", intra.n > 0 && intra.panes && (await p.locator("#priceChart canvas").count()) > 0
    && boxes1d.every((b) => !b.shown), JSON.stringify({ ...intra, boxes1d }));
  await p.locator("#periodSeg button[data-p='1y']").click(); await p.waitForFunction(() => document.querySelector("#researchBody").style.opacity === "1", null, { timeout: SLOW });
  await p.waitForFunction(() => state.stock && !state.stock.candles.intraday, null, { timeout: SLOW }); await p.waitForTimeout(200);
  expect("research: back on 1Y, the SMA and Bollinger boxes are there and usable, never greyed out", (await dailyBoxes()).every((b) => b.shown && !b.off), JSON.stringify(await dailyBoxes()));
  // The chart's layers (moving averages, Bollinger bands, volume) start on, and keep what you choose
  const layers = () => p.evaluate(() => ["#tSma", "#tBb", "#tVol"].map((id) => document.querySelector(id).checked));
  const layersAtStart = await layers();
  await p.click("#tBb"); await p.waitForTimeout(150);
  await p.reload(); await p.waitForFunction(() => state.stock && document.querySelector("#researchBody").style.opacity === "1", null, { timeout: SLOW });
  const layersKept = await layers();
  await p.click("#tBb"); await p.waitForTimeout(150);
  expect("research: Bollinger starts off, the other layers on, and a change is remembered", layersAtStart.join() === "true,false,true" && layersKept.every(Boolean) && (await layers()).join() === "true,false,true", `${layersAtStart} / ${layersKept}`);
  // RSI and MACD are folded until opened, and stay as you left them
  const folded = await p.evaluate(() => document.querySelector("#indPanes").classList.contains("hidden"));
  await p.click("#indFold summary"); await p.waitForTimeout(400);
  const unfolded = await p.evaluate(() => !document.querySelector("#indPanes").classList.contains("hidden") && !!document.querySelector("#rsiChart canvas"));
  await p.click("#indFold summary"); await p.waitForTimeout(300);
  expect("research: RSI and MACD are folded until you open them", folded && unfolded);
  // The overall score opens its make-up: the Factor scores card, scrolled to just below the search bar and lit up
  await p.evaluate(() => window.scrollTo(0, 0));
  await p.click("#rScore"); await p.waitForTimeout(900);
  const toCard = await p.evaluate(() => ({ top: Math.round(document.querySelector("#rFactorsCard").getBoundingClientRect().top), bar: Math.round(document.querySelector("header.top").getBoundingClientRect().bottom), flash: document.querySelector("#rFactorsCard").classList.contains("flash") }));
  expect("research: clicking the score goes to the Factor scores", toCard.flash && toCard.top >= toCard.bar && toCard.top - toCard.bar < 40, JSON.stringify(toCard));
  // Each factor explains itself on hover, and the icon doesn't open the drill-down
  await p.locator("#factorList .info").nth(3).hover(); await p.waitForTimeout(150);
  const factorTip = await p.evaluate(() => ({ n: document.querySelectorAll("#factorList .info").length, tip: document.querySelector("#tooltip:not(.hidden)")?.textContent || "", open: document.querySelectorAll(".factor.open").length }));
  expect("research: factor info on hover", factorTip.n === 5 && /^Momentum: .*200-day/.test(factorTip.tip) && factorTip.open === 0, factorTip.tip.slice(0, 60));
  await p.mouse.move(0, 0);
  await p.locator(".factor .fh").first().click(); await p.waitForTimeout(100);
  expect("research: factor drill-down shows thresholds", /0 at 40, 100 at 10/.test(await txt(".factor.open .parts")), (await txt(".factor.open .parts"))?.slice(0, 90));
  expect("research: radar drawn", await canvasDrawn("#radar"));
  await p.evaluate(() => { document.querySelector("#rAdvanced").open = true; });
  await p.fill("#dGrowth", "8"); await p.click("#btnDcf"); await p.waitForTimeout(1200);
  expect("research: DCF recalculates", /Fair value|needs positive/.test(await txt("#dcfOut")), await txt("#dcfOut"));
  await p.click("#btnBrief"); await p.waitForFunction(() => !document.querySelector("#btnBrief").disabled, null, { timeout: SLOW }); await p.waitForTimeout(300);
  expect("research: brief renders", (await txt("#briefOut")).length > 80, (await txt("#briefOut")).slice(0, 80));
  // The button says what writes the brief (the tests run with no AI: the app's own rules) and carries the AI mark;
  // the description grows with its card instead of scrolling in a small box
  const briefBtn = await p.evaluate(() => ({ label: document.querySelector("#btnBrief").innerText.trim(), mark: !!document.querySelector("#btnBrief .brief-mark"), tip: document.querySelector("#btnBrief").title,
    about: (() => { const a = document.querySelector("#rAbout"); return { scrolls: a.scrollHeight > a.clientHeight + 1, max: getComputedStyle(a).maxHeight, len: a.textContent.length }; })() }));
  expect("research: the brief button stands out and says what writes it; About isn't squeezed", /^◆\s*Generate brief$/.test(briefBtn.label) && briefBtn.mark && /No AI is set up/.test(briefBtn.tip)
    && parseFloat(briefBtn.about.max) > 300 && (!briefBtn.about.scrolls || briefBtn.about.len > 2500), JSON.stringify(briefBtn));
  // The brief has its own card across the page (it used to grow the Signals card, leaving the factor card half empty)
  const briefLay = await p.evaluate(() => { const c = document.querySelector("#rBriefCard"), f = document.querySelector("#rFactorsCard");
    const lay = { own: !c.closest(".grid2") && c.contains(document.querySelector("#briefOut")), wide: c.getBoundingClientRect().width > f.getBoundingClientRect().width * 1.6,
             below: c.getBoundingClientRect().top >= f.getBoundingClientRect().bottom - 1 };
    // A model's brief (the demo's rule brief has no headings): each heading kept with its text, a table across both columns
    const out = document.querySelector("#briefOut"), was = out.innerHTML;
    out.innerHTML = "<h3>Snapshot</h3><p>a</p><h3>Bull case</h3><ul><li>b</li></ul><h3>The numbers</h3><table><tr><td>1</td></tr></table><h3>Bear case</h3><p>c</p><p class='brief-check ok'>ok</p>";
    briefSections(out);
    const cols = out.querySelector(".brief-cols"), secs = cols ? [...cols.children] : [];
    const r = { ...lay, cols: cols && getComputedStyle(cols).columnCount, heads: secs.map((s) => s.firstElementChild.textContent).join("|"),
                wideOnly: secs.filter((s) => s.classList.contains("wide")).map((s) => s.firstElementChild.textContent).join("|"),
                span: secs[2] && getComputedStyle(secs[2]).columnSpan, footLast: out.lastElementChild.classList.contains("brief-check") };
    out.innerHTML = was; return r; });
  expect("research: the brief has its own full-width card below the scores, its sections in two columns on a wide screen",
    briefLay.own && briefLay.wide && briefLay.below && briefLay.cols === "2" && briefLay.heads === "Snapshot|Bull case|The numbers|Bear case"
    && briefLay.wideOnly === "The numbers" && briefLay.span === "all" && briefLay.footLast, JSON.stringify(briefLay));
  // The score history: first and latest values with the change, on a scale of at least 10 points (a 1.7-point move
  // filled the whole card height before) and filling the rest of the Signals card (a small one left it half empty);
  // the brief's figure check set apart from its text, a model's rules hidden; room above the earnings table
  const hist = await p.evaluate(() => { const s = { ...state.stock, scoreHistory: [{ date: "2026-11-12", composite: 70.8 }, { date: "2026-11-13", composite: 72.9 }, { date: "2026-11-14", composite: 72.5 }] };
    renderHistory(s); const el = document.querySelector("#rHistory"), ch = state.charts.rHist, card = document.querySelector("#rSignalsCard").getBoundingClientRect();
    const box = el.querySelector(".hist-box").getBoundingClientRect(), fac = document.querySelector("#rFactorsCard").getBoundingClientRect();
    const out = document.querySelector("#briefOut"), was = out.innerHTML; out.innerHTML = "<h3>A</h3><p>a</p><hr><h3>B</h3><p>b</p><p class='brief-check ok'>ok</p>"; briefSections(out);
    const gap = out.querySelector(".brief-check").getBoundingClientRect().top - out.querySelector(".brief-cols").getBoundingClientRect().bottom, hr = getComputedStyle(out.querySelector("hr")).display; out.innerHTML = was;
    const e = document.querySelector("#rEarnings"), ew = e.innerHTML; e.innerHTML = "<h4>Earnings against expectations</h4>"; const eTop = parseFloat(getComputedStyle(e.querySelector("h4")).marginTop); e.innerHTML = ew;
    const r = { text: el.innerText.replace(/\s+/g, " "), range: ch && ch.scales.y.max - ch.scales.y.min, pts: ch?.data.datasets[0].data.length,
                fills: Math.round(card.bottom - box.bottom), boxH: Math.round(box.height), level: Math.abs(card.height - fac.height) < 2, gap: Math.round(gap), hr, eTop };
    renderHistory(state.stock); return r; });
  expect("research: score history shows its values and change on a sensible scale, filling the Signals card; brief check and earnings table given room",
    /Overall score since 2026-11-12/i.test(hist.text) && /70\.8 → 72\.5 \(\+1\.7\)/.test(hist.text) && hist.pts === 3 && hist.range >= 10
    && hist.fills < 40 && hist.boxH >= 150 && hist.level && hist.gap >= 20 && hist.hr === "none" && hist.eTop >= 20, JSON.stringify(hist));
  expect("research: news listed", (await p.locator("#newsList li").count()) > 0);
  await p.click("#btnWatch"); await p.waitForTimeout(1200);
  expect("research: add to watchlist", /Watching/.test(await txt("#btnWatch")));
  await p.click("#btnAlert"); await p.waitForTimeout(250);
  // One that would go off at once is refused and the pop-up stays to be corrected; the value offered is saved
  const offered_ = await p.inputValue("#modalCard input[name='value']");
  refusalExpected = /\/api\/alerts$/;
  await p.fill("#modalCard input[name='value']", "1"); await p.click("#modalCard form button.btn:not(.ghost)"); await p.waitForTimeout(1200);
  refusalExpected = null;
  const stays = await p.evaluate(() => !document.querySelector("#modal").classList.contains("hidden"));
  await p.fill("#modalCard input[name='value']", offered_); await p.click("#modalCard form button.btn:not(.ghost)"); await p.waitForTimeout(1500);
  expect("research: an alert far from the price is refused and can be corrected", stays && await p.evaluate(() => document.querySelector("#modal").classList.contains("hidden")), offered_);
  // one that fires, for the digest later on
  await p.evaluate(async () => { await fetch("/api/alerts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticker: state.ticker, kind: "price_above", value: 1 }) }); });
  await p.click("#btnHold"); await p.waitForTimeout(250);
  await p.fill("#modalCard input[name='shares']", "10"); await p.fill("#modalCard input[name='cost']", "150"); await p.fill("#modalCard input[name='bought']", "2024-06-03");
  await p.click("#modalCard form button.btn:not(.ghost)"); await p.waitForTimeout(1200);
  await p.evaluate(() => { document.querySelector("#rAdvanced").open = true; });
  await p.fill("#ptAmount", "2000"); await p.fill("#ptStop", "100"); await p.click("#btnPretrade");
  await p.waitForFunction(() => !document.querySelector("#btnPretrade").disabled, null, { timeout: SLOW }); await p.waitForTimeout(300);
  expect("research: pre-trade check", /Weight of this asset/.test(await txt("#ptOut")), (await txt("#ptOut")).slice(0, 110));
  await shot("research");

  // ---- Compare
  await nav("compare");
  // It opens with today's most traded large companies, compared at once
  await p.waitForFunction(() => document.querySelectorAll("#cmpTable tbody tr").length > 0 && !document.querySelector("#btnCompare").disabled, null, { timeout: SLOW });
  const start = await p.evaluate(() => ({ list: document.querySelector("#cmpTickers").value, note: document.querySelector("#cmpStartNote").textContent }));
  expect("compare: opens with today's most traded, compared", start.list === "NVDA,MSFT,AMZN,AAPL,META" && /most traded large companies on Yahoo/.test(start.note)
    && (await p.locator("#cmpTable tbody tr").count()) === start.list.split(",").length, JSON.stringify(start));
  await p.fill("#cmpTickers", "AAPL,SAP.DE,QNBK.QA,BTC-USD"); await p.click("#btnCompare");
  await p.waitForFunction(() => !document.querySelector("#btnCompare").disabled, null, { timeout: SLOW }); await p.waitForTimeout(500);
  expect("compare: table and correlation", (await p.locator("#cmpTable tbody tr").count()) === 4 && (await p.locator("#cmpCorr table tr").count()) === 5);
  expect("compare: chart drawn", await canvasDrawn("#cmpChart"));
  const cmpLayout = await p.evaluate(() => {
    const t = document.querySelector("#cmpTable"), a = t.closest(".card").getBoundingClientRect(), b = document.querySelector("#cmpCorr").closest(".card").getBoundingClientRect();
    return { stacked: b.top >= a.bottom - 1, fullWidth: Math.abs(a.width - b.width) < 1, scroll: t.scrollWidth - t.clientWidth };
  });
  expect("compare: metrics and correlation stack, full width, no sideways scroll", cmpLayout.stacked && cmpLayout.fullWidth && cmpLayout.scroll <= 0, JSON.stringify(cmpLayout));
  const cmpText = await p.evaluate(() => ({ head: document.querySelector("#cmpTable thead").textContent, note: document.querySelector("#cmpNote").textContent,
    opt: document.querySelector("#cmpBaseOpt").textContent, row: document.querySelector("#cmpTable tbody").textContent }));
  expect("compare: in your currency, over the period, with fund cost and scores", /Fund cost/.test(cmpText.head) && /Score/.test(cmpText.head) && /Qual/.test(cmpText.head)
    && /Over 1 year\. In [A-Z]{3}, at each day's exchange rate/.test(cmpText.note) && /^In [A-Z]{3}$/.test(cmpText.opt) && !/undefined|NaN/.test(cmpText.row), JSON.stringify(cmpText).slice(0, 240));
  await p.selectOption("#cmpCcy", "own"); await p.click("#btnCompare");
  await p.waitForFunction(() => /own trading currency/.test(document.querySelector("#cmpNote").textContent), null, { timeout: SLOW });
  expect("compare: each in its own currency when asked", true);
  await p.selectOption("#cmpCcy", "base");
  await shot("compare");

  // ---- Screener
  await nav("screener");
  await p.check('#scrMarkets input[value="Crypto"]');
  await p.fill("#fPe", "25"); await p.fill("#fRoe", "10"); await p.click("#btnScr");
  await p.waitForFunction(() => !document.querySelector("#btnScr").disabled, null, { timeout: 400000 }); await p.waitForTimeout(400);
  const scr = await p.evaluate(() => [...document.querySelectorAll("#scrTable tbody tr")].map((r) => r.innerText));
  const scanned = Number((/out of (\d+) scanned/.exec(await txt("#scrInfo")) || [])[1] || 0);
  expect("screener: filters narrow the list", scr.length > 0 && scanned > (MODE === "live" ? 100 : 300) && scr.length < scanned * 0.6, `${scr.length} of ${scanned} | ${await txt("#scrInfo")}`.slice(0, 170));
  await p.click("#scrTable thead th:nth-child(5)"); await p.waitForTimeout(200);
  await p.fill("#fPe", ""); await p.fill("#fRoe", ""); await p.click("#btnScr");
  await p.waitForFunction(() => !document.querySelector("#btnScr").disabled, null, { timeout: 400000 }); await p.waitForTimeout(400);
  const allRows = await p.locator("#scrTable tbody tr").count();
  expect("screener: full universe, nothing failed", allRows >= 89 && !/No data:/.test(await txt("#scrInfo")), `${allRows} rows`);
  // A row far down the list opens Research at its top, not where the Screener was scrolled to
  const farRow = p.locator("#scrTable tbody tr").nth(60);
  await farRow.scrollIntoViewIfNeeded();
  const scrolledTo = await p.evaluate(() => scrollY), farTicker = (await farRow.locator("td").first().innerText()).trim().split(/\s/)[0];
  await farRow.click();
  await p.waitForFunction(() => !document.querySelector("#view-research").classList.contains("hidden"), null, { timeout: SLOW }); await p.waitForTimeout(300);
  const landed = await p.evaluate(() => scrollY);
  expect("screener: a row far down opens Research at the top", scrolledTo > 1000 && landed === 0, JSON.stringify({ scrolledTo, landed, farTicker }));
  await nav("screener");
  const width = await p.evaluate(() => { const t = document.querySelector("#scrTable"); return [t.clientWidth, t.scrollWidth]; });
  expect("screener: Score and Stance on screen at 1440px", width[1] <= width[0], width.join("/"));
  // A country narrows the screen to it; the Gulf is offered as a group
  const countries = await p.evaluate(() => [...document.querySelectorAll("#fCountry option")].map((o) => o.value));
  expect("screener: countries offered, with the Gulf as a group", countries.includes("Gulf") && countries.includes("Qatar") && countries.length > 10, countries.slice(0, 8).join(", "));
  await p.selectOption("#fCountry", "Qatar"); await p.click("#btnScr");
  await p.waitForFunction(() => !document.querySelector("#btnScr").disabled, null, { timeout: SLOW }); await p.waitForTimeout(300);
  const qa = await p.evaluate(() => [...document.querySelectorAll("#scrTable tbody tr td:nth-child(2)")].map((td) => td.innerText.trim()));
  expect("screener: a country shows only its stocks", qa.length > 0 && qa.every((x) => x === "Qatar") && /Countries: Qatar/.test(await txt("#scrInfo")), `${qa.length} rows | ${qa.slice(0, 3).join(", ")}`);
  await p.selectOption("#fCountry", "");
  await shot("screener");
  await p.fill("#scrQuery", ""); await p.locator("#scrQuery").pressSequentially("cheap profitable dividend stocks in the gulf");
  expect("screener: you can type in the question box", (await p.inputValue("#scrQuery")) === "cheap profitable dividend stocks in the gulf", await p.inputValue("#scrQuery"));
  await p.press("#scrQuery", "Enter");
  await p.waitForFunction(() => !document.querySelector("#btnScr").disabled, null, { timeout: SLOW }); await p.waitForTimeout(400);
  expect("screener: plain-language query", /Gulf/.test(await txt("#scrInfo")), await txt("#scrInfo"));
  // Limits beyond the main form (size, RSI, the 52-week range) are read from a sentence into "More filters", which
  // opens to show them, and they stay when the filters are applied again
  await p.fill("#scrQuery", "large caps down 10% from their high, rsi below 60"); await p.press("#scrQuery", "Enter");
  await p.waitForFunction(() => !document.querySelector("#btnScr").disabled && /Min market cap/.test(document.querySelector("#scrInfo").innerText), null, { timeout: SLOW });
  const more = await p.evaluate(() => ({ open: document.querySelector("#scrMore").open, count: document.querySelector("#scrMoreCount").textContent,
    mcap: document.querySelector('[data-more="min_mcap"]').value, off: document.querySelector('[data-more="min_off_high"]').value, rsi: document.querySelector('[data-more="max_rsi"]').value }));
  let applied = null;
  const watchScreen = (r) => { if (r.url().endsWith("/api/screener")) applied = r.postDataJSON(); };
  p.on("request", watchScreen);
  await p.click("#btnScr"); await p.waitForFunction(() => !document.querySelector("#btnScr").disabled, null, { timeout: SLOW }); await p.waitForTimeout(300);
  p.off("request", watchScreen);
  expect("screener: size, the 52-week range and RSI read into More filters, and kept when applied",
    more.open && more.count === "(3 set)" && more.mcap === "10" && more.off === "10" && more.rsi === "60" && applied?.filters?.min_mcap === 1e10 && applied?.filters?.min_off_high === 0.1 && applied?.filters?.max_rsi === 60,
    JSON.stringify({ more, applied: applied?.filters }));
  if (await p.locator("#scrTable tbody tr").count()) { await p.locator("#scrTable tbody tr").first().click(); await p.waitForTimeout(700); expect("screener: row opens Research", (await p.evaluate(() => location.hash)).startsWith("#research")); }

  // Research before a stock is chosen: a welcome with a search, and quick picks (recently viewed, holdings, watchlist,
  // the day's most traded) that open the stock
  const rsPage = slower(await ctx.newPage());
  await rsPage.goto(`${BASE}#research`);
  await rsPage.waitForFunction(() => document.querySelectorAll("#rsGroups .rs-chip").length > 0, null, { timeout: SLOW }).catch(() => {});
  const rsStart = await rsPage.evaluate(() => ({ shown: !document.querySelector("#researchStart").classList.contains("hidden"), body: document.querySelector("#researchBody").classList.contains("hidden"),
    title: document.querySelector(".rs-hero h2")?.textContent, groups: [...document.querySelectorAll(".rs-group")].map((g) => g.dataset.g).join(","), chips: document.querySelectorAll(".rs-chip").length }));
  const rsFocus = await rsPage.evaluate(() => document.activeElement?.id);
  const rsPick = await rsPage.locator(".rs-chip").first().getAttribute("data-stock");
  await rsPage.locator(".rs-chip").first().click();
  const rsOpened = await rsPage.waitForFunction((t) => typeof state !== "undefined" && state.stock?.ticker === t && document.querySelector("#researchStart").classList.contains("hidden"), rsPick, { timeout: SLOW }).then(() => true).catch(() => false);
  const rsSecondSearch = await rsPage.locator("#rsSearch").count();
  await rsPage.close();
  expect("research: before a stock is chosen, a welcome and quick picks that open the stock (the search is the top bar's alone)", rsStart.shown && rsStart.body && /What would you like to research/.test(rsStart.title || "")
    && rsStart.groups.includes("recent") && rsStart.chips >= 2 && !rsSecondSearch && rsFocus === "globalSearch" && rsOpened, JSON.stringify({ rsStart, rsPick, rsOpened, rsFocus }));

  // ---- Portfolio
  await nav("portfolio");
  // Six places and Ask in the menu; Portfolio's screens as sub-tabs, Overview first
  const places = await p.evaluate(() => ({ nav: [...document.querySelectorAll("#nav a")].map((a) => a.dataset.group).join(","),
    sub: [...document.querySelectorAll("#subnav a")].map((a) => a.textContent).join(","), on: document.querySelector("#subnav a.on")?.dataset.route, hash: location.hash }));
  expect("menu: six places and Ask; Portfolio's screens are sub-tabs, Overview first", places.nav === "dashboard,portfolio,research,discover,journal,settings,ask"
    && places.sub === "Overview,Invest,Performance,Records & tax,Simulate" && places.on === "portfolio/overview" && places.hash === "#portfolio/overview", JSON.stringify(places));
  await pfTab("records");
  for (const [t, s, c, d] of [["AZN.L", 10, 11000, "2024-06-03"], ["QNBK.QA", 500, 15, "2024-06-03"], ["SPY", 5, 500, ""], ["BTC-USD", 0.02, 60000, "2025-01-02"]]) {
    await p.fill("#hTicker", t); await p.fill("#hShares", String(s)); await p.fill("#hCost", String(c)); await p.fill("#hDate", d); await p.click("#btnAddHolding"); await p.waitForTimeout(2500);
  }
  await p.waitForFunction(() => document.querySelectorAll("#pfTable tbody tr").length === 5, null, { timeout: SLOW }); await p.waitForTimeout(900);
  expect("portfolio: date field clears after adding a lot", (await p.inputValue("#hDate")) === "");
  const pf = await p.evaluate(async () => (await fetch("/api/portfolio")).json());
  const sum = pf.positions.reduce((a, r) => a + r.value, 0);
  expect("portfolio: 5 positions, all priced", pf.positions.length === 5 && !pf.incomplete, `total ${Math.round(pf.total)} ${pf.base}, P&L ${Math.round(pf.pnl)}`);
  expect("portfolio: positions add up to the total", Math.abs(sum - pf.total) < 1e-6);
  for (const k of ["assetClass", "region", "sector", "currency", "currencyLookThrough", "bucket"]) expect(`portfolio: ${k} allocation adds up`, Math.abs(Object.values(pf.allocation[k]).reduce((a, b) => a + b, 0) - pf.total) < 1e-6);
  await pfTab("overview");
  expect("portfolio: SPY's currencies opened up, with the trading-currency view beside it", pf.allocation.currencyOpened.includes("SPY") && /SPY counted by the currencies/.test(await txt("#aCurNote")), await txt("#aCurNote"));
  expect("portfolio: risk figures present", pf.risk.volatility != null && pf.risk.sharpe != null && pf.risk.beta != null && pf.performance.dates.length > 200, `vol ${pf.risk.volatility?.toFixed(3)} beta ${pf.risk.beta?.toFixed(2)}, ${pf.performance.dates.length} days`);
  expect("portfolio: undated lot warned about", pf.base === "USD" ? true : pf.warnings.some((w) => w.includes("SPY") && w.includes("exchange rate")), pf.warnings.find((w) => w.includes("exchange rate")) ?? "(USD base)");
  expect("portfolio: rebalancing shown", (await p.locator("#pfRebal tbody tr").count()) >= 3);
  for (const id of ["#aAsset", "#aRegion", "#aSector", "#aCur"]) expect(`portfolio: chart ${id}`, await canvasDrawn(id));
  // One headline: your return with timing, and the same money in the benchmark; the other measures explained under Performance
  const heads = await p.evaluate(() => [...document.querySelectorAll("#pfKpis .kpi .l")].map((l) => l.textContent.trim()));
  expect("portfolio: the headline is your return and the same money in the benchmark, in even rows", heads.includes("Your return") && heads.some((h) => /^vs /.test(h)) && heads.length % 4 === 0
    && !heads.includes("Realised P&L") && !heads.includes("Annual return"), heads.join(" | "));
  await pfTab("performance");
  expect("portfolio: chart #pfPerf", await canvasDrawn("#pfPerf"));
  const how = await p.evaluate(() => ({ open: document.querySelector("#pfHow details")?.open, text: document.querySelector("#pfHow").innerText }));
  expect("portfolio: how returns are measured, under Risk, each measure for what it answers", how.open && /money-weighted/.test(how.text) && /Time-weighted/.test(how.text) && /Same money in ACWI/.test(how.text), how.text.slice(0, 160));
  // Core and satellite: SPY is core by default, the rest satellite; the risk shares add up; the comparison is drawn
  const cs = pf.coreSatellite, spy = pf.positions.find((r) => r.ticker === "SPY");
  expect("portfolio: core is the index fund", spy.bucket === "core" && Math.abs(cs.core - spy.value / pf.total) < 1e-9 && cs.action, `core ${(cs.core * 100).toFixed(1)}%, ${cs.action}`);
  expect("portfolio: risk shares add up", Math.abs(cs.riskShare.core + cs.riskShare.satellite - 1) < 1e-9, JSON.stringify(cs.riskShare));
  expect("portfolio: core vs satellite compared", cs.performance && (await canvasDrawn("#csPerf")) && /Since \d{4}-\d\d-\d\d/.test(await txt("#csSplit")), (await txt("#csSplit"))?.slice(-120));
  // Two rings: the money against the target (a tick at it) and the share of the swings, each arc the size of its share
  const rings = await p.evaluate(() => [...document.querySelectorAll("#csSplit .cs-ring svg")].map((s) => {
    const L = 2 * Math.PI * 46, len = (cls) => { const c = s.querySelector(`circle.${cls}`); return c ? +((parseFloat(c.getAttribute("stroke-dasharray")) + 1.2) / L).toFixed(2) : 0; };
    return { label: s.getAttribute("aria-label"), arcs: [len("arc-core"), len("arc-sat")], tick: !!s.querySelector("path"), center: s.querySelector(".cs-ring-v").textContent, w: Math.round(s.getBoundingClientRect().width) }; }));
  const pct1 = (v) => Math.round(v * 100) / 100;
  expect("portfolio: core & satellite as two rings, money with its target tick and the swings",
    rings.length === 2 && /^Money/.test(rings[0].label) && rings[0].tick && !rings[1].tick && /^Day-to-day swings/.test(rings[1].label)
    && Math.abs(rings[0].arcs[0] - pct1(cs.core)) <= 0.02 && Math.abs(rings[1].arcs[0] - pct1(cs.riskShare.core)) <= 0.02 && rings.every((r) => r.w >= 120), JSON.stringify(rings));
  // The stress test: today's holdings through six past falls, the worst named with what it would take and how long back
  await p.waitForSelector("#stressTable table", { timeout: SLOW });
  const st = await p.evaluate(() => ({ rows: document.querySelectorAll("#stressTable tbody tr").length, head: document.querySelector("#stressSum")?.innerText.replace(/\s+/g, " ") || "",
    bars: document.querySelectorAll("#stressTable .stress-bar i").length, note: document.querySelector("#stressNote")?.innerText || "" }));
  expect("portfolio: stress test, today's holdings through six past falls, the worst named with its loss and recovery",
    st.rows === 6 && /Worst of these: .+\. Held through it/.test(st.head) && /Back to the peak|Not yet back/.test(st.head) && st.bars >= 2 && /aren't a forecast/.test(st.note)
    && !/NaN|undefined/.test(st.head + st.note), JSON.stringify(st).slice(0, 300));
  await pfTab("overview");
  await p.click('[data-bucket="SPY"]'); await p.waitForFunction(() => document.querySelector('[data-bucket="SPY"]')?.textContent === "Satellite", null, { timeout: SLOW });
  await pfTab("performance");
  expect("portfolio: switching a holding's bucket", /Core 0\.0%/.test(await txt("#csSplit")) && (await p.evaluate(() => location.hash)).startsWith("#portfolio"), (await txt("#csSplit"))?.slice(0, 60));
  await pfTab("overview");
  await p.click('[data-bucket="SPY"]'); await p.waitForFunction(() => document.querySelector('[data-bucket="SPY"]')?.textContent === "Core", null, { timeout: SLOW }); await p.waitForTimeout(400);
  // The day's change names its day unless everything is from today; stocks and crypto can differ at a weekend
  const dayKpi = await p.evaluate(() => [...document.querySelectorAll("#pfKpis .kpi")].map((k) => k.innerText.replace(/\s+/g, " ")).find((t) => /^(Today|Latest day)/i.test(t)) || "");
  const today = await p.evaluate(() => new Date().toLocaleDateString("en-CA"));
  expect("portfolio: the day's change says which day", pf.dayFrom === today && pf.dayTo === today ? /^Today/i.test(dayKpi) : /^Latest day/i.test(dayKpi) && /\d/.test(dayKpi.replace(/^Latest day\s*\S+/i, "")), `${dayKpi} | ${pf.dayFrom}–${pf.dayTo}`);
  expect("portfolio: drift isn't coloured as gain or loss", !(await p.locator("#pfRebal td:nth-child(4) .up, #pfRebal td:nth-child(4) .down").count()));
  expect("portfolio: no bad text", !/undefined|NaN|\[object/.test(await txt("#view-portfolio")));
  // Fund costs: SPY's yearly cost on what's held, and your own figure from the factsheet standing over Yahoo's
  const costKpi = await p.evaluate(() => [...document.querySelectorAll("#pfKpis .kpi")].map((k) => k.innerText.replace(/\s+/g, " ")).find((t) => /^Fund costs/i.test(t)) || "");
  expect("portfolio: fund costs a year, as a share of the portfolio", pf.fundCosts.funds.some((f) => f.ticker === "SPY") && /of portfolio/.test(costKpi) && /Set costs/.test(costKpi), costKpi);
  await p.click("#pfCostEdit"); await p.locator('#modal input[name="SPY"]').fill("0.03"); await p.click("#modal form .btn:not(.ghost)");
  await p.waitForFunction(() => /Fund costs saved/.test(document.querySelector("#toast")?.innerText || ""), null, { timeout: SLOW }); await p.waitForTimeout(1500);
  const mine = (await p.evaluate(async () => (await fetch("/api/portfolio")).json())).fundCosts.funds.find((f) => f.ticker === "SPY");
  expect("portfolio: your fund cost stands over Yahoo's", mine.from === "you" && Math.abs(mine.ratio - 0.0003) < 1e-12, JSON.stringify(mine));
  await p.click("#pfCostEdit"); await p.locator('#modal input[name="SPY"]').fill(""); await p.click("#modal form .btn:not(.ghost)"); await p.waitForTimeout(1500);
  expect("portfolio: emptied, Yahoo's figure is back", (await p.evaluate(async () => (await fetch("/api/settings")).json())).fund_costs.SPY === undefined);
  await shot("portfolio");
  // A sale and a dividend through the form
  await pfTab("records");
  await p.selectOption("#hKind", "sell"); await p.fill("#hTicker", "QNBK.QA"); await p.fill("#hShares", "100"); await p.fill("#hCost", "18"); await p.fill("#hDate", "2025-06-02"); await p.click("#btnAddHolding"); await p.waitForTimeout(3000);
  await p.selectOption("#hKind", "dividend");
  expect("portfolio: a dividend asks for the tax withheld, a purchase doesn't", await p.evaluate(() => !document.querySelector("#hWithheldWrap").classList.contains("hidden") && document.querySelector("#hSharesWrap").classList.contains("hidden")));
  await p.fill("#hTicker", "QNBK.QA"); await p.fill("#hCost", "120"); await p.fill("#hDate", "2025-06-02"); await p.click("#btnAddHolding"); await p.waitForTimeout(3000);
  await p.selectOption("#hKind", "buy");
  const led = await p.evaluate(async () => (await fetch("/api/portfolio")).json());
  expect("portfolio: sale and dividend recorded", led.positions.find((x) => x.ticker === "QNBK.QA").shares === 400 && led.realised !== 0 && led.dividends > 0, `realised ${Math.round(led.realised)}, dividends ${Math.round(led.dividends)} ${led.base}`);
  await pfTab("overview");
  expect("portfolio: no annual return while a lot has no date", led.xirr === null && /Needs a date on every purchase and sale/.test(await txt("#pfKpis")), await txt("#pfKpis"));
  await pfTab("records");
  expect("portfolio: transaction list", (await p.locator("#txTable tbody tr").count()) === 7);
  // A logo beside the ticker in every row of a list (letters in demo mode)
  const withLogos = (sel) => p.evaluate((q) => { const rows = [...document.querySelectorAll(q)].filter((r) => !r.querySelector(".empty")); return [rows.length, rows.filter((r) => r.querySelector(".logo[data-l]")).length]; }, sel);
  const txLogos = await withLogos("#txTable tbody tr");
  expect("portfolio: every transaction has a logo", txLogos[0] === 7 && txLogos[1] === 7, txLogos.join("/"));
  await pfTab("overview");
  // Logos: each position has one, or in demo mode (no internet) its first letter on the tile
  const logoTiles = await p.evaluate(() => [...document.querySelectorAll("#pfTable tbody tr")].map((tr) => tr.querySelector(".logo")?.dataset.l || ""));
  expect("portfolio: every position has a logo tile", logoTiles.length >= 4 && logoTiles.every((l) => /^[A-Z0-9]$/.test(l)), logoTiles.join(" "));
  await pfTab("records");
  // Tax year: the 2025 sale and dividend, in the base currency, with the CSV for that year
  await p.waitForFunction(() => /2025/.test(document.querySelector("#taxYear")?.value || "") && document.querySelector("#taxSales tbody tr"), null, { timeout: SLOW });
  const taxCard = await p.evaluate(() => ({ text: document.querySelector("#taxCard").innerText.replace(/\s+/g, " "), csv: document.querySelector("#taxCsv").getAttribute("href"),
    sales: document.querySelectorAll("#taxSales tbody tr").length }));
  expect("portfolio: tax year shows the sale, the dividend and where it came from", taxCard.sales === 1 && /QNBK\.QA/.test(taxCard.text) && /Qatar/i.test(taxCard.text)
    && /Net realised/i.test(taxCard.text) && taxCard.csv === "/api/tax.csv?year=2025" && !/undefined|NaN/.test(taxCard.text), taxCard.text.slice(0, 200));
  const csv = await p.evaluate(async () => (await fetch("/api/tax.csv?year=2025")).text());
  expect("portfolio: the tax CSV lists the year's lines", /^Sales,2025/.test(csv) && /2025-06-02,QNBK\.QA/.test(csv), csv.split("\n").slice(0, 3).join(" | "));
  // Tax residence: Germany's rules on the same year, its questions, the report; then back to none
  expect("portfolio: without a residence the card says what choosing one adds", /Choose your tax residence/.test(await txt("#taxIntro")) && await p.evaluate(() => document.querySelector("#taxReport").classList.contains("hidden")));
  // The residence picker: a button, then a panel with a search box over the countries (accents and case ignored)
  await p.click("#taxRes + .pick-btn");
  const picker = await p.evaluate(() => ({ items: document.querySelectorAll(".pick-panel li[data-v]").length, focus: document.activeElement?.classList.contains("pick-search"),
    width: document.querySelector(".pick-panel").getBoundingClientRect().width }));
  await p.keyboard.type("germ"); await p.waitForTimeout(150);
  const found = await p.evaluate(() => [...document.querySelectorAll(".pick-panel li[data-v]")].map((li) => li.dataset.v));
  await p.keyboard.press("Enter");
  expect("portfolio: the tax residence picker is wide and searchable, Enter chooses", picker.items === 17 && picker.focus && picker.width >= 340 && found.join() === "DE"
    && !(await p.evaluate(() => document.querySelector(".pick-panel"))), `${picker.items} countries, ${Math.round(picker.width)}px, found ${found.join()}`);
  await p.waitForFunction(() => /Germany/.test(document.querySelector("#taxWhere").textContent) && document.querySelector("#taxLines table"), null, { timeout: SLOW });
  expect("portfolio: the picker shows the choice", /Germany/.test(await txt("#taxRes + .pick-btn")));
  // The year is a picker too: choosing 2025 by typing it
  await p.click("#taxYear + .pick-btn"); await p.keyboard.type("2025"); await p.keyboard.press("Enter");
  await p.waitForFunction(() => /Germany, 2025/.test(document.querySelector("#taxWhere").textContent), null, { timeout: SLOW });
  expect("portfolio: the tax year picker chooses the year", /2025/.test(await txt("#taxYear + .pick-btn")));
  await p.selectOption("#taxYear", "2025");
  await p.waitForFunction(() => /Germany, 2025/.test(document.querySelector("#taxWhere").textContent), null, { timeout: SLOW });
  const de = await p.evaluate(() => ({ text: document.querySelector("#taxCard").innerText.replace(/\s+/g, " "), report: document.querySelector("#taxReport").getAttribute("href"),
    opts: document.querySelectorAll("#taxOpts [data-topt]").length, sources: document.querySelectorAll("#taxSources a").length, funds: document.querySelectorAll("#taxFunds select").length }));
  expect("portfolio: Germany's rules: the calculation, the allowance, forms, deadlines and sources", /Estimated tax/.test(de.text) && /Sparer-Pauschbetrag/i.test(de.text) && /26\.375%/.test(de.text)
    && /Deadline: Return for 2025/.test(de.text) && /QNBK\.QA/.test(de.text) && de.report === "/api/tax/report?year=2025" && de.opts === 4 && de.sources >= 3 && !/undefined|NaN/.test(de.text),
    de.text.slice(0, 220));
  await p.evaluate(() => { document.querySelector("#taxSetup").open = true; });
  await p.selectOption('[data-topt="church"]', "9");
  await p.waitForFunction(() => /27\.995%/.test(document.querySelector("#taxLines")?.innerText || ""), null, { timeout: SLOW }).catch(() => {});  // the year worked out again
  const church = await p.evaluate(async () => (await (await fetch("/api/meta")).json()).settings.tax_options.DE);
  expect("portfolio: a tax question's answer is saved and used", church.church === 9 && /27\.995%/.test(await txt("#taxLines")), JSON.stringify(church));
  const report = await p.evaluate(async () => { const r = await fetch("/api/tax/report?year=2025"); return { ok: r.ok, text: await r.text() }; });
  expect("portfolio: the tax report is a printable page with the year's figures", report.ok && /Tax year 2025: Germany/.test(report.text) && /Print or save as PDF/.test(report.text) && /not tax advice/.test(report.text));
  await p.selectOption("#taxRes", ""); await p.waitForFunction(() => /Choose your tax residence/.test(document.querySelector("#taxIntro").textContent), null, { timeout: SLOW });
  expect("portfolio: look-through adds up", Math.abs(Object.values(led.allocation.sectorLookThrough).reduce((a, b) => a + b, 0) - led.total) < 1e-6, Object.keys(led.allocation.sectorLookThrough).slice(0, 4).join(", "));
  await shot("ledger");
  // Cash at your broker: a deposit, and what it leaves to invest after what's bought, at the top of Invest this month
  await pfTab("invest");
  await p.selectOption("#cashKind", "deposit"); await p.fill("#cashAmount", "10000"); await p.selectOption("#cashCur", "USD"); await p.click("#cashForm .btn");
  await p.waitForFunction(() => /to invest, since/.test(document.querySelector("#cashSum").innerText) && /Cash at your broker/.test(document.querySelector("#investSum").innerText), null, { timeout: SLOW });
  const cashShown = await p.evaluate(async () => ({ sum: document.querySelector("#cashSum").innerText.replace(/\s+/g, " "), api: (await (await fetch("/api/cash")).json()).balance, rows: document.querySelectorAll("#cashList tbody tr").length }));
  expect("cash: a deposit shows what's left to invest, in Invest this month too", cashShown.api && cashShown.rows === 1 && /to invest, since \d{4}-\d\d-\d\d/.test(cashShown.sum), cashShown.sum.slice(0, 140));
  await p.click("#cashListBox summary");
  await p.click("#cashList [data-cdel]");  // the walk accepts every confirm await p.waitForFunction(() => /Record the money you pay/.test(document.querySelector("#cashSum").innerText), null, { timeout: SLOW });
  expect("cash: deleting the entry takes it away", !(await p.evaluate(async () => (await (await fetch("/api/cash")).json()).balance)));
  // Orders: prepared from the targets with new money, one approved, marked done (into the ledger), the rest left
  await p.fill("#ordMoney", "5000"); await p.click("#ordForm .btn");
  await p.waitForFunction(() => document.querySelector("#ordPlan tbody tr") || /Nothing|hold nothing/.test(document.querySelector("#ordPlan").innerText), null, { timeout: SLOW });
  const draft = await p.evaluate(() => ({ rows: document.querySelectorAll("#ordPlan tbody tr").length, text: document.querySelector("#ordPlan").innerText.replace(/\s+/g, " ") }));
  expect("orders: prepared from the targets, each with its reason", draft.rows >= 1 && /target/.test(draft.text) && /After these/.test(draft.text) && !/undefined|NaN/.test(draft.text), draft.text.slice(0, 220));
  expect("orders: new money only, so no sales", !/\bSell\b/.test(await txt("#ordPlan tbody")));
  expect("orders: each order's fee has a column, and Settings is where fees are set", /fee/i.test(await txt("#ordPlan thead")) && /Set your broker's fees in Settings/.test(await txt("#ordPlan")));
  // not SPY: a later step deletes SPY's only lot
  const pick = await p.evaluate(() => [...document.querySelectorAll("#ordPlan tbody tr [data-stock]")].findIndex((td) => td.dataset.stock !== "SPY"));
  const firstOrder = await p.evaluate((i) => document.querySelectorAll("#ordPlan tbody tr [data-stock]")[i].dataset.stock, pick);
  await p.$$eval("#ordPlan tbody tr .ord-on", (bs, at) => bs.forEach((b, i) => { b.checked = i === at; }), pick);
  await p.locator("#ordPlan tbody tr").nth(pick).locator(".ord-shares").fill("1");
  await p.click("#ordApprove");
  await p.waitForSelector("#ordOpen .ord-done", { timeout: SLOW });
  const open = await p.evaluate(async () => (await fetch("/api/orders")).json());
  expect("orders: only the ticked one is approved, with the shares you changed", open.open.length === 1 && open.open[0].ticker === firstOrder && open.open[0].shares === 1, JSON.stringify(open.open.map((o) => [o.side, o.ticker, o.shares])));
  const ordCsv = await p.evaluate(async () => (await fetch("/api/orders.csv")).text());
  expect("orders: the CSV for the broker", /^Order,Action,Symbol/.test(ordCsv) && ordCsv.includes(`BUY,${firstOrder},1,LIMIT`), ordCsv.split("\n")[1]);
  const txBefore = (await p.evaluate(async () => (await fetch("/api/transactions")).json())).length;
  await p.click("#ordOpen .ord-done"); await p.locator('#modal input[name="fee"]').fill("1"); await p.click("#modal form .btn:not(.ghost)");
  await p.waitForFunction(() => /Recorded in your transactions/.test(document.querySelector("#toast")?.innerText || ""), null, { timeout: SLOW }); await p.waitForTimeout(1500);
  const txs = await p.evaluate(async () => (await fetch("/api/transactions")).json());
  expect("orders: marking done records the purchase, fee included", txs.length === txBefore + 1 && txs.some((t) => t.ticker === firstOrder && t.shares === 1 && /Order #\d+, fee 1/.test(t.note)), JSON.stringify(txs[0]));
  expect("orders: nothing open after it's done, and it's listed as done", !(await p.locator("#ordOpen .ord-done").count()) && /done, in the ledger/.test(await p.evaluate(() => document.querySelector("#ordOpen").textContent)));
  expect("orders: no bad text", !/undefined|NaN|\[object/.test(await txt("#ordCard")));
  await shot("orders");
  await pfTab("overview");
  await p.click("#pfTable thead th:nth-child(6)"); await p.waitForTimeout(200);
  await p.locator('#pfTable tbody tr:has-text("SPY") [data-lots]').click(); await p.waitForTimeout(300);
  await p.locator("#modal [data-del]").first().click(); await p.waitForFunction(() => document.querySelectorAll("#pfTable tbody tr").length === 4, null, { timeout: SLOW });
  expect("portfolio: delete a lot after sorting", true);
  // With SPY gone nothing is held in ETFs: the draft asks what to buy there, and buys the ticker you type
  await pfTab("invest");
  await p.fill("#ordMoney", "3000"); await p.click("#ordForm .btn");
  await p.waitForSelector('#ordPlan .ord-pick[data-class="ETFs"]', { timeout: SLOW });
  expect("orders: a class you hold nothing in asks what to buy", !(await p.locator('#ordPlan tbody tr [data-stock="SPY"]').count()) && /you hold nothing there/.test(await txt("#ordPlan")), (await txt("#ordPlan")).slice(0, 200));
  await p.locator('#ordPlan .ord-pick[data-class="ETFs"]').pressSequentially("spy"); await p.keyboard.press("Enter");
  await p.waitForSelector('#ordPlan tbody tr [data-stock="SPY"]', { timeout: SLOW });
  const picked = await p.evaluate(() => ({ text: document.querySelector("#ordPlan").innerText.replace(/\s+/g, " "), kept: document.querySelector('#ordPlan .ord-pick[data-class="ETFs"]').value }));
  expect("orders: the ticker you typed is bought, as your choice", /SPY is your choice/.test(picked.text) && picked.kept === "SPY" && !/undefined|NaN/.test(picked.text), picked.text.slice(0, 240));
  await shot("orders-pick");
  // Fractions are on by default; switching them off redrafts at once, in whole shares
  const spyShares = () => p.evaluate(() => Number(document.querySelector('#ordPlan tbody tr:has([data-stock="SPY"]) .ord-shares')?.value));
  const fracBefore = await spyShares();
  expect("orders: fractional shares on by default", (await p.isChecked("#ordFrac")) && !Number.isInteger(fracBefore), String(fracBefore));
  await p.click("#ordFrac");
  await p.waitForFunction(() => Number.isInteger(Number(document.querySelector('#ordPlan tbody tr:has([data-stock="SPY"]) .ord-shares')?.value)), null, { timeout: SLOW });
  expect("orders: switching fractions off redrafts at once, in whole shares", Math.floor(fracBefore) === (await spyShares()), `${fracBefore} -> ${await spyShares()}`);
  await shot("orders-switches");
  const afterLine = await p.evaluate(() => document.querySelector("#ordPlan .ord-after").textContent);
  expect("orders: classes with no target and nothing held aren't listed", !/0% → 0% \(target 0%\)/.test(afterLine), afterLine);
  await p.click("#ordPlan .ord-discard");
  expect("orders: Discard drops the suggestion, keeping the amount", !(await p.evaluate(() => document.querySelector("#ordPlan").innerHTML.trim())) && (await p.inputValue("#ordMoney")) === "3000"
    && !(await p.evaluate(async () => (await fetch("/api/orders")).json())).open.length);
  // This month, first on the dashboard: what you have, what to do, and a button that takes you to it
  await nav("dashboard"); await p.waitForSelector("#monthBody .month-v", { timeout: SLOW });
  const month = await p.evaluate(() => ({ first: document.querySelector("#view-dashboard > .card").id, text: document.querySelector("#monthBody").innerText.replace(/\s+/g, " "), btns: document.querySelectorAll("#monthBody [data-month]").length }));
  expect("dashboard: This month comes first, says what you have and what to do", month.first === "monthCard" && /You have/.test(month.text) && /to do/i.test(month.text) && !/NaN|undefined/.test(month.text), JSON.stringify(month));
  // The dashboard and Invest say one amount: both come from the plan's own
  const one = await p.evaluate(async () => { const [m, pl] = await Promise.all(["/api/month", "/api/plan"].map((u) => fetch(u).then((r) => r.json()))); const t = m.todo.find((x) => x.key === "invest"); return { card: t ? t.amount : 0, invest: pl.suggest }; });
  expect("dashboard: This month and Invest give the same amount", !one.card || Math.abs(one.card - one.invest) < 0.01, JSON.stringify(one));
  await nav("portfolio"); await p.waitForTimeout(800);
  // Each tab holds its cards: what you hold, then investing this month, then how it went, then the records
  const cardsOf = await p.evaluate(() => Object.fromEntries([...document.querySelectorAll("#view-portfolio .pf-panel")].map((el) =>
    [el.dataset.pftab, [...el.querySelectorAll(".card-h h3")].map((h) => h.firstChild.textContent.trim()).join(",")])));
  expect("portfolio: each tab holds its cards, in the order you act on them", cardsOf.overview === "Positions"
    && cardsOf.invest === "Invest this month,Cash at your broker,Your plan,Rebalancing" && /^Your performance vs benchmark.*,Risk,Core & satellite,Stress test$/.test(cardsOf.performance)
    && cardsOf.records === "Record a transaction,Dividends not recorded,Transactions,Tax year", JSON.stringify(cardsOf));
  await pfTab("overview");
  await p.click("#pfToRecord");
  await p.waitForFunction(() => document.activeElement?.id === "hTicker", null, { timeout: 5000 }).catch(() => {});
  expect("portfolio: + Record a transaction goes to the form", (await p.evaluate(() => document.activeElement?.id)) === "hTicker");
  // A comma is a decimal point; one that could mean thousands is asked for again; the total shows before saving
  const commas = [];
  for (const t of ["0,3", "1,000", "1.000,50", "2.5"]) { if (t === "2.5") await p.waitForTimeout(2700); await p.fill("#hShares", ""); await p.locator("#hShares").pressSequentially(t); await p.locator("#hShares").blur(); commas.push(await p.inputValue("#hShares")); }
  await p.fill("#hCost", "100"); const hTot = await txt("#hTotal");
  expect("portfolio: a comma in a number is a decimal point, never dropped, and the total shows before saving", commas.join("|") === "0.3|||2.5" && /2\.5 × .*100.* = .*250/.test(hTot), JSON.stringify({ commas, hTot }));
  await p.fill("#hShares", ""); await p.fill("#hCost", "");
  // Missing dividends can all be recorded at once
  if (await p.isVisible("#divAll")) {
    const missing = await p.evaluate(async () => (await (await fetch("/api/dividends/unrecorded")).json()).length);
    const had = await p.evaluate(async () => (await (await fetch("/api/transactions")).json()).filter((t) => t.kind === "dividend").map((t) => t.id));
    await p.click("#divAll"); await p.waitForTimeout(300); await p.fill("#modal input[name=tax]", "10"); await p.click("#modal form .btn:not(.ghost)");
    await p.waitForFunction(() => /Recorded \d+ dividends/.test(document.querySelector("#toast").innerText), null, { timeout: SLOW }); await p.waitForTimeout(1500);
    const got = await p.evaluate(async (had) => { const t = (await (await fetch("/api/transactions")).json()).filter((x) => x.kind === "dividend" && !had.includes(x.id)); return { n: t.length, taxed: t.every((x) => Math.abs(x.withheld / (x.amount + x.withheld) - 0.1) < 1e-4) , ids: t.map((x) => x.id) }; }, had);
    expect("portfolio: every missing dividend is recorded at once, with the tax kept", got.n === missing && got.taxed, JSON.stringify({ missing, n: got.n, taxed: got.taxed }));
    await p.evaluate(async (ids) => { for (const i of ids) await fetch(`/api/transactions/${i}`, { method: "DELETE" }); loadPortfolio(); }, got.ids); await p.waitForTimeout(3000);
  }
  // Back closes a pop-up and stays on the page
  await p.locator("#txTable [data-tedit]").first().click(); await p.waitForTimeout(300);
  await p.goBack(); await p.waitForTimeout(400);
  expect("portfolio: Back closes a pop-up and stays on the page", (await p.evaluate(() => document.querySelector("#modal").classList.contains("hidden"))) && (await p.evaluate(() => location.hash)) === "#portfolio/records", await p.evaluate(() => location.hash));
  // Every transaction can be edited; Escape closes the pop-up without saving
  await p.locator("#txTable [data-tedit]").first().click(); await p.waitForTimeout(300);
  const ed = await txt("#modalCard h3"); await p.keyboard.press("Escape"); await p.waitForTimeout(200);
  expect("portfolio: a transaction opens to edit, and Escape closes it", /^Edit (buy|sell|dividend) of /.test(ed) && await p.evaluate(() => document.querySelector("#modal").classList.contains("hidden")), ed);
  expect("portfolio: + Record a transaction opens Records & tax", (await p.evaluate(() => location.hash)) === "#portfolio/records");
  // Your plan: the month's money at the top of Invest this month, the goal's chance in Your plan
  await pfTab("invest");
  await p.fill("#ordMoney", "");
  await p.locator("#planMonthly").pressSequentially("800"); await p.fill("#planGoal", "250000"); await p.fill("#planBy", "2040-01-01");
  await p.click("#planForm .plan-go");
  await p.waitForFunction(() => /chance of/.test(document.querySelector("#planOut").innerText) && /still to go in/.test(document.querySelector("#investSum").innerText), null, { timeout: SLOW });
  const planText = await p.evaluate(() => document.querySelector("#planOut").innerText.replace(/\s+/g, " ") + " | " + document.querySelector("#investSum").innerText.replace(/\s+/g, " "));
  expect("plan: this month and the goal are shown with figures", /\d+% chance of/.test(planText) && /a month/.test(planText) && /still to go in of/.test(planText) && !/undefined|NaN/.test(planText), planText.slice(0, 220));
  const filled = Number(await p.inputValue("#ordMoney"));
  expect("plan: the amount to invest fills in from what's left of the month", filled > 0 && filled <= 800, String(filled));
  if (await p.locator("#planToOrders").count()) {
    await p.click("#planToOrders");
    await p.waitForFunction(() => document.querySelector("#ordPlan tbody tr"), null, { timeout: SLOW });
    expect("plan: Prepare these orders drafts the month's money", Number(await p.inputValue("#ordMoney")) > 0 && Number(await p.inputValue("#ordMoney")) <= 800);
    await p.click("#ordPlan .ord-discard");
  }
  await p.evaluate(async () => fetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ plan: { monthly: 0, goal: 0, by: "" } }) }));

  // Compare: "My holdings" fills in what's held, largest first
  await nav("compare"); await p.click("#cmpMine");
  await p.waitForFunction(() => !document.querySelector("#btnCompare").disabled && document.querySelectorAll("#cmpTable tbody tr").length > 0 && !/AAPL,SAP\.DE/.test(document.querySelector("#cmpTickers").value), null, { timeout: SLOW });
  const held = await p.evaluate(async () => (await (await fetch("/api/portfolio")).json()).positions.sort((a, b) => b.value - a.value).map((r) => r.ticker).slice(0, 8).join(","));
  expect("compare: My holdings fills in what you hold", (await p.inputValue("#cmpTickers")) === held && (await p.locator("#cmpTable tbody tr").count()) === held.split(",").length, held);

  // ---- Backtest
  await nav("backtest");
  expect("simulate: opens on the portfolio mix", (await txt("#btMode .on")) === "Portfolio mix");
  await p.click("#btMode button[data-mode=single]"); await p.waitForTimeout(200);
  // All at once or monthly: the only two choices (the timing rules were removed after the independent review)
  const strats = await p.evaluate(() => [...document.querySelectorAll("#bStrat option")].map((o) => o.value).join(","));
  expect("backtest: only all at once and monthly are offered, monthly first chosen", strats === "buy_hold,dca" && (await p.inputValue("#bStrat")) === "dca" && !(await p.locator("#bParams").count()), strats);
  for (const s of ["buy_hold", "dca"]) {
    for (const per of s === "dca" ? ["1y", "5y", "max"] : ["2y"]) {
      await p.fill("#bTicker", "SPY"); await p.selectOption("#bStrat", s); await p.selectOption("#bPeriod", per); await p.click("#btnBt");
      await p.waitForFunction(() => !document.querySelector("#btnBt").disabled, null, { timeout: SLOW }); await p.waitForTimeout(250);
      const t = await txt("#btTable");
      expect(`backtest ${s} ${per}`, /Total return/.test(t) && !/undefined|NaN/.test(t) && (await canvasDrawn("#btChart")), t.slice(0, 95));
    }
  }
  await shot("backtest");

  // ---- Portfolio backtest and futures: the same page, its other tab
  await p.click("#btMode button[data-mode=portfolio]");
  await p.waitForSelector("#pmRows .pm-row", { timeout: SLOW });
  expect("portfolio sim: the tab shows a mix", !(await p.evaluate(() => document.querySelector("#btPortfolio").classList.contains("hidden"))) && (await p.locator("#pmRows .pm-row").count()) >= 1);
  // a mix of two that doesn't add up to 100% says so, and isn't run
  await p.evaluate(() => { document.querySelector("#pmRows").innerHTML = ""; });
  await p.click("#pmAdd"); await p.click("#pmAdd");
  const rowsIn = p.locator("#pmRows .pm-row");
  await rowsIn.nth(0).locator(".pm-t").fill("SPY"); await rowsIn.nth(0).locator(".pm-w").pressSequentially("60");
  await rowsIn.nth(1).locator(".pm-t").fill("AAPL"); await rowsIn.nth(1).locator(".pm-w").pressSequentially("30");
  expect("portfolio sim: weights not adding to 100% are flagged", /90\.00%.*must make 100%/.test(await txt("#pmTotal")), await txt("#pmTotal"));
  await rowsIn.nth(1).locator(".pm-w").fill("40"); await rowsIn.nth(1).locator(".pm-w").dispatchEvent("input");
  expect("portfolio sim: 100% accepted", /100\.00%/.test(await txt("#pmTotal")) && !/must/.test(await txt("#pmTotal")), await txt("#pmTotal"));
  await p.selectOption("#pmPeriod", "3y"); await p.fill("#pmMonthly", "100"); await p.click("#pmRunPast");
  await p.waitForFunction(() => !document.querySelector("#pmRunPast").disabled, null, { timeout: SLOW }); await p.waitForTimeout(300);
  const past = await txt("#pmPastOut");
  expect("portfolio sim: the past has results, a chart and each year", /Yearly return/.test(past) && /Worst fall/.test(past) && /Return on the money added/.test(past)
    && (await p.locator("#pmYears tr").count()) >= 3 && !/undefined|NaN/.test(past) && (await canvasDrawn("#pmPastChart")), past.slice(0, 120));
  await p.fill("#mcYears", "5"); await p.fill("#mcMonthly", "100"); await p.fill("#mcGoal", "20000"); await p.click("#mcRun");
  await p.waitForFunction(() => !document.querySelector("#mcRun").disabled, null, { timeout: SLOW }); await p.waitForTimeout(300);
  const fut = await txt("#mcOut");
  expect("portfolio sim: the future shows a range, the goal and its assumptions", /Middle outcome/i.test(fut) && /Bad 1 in 10/i.test(fut) && /Reaches the goal/i.test(fut)
    && /Assumes/.test(fut) && /12-month blocks/.test(fut) && !/undefined|NaN/.test(fut) && (await canvasDrawn("#mcChart")), fut.slice(0, 120));
  await shot("portfolio-sim");
  // Score check: each score's evidence (rank IC, t, verdict) and the changes tested, adopted or not, with why.
  // Demo only: live, a fresh server would download four years of statements and prices for every followed stock,
  // hundreds of requests a run, which is what gets the computer refused by Yahoo. tests/test_smoke.py checks the method.
  if (MODE === "demo") {
  // Score check is under Discover now: its own sub-tab, the same screen without Simulate's switch
  await nav("scorecheck");
  const scPlace = await p.evaluate(() => ({ hash: location.hash, on: document.querySelector("#nav a.active")?.dataset.group, sub: document.querySelector("#subnav a.on")?.dataset.route,
    switch: !document.querySelector(".bt-switch").classList.contains("hidden") }));
  expect("score check: under Discover, its own sub-tab, without Simulate's switch", scPlace.hash === "#scorecheck" && scPlace.on === "discover" && scPlace.sub === "scorecheck" && !scPlace.switch, JSON.stringify(scPlace));
  // The first run builds in the background (every stock in the list): the tab says how far it's got meanwhile
  await p.waitForFunction(() => /of \d+ stocks/.test(document.querySelector("#scTable").innerText) || document.querySelector("#scTable table"), null, { timeout: SLOW });
  expect("score check: building in the background says how far it's got", /of \d+ stocks|Rank IC/.test(await txt("#scTable")), await txt("#scTable"));
  await p.waitForFunction(() => document.querySelector("#scTable table") || /No price|stopped/.test(document.querySelector("#scTable").innerText), null, { timeout: SLOW * 4 });
  const sc = await p.evaluate(() => ({ rows: [...document.querySelectorAll("#scTable tr")].slice(1).map((r) => r.innerText.replace(/\s+/g, " ")),
    cands: [...document.querySelectorAll("#scCands tr")].slice(1).map((r) => r.innerText.replace(/\s+/g, " ")), regions: document.querySelectorAll("#scRegions tr").length,
    meta: document.querySelector("#scMeta").innerText, method: document.querySelector("#scMethod").innerText, caveats: document.querySelectorAll("#scCaveats li").length }));
  expect("score check: each score everywhere, on the deciding and the confirming regions", sc.rows.length === 6 && sc.rows.every((r) => (r.match(/works|suggestive|no evidence|works backwards|not enough data/g) || []).length >= 3)
    && /^Overall score/.test(sc.rows[5]) && /stocks · \d{4}-\d\d to \d{4}-\d\d/.test(sc.meta) && /rank IC/.test(sc.method) && sc.caveats === 8 && sc.regions === 7, JSON.stringify(sc).slice(0, 300));
  expect("score check: the three changes tested, each adopted or not with why", sc.cands.length === 3 && sc.cands.every((r) => /adopted/.test(r)) && !/undefined|NaN/.test(sc.cands.join(" ")), sc.cands.slice(0, 2).join(" | "));
  const fit = await p.evaluate(() => ["#scTable", "#scCands"].map((x) => { const e = document.querySelector(x); return [x, e.clientWidth, e.scrollWidth]; }));
  expect("score check: the tables fit their card, no column cut off at the right", fit.every(([, c, w]) => w <= c + 2), JSON.stringify(fit));
  expect("score check: its terms are explained, the robustness checks in their own fold", await p.evaluate(() => document.querySelectorAll("#scTable th .info").length >= 6 && /first half/.test(document.querySelector("#scChecks").textContent)));
  await p.click('.sc-detail:last-of-type summary'); await p.click('#scKind [data-sc="risk"]'); await p.waitForTimeout(300);
  expect("score check: month by month, a score's IC per date", (await canvasDrawn("#scChart")) && await p.evaluate(() => /Calm: rank IC/.test(state.charts.scChart.data.datasets[0].label)));
  // Round 3 (within the sector) is its own run, started once round 2's is kept: shown when it's done
  for (let i = 0; i < 120; i++) {  // a promise from waitForFunction counts as true at once: ask until the run is done
    if (!(await p.evaluate(async () => (await (await fetch("/api/scorecheck?round=3")).json()).building))) break;
    await p.waitForTimeout(2000);
  }
  await nav("backtest"); await nav("scorecheck");
  await p.waitForSelector("#scR3 table", { timeout: SLOW }).catch(() => {});
  const r3 = await p.evaluate(() => ({ cands: [...document.querySelectorAll("#scR3 tr")].slice(1).map((r) => r.innerText.replace(/\s+/g, " ")), note: document.querySelector("#scR3 p")?.innerText || "" }));
  expect("score check: round 3, value, quality and growth within the sector, each adopted or not, and the overall score beside", r3.cands.length === 3
    && r3.cands.every((r) => /within its sector/.test(r) && /adopted/.test(r)) && /For information \(not a test\)/.test(r3.note) && !/undefined|NaN/.test(r3.cands.join(" ") + r3.note), JSON.stringify(r3).slice(0, 300));
  await shot("score-check");
  }
  await nav("backtest");
  await p.click("#btMode button[data-mode=single]");
  expect("portfolio sim: back to a single asset, under Portfolio's Simulate", !(await p.evaluate(() => document.querySelector("#btSingle").classList.contains("hidden")))
    && (await p.evaluate(() => document.querySelector("#nav a.active")?.dataset.group)) === "portfolio" && !(await p.locator('#btMode [data-mode="score"]').count()));

  // ---- Journal & alerts
  await nav("journal");
  await p.fill("#jTicker", "MSFT"); await p.selectOption("#jAction", "buy"); await p.fill("#jPrice", "400"); await p.fill("#jThesis", "walk test"); await p.fill("#jInval", "growth slows"); await p.fill("#jStop", "300"); await p.fill("#jTarget", "900"); await p.fill("#jReview", "2020-01-01");
  await p.click("#btnJournalAdd"); await p.waitForFunction(() => /walk test/.test(document.querySelector("#journalList").innerText), null, { timeout: SLOW }); await p.waitForTimeout(400);
  const jLogos = await withLogos("#journalList .jentry");
  expect("journal: every entry has a logo", jLogos[0] > 0 && jLogos[0] === jLogos[1], jLogos.join("/"));
  expect("journal: entry shows return since entry", /since entry/.test(await txt("#journalList")), (await txt("#journalList")).slice(0, 110));
  expect("journal: scorecard waits for a day", /check back/.test(await txt("#jScore")));
  dialogAnswer = "learned something"; await p.click("[data-out]"); await p.waitForFunction(() => /learned something/.test(document.querySelector("#journalList").innerText), null, { timeout: 20000 });
  expect("journal: record an outcome", true);
  refusalExpected = /\/api\/alerts$/;
  await p.fill("#aTicker", "SPY"); await p.selectOption("#aKind", "price_above"); await p.fill("#aValue", "0.01"); await p.click("#btnAlertAdd"); await p.waitForTimeout(1200);
  refusalExpected = null;
  expect("alerts: one that would go off at once is refused", /already above|too far/.test(await txt("#toast")), await txt("#toast"));
  await p.evaluate(async () => { await fetch("/api/alerts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticker: "SPY", kind: "price_above", value: 0.01 }) }); });
  await nav("dashboard"); await nav("journal"); await p.waitForSelector("#alertTable [data-adel]", { timeout: SLOW });
  await p.click("#btnCheckAlerts"); await p.waitForTimeout(3000);
  const aLogos = await withLogos("#alertTable tbody tr");
  expect("alerts: every alert has a logo", aLogos[0] > 0 && aLogos[0] === aLogos[1], aLogos.join("/"));
  expect("alerts: fire on Check now", /triggered/.test(await txt("#alertTable")), await txt("#toast"));
  await shot("journal");
  const del = await p.evaluate(() => { const b = document.querySelector("#alertTable [data-adel]").getBoundingClientRect(), w = document.querySelector("#alertTable").getBoundingClientRect(); return [Math.round(b.right), Math.round(w.right)]; });
  expect("alerts: Delete button in view", del[0] <= del[1], del.join("/"));
  await p.click("#alertTable thead th:nth-child(1)"); await p.waitForTimeout(150);
  const alertsBefore = await p.locator("#alertTable [data-adel]").count();
  await p.locator("#alertTable [data-adel]").first().click(); await p.waitForTimeout(900);
  expect("alerts: delete after sorting", (await p.locator("#alertTable [data-adel]").count()) === alertsBefore - 1);
  await p.locator("[data-jdel]").first().click(); await p.waitForTimeout(900);
  expect("journal: delete an entry", !/walk test/.test(await txt("#journalList")));

  // ---- Opportunities: four charts from one scoring, each bar opening its stock; the dashboard card leads here
  if (MODE === "live") await p.evaluate(() => localStorage.setItem("oppMarkets", JSON.stringify(["Europe", "Middle East & Africa"])));
  await nav("opportunities");
  await p.waitForFunction(() => /stocks scored/.test(document.querySelector("#oppStatus").innerText), null, { timeout: SLOW });
  await p.waitForTimeout(500);
  const drawn = [];
  drawn.push(await canvasDrawn("#oppMap"));
  // The table under the map: best overall score first, 25 rows then Show all, views as tabs
  const tbl = await p.evaluate(() => ({ status: document.querySelector("#oppStatus").innerText, tabs: [...document.querySelectorAll("#oppTabs button")].map((b) => b.dataset.view),
    on: document.querySelector("#oppTabs .on")?.dataset.view, heads: [...document.querySelectorAll("#oppTable th")].map((th) => th.childNodes[0].textContent.trim()),
    scores: [...document.querySelectorAll("#oppTable tbody tr")].map((tr) => Number(tr.children[3].querySelector("b").textContent)), more: document.querySelector("#oppMore").textContent,
    infos: document.querySelectorAll("#oppTable th .info").length }));
  // The map shows only the cheap-and-rising corner
  const mapPts = await p.evaluate(() => { const z = state.opp.data.rules.zone; return { z, bad: state.charts.oppMap.data.datasets[0].data.filter((d) => d.x < z || d.y < z).length, n: state.charts.oppMap.data.datasets[0].data.length,
    dash: state.charts.dashOppChart ? state.charts.dashOppChart.data.datasets[0].data.filter((d) => d.x < z || d.y < z).length : 0 }; });
  expect("opportunities: the maps show only the cheap-and-rising corner", mapPts.bad === 0 && mapPts.dash === 0 && mapPts.n > 0, JSON.stringify(mapPts));
  // Every dot in the corner keeps its own name, next to it (no shared names); the y axis's arrow points up once
  // rotated; the region filters are the same chips as in Settings
  const mapLook = await p.evaluate(() => { const c = state.charts.oppMap; return { n: c.data.datasets[0].data.length, named: (c.$named || []).length, shared: (c.$named || []).filter((x) => typeof x !== "string").length,
    y: c.options.scales.y.title.text, chips: document.querySelector("#oppMarkets").classList.contains("chips") && document.querySelector("#scrMarkets").classList.contains("chips") }; });
  expect("opportunities: each dot named on its own, nearly all of them; the y axis points up; the filters are chips",
    mapLook.shared === 0 && mapLook.named >= mapLook.n * 0.85 && /→$/.test(mapLook.y) && mapLook.chips, JSON.stringify(mapLook));
  expect("opportunities: the map, and a table of the best opportunities sorted by overall score", drawn.every(Boolean) && /stocks scored/.test(tbl.status)
    && tbl.tabs.join() === "best,corner,fit" && tbl.on === "best" && tbl.scores.length === 25 && tbl.scores.every((v, i) => i === 0 || v <= tbl.scores[i - 1])
    && ["Rank", "Stock", "Sector", "Overall score", "Value", "Quality", "Growth", "Trend", "Calm", "P/E", "1-year return", "Below high", "Moves with you", "Why"].every((h) => tbl.heads.includes(h)) && /^Show all \d+/.test(tbl.more)
    && tbl.infos === 12,
    `${tbl.status} | ${tbl.heads.join(",")} | ${tbl.scores.slice(0, 5).join(",")} | ${tbl.more}`);
  await p.click("#oppMore"); await p.waitForTimeout(200);
  const oppRowsAll = await p.locator("#oppTable tbody tr").count();
  expect("opportunities: Show all lists every stock scored", oppRowsAll > 25 && oppRowsAll === Number(tbl.more.match(/\d+/)[0]), `${oppRowsAll} rows`);
  await p.click("#oppMore");
  await p.locator("#oppTable tbody tr").nth(1).hover(); await p.waitForTimeout(200);
  const spot = await p.evaluate(() => ({ active: state.charts.oppMap.getActiveElements().map((e) => state.charts.oppMap.data.datasets[0].data[e.index].row.ticker), row: document.querySelectorAll("#oppTable tbody tr")[1].dataset.stock }));
  expect("opportunities: hovering a row lights up its dot on the map", spot.active.length === 1 && spot.active[0] === spot.row, JSON.stringify(spot));
  await p.click('#oppTabs [data-view="corner"]'); await p.waitForTimeout(200);
  const sale = await p.evaluate(() => ({ on: document.querySelector("#oppTabs .on")?.dataset.view, help: document.querySelector("#oppTableHelp").textContent, rows: document.querySelectorAll("#oppTable tbody tr").length, n: Number(document.querySelector('#oppTabs [data-view="corner"] .muted').textContent),
    tabs: [...document.querySelectorAll("#oppTabs button")].map((b) => b.dataset.view).join(",") }));
  expect("opportunities: a view tab shows its own list with its rule; no Quality on sale", sale.on === "corner" && /value and momentum scores both/.test(sale.help) && sale.rows === Math.min(sale.n, 25) && sale.tabs === "best,corner,fit", JSON.stringify(sale));
  await p.click('#oppTabs [data-view="fit"]'); await p.waitForTimeout(200);
  expect("opportunities: the fit view adds its Fit column", (await p.evaluate(() => [...document.querySelectorAll("#oppTable th")].some((th) => /^Fit/.test(th.textContent)) || /holdings|history/.test(document.querySelector("#oppTable").textContent))));
  await p.click('#oppTabs [data-view="best"]'); await p.waitForTimeout(200);
  // The map zooms with Ctrl + wheel around the pointer (a plain wheel scrolls the page), names every stock in view,
  // moves with a drag (which doesn't open a stock), and resets
  await p.locator("#oppMap").scrollIntoViewIfNeeded();
  const mapRange = () => p.evaluate(() => { const s = state.charts.oppMap.scales; return [s.x.min, s.x.max, s.y.min, s.y.max].map((v) => Math.round(v * 10) / 10); });
  const mapAt = (v) => p.evaluate((v) => { const c = state.charts.oppMap, r = c.canvas.getBoundingClientRect(); return { x: r.left + c.scales.x.getPixelForValue(v), y: r.top + c.scales.y.getPixelForValue(v) }; }, v);
  let pt = await mapAt(70);
  await p.mouse.move(pt.x, pt.y);
  const scrolledFrom = await p.evaluate(() => scrollY);
  await p.mouse.wheel(0, 120); await p.waitForTimeout(200);
  const plainWheel = { range: await mapRange(), scrolled: (await p.evaluate(() => scrollY)) !== scrolledFrom };
  await p.evaluate(() => window.scrollTo(0, scrollY - 120)); await p.waitForTimeout(150);
  pt = await mapAt(70); await p.mouse.move(pt.x, pt.y);
  await p.keyboard.down("Control"); for (let i = 0; i < 4; i++) { await p.mouse.wheel(0, -100); await p.waitForTimeout(60); } await p.keyboard.up("Control");
  const zoomedTo = await mapRange(), stillAt = await mapAt(70);
  expect("opportunities: Ctrl + wheel zooms the map around the pointer; a plain wheel scrolls the page",
    plainWheel.range.join() === `${mapPts.z - 2},106,${mapPts.z - 2},106` && plainWheel.scrolled && zoomedTo[1] - zoomedTo[0] < 30 && zoomedTo[0] < 70 && zoomedTo[1] > 70
    && Math.abs(stillAt.x - pt.x) < 14 && Math.abs(stillAt.y - pt.y) < 14 && await p.isVisible("#oppMapReset"), JSON.stringify({ plainWheel, zoomedTo, moved: [Math.round(stillAt.x - pt.x), Math.round(stillAt.y - pt.y)] }));  // the axis labels change width, so the plot shifts a few pixels
  const ticks = await p.evaluate(() => state.charts.oppMap.scales.x.ticks.map((t) => t.value));
  expect("opportunities: zoomed in, the marks are finer", ticks.length >= 3 && ticks[1] - ticks[0] <= 10, ticks.join(","));
  const mapBox = await p.locator("#oppMap").boundingBox();
  await p.mouse.move(mapBox.x + mapBox.width / 2, mapBox.y + mapBox.height / 2); await p.mouse.down();
  await p.mouse.move(mapBox.x + mapBox.width / 2 + 120, mapBox.y + mapBox.height / 2 + 60, { steps: 6 }); await p.mouse.up(); await p.waitForTimeout(300);
  const dragged = await mapRange();
  expect("opportunities: a drag moves the zoomed map and opens nothing", dragged[0] < zoomedTo[0] && dragged[2] > zoomedTo[2] && (await p.evaluate(() => location.hash)) === "#opportunities", JSON.stringify(dragged));
  await p.click("#oppMapReset"); await p.waitForTimeout(200);
  expect("opportunities: Reset zoom shows the whole map again", (await mapRange()).join() === `${mapPts.z - 2},106,${mapPts.z - 2},106` && !(await p.isVisible("#oppMapReset")), JSON.stringify(await mapRange()));
  const first = await p.evaluate(() => document.querySelector("#oppTable tbody tr").dataset.stock);
  await p.locator("#oppTable tbody tr").first().click();
  await p.waitForFunction((t) => document.querySelector("#rSym")?.textContent === t, first, { timeout: SLOW });
  expect("opportunities: clicking a row opens that stock", true, first);

  // ---- Ask: the AI icon in the sidebar opens it; with AI off (as in every test run), the page says how to set it up
  await p.click("#modeBadge .st.ai"); await p.waitForTimeout(300);
  expect("ask: the sidebar's AI icon opens Ask ClearYieldAI", (await p.evaluate(() => location.hash)) === "#ask" && !(await p.evaluate(() => document.querySelector("#view-ask").classList.contains("hidden"))));
  // The Yahoo mark opens Yahoo Finance in a new tab: the front page here, the stock's page on Research (not loaded in the test)
  // Records what a click asks the browser to open, without opening Yahoo
  const yahooTab = async () => {
    await p.evaluate(() => { window.__open = window.open; window.__opened = null; window.open = (u, t, f) => { window.__opened = [u, t, f]; return null; }; });
    await p.click("#modeBadge .st.yahoo");
    return p.evaluate(() => { window.open = window.__open; return (window.__opened || []).join(" "); });
  };
  const front = await yahooTab();
  await research("AAPL");
  const quote = await yahooTab();
  expect("sidebar: the Yahoo mark opens Yahoo Finance in a new tab, the stock's page on Research",
    front === "https://finance.yahoo.com/ _blank noopener,noreferrer" && quote === "https://finance.yahoo.com/quote/AAPL/ _blank noopener,noreferrer", `${front} | ${quote}`);
  await nav("ask"); await p.waitForTimeout(300);
  const askInfo = await p.evaluate(() => ({ examples: document.querySelectorAll("#askExamples, .ask-ex").length, intro: document.querySelector("#askIntro p").innerText }));
  // Before the first question, the explanation and the box sit in the middle, the box ready to type in;
  // Shift+Enter starts a new line and the box grows with it
  const empty = await p.evaluate(() => { const b = document.querySelector(".ask-composer").getBoundingClientRect();
    return { mid: b.top > innerHeight * 0.25 && b.bottom < innerHeight * 0.85, focused: document.activeElement?.id === "askInput", h: document.querySelector("#askInput").offsetHeight }; });
  await p.locator("#askInput").pressSequentially("one"); await p.keyboard.press("Shift+Enter"); await p.locator("#askInput").pressSequentially("two");
  const grown = await p.evaluate(() => ({ v: document.querySelector("#askInput").value, h: document.querySelector("#askInput").offsetHeight }));
  expect("ask: before the first question the box sits in the middle, focused; Shift+Enter adds a line and the box grows",
    empty.mid && empty.focused && grown.v === "one\ntwo" && grown.h > empty.h, JSON.stringify({ empty, grown }));
  await p.fill("#askInput", "How is my portfolio doing?"); await p.press("#askInput", "Enter"); await p.waitForTimeout(300);
  expect("ask: a short explanation, no example questions, and it says when AI is off", askInfo.examples === 0 && askInfo.intro.length < 250 && /AI_PROVIDER|isn't set up/.test(await txt("#askStatus")) && !(await p.locator("#askAnswers .ask-answer").count()), await txt("#askStatus"));
  // Figures in an answer are marked: unsupported ones highlighted wherever they appear (however the thousands are
  // separated), worked-out ones underlined with how, and never inside a longer number
  const marked_ = await p.evaluate(() => {
    const box = document.createElement("div");
    box.innerHTML = markFigures("<p>Core is 94.4%, you hold €35 816.51, it could rise 40% (not 1,400 or 40.5).</p><p><code>40</code></p>",
      { unmatched: ["40", "€35,816.51"], derived: [{ figure: "94.4%", how: "100% − 5.6%" }] });
    return { bad: [...box.querySelectorAll("mark.fig-bad")].map((m) => m.textContent), worked: [...box.querySelectorAll("mark.fig-worked")].map((m) => `${m.textContent}|${m.title}`) };
  });
  // An answer keeps only the links its sources gave it (a page it read could ask for a link carrying your holdings out);
  // the check says what the tick proves, and names figures from a web page or from your question apart
  const guard_ = await p.evaluate(() => {
    const box = document.createElement("div");
    box.innerHTML = safeHtml("See [Reuters](https://reuters.com/a), [this](https://evil.example/?d=VWCE%2041200) and [AAPL](#research/AAPL).", ["https://reuters.com/a"]);
    const links = [...box.querySelectorAll("a")].map((a) => `${a.getAttribute("href")}|${a.target}|${a.rel}`);
    const foot = document.createElement("div");
    foot.innerHTML = briefFooter({ by: "test", check: { checked: 4, unmatched: [], derived: [], quotes: [], web: ["12.4%"], asked: ["3.7%"] } });
    const ok = document.createElement("div");
    ok.innerHTML = briefFooter({ by: "test", check: { checked: 3, unmatched: [], derived: [], quotes: [] } });
    const marks = document.createElement("div");
    marks.innerHTML = markFigures("<p>Revenue grew 12.4% and your 3.7% target.</p>", { unmatched: [], derived: [], web: ["12.4%"], asked: ["3.7%"] });
    return { links, text: box.textContent, foot: foot.textContent, ok: ok.textContent, marks: [...marks.querySelectorAll("mark.fig-web")].map((m) => m.title) };
  });
  expect("ask: answers keep only their sources' links; the check says what it proves and names web and question figures apart",
    guard_.links.length === 2 && guard_.links[0] === "https://reuters.com/a|_blank|noopener noreferrer" && guard_.links[1].startsWith("#research/AAPL")
    && /this/.test(guard_.text) && /2 of 4 numbers appear in ClearYield's data/.test(guard_.foot) && /only on a web page/.test(guard_.foot) && /only from your question/.test(guard_.foot)
    && /^All 3 numbers appear in ClearYield's data\. Whether they're used correctly isn't checked\./.test(guard_.ok) && guard_.marks.length === 2, JSON.stringify(guard_));
  // A quotation the sources don't have word for word is marked too
  const quoted_ = await p.evaluate(() => { const box = document.createElement("div");
    box.innerHTML = markFigures("<p>Zacks wrote “Novo shares jumped on strong sales” today.</p>", { unmatched: [], derived: [], quotes: ["Novo shares jumped on strong sales"] });
    return [...box.querySelectorAll("mark.fig-bad")].map((m) => `${m.textContent}|${m.title}`); });
  expect("ask: misquotes are marked", quoted_.join() === "Novo shares jumped on strong sales|Not in the sources word for word", JSON.stringify(quoted_));
  // A question runs in the background: the page shows each step and what it's doing as it happens, then the answer
  // with its tickers linked to Research; a follow-up carries the earlier answer, "New conversation" starts afresh.
  // The AI and the job are stood in for (demo mode has no AI).
  {
    const sent = [];
    let polls = 0;
    const step = { tool: "get_stock", args: { ticker: "NVDA" }, ok: true };
    const answer = { id: "a1", answer: "NVDA fell 6.6% on the latest day.", steps: [step], calls: 2, waited: 3, by: "m via Groq", check: { checked: 1, unmatched: [], derived: [], quotes: [] }, revised: null, followed: 0 };
    const startAsk = (r) => { sent.push(r.request().postDataJSON()); r.fulfill({ contentType: "application/json", body: JSON.stringify({ id: `j${sent.length}` }) }); };
    const jobAsk = (r) => {
      polls += 1;
      const events = [{ step, t: 0.4 }, { phase: "thinking", round: 1, t: 0.5 }, ...(polls > 1 ? [{ phase: "waiting", seconds: 3, t: 1 }] : [])];
      const done = polls > 3;
      r.fulfill({ contentType: "application/json", body: JSON.stringify({ status: done ? "done" : "running", events, elapsed: polls, ...(done ? { result: { ...answer, id: `a${sent.length}`, followed: sent.length - 1 } } : {}) }) });
    };
    await p.route("**/api/ask/start", startAsk); await p.route("**/api/ask/job/*", jobAsk);
    await p.evaluate(() => { state.meta.aiInfo = { ...(state.meta.aiInfo || {}), on: true }; });
    await p.fill("#askInput", "Why did Nvidia move today?"); await p.press("#askInput", "Enter");
    await p.waitForFunction(() => /Still working…/.test(document.querySelector(".ask-live .ask-now-text")?.textContent || ""), null, { timeout: 10000 });
    const live = await p.evaluate(() => ({ steps: [...document.querySelectorAll(".ask-live-steps li")].map((li) => li.textContent), now: document.querySelector(".ask-now-text").textContent }));
    expect("ask: while it works, the page shows each step, and a pause plainly, without plan or limit details", live.steps.join() === "Looked up NVDA" && /^Still working…$/.test(live.now.trim()) && !/allowance|plan|limit/i.test(live.now), JSON.stringify(live));
    await p.waitForSelector(".ask-thread .ask-answer", { timeout: 10000 });
    const done1 = await p.evaluate(() => ({ live: !!document.querySelector(".ask-live"), link: document.querySelector(".ask-answer .ask-stock")?.dataset.stock, how: document.querySelector(".ask-answer .ask-steps summary").textContent,
      newBtn: !document.querySelector("#askNew").classList.contains("hidden") }));
    expect("ask: the answer replaces the progress, its tickers link to Research, and says how long it took", !done1.live && done1.link === "NVDA" && /1 look-up, 2 model calls, \d+ s$/.test(done1.how.trim()) && !/waiting|allowance/.test(done1.how) && done1.newBtn, JSON.stringify(done1));
    polls = 0;
    await p.fill("#askInput", "And its dividend?"); await p.press("#askInput", "Enter");
    await p.waitForFunction(() => document.querySelectorAll(".ask-thread.current .ask-answer").length === 2, null, { timeout: 10000 });
    const follow = await p.evaluate(() => ({ pill: document.querySelectorAll(".ask-thread.current .ask-answer")[1].querySelector(".ask-q .pill")?.textContent, threads: document.querySelectorAll(".ask-thread").length }));
    expect("ask: a follow-up carries the earlier answer and joins its conversation", JSON.stringify(sent[1].follow) === '["a1"]' && follow.pill === "Follow-up" && follow.threads === 1, JSON.stringify({ follow, sent }));
    // Like a chat: oldest first, the explanation gone, and the box held at the bottom of the window while scrolling up
    await p.evaluate(() => { document.querySelector(".ask-answer .brief").insertAdjacentHTML("beforeend", "<p>filler</p>".repeat(80)); scrollTo(0, 0); });
    await p.waitForTimeout(200);
    const chat = await p.evaluate(() => { const b = document.querySelector(".ask-composer").getBoundingClientRect(), qs = [...document.querySelectorAll(".ask-answer .ask-q")].map((q) => q.textContent);
      return { order: qs, intro: getComputedStyle(document.querySelector("#askIntro")).display, bottom: Math.round(innerHeight - b.bottom), visible: b.top < innerHeight && b.top > innerHeight - 200 }; });
    expect("ask: the conversation reads oldest first, with the question box kept at the bottom of the window",
      /Nvidia/.test(chat.order[0]) && /dividend/.test(chat.order[1]) && chat.intro === "none" && chat.visible && chat.bottom >= 0 && chat.bottom < 4, JSON.stringify(chat));
    await p.click("#askNew"); polls = 0;
    const cleared = await p.evaluate(() => ({ answers: document.querySelectorAll("#askAnswers .ask-answer").length, empty: document.querySelector("#view-ask").classList.contains("ask-empty") }));
    await p.fill("#askInput", "How are markets?"); await p.press("#askInput", "Enter");
    await p.waitForFunction(() => document.querySelector(".ask-thread.current .ask-answer"), null, { timeout: 10000 });
    const fresh = await p.evaluate(() => document.querySelectorAll(".ask-thread").length);
    expect("ask: New conversation clears the page and starts afresh", JSON.stringify(sent[2].follow) === "[]" && !cleared.answers && cleared.empty && fresh === 1, JSON.stringify({ sent: sent[2], cleared, fresh }));
    // A ticker link opens the stock
    await p.click(".ask-thread.current .ask-answer .ask-stock");
    await p.waitForFunction(() => location.hash === "#research/NVDA", null, { timeout: SLOW });
    expect("ask: a ticker in an answer opens it in Research", true);
    // Hand-offs. From the Screener: a sentence with parts no filter expresses goes to Ask whole; "Ask about these"
    // leaves a question about the matches in Ask's box to edit, without sending it
    await nav("screener");
    await p.fill("#scrQuery", "wide moat stocks"); await p.press("#scrQuery", "Enter");
    await p.waitForSelector("#scrAskAbout", { timeout: SLOW });
    const handoff = await p.evaluate(() => ({ instead: !!document.querySelector("#scrToAsk"), about: !!document.querySelector("#scrAskAbout") }));
    const before = sent.length;
    await p.click("#scrAskAbout"); await p.waitForTimeout(300);
    const about = await p.evaluate(() => ({ view: location.hash, q: document.querySelector("#askInput").value, focused: document.activeElement?.id }));
    expect("screener: Ask about these opens Ask with a question about the matches, ready to edit, not sent",
      handoff.instead && handoff.about && about.view === "#ask" && /^Of the Screener's \d+ matches for "wide moat stocks" \(best first: [A-Z]/.test(about.q) && about.focused === "askInput" && sent.length === before,
      JSON.stringify({ handoff, about }));
    await nav("screener"); polls = 0;
    await p.click("#scrToAsk");
    await p.waitForFunction(() => document.querySelector(".ask-thread .ask-answer"), null, { timeout: 10000 });
    expect("screener: Ask ClearYieldAI instead sends the sentence to Ask", sent.length === before + 1 && sent[before].question === "wide moat stocks" && JSON.stringify(sent[before].follow) === "[]", JSON.stringify(sent[before]));
    // From Ask: an answer that ran a screen opens it in the Screener, where every match shows
    answer.steps = [step, { tool: "screen", args: { question: "cheap european banks" }, ok: true }];
    polls = 0;
    await p.fill("#askInput", "Which European banks are cheap?"); await p.press("#askInput", "Enter");
    await p.waitForSelector(".ask-actions button", { timeout: 10000 });
    await p.click(".ask-actions button");
    await p.waitForFunction(() => location.hash === "#screener" && /matches out of/.test(document.querySelector("#scrInfo").innerText) && !document.querySelector("#btnScr").disabled, null, { timeout: SLOW });
    expect("ask: an answer that ran a screen opens it in the Screener", (await p.inputValue("#scrQuery")) === "cheap european banks" && /Banks only/.test(await txt("#scrInfo")), (await txt("#scrInfo")).slice(0, 120));
    answer.steps = [step];
    await p.unroute("**/api/ask/start", startAsk); await p.unroute("**/api/ask/job/*", jobAsk);
    await nav("ask");
    // A question that stops stays on the page with the reason in plain sight and Try again; an error with no text
    // (a dropped connection) still says what happened. It used to vanish back to the empty page.
    await p.evaluate(() => newAskConversation());
    const failStart = (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify({ id: "jf" }) });
    let failWith = "";
    const failJob = (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify({ status: "error", error: failWith, code: 503, events: [], elapsed: 1 }) });
    await p.route("**/api/ask/start", failStart); await p.route("**/api/ask/job/*", failJob);
    await p.fill("#askInput", "Which EU energy stocks use only fossil fuels?"); await p.press("#askInput", "Enter");
    await p.waitForSelector(".ask-failed .ask-error", { timeout: 10000 });
    const failed = await p.evaluate(() => ({ q: document.querySelector(".ask-failed .ask-q").textContent, why: document.querySelector(".ask-failed .ask-error").textContent,
      retry: !!document.querySelector(".ask-failed .ask-retry"), empty: document.querySelector("#view-ask").classList.contains("ask-empty") }));
    expect("ask: a question that stops stays, with a plain reason and Try again", /EU energy/.test(failed.q) && /didn't answer|Try again/.test(failed.why) && failed.retry && !failed.empty, JSON.stringify(failed));
    failWith = "The AI is busy right now. Try again in about 20 seconds.";
    await p.click(".ask-failed .ask-retry");
    await p.waitForFunction(() => /busy right now/.test(document.querySelector(".ask-failed .ask-error")?.textContent || ""), null, { timeout: 10000 });
    expect("ask: Try again asks once more, and shows the new reason", (await p.locator(".ask-failed").count()) === 1);
    await p.unroute("**/api/ask/start", failStart); await p.unroute("**/api/ask/job/*", failJob);
    await p.evaluate(() => newAskConversation());
  }
  // A web search step lists its pages as links that open in a new tab; a link that isn't http(s) is dropped
  const links_ = await p.evaluate(() => { const box = document.createElement("div");
    box.innerHTML = webLinks({ tool: "web_search", ok: true, links: [{ title: "Novo cuts its outlook", url: "https://www.reuters.com/a", site: "reuters.com", date: "2026-11-05" }, { title: "x", url: "javascript:alert(1)" }] }) +
      webLinks({ tool: "web_search", ok: true, links: [], source: "Groq's browser search" });
    return { hrefs: [...box.querySelectorAll("a")].map((a) => `${a.href}|${a.target}`), text: box.innerText }; });
  expect("ask: web search steps list their pages", links_.hrefs.join() === "https://www.reuters.com/a|_blank" && /2026-11-05/.test(links_.text) && /no list of pages/.test(links_.text), JSON.stringify(links_));
  expect("ask: answer figures are marked as unsupported or worked out", JSON.stringify(marked_.bad) === JSON.stringify(["€35 816.51", "40"]) && marked_.worked.join() === "94.4%|Worked out: 100% − 5.6%", JSON.stringify(marked_));

  // ---- Dashboard again, now with data
  await nav("dashboard"); await p.waitForTimeout(1000);
  await p.waitForFunction(() => document.querySelector("#dashOppList .opp-row, #dashOppList div.muted:not(:has(.spinner)):last-child"), null, { timeout: SLOW });
  expect("dashboard: opportunity map card drawn", await canvasDrawn("#dashOppChart"), await txt("#dashOppList"));
  const corner = await p.evaluate(() => { const c = state.charts.dashOppChart, z = state.opp.data.rules.zone, pts = c.data.datasets[0].data;
    return { z, x: c.scales.x.min, y: c.scales.y.min, n: pts.length, all: pts.every((d) => d.x >= z && d.y >= z), inZone: state.opp.data.map.filter((r) => r.f_value >= z && r.f_momentum >= z).length }; });
  expect("dashboard: the small map shows only the shaded corner", corner.all && corner.n === corner.inZone && corner.x === corner.z - 2 && corner.y === corner.z - 2, JSON.stringify(corner));
  // Hovering a dot names the company; the corner's stocks are named on the map itself
  // the dot furthest from any other, since with hundreds of stocks a dot can sit under another one
  const aim = () => p.evaluate(() => {
    state.charts.dashOppChart.canvas.scrollIntoView({ block: "center" });
    const c = state.charts.dashOppChart, pts = c.getDatasetMeta(0).data, r = c.canvas.getBoundingClientRect();
    let best = 0, far = -1;
    pts.forEach((m, i) => { const d = Math.min(...pts.map((o, j) => (i === j ? Infinity : Math.hypot(o.x - m.x, o.y - m.y)))); if (d > far) { far = d; best = i; } });
    return { x: r.left + pts[best].x, y: r.top + pts[best].y, t: c.data.datasets[0].data[best].row.ticker };
  });
  // The page above may still be loading and move the map after it's aimed at: aim again
  let dot, tip;
  for (let i = 0; i < 6; i++) {
    dot = await aim(); await p.mouse.move(5, 5); await p.mouse.move(dot.x, dot.y); await p.waitForTimeout(300);
    tip = await p.evaluate(() => { const t = state.charts.dashOppChart.tooltip; return { shown: t.opacity > 0, lines: (t.body || []).flatMap((b) => b.lines) }; });
    if (tip.shown && tip.lines.some((l) => l.includes(dot.t))) break;
    await p.waitForTimeout(700);
  }
  expect("dashboard: hovering a dot on the map names the company", tip.shown && tip.lines.some((l) => l.includes(dot.t)), tip.lines.join(" | "));
  await p.click("#dashOppChart"); await p.waitForTimeout(400);
  expect("dashboard: the opportunity card opens Opportunities", (await p.evaluate(() => location.hash)) === "#opportunities");
  await nav("dashboard"); await p.waitForTimeout(1000);
  await p.waitForFunction(() => /Holdings/i.test(document.querySelector("#dashPortfolio").innerText), null, { timeout: SLOW });
  await p.waitForTimeout(4000);
  const gain = await p.evaluate(async () => { const pf = await (await fetch("/api/portfolio")).json(); const k = [...document.querySelectorAll("#dashPortfolio .kpi")].find((x) => /Total gain/i.test(x.innerText)); return { pf: { total: pf.totalGain, parts: pf.pnl + pf.realised + pf.dividends }, text: k?.innerText.replace(/\s+/g, " ") }; });
  expect("dashboard: total gain includes sales and dividends", Math.abs(gain.pf.total - gain.pf.parts) < 1e-6 && /open · .* sold · .* dividends/.test(gain.text || ""), gain.text);
  // The snapshot's core/satellite bar matches the portfolio's own figures; the four figures sit on one row
  const snap = await p.evaluate(async () => {
    const pf = await (await fetch("/api/portfolio")).json(), bar = document.querySelector("#dashExtras .cs-bar");
    const tops = [...document.querySelectorAll("#dashPortfolio .kpi")].map((k) => Math.round(k.getBoundingClientRect().top));
    return { core: pf.coreSatellite.core, width: bar && parseFloat(bar.querySelector(".core").style.width), mark: bar && parseFloat(bar.querySelector("b").style.left), target: pf.coreSatellite.target, oneRow: new Set(tops).size === 1, text: document.querySelector("#dashExtras").innerText };
  });
  expect("dashboard: core/satellite bar in the snapshot, figures on one row", Math.abs(snap.width - snap.core * 100) < 1e-6 && Math.abs(snap.mark - snap.target * 100) < 1e-6 && snap.oneRow, snap.text.replace(/\s+/g, " "));
  await p.click("#refreshDigest");
  await p.waitForFunction(() => /Your portfolio (gained|lost)/.test(document.querySelector("#digestList").innerText), null, { timeout: SLOW });
  const dig = await p.evaluate(() => ({ text: document.querySelector("#digestList").innerText, links: [...document.querySelectorAll("#digestList a")].map((a) => a.getAttribute("href")), tip: document.querySelector("#digestInfo .info")?.dataset.tip || "" }));
  expect("dashboard: digest covers the portfolio, with its rules explained", /Your portfolio (gained|lost) .* with a total gain of/.test(dig.text) && /yields 0\.15 or 0\.40 percentage points/.test(dig.tip) && dig.links.every((h) => /^https?:\/\//.test(h)), dig.text.split("\n")[0]);
  // Two tabs: Highlights has no headlines; News has only headlines, each a link; the counts add up; the choice is kept
  const tabs = async () => p.evaluate(() => ({ labels: [...document.querySelectorAll("#digestTabs button")].map((b) => b.textContent), on: document.querySelector("#digestTabs .on")?.dataset.tab,
    items: [...document.querySelectorAll("#digestList li")].map((li) => ({ news: li.classList.contains("k-news"), link: li.querySelector("a")?.getAttribute("href") || null })) }));
  const mineTab = await tabs();
  await p.click('#digestTabs [data-tab="news"]'); await p.waitForTimeout(200);
  const newsTab = await tabs();
  const total = await p.evaluate(async () => (await (await fetch("/api/digest")).json()).items.length);
  const counts = [...mineTab.labels, ...newsTab.labels].slice(0, 2).map((l) => Number(l.match(/\((\d+)\)/)?.[1]));
  expect("dashboard: digest split into Highlights and News", mineTab.on === "highlights" && mineTab.items.every((i) => !i.news) && newsTab.on === "news"
    && newsTab.items.every((i) => (i.news && /^https?:\/\//.test(i.link || "https://")) || i.link === null) && counts[0] + counts[1] === total, `${newsTab.labels.join(" / ")}, ${total} in all`);
  await p.reload(); await p.waitForFunction(() => document.querySelector("#digestTabs .on")?.dataset.tab === "news" && document.querySelector("#digestList li:not(.loading)"), null, { timeout: SLOW });
  expect("dashboard: the digest tab is remembered", true);
  await p.click('#digestTabs [data-tab="highlights"]'); await p.waitForTimeout(200);
  // Long-term: the day's moves, RSI and market lines leave Highlights and are counted; flipping back restores them
  const lines = () => p.evaluate(() => [...document.querySelectorAll("#digestList li")].map((li) => li.innerText));
  const everything = await lines();
  await p.click("#digestLong"); await p.waitForTimeout(200);
  const quiet = await lines();
  const api = await p.evaluate(async () => (await (await fetch("/api/digest")).json()).items);
  const shortN = api.filter((i) => i.short && i.kind !== "news").length;
  expect("dashboard: the Long-term digest leaves out the short-term lines and says how many", shortN > 0
    && !quiet.some((l) => /Your portfolio (gained|lost)|overbought|oversold| moved [+-]/.test(l))
    && quiet.some((l) => new RegExp(`Long-term view: ${shortN} short-term line`).test(l))
    && api.filter((i) => !i.short && i.kind !== "news").every((i) => quiet.some((l) => l.startsWith(i.text.slice(0, 30)))),
    `${everything.length} lines, long-term ${quiet.length}, short ${shortN}`);
  await p.reload(); await p.waitForFunction(() => document.querySelector("#digestList li:not(.loading)"), null, { timeout: SLOW });
  expect("dashboard: the Long-term switch is remembered", await p.evaluate(() => document.querySelector("#digestLong").checked));
  await p.click("#digestLong"); await p.waitForTimeout(200);
  expect("dashboard: switching back shows every line again", (await lines()).length === everything.length && (await lines()).some((l) => /Your portfolio (gained|lost)/.test(l)));
  // The same height on either tab; a refresh never empties the list (watched every frame while it runs)
  const heights = [];
  for (const tab of ["news", "highlights"]) { await p.click(`#digestTabs [data-tab="${tab}"]`); await p.waitForTimeout(150); heights.push(await p.evaluate(() => document.querySelector("#digestList").getBoundingClientRect().height)); }
  await p.evaluate(() => { window.__emptied = false; const ul = document.querySelector("#digestList"); const look = () => { if (!ul.querySelector("li")) window.__emptied = true; if (window.__watch) requestAnimationFrame(look); }; window.__watch = true; look(); });
  await p.click("#refreshDigest");
  await p.waitForFunction(() => !document.querySelector("#refreshDigest").disabled, null, { timeout: SLOW });
  const emptied = await p.evaluate(() => { window.__watch = false; return window.__emptied; });
  const gutter = await p.evaluate(() => getComputedStyle(document.querySelector("#digestList")).scrollbarGutter);
  expect("dashboard: the digest keeps one height and doesn't flicker on refresh", heights[0] === heights[1] && heights[0] === 196 && !emptied && gutter === "stable", `${heights.join(" / ")}px, emptied: ${emptied}, gutter: ${gutter}`);
  await p.locator("#digestList li", { hasText: "Your portfolio" }).first().click();
  await p.waitForFunction(() => !document.querySelector("#view-portfolio").classList.contains("hidden"), null, { timeout: SLOW });
  expect("dashboard: a portfolio line in the digest opens the portfolio", true);
  await nav("dashboard"); await p.waitForTimeout(1500);
  expect("dashboard: portfolio snapshot and digest",!/undefined|NaN|\[object/.test(await txt("#view-dashboard")), (await txt("#dashPortfolio")).slice(0, 90));
  await shot("dashboard");
  const wlBtn = p.locator("#watchTable [data-rm]").first();
  if (await wlBtn.count()) { await p.click("#watchTable thead th:nth-child(2)"); await p.waitForTimeout(150); const wlBefore = await p.locator("#watchTable [data-rm]").count(); await p.locator("#watchTable [data-rm]").first().click(); await p.waitForFunction((n) => document.querySelectorAll("#watchTable [data-rm]").length !== n, wlBefore, { timeout: SLOW }).catch(() => {}); expect("dashboard: remove from watchlist after sorting", (await p.locator("#watchTable [data-rm]").count()) === 0); }

  // ---- Settings
  await nav("settings");
  const startBase = await p.inputValue("#sBase");
  await p.selectOption("#sBase", startBase === "USD" ? "EUR" : "USD"); await p.locator("[data-w='value']").fill("80");
  // The weight you set is the weight you get: the others share the rest, the total stays 100, saving changes nothing
  const shownW = () => p.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-w]")].map((r) => [r.dataset.w, Number(r.value)])));
  const w80 = await shownW();
  await p.locator("[data-w='risk']").fill("100"); const w100 = await shownW();
  await p.locator("[data-w='risk']").fill("40"); const w40 = await shownW();
  const weightSum = (w) => Object.values(w).reduce((x, y) => x + y, 0);
  expect("settings: a factor weight stays where you put it and the others share the rest, always 100%", w80.value === 80 && w80.quality === 5 && w100.risk === 100 && w100.value === 0
    && w40.risk === 40 && w40.value > 40 && [w80, w100, w40].every((w) => weightSum(w) === 100), JSON.stringify([w80, w100, w40]));
  // A locked weight keeps its number, the moved one can't take from it, and one left unlocked can't move
  await p.click("#btnBalanced"); await p.click('[data-lock="value"]'); await p.locator("[data-w='risk']").fill("50"); const lock1 = await shownW();
  await p.locator("[data-w='risk']").fill("95"); const lock2 = await shownW();
  for (const k of ["quality", "growth", "momentum"]) await p.click(`[data-lock="${k}"]`);
  const lastFree = await p.locator("[data-w='risk']").isDisabled(), lockNote = await txt("#lockNote");
  await p.click("#btnBalanced");
  const freed = await p.evaluate(() => [...document.querySelectorAll("[data-w]")].every((r) => !r.disabled) && !document.querySelector('[data-lock][aria-pressed="true"]'));
  expect("settings: a locked weight keeps its number while the others move", lock1.value === 20 && lock1.risk === 50 && lock1.quality === 10 && lock2.value === 20 && lock2.risk === 80 && lock2.quality === 0
    && [lock1, lock2].every((w) => weightSum(w) === 100) && lastFree && /Unlock one more/.test(lockNote) && freed, JSON.stringify([lock1, lock2, lastFree, lockNote, freed]));
  await p.locator("[data-w='value']").fill("60"); const before60 = await shownW(); await saveSettings();
  const after60 = await p.evaluate(async () => (await (await fetch("/api/settings")).json()).weights);
  expect("settings: saving keeps the weights as shown", Object.entries(before60).every(([k, v]) => Math.abs(after60[k] * 100 - v) < 1e-6) && before60.value === 60, JSON.stringify([before60, after60]));
  expect("settings: saved and weights normalised", /Saved/.test(await txt("#settingsMsg")));
  // Regions you follow: unfollowing one takes it out of the Screener's markets and countries; following it again brings it back
  const followedNow = MODE === "live" ? 2 : 5;  // live follows two (set at the start)
  expect("settings: five regions, the followed ones ticked", (await p.locator("#sRegions [data-region]").count()) === 5 && (await p.locator("#sRegions [data-region]:checked").count()) === followedNow);
  await p.uncheck('#sRegions [data-region="Europe"]'); await saveSettings();
  // the page then fetches the markets to offer for the new choice
  await p.waitForFunction(() => ![...document.querySelectorAll("#scrMarkets input")].some((i) => i.value === "Europe"), null, { timeout: SLOW }).catch(() => {});
  const offered = await p.evaluate(() => ({ markets: [...document.querySelectorAll("#scrMarkets input")].map((i) => i.value), germany: !!document.querySelector('#fCountry option[value="Germany"]') }));
  expect("settings: an unfollowed region isn't offered", !offered.markets.includes("Europe") && offered.markets.includes("Middle East & Africa") && !offered.germany, offered.markets.join(", "));
  await p.check('#sRegions [data-region="Europe"]'); await saveSettings();
  await p.waitForFunction(() => [...document.querySelectorAll("#scrMarkets input")].some((i) => i.value === "Europe"), null, { timeout: SLOW }).catch(() => {});
  expect("settings: following it again brings it back", await p.evaluate(() => [...document.querySelectorAll("#scrMarkets input")].some((i) => i.value === "Europe")));
  const after = await p.evaluate(async () => (await fetch("/api/portfolio")).json());
  expect("settings: base currency applies to the portfolio", after.base !== startBase && after.total > 0, `${Math.round(pf.total)} ${pf.base} -> ${Math.round(after.total)} ${after.base}`);
  await research("AAPL");
  expect("settings: custom weights shown on Research", /V \d+ · Q \d+/.test(await txt("#rStance")), await txt("#rStance"));
  // Scoring within the sector: value, quality and growth each say what share of the sector they beat, with the fixed score
  await nav("settings"); await p.click('#basisSeg [data-basis="sector"]');
  expect("settings: choosing to score within the sector is an unsaved change", /Unsaved/.test(await txt("#settingsMsg")), await txt("#settingsMsg"));
  await saveSettings();
  await research("AAPL");
  await p.waitForFunction(() => document.querySelector(".factor .basis"), null, { timeout: SLOW }).catch(() => {});
  const basis = await p.evaluate(() => ({ lines: [...document.querySelectorAll(".factor .basis")].map((x) => x.innerText), cov: document.querySelector("#rCoverage").innerText }));
  expect("research: within the sector, value, quality and growth say what they beat and their fixed-threshold score", basis.lines.length >= 1 && basis.lines.length <= 3
    && basis.lines.every((l) => /^Within .+: beats \d+% of \d+ · \d+ on the fixed thresholds$|^Fixed thresholds: only|while the sector table/.test(l)), JSON.stringify(basis));
  await nav("settings"); await p.click('#basisSeg [data-basis="fixed"]'); await p.click("#btnBalanced"); await p.selectOption("#sBase", startBase); await saveSettings();
  // Dashboard tiles: pick two, see two, then put the defaults back
  await nav("settings");
  const defaults = await p.evaluate(() => $$("[data-tile]").filter((i) => i.checked).map((i) => i.dataset.tile));
  await p.evaluate(() => $$("[data-tile]").forEach((i) => { i.checked = ["^GSPC", "KSA"].includes(i.dataset.tile); }));
  await saveSettings();
  await nav("dashboard"); await p.waitForFunction(() => document.querySelectorAll("#macroStrip .mcard").length === 2, null, { timeout: SLOW });
  const tiles = await p.evaluate(() => [...document.querySelectorAll("#macroStrip .mcard")].map((c) => c.dataset.t + " " + c.querySelector(".sm").textContent));
  expect("settings: dashboard shows only the chosen tiles", tiles.length === 2 && tiles.every((t) => !/—/.test(t)), tiles.join(" | "));
  await nav("settings");
  await p.evaluate((d) => $$("[data-tile]").forEach((i) => { i.checked = d.includes(i.dataset.tile); }), defaults);
  await saveSettings();
  await p.locator("#ctTicker").pressSequentially("^AEX"); await p.locator("#ctName").pressSequentially("Amsterdam");
  await p.press("#ctName", "Enter");
  await p.waitForFunction(() => /Added|Yahoo/.test(document.querySelector("#ctMsg").textContent) && !document.querySelector("#btnAddTile").disabled, null, { timeout: SLOW });
  const aex = await p.evaluate(() => ({ msg: document.querySelector("#ctMsg").textContent, ticked: document.querySelector('[data-tile="^AEX"]')?.checked, rm: !!document.querySelector('[data-rmtile="^AEX"]') }));
  expect("settings: custom tile added after the history check", /Added "Amsterdam"/.test(aex.msg) && aex.ticked && aex.rm, JSON.stringify(aex));
  await nav("dashboard"); await p.waitForFunction(() => document.querySelector('#macroStrip [data-stock="^AEX"]'), null, { timeout: SLOW });
  expect("dashboard: custom tile shown", /Amsterdam/.test(await txt('#macroStrip [data-stock="^AEX"]')), await txt('#macroStrip [data-stock="^AEX"]'));
  await nav("settings");
  if (MODE === "live") { // demo mode invents prices for any symbol, so only live data can refuse one
    refusalExpected = /\/api\/tiles$/;
    await p.locator("#ctTicker").pressSequentially("NOSUCHTICKER"); await p.click("#btnAddTile");
    await p.waitForFunction(() => !document.querySelector("#btnAddTile").disabled && !/Checking/.test(document.querySelector("#ctMsg").textContent), null, { timeout: SLOW });
    expect("settings: a symbol without history is refused", /no price history/.test(await txt("#ctMsg")), await txt("#ctMsg"));
    refusalExpected = null; await p.fill("#ctTicker", "");
  }
  await p.click('[data-rmtile="^AEX"]'); await p.waitForFunction(() => !document.querySelector('[data-tile="^AEX"]'), null, { timeout: SLOW });
  expect("settings: custom tile removed", !(await p.evaluate(() => state.meta.settings.dashboard_tiles.includes("^AEX") || state.meta.settings.custom_tiles.length)));
  expect("settings: tiles restored", (await p.evaluate(() => state.meta.settings.dashboard_tiles.length)) === defaults.length && defaults.length >= 10, defaults.length);
  // Light theme: chosen in Settings, followed by the open Research charts, kept after a reload
  const bg = () => p.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect("settings: navy until a theme is chosen", (await p.evaluate(() => document.documentElement.dataset.theme)) === "navy" && (await bg()) === "rgb(9, 20, 48)"
    && (await p.evaluate(() => document.querySelector('#themeSeg [data-theme="navy"]').classList.contains("on"))), await bg());
  await p.click('#themeSeg [data-theme="light"]'); await p.waitForTimeout(200);
  await nav("research"); await p.waitForTimeout(400);
  const light = await p.evaluate(() => ({ theme: document.documentElement.dataset.theme, grid: state.lw[0]?.options().grid.vertLines.color, width: state.lw[0]?.timeScale().width() }));
  expect("settings: light theme reaches the charts", light.theme === "light" && light.grid === "#edf0f4" && light.width > 300 && (await bg()) === "rgb(244, 246, 249)", JSON.stringify(light));
  await p.reload(); await p.waitForTimeout(500);
  expect("settings: theme remembered", await p.evaluate(() => document.documentElement.dataset.theme) === "light");
  await nav("settings"); await p.click('#themeSeg [data-theme="dark"]'); await p.waitForTimeout(200);
  expect("settings: back to dark", (await bg()) === "rgb(13, 17, 23)");
  await p.click('#themeSeg [data-theme="navy"]'); await p.waitForTimeout(200);
  await nav("research"); await p.waitForTimeout(400);
  const navyGrid = await p.evaluate(() => state.lw[0]?.options().grid.vertLines.color);
  await p.reload(); await p.waitForTimeout(500);
  expect("settings: navy chosen, reaches the charts and is remembered", (await bg()) === "rgb(9, 20, 48)" && navyGrid === "#172a52"
    && (await p.evaluate(() => document.documentElement.dataset.theme)) === "navy", navyGrid);
  await nav("settings");
  // Start with Windows applies at once (the check servers point it at a temporary folder, never the real one)
  expect("settings: start with Windows is offered, off", await p.isVisible("#startupOpt") && !(await p.isChecked("#sStartup")));
  await Promise.all([p.waitForResponse((r) => r.url().endsWith("/api/startup"), { timeout: SLOW }), p.click("#startupOpt .switch")]); await p.waitForTimeout(200);
  const stOn = await p.evaluate(async () => (await (await fetch("/api/startup")).json()).enabled);
  expect("settings: start with Windows turns on at once", stOn && /sign in to Windows/.test(await txt("#toast")) && /No unsaved|Saved/.test(await txt("#settingsMsg")), await txt("#toast"));
  await Promise.all([p.waitForResponse((r) => r.url().endsWith("/api/startup"), { timeout: SLOW }), p.click("#startupOpt .switch")]); await p.waitForTimeout(200);
  expect("settings: and off again", !(await p.evaluate(async () => (await (await fetch("/api/startup")).json()).enabled)) && !(await p.isChecked("#sStartup")));
  expect("settings: automatic daily backups, with the latest, and a second folder offered", /Backed up automatically every day to \S+\\backups, the last 14 kept · latest \d{4}-\d\d-\d\d\. A restore saves what it replaces/.test(await txt("#autoBackupNote"))
    && /Only on this disk for now/.test(await txt("#backupCopyNote")) && (await p.locator("#sBackupCopy").isVisible()) && (await p.locator("#btnBrowseCopy").isVisible()), `${await txt("#autoBackupNote")} | ${await txt("#backupCopyNote")}`);
  // Browse opens the app's own folder picker at once: drives and places, a folder's subfolders, cancel changes nothing
  const fpStart = Date.now();
  await p.click("#btnBrowseCopy"); await p.waitForSelector(".fp-place");
  const fpOpened = Date.now() - fpStart;
  await p.locator(".fp-place").first().click(); await p.waitForFunction(() => document.querySelector("#fpChosen").textContent.length > 1);
  const fp = await p.evaluate(() => ({ places: document.querySelectorAll(".fp-place").length, chosen: document.querySelector("#fpChosen").textContent,
    use: !document.querySelector("#fpUse").disabled, crumbs: document.querySelectorAll(".fp-crumb").length }));
  await p.click("#fpUse"); await p.waitForTimeout(200);
  const fpBox = await p.inputValue("#sBackupCopy");
  await p.fill("#sBackupCopy", ""); await p.locator("#sBackupCopy").dispatchEvent("input");
  expect("settings: Browse opens the app's own folder picker quickly, and the folder chosen fills the box", fp.places >= 1 && fp.chosen && fp.use && fp.crumbs >= 1
    && fpBox === fp.chosen && fpOpened < 1500 && (await p.evaluate(() => document.querySelector("#modal").classList.contains("hidden"))), JSON.stringify({ ...fp, fpBox, fpOpened }));
  // AI privacy: a switch, off by default, saying what it does; turning it on shows as unsaved
  const priv0 = { on: await p.isChecked("#sAiPrivacy"), note: await txt("#privacyNote") };
  await p.locator("#sAiPrivacy").evaluate((el) => { el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); });
  const priv1 = { note: await txt("#privacyNote"), unsaved: await txt("#settingsMsg") };
  await p.locator("#sAiPrivacy").evaluate((el) => { el.checked = false; el.dispatchEvent(new Event("change", { bubbles: true })); });
  expect("settings: AI privacy is a switch, off by default, explained; a change is unsaved until saved",
    !priv0.on && /^Off:/.test(priv0.note) && /^On:/.test(priv1.note) && /Unsaved/.test(priv1.unsaved) && /No unsaved/.test(await txt("#settingsMsg")), JSON.stringify({ priv0, priv1 }));
  // The save card says when something is unsaved, and Discard puts the saved values back
  const saveMsg = () => txt("#settingsMsg");
  const asiaWas = await p.isChecked('#sRegions [data-region="Asia-Pacific"]');
  expect("settings: nothing unsaved on arrival", /No unsaved changes|Saved/.test(await saveMsg()) && await p.isHidden("#btnDiscard"), await saveMsg());
  await p.click('#sRegions label:has([data-region="Asia-Pacific"])');
  expect("settings: a change shows as unsaved", (await saveMsg()) === "Unsaved changes" && await p.isVisible("#btnDiscard"), await saveMsg());
  await p.click("#btnDiscard");
  expect("settings: discard puts it back", (await p.isChecked('#sRegions [data-region="Asia-Pacific"]')) === asiaWas && /No unsaved changes/.test(await saveMsg()) && await p.isHidden("#btnDiscard"), await saveMsg());
  // Asset class targets that disagree with the core target are pointed out, with a one-click match (left unsaved here)
  const tgt = () => p.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-tgt]")].map((i) => [i.dataset.tgt, Number(i.value)])));
  const clashShown = await p.isVisible("#tgtClash"), coreNow = Number(await p.inputValue("#sCore"));
  const tgtBefore = await tgt(), outside = 100 - (tgtBefore.ETFs || 0);
  expect("settings: targets that disagree with the core target are pointed out", clashShown === (Math.abs(outside - (100 - coreNow)) > 5), `${JSON.stringify(tgtBefore)} core ${coreNow}: ${await txt("#tgtClash")}`);
  if (clashShown) {
    await p.click("#tgtMatch");
    const after = await tgt();
    expect("settings: Match lines them up (core in ETFs, the rest outside), unsaved until saved", after.ETFs === coreNow && Object.values(after).reduce((a, b) => a + b, 0) === 100
      && await p.isHidden("#tgtClash") && (await saveMsg()) === "Unsaved changes", JSON.stringify(after));
    await p.click("#btnDiscard");
  }
  // Email alerts: the check servers have no mail server, so the card says what to add; on needs an address; the switch saves
  expect("settings: email alerts start off, with no message", !(await txt("#emailStatus")) && !(await p.isChecked("#sEmailOn")) && (await p.isDisabled("#sEmail")), await txt("#emailStatus"));
  await p.check("#sEmailOn"); await p.fill("#sEmail", ""); await p.click("#btnSaveSettings"); await p.waitForTimeout(300);
  expect("settings: email alerts need an address", /email address/.test(await txt("#toast")) && !(await p.evaluate(() => state.meta.settings.email_alerts)), await txt("#toast"));
  await p.locator("#sEmail").pressSequentially("me@example.com"); await saveSettings();
  expect("settings: email alerts turned on and kept", (await p.evaluate(() => [state.meta.settings.email_alerts, state.meta.settings.alert_email].join()))
    === "true,me@example.com" && (await p.isChecked("#sEmailOn")) && (await p.inputValue("#sEmail")) === "me@example.com");
  refusalExpected = /\/api\/email\/test$/;
  await Promise.all([p.waitForResponse((r) => r.url().endsWith("/api/email/test"), { timeout: SLOW }), p.click("#btnTestEmail")]); await p.waitForTimeout(200);
  refusalExpected = null;
  expect("settings: a test email without a mail server says why", /isn't set up/.test(await txt("#emailStatus")), await txt("#emailStatus"));
  await p.uncheck("#sEmailOn"); await saveSettings();
  expect("settings: email alerts turned off, address kept", (await p.evaluate(() => state.meta.settings.email_alerts)) === false && (await p.inputValue("#sEmail")) === "me@example.com");
  expect("favicon", (await p.request.get(new URL("favicon.ico", BASE).href)).ok());
  // The base currency's icon opens the converter: it converts, and swapping turns the rate round
  await p.click("#modeBadge .st.cur");
  await p.waitForFunction(() => /=/.test(document.querySelector("#cvOut")?.innerText || ""), null, { timeout: SLOW });
  await p.fill("#cvAmount", "250"); await p.click("#cvGo"); await p.waitForTimeout(600);
  const conv1 = await p.evaluate(() => ({ text: document.querySelector("#cvOut").innerText, from: document.querySelector("#cvFrom").value, to: document.querySelector("#cvTo").value }));
  await p.click("#cvSwap"); await p.waitForTimeout(600);
  const conv2 = await p.evaluate(() => ({ from: document.querySelector("#cvFrom").value, to: document.querySelector("#cvTo").value, text: document.querySelector("#cvOut").innerText }));
  expect("converter: opens from the currency icon, converts and swaps", /250/.test(conv1.text) && conv1.from !== conv1.to && conv2.from === conv1.to && conv2.to === conv1.from && /250/.test(conv2.text), conv1.text.split("\n")[0]);
  // Every currency in use, and each box searches as you type: "yen" finds the Japanese yen
  // The list is the app's own (themed, scrolling inside a fixed height), not the browser's: every currency in use
  await p.click("#cvFrom"); await p.waitForSelector(".pick-suggest li[data-n]");
  const list = await p.evaluate(() => { const ul = document.querySelector(".pick-suggest .pick-list"); return { n: ul.querySelectorAll("li[data-n]").length, h: ul.clientHeight, scrolls: ul.scrollHeight > ul.clientHeight,
    bg: getComputedStyle(document.querySelector(".pick-suggest")).backgroundColor, panel: getComputedStyle(document.querySelector(".modal-box, #modal > div") || document.body).backgroundColor }; });
  expect("converter: every currency is offered in a themed list that scrolls", list.n >= 150 && list.h <= 290 && list.scrolls && !/255, 255, 255/.test(list.bg), JSON.stringify(list));
  await p.keyboard.press("Escape"); await p.click("#cvAmount");
  expect("converter: the list closes when you leave the box", !(await p.evaluate(() => document.querySelector(".pick-suggest"))));
  await p.click("#cvTo"); await p.locator("#cvTo").pressSequentially("yen"); await p.press("#cvTo", "Enter");
  await p.waitForFunction(() => /JPY/.test(document.querySelector("#cvTo").value) && /=/.test(document.querySelector("#cvOut").innerText), null, { timeout: SLOW }).catch(() => {});
  expect("converter: typing a name finds the currency", (await p.inputValue("#cvTo")) === "JPY — Japanese yen" && /=/.test(await txt("#cvOut")), await p.inputValue("#cvTo"));
  await p.click("#cvFrom"); await p.locator("#cvFrom").pressSequentially("zzzz"); await p.press("#cvFrom", "Enter"); await p.waitForTimeout(200);
  expect("converter: an unknown currency asks for one from the list", /Choose the currency to convert from: type part of its name/.test(await txt("#cvOut")), await txt("#cvOut"));
  await p.click("#modal [data-close]");
  const [dl] = await Promise.all([p.waitForEvent("download"), p.click("#btnBackup")]);
  expect("settings: backup downloads", /clearyield-backup/.test(dl.suggestedFilename()), dl.suggestedFilename());
  await p.click("#btnClearCache"); await p.waitForTimeout(600);
  await research("SAP.DE");
  expect("settings: app refetches after clearing the cache", (await txt("#rPrice")).length > 0, await txt("#rPrice"));
  const end = await p.evaluate(async () => (await fetch("/api/backup")).json());
  expect("settings: clearing the cache keeps your data", end.transactions.length >= 3, `${end.transactions.length} transactions`);

  // Chrome flags a form field with neither id nor name ("A form field element should have an id or name attribute")
  const unnamed = await p.evaluate(() => [...document.querySelectorAll("input, select, textarea")].filter((e) => !e.id && !e.name).map((e) => e.outerHTML.slice(0, 80)));
  expect("every form field has an id or a name", unnamed.length === 0, unnamed.slice(0, 3).join(" | "));
  expect("no uncaught JS errors in the whole walk", errs.length === 0, errs.slice(0, 4).join(" | "));
  expect("no failed requests in the whole walk", http.length === 0, http.slice(0, 6).join(" | "));
  console.log(`\n${MODE}: ${pass} passed, ${fail} failed`);
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log(`DRIVER FAILED after ${pass} passed, ${fail} failed: ${e.message.slice(0, 500)}`); process.exit(2); });
