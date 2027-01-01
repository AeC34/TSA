// The user's Torn API key: never shown in an error, and not retried automatically
// once Torn has rejected it. Run: node --test tests/apikey.test.mjs
//
// The whole userscript runs in the fake browser; no network, and the keys are dummies.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { boot, settle } from "./fixtures/browser.mjs";

const SRC = readFileSync(new URL("../torn_stock_analyzer.js", import.meta.url), "utf8");
const KEY = "FAKEKEY123456789";
const NEW_KEY = "OTHERFAKEKEY4567";
const TOKEN = "tsa1_" + "A".repeat(20) + "b-_9" + "z".repeat(19);
const NOW = Date.now();
const FIVE_MIN = 5 * 60000;

const J = (body, status = 200) => ({ status, body });
const OK_USER = J({ player_id: 7, money_onhand: 1000, stocks: {} });
const tornError = (code, error = "Incorrect key") => J({ error: { code, error } });
const REJECTED = [2, 10, 13, 16, 18];

function start(user, { store = {}, visible, extra = [] } = {}) {
  const state = { user };
  const b = boot(SRC, {
    visible,
    store: { "tsa-torn-apikey": KEY, "tsa-auto-refresh-interval": "5", ...store },
    routes: extra.concat([
      ["https://api.torn.com/user/", () => state.user],
      ["https://api.torn.com/faction/", J({ donations: {} })],
      ["https://api.torn.com/torn/", J({ stocks: {}, items: {} })],
      ["https://api.torn.com/", J({})],
      ["https://tornsy.com/api/stocks", J({ data: [{ stock: "FHG", price: "500.00", interval: { m30: { price: "499.00" } } }] })],
    ]),
  });
  assert.equal(b.error, null, String(b.error && b.error.stack));
  b.state = state;
  b.torn = () => b.calls.filter((c) => c.url.startsWith("https://api.torn.com/")).length;
  b.userCalls = () => b.calls.filter((c) => c.url.startsWith("https://api.torn.com/user/"));
  return b;
}

// Runs the 2 s retries of one failing load to its end.
async function drain(b) { for (let i = 0; i < 4; i++) { await settle(); b.runTimers(2000); } await settle(); }

// ---------------------------------------------------------------- the key in errors

const FAILURES = [
  ["a network error", "error"],
  ["HTTP 500", J("<h1>500</h1> key=" + KEY, 500)],
  ["a parse error that echoes the key", J("bad request: key=" + KEY + " is not JSON")],
];

for (const [name, answer] of FAILURES) {
  test("fetchJSON, " + name + ": the Error names host and path, never the key", async () => {
    const src = SRC.replace(/\r\n/g, "\n");
    const from = src.indexOf("  function fetchJSON(");
    const ctx = vm.createContext({ setTimeout: (f) => f(), tsaSelfFetchBlocked: () => false,
      gmXhr: (o) => (answer === "error" ? o.onerror({ error: "x " + o.url }) : o.onload({ status: answer.status, responseText: answer.body })) });
    vm.runInContext(src.slice(from, src.indexOf("\n  }\n", from) + 4), ctx);
    for (const q of ["selections=stocks&key=" + KEY, "key=" + KEY + "&selections=stocks"]) {
      const err = await vm.runInContext("fetchJSON", ctx)("https://api.torn.com/user/?" + q).then(() => null, (e) => e);
      assert.ok(err, "did not reject");
      assert.equal((err.message + err.stack).includes(KEY), false, err.message);
      assert.match(err.message, /https:\/\/api\.torn\.com\/user\//);
    }
  });

  test("panel after " + name + ": the error is shown without the key", async () => {
    const b = start(answer);
    await drain(b);
    assert.match(b.content(), /tsa-error/);
    assert.equal(b.page().includes(KEY), false, b.content());
  });
}

test("an API error text that echoes the key or a licence is shown without them", async () => {
  const b = start(tornError(9, "Failed for key=" + KEY + " / " + KEY + " / " + TOKEN));
  await drain(b);
  assert.match(b.content(), /Failed for/);
  assert.equal(b.page().includes(KEY), false, b.content());
  assert.equal(b.page().includes(TOKEN), false, b.content());
});

// ---------------------------------------------------------------- a rejected key

for (const code of REJECTED) {
  test("Torn error " + code + ": no automatic calls with that key, also after a reload", async () => {
    const b = start(tornError(code));
    await drain(b);
    assert.equal(b.userCalls().length, 1);
    assert.match(b.content(), new RegExp("error " + code + "\\b"));
    assert.match(b.content(), /paused/i);
    assert.match(b.content(), /Retry/);
    const sent = b.torn();
    b.runTimers(FIVE_MIN); await settle();
    b.fire("focus"); b.fire("visibilitychange"); await settle();
    assert.equal(b.torn(), sent, "called Torn again");
    assert.equal(Object.entries(b.store).some(([k, v]) => k !== "tsa-torn-apikey" && v.includes(KEY)), false, "key copied in storage");

    for (const visible of [true, false]) {
      const again = start(tornError(code), { store: b.store, visible });
      await drain(again);
      again.runTimers(FIVE_MIN); await settle();
      again.click("tsa-btn"); await settle();
      assert.equal(again.torn(), 0, "called Torn on page load, visible=" + visible);
      assert.match(again.content(), /paused/i);
    }
  });
}

test("a key rejected during the hidden-tab prefetch is not tried again when the tab is shown", async () => {
  const b = start(tornError(2), { visible: false });
  await drain(b);
  assert.equal(b.torn(), 1);
  b.ctx.document.visibilityState = "visible";
  b.fire("visibilitychange"); await settle();
  assert.equal(b.torn(), 1);
  assert.match(b.content(), /paused/i);
});

for (const button of ["tsa-refresh-btn", "tsa-update-btn"]) {
  test("rejected key: " + button + " tries again, and a working key resumes auto-refresh", async () => {
    const b = start(tornError(2));
    await drain(b);
    b.click(button); await drain(b);
    assert.equal(b.userCalls().length, 2);
    assert.match(b.content(), /paused/i);
    b.state.user = OK_USER;
    b.reg["tsa-refresh-btn"].listeners.click = b.reg["tsa-refresh-btn"].listeners.click.slice(-1); // the fake DOM reuses the element
    b.click(button); await drain(b);
    assert.equal(b.userCalls().length, 3);
    assert.doesNotMatch(b.content(), /tsa-error/);
    b.runTimers(FIVE_MIN); await drain(b);
    assert.equal(b.userCalls().length, 4, "auto-refresh did not resume");
  });
}

test("rejected key: a new key loads again on its own", async () => {
  const b = start(tornError(2));
  await drain(b);
  const again = start(OK_USER, { store: { ...b.store, "tsa-torn-apikey": NEW_KEY } });
  await drain(again);
  assert.equal(again.userCalls().length, 1);
  assert.ok(again.userCalls()[0].url.includes(NEW_KEY));
  assert.doesNotMatch(again.content(), /tsa-error/);
});

test("rejected key: saving Settings tries again, also with the same key (its access may have been widened)", async () => {
  const b = start(tornError(16));
  await drain(b);
  b.click("tsa-settings-btn");
  const set = (id, v) => { b.ctx.document.getElementById(id).value = v; };
  set("tsa-setting-profit", "1"); set("tsa-setting-stoploss", "0"); set("tsa-setting-autorefresh", "5");
  set("tsa-setting-histdays", "7"); set("tsa-setting-top5-min", "50"); set("tsa-setting-apikey", KEY);
  b.state.user = OK_USER;
  b.click("tsa-settings-save");
  b.runTimers(700); await drain(b);
  assert.equal(b.userCalls().length, 2);
});

for (const [name, answer] of [["5", tornError(5, "Too many requests")], ["8", tornError(8, "IP block")],
  ["9", tornError(9, "API disabled")], ["17", tornError(17, "Backend error")], ["network", "error"]]) {
  test("temporary failure (" + name + "): auto-refresh goes on as before", async () => {
    const b = start(answer);
    await drain(b);
    const before = b.userCalls().length;
    assert.doesNotMatch(b.content(), /paused/i);
    b.runTimers(FIVE_MIN); await drain(b);
    assert.ok(b.userCalls().length > before, "auto-refresh stopped");
  });
}

test("a rejected Torn key leaves licence mode alone: active reads Dossier, lapsed keeps its auto-refresh", async () => {
  const first = start(tornError(2));
  await drain(first);
  const licence = (status) => JSON.stringify({ token: TOKEN, status, checked_ms: NOW - 60000, ok_ms: status === "active" ? NOW - 60000 : null,
    expires_ts: Math.floor(NOW / 1000) + 86400, name: "t", renew: null, retry_ms: null, fail: null });
  const extra = [["https://dossier-api.aec3.org/", J({ error: "down" }, 503)]];
  const timer = (b) => b.timers.some((t) => t.live && !t.every && t.ms === FIVE_MIN);

  const active = start(tornError(2), { store: { ...first.store, tsa_license: licence("active") }, extra });
  await drain(active);
  assert.ok(active.calls.some((c) => c.url.includes("/api/tsa/me")));
  assert.equal(active.torn(), 0);
  assert.doesNotMatch(active.content(), /paused/i);
  assert.ok(timer(active), "licence mode lost its auto-refresh");

  const lapsed = start(tornError(2), { store: { ...first.store, tsa_license: licence("inactive") }, extra });
  await drain(lapsed);
  assert.equal(lapsed.torn(), 0);
  assert.match(lapsed.content(), /paused/i);
  assert.ok(timer(lapsed), "a renewed licence would no longer be noticed");
});

// ---------------------------------------------------------------- stored alerts

test("a stored alert is escaped in the alert list", async () => {
  const evil = "\"><img src=x onerror=alert(1)>";
  const b = start(OK_USER, { store: { tsa_price_alerts: JSON.stringify([{ sym: evil, dir: evil, price: 5 }]) } });
  await drain(b);
  b.click("tsa-alerts-btn");
  assert.match(b.content(), /Price Alerts/);
  assert.doesNotMatch(b.content(), /<img/);
  assert.equal(b.content().split("&quot;&gt;&lt;img").length - 1, 3);
});

test("auto-refresh waits without focus, and switching windows never loads faster than the interval", async () => {
  const b = start(OK_USER);
  await drain(b);
  assert.equal(b.userCalls().length, 1);
  const clock = vm.runInContext("Date", b.ctx), real = Date.now;
  let focused = false, ahead = 0;
  clock.now = () => real() + ahead;
  const fiveMinutes = async () => { ahead += FIVE_MIN; b.runTimers(FIVE_MIN); await drain(b); };
  b.ctx.document.hasFocus = () => focused;
  await fiveMinutes();
  assert.equal(b.userCalls().length, 1, "loaded without focus");
  focused = true; b.fire("visibilitychange"); b.fire("focus"); focused = false; await drain(b); // ends while another window is in front
  assert.equal(b.userCalls().length, 2);
  for (let i = 0; i < 5; i++) { focused = true; b.fire("focus"); await drain(b); focused = false; }
  assert.equal(b.userCalls().length, 2, "a window switch loaded again");
  focused = true; await fiveMinutes();
  assert.equal(b.userCalls().length, 3, "auto-refresh stopped");
});

test("a tab opened in the background loads once when it is shown", async () => {
  const b = start(OK_USER, { visible: false });
  await drain(b);
  const light = b.userCalls().length;
  b.ctx.document.visibilityState = "visible";
  b.fire("visibilitychange"); b.fire("focus"); await drain(b);
  assert.equal(b.userCalls().length, light + 1);
});
