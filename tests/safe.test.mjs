// Tests for the text TSA takes from Dossier before it reaches torn.com as HTML.
// Run: node --test tests/safe.test.mjs
//
// The helpers live between the TSA-SAFE markers in torn_stock_analyzer.js and are
// loaded here unchanged into a fresh vm context.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("../torn_stock_analyzer.js", import.meta.url), "utf8");

function load() {
  const a = SRC.indexOf("// ==TSA-SAFE-BEGIN==");
  const b = SRC.indexOf("// ==TSA-SAFE-END==");
  assert.ok(a >= 0 && b > a, "TSA-SAFE markers missing");
  const ctx = vm.createContext({});
  vm.runInContext(SRC.slice(a, b), ctx);
  return ctx;
}

const XSS = "Feathery Hotel Coupon<img id=xssitem src=x onerror=alert(document.cookie)>";
const PAYLOADS = [
  XSS,
  "<script>alert(1)</script>",
  "\"><svg onload=alert(1)>",
  "' onmouseover='alert(1)",
  "</span><img src=x onerror=1>",
];

// innerHTML can only create an element from a "<". No "<" in the string = no element.
function assertInert(html) {
  assert.equal(html.includes("<"), false, "markup survived: " + html);
  assert.equal(html.includes(">"), false, "markup survived: " + html);
  assert.equal(html.includes("\""), false, "a quote survived: " + html);
  assert.equal(html.includes("'"), false, "a quote survived: " + html);
}

test("escHtml leaves no markup and no quote; the text reads the same once decoded", () => {
  const { escHtml } = load();
  for (const p of PAYLOADS) {
    const e = escHtml(p);
    assertInert(e);
    const decoded = e.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
    assert.equal(decoded, p);
  }
  assert.equal(escHtml("Lawyer's Business Card & Co"), "Lawyer&#39;s Business Card &amp; Co");
});

test("safeItemName keeps Torn-style names and refuses markup, control characters and huge strings", () => {
  const { safeItemName } = load();
  for (const ok of ["Xanax", "Feathery Hotel Coupon", "Lawyer's Business Card", "Box of Grenades",
                    "Can of Munster", "Six-Pack of Alcohol", "S&W M29", "Pair of Glasses (Reading)", "Dahlia: Red"]) {
    assert.equal(safeItemName(ok), ok);
  }
  for (const bad of [...PAYLOADS.slice(0, 3), "a`b", "a\\b", "line\nbreak", "nul\u0000", "x".repeat(81), "", null, 5, {}]) {
    assert.equal(safeItemName(bad), null, JSON.stringify(bad));
  }
});

test("source: applyReference keys the item maps by safeItemName only", () => {
  assert.match(SRC, /var name = it \? safeItemName\(it\.name\) : null;\s*if \(!name \|\| !\(n > 0\)\) return;\s*byName\[name\] = n;/);
});

test("safeStockCatalogue drops every entry whose acronym is not 2-5 capitals", () => {
  const { safeStockCatalogue } = load();
  const out = safeStockCatalogue({
    1: { acronym: "TSB", benefit: {} },
    2: { acronym: "<img src=x onerror=1>" },
    3: { acronym: "tcI" },
    4: { acronym: "TOOLONG" },
    5: null,
    6: { acronym: 7 },
    35: { acronym: "PTS" },
  });
  assert.deepEqual(Object.keys(out).sort(), ["1", "35"]);
  assert.equal(safeStockCatalogue({ 2: { acronym: "<b>" } }), null);
  assert.equal(safeStockCatalogue(null), null);
  assert.match(SRC, /var stocks = safeStockCatalogue\(body && body\.stocks\);/);
  assert.match(SRC, /safeStockCatalogue\(JSON\.parse\(lsGet\("tsa_stock_catalogue", "null"\)\)\)/);
});

test("safeMarketBody keeps only rows of a known symbol; the input is not modified", () => {
  const { safeMarketBody } = load();
  const known = { FHG: 15, TCT: 9 };
  const body = { missing_batches: 1, meta: { x: 1 }, data: [
    { stock: "FHG", price: "1" }, { stock: "<img src=x onerror=1>", price: "2" },
    { stock: "toString", price: "3" }, { stock: 9 }, null, { stock: "TCT", price: "4" }] };
  const out = safeMarketBody(body, known);
  assert.deepEqual([...out.data].map((r) => r.stock), ["FHG", "TCT"]);
  assert.equal(out.missing_batches, 1);
  assert.equal(body.data.length, 6);
  assert.equal(safeMarketBody(null, known), null);
  assert.match(SRC, /if \(p\.market\) p\.market = safeMarketBody\(p\.market, STOCK_SYM_MAP\);/);
});

// One top-level function of the script as source, whatever the line endings.
function fn(name) {
  const src = SRC.replace(/\r\n/g, "\n"), from = src.indexOf("  function " + name + "(");
  return src.slice(from, src.indexOf("\n  }\n", from) + 4);
}

test("the catalogue of the direct call is filtered before it is used or stored", async () => {
  const code = fn("refreshStockCatalogueDirect");
  const store = {};
  const ctx = vm.createContext({
    stockCatalogue: null, benefitTableStatus: "", STOCK_CATALOGUE_TTL_MS: 1,
    lsGet: (k, d) => d, lsSet: (k, v) => { store[k] = v; }, catalogueFailedRecently: () => false,
    getTornKey: () => "k", noteCatalogueFailure() {}, installStockCatalogue() {}, rebuildStockTables() {},
    safeStockCatalogue: load().safeStockCatalogue, noteTornKeyAnswer() {},
    fetchJSON: () => Promise.resolve({ stocks: { 1: { acronym: "TSB" }, 2: { acronym: XSS } } }),
  });
  vm.runInContext(code, ctx);
  await ctx.refreshStockCatalogueDirect();
  assert.deepEqual(Object.keys(ctx.stockCatalogue), ["1"]);
  assert.equal(store.tsa_stock_catalogue.includes("<"), false);
});

test("buildOwnedMap turns every figure from Torn into a number", () => {
  const ctx = vm.createContext({ STOCK_ID_MAP: { 1: "TSB" }, PASSIVE_STOCKS: [] });
  vm.runInContext(fn("buildOwnedMap"), ctx);
  const map = (shares, other) => ctx.buildOwnedMap({ stocks: { 1: {
    dividend: { increment: other, progress: other, frequency: other },
    transactions: { 1: { shares, bought_price: other, time_bought: other } },
  } } }).TSB;
  const ok = map("5", "7");
  assert.deepEqual([ok.shares, ok.avg_price, ok.time_bought, ok.dividend_increment, ok.dividend_progress, ok.dividend_frequency], [5, 7, 7, 7, 7, 7]);
  assert.equal(JSON.stringify(map(XSS, XSS)).includes("<"), false);
});

test("a retry dropped without focus is asked for again on focus, and still waits its 90 s", () => {
  const timers = [];
  let focused = false, loads = 0;
  const ctx = vm.createContext({
    dataRetryTimer: null, dataRetryHeld: false, autoRefreshTimer: null, DATA_RETRY_MS: 90000, _firstLoadKicked: true,
    isOnScreen: () => focused, getAutoRefreshInterval: () => 0, autoLoadPaused: () => false, loadData: () => { loads++; },
    setTimeout: (f) => timers.push(f), clearTimeout() {},
  });
  vm.runInContext(fn("dataRetrySoon") + fn("resumeAutoRefreshIfActive"), ctx);
  const focus = () => { focused = true; ctx.resumeAutoRefreshIfActive(); };
  ctx.dataRetrySoon();
  assert.equal(timers.length, 0);
  focus(); focus();
  assert.equal(timers.length, 1);
  focused = false; timers.pop()();
  assert.equal(loads, 0);
  focus(); timers.pop()();
  assert.equal(loads, 1);
});
