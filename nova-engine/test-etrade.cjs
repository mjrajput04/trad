"use strict";
// AUTO at E*TRADE, end to end against a fake E*TRADE proxy and a fake IBKR.
//
//   node nova-engine/test-etrade.cjs
//
// The real nova-engine.cjs and etrade-desk.cjs run; only the network is fake
// (global fetch is stubbed for http://ibkr.test and http://etrade.test). IBKR
// supplies the scanner and the quotes, E*TRADE the cash, the orders and the
// positions — and IBKR must never see an order while autoBroker is "etrade".

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "engine-etrade-test-"));
const TOKEN = "t".repeat(40);
Object.assign(process.env, {
  ENGINE_DATA: DATA,
  ENV_PATH: path.join(DATA, "no.env"),
  GW_URL: "http://ibkr.test/v1/api",
  ETRADE_PROXY: "http://etrade.test",
  ETRADE_ENGINE_TOKEN: TOKEN,
  // The notifier finds nodemailer on the server by itself. These fake trades
  // must never reach anyone's inbox or phone, so its credentials are blanked
  // and its push module pointed at nothing.
  GMAIL_USER: "",
  GMAIL_APP_PASS: "",
  PGHOST: "",
  NOVA_PUSH_PATH: path.join(DATA, "no-push.cjs"),
});

// The engine paces itself against the real brokers: a second between scans, a
// moment for a quote subscription to open. Nothing fake needs the wait, so the
// clock on it runs fifty times faster. Date.now() is left as it is.
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, (ms || 0) / 50, ...a);

// ------------------------------------------------------------------ fake IBKR
const ibkr = { quotes: new Map(), movers: [], moversByType: {}, orders: [], scanTypes: [], info: new Map(),
  summaryFail: 0, summaryCalls: 0, portfolioPrimed: 0, rejectStopOutsideRth: false, stopRejects: 0,
  cancels: [], holdings: new Map(),
  // What /portfolio/:id/summary says. A cash account by default — available
  // funds equal to cash — so the margin switch has nothing to reach for
  // unless a test deliberately hands it a margined account.
  summary: { avail: 5000, excess: 5000, cash: 5000, bp: 20000, netliq: 9700 },
  // IBKR's executions, as /iserver/account/trades sends them.
  trades: [] };
// A quote as IBKR's snapshot sends it. By default an operating company
// ("Technology"), holding its high, on ten times its normal volume.
function quote(conid, last, prevClose, o = {}) {
  ibkr.quotes.set(conid, {
    conid, 31: last, 84: o.bid ?? +(last - 0.02).toFixed(2), 86: o.ask ?? last, 7741: prevClose,
    70: o.high ?? last, 71: o.low ?? +(Math.min(last, prevClose) * 0.99).toFixed(2),
    7762: o.volume ?? 10000000, 7282: o.avg ?? "1.0M",
    ...(o.industry === null ? {} : { 7280: o.industry ?? "Technology" }),
  });
}
// ---------------------------------------------------------------- fake E*TRADE
const et = {
  state: "CONNECTED",
  cash: 30000,
  netValue: 31000,
  // Margin buying power, as E*TRADE reports it beside the cash. Null means the
  // proxy sends no such field, which is what a cash account looks like, and
  // the desk then falls back to cash.
  buyingPower: null,
  positions: [],         // { symbol, quantity }
  orders: [],            // newest last
  nextId: 100,
  stickyCancel: false,   // cancels stay CANCEL_REQUESTED
  submitMode: "ok",      // ok | lost-landed | lost-nothing
  // E*TRADE's own margin requirement for one name on one side, which it
  // applies without publishing: an order past maxUsd comes back refused.
  // { symbol, action, price, maxUsd }
  refuseAbove: null,
  submits: [],
  cancels: [],
  // Symbol -> { last, bid, ask, prevClose } when a test wants the two venues
  // to disagree. Empty means E*TRADE quotes whatever IBKR quotes, which is
  // what every test written before the desks had separate books assumes.
  quotes: new Map(),
  quoteCalls: [],
  headers: [],
};
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

global.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  const method = (opts.method || "GET").toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;

  if (u.host === "ibkr.test") {
    const p = u.pathname.replace("/v1/api", "");
    if (p === "/iserver/auth/status") return json({ authenticated: true, connected: true });
    if (p === "/iserver/accounts") return json({ selectedAccount: "U1", accounts: ["U1"] });
    if (p === "/iserver/scanner/run") {
      ibkr.scanTypes.push(body.type);
      // Every list answers with the same names unless a test gives one its
      // own, which is how the universe cap can be made to bite one side.
      const list = ibkr.moversByType[body.type] || ibkr.movers;
      return json({ contracts: list.map((m) => ({ con_id: m.conid, symbol: m.symbol, company_name: m.name || m.symbol + " Corp", sec_type: "STK" })) });
    }
    const info = p.match(/^\/iserver\/contract\/(\d+)\/info$/);
    if (info) return json(ibkr.info.get(Number(info[1])) || { instrument_type: "STK" });
    if (p === "/iserver/marketdata/snapshot") {
      const ids = (u.searchParams.get("conids") || "").split(",").map(Number);
      return json(ids.map((c) => ibkr.quotes.get(c)).filter(Boolean));
    }
    const del = p.match(/^\/iserver\/account\/U1\/order\/(.+)$/);
    if (del && method === "DELETE") { ibkr.cancels.push(del[1]); return json({ msg: "cancelled" }); }
    if (/^\/iserver\/account\/U1\/orders$/.test(p) && method === "POST") {
      // The live gateway's answer to a stop order outside regular hours. It is
      // a refusal, not an outage: retrying cannot make it work.
      if (ibkr.rejectStopOutsideRth && (body.orders || []).some((o) => o.orderType === "STP")) {
        ibkr.stopRejects++;
        return json({ error: "invalid order attribute : Outside Regular Trading Hours" }, 400);
      }
      ibkr.orders.push(body);
      return json([{ order_id: String(9000 + ibkr.orders.length) }]);
    }
    if (p === "/iserver/account/orders") return json({ orders: [] });
    if (p === "/iserver/account/trades") return json(ibkr.trades);
    const hold = p.match(/^\/portfolio\/U1\/position\/(\d+)$/);
    if (hold) {
      const conid = Number(hold[1]);
      // A symbol sold out still has its row for a while, at zero — which is
      // how a position closed at the broker is told from one never read.
      return json(ibkr.holdings.has(conid) ? [{ conid, position: ibkr.holdings.get(conid) }] : []);
    }
    if (p === "/portfolio/accounts") { ibkr.portfolioPrimed++; return json([{ id: "U1", accountId: "U1" }]); }
    if (/^\/portfolio\/U1\/summary$/.test(p)) {
      ibkr.summaryCalls++;
      // Fault injection: the gateway's credential service dropping its
      // upstream, which is what a live 500 on this route actually is.
      if (ibkr.summaryFail > 0) {
        ibkr.summaryFail--;
        return json({ error: "xcredserv comm failed during getEvents due to Connection refused" }, 500);
      }
      const sm = ibkr.summary;
      return json({ availablefunds: { amount: sm.avail }, excessliquidity: { amount: sm.excess }, totalcashvalue: { amount: sm.cash }, buyingpower: { amount: sm.bp }, netliquidation: { amount: sm.netliq } });
    }
    return json({ error: "not found" }, 404);
  }

  if (u.host === "etrade.test") {
    const p = u.pathname;
    if (p === "/api/status") return json({ state: et.state, accountIdKey: et.state === "CONNECTED" ? "KEY1" : null });
    et.headers.push(opts.headers && opts.headers["X-Nova-Engine"]);
    if (!opts.headers || opts.headers["X-Nova-Engine"] !== TOKEN) return json({ error: "engine access refused" }, 403);
    // E*TRADE's own book. Mirrors IBKR's unless a test puts a symbol in
    // et.quotes to make the two venues disagree on purpose.
    if (p === "/api/market/quote" && method === "GET") {
      const want = (u.searchParams.get("symbols") || "")
        .split(",").map((s) => decodeURIComponent(s.trim()).toUpperCase()).filter(Boolean);
      et.quoteCalls.push(want.join(","));
      if (et.quoteFail) return json({ error: "quote service unavailable" }, 500);
      const out = [];
      for (const s of want) {
        const own = et.quotes.get(s);
        if (own) { out.push({ symbol: s, quoteStatus: "REALTIME", ...own }); continue; }
        // Every name IBKR's scanners know about, not just the default list:
        // a test that gives one scan its own names still needs them quoted.
        const known = [].concat(ibkr.movers || [], ...Object.values(ibkr.moversByType || {}));
        const m = known.find((x) => String(x.symbol).toUpperCase() === s);
        const q = m && ibkr.quotes.get(m.conid);
        if (!q) continue;
        const last = Number(q[31]);
        const prev = Number(q[7741]);
        out.push({
          symbol: s, last, bid: Number(q[84]), ask: Number(q[86]), prevClose: prev,
          volume: Number(q[7762]), quoteStatus: "REALTIME",
          changePct: prev > 0 ? +(((last / prev) - 1) * 100).toFixed(2) : 0,
        });
      }
      return json(out);
    }
    if (p === "/api/accounts/KEY1/balance") return json({
      cash: et.cash, netAccountValue: et.netValue, accountType: "MARGIN",
      ...(et.buyingPower == null ? {} : { buyingPower: et.buyingPower }),
    });
    if (p === "/api/accounts/KEY1/portfolio") {
      return json(et.positions.map((x) => ({ symbol: x.symbol, securityType: "EQ", quantity: x.quantity, raw: { positionType: x.quantity < 0 ? "SHORT" : "LONG" } })));
    }
    if (p === "/api/accounts/KEY1/orders" && method === "GET") {
      // a requested cancel lands on the next read, unless told to hang
      for (const o of et.orders) if (o.status === "CANCEL_REQUESTED" && !et.stickyCancel) o.status = "CANCELLED";
      const sym = u.searchParams.get("symbol");
      // The dated list is the one a closed trade is booked from; a test can
      // take it away while the plain one — the open order book — still answers.
      if (et.failDated && u.searchParams.get("fromDate")) return json({ error: "order history unavailable" }, 500);
      // ... or make it slow: the answer waits until the test lets it through.
      if (et.gate && u.searchParams.get("fromDate")) await et.gate;
      return json(et.orders.filter((o) => !sym || o.symbol === sym).slice().reverse());
    }
    if (p === "/api/accounts/KEY1/orders/submit") {
      et.submits.push(body);
      const ra = et.refuseAbove;
      if (ra && body.symbol === ra.symbol && body.action === ra.action &&
          body.quantity * ra.price > ra.maxUsd) {
        return json({ error: "We cannot accept this order because there are insufficient funds in your account." }, 400);
      }
      const order = {
        orderId: String(et.nextId++), status: "OPEN", symbol: body.symbol, action: body.action,
        priceType: body.priceType, quantity: body.quantity, filledQuantity: 0, avgExecutionPrice: 0,
        stopPrice: body.stopPrice ?? null, limitPrice: body.limitPrice ?? null, orderTerm: body.orderTerm,
        marketSession: body.marketSession, placedTime: Date.now(),
      };
      if (et.submitMode === "lost-nothing") throw new TypeError("fetch failed");
      et.orders.push(order);
      if (et.submitMode === "lost-landed") throw new TypeError("fetch failed");
      return json({ orderId: order.orderId, verified: true });
    }
    if (p === "/api/accounts/KEY1/orders/cancel") {
      et.cancels.push(String(body.orderId));
      const o = et.orders.find((x) => x.orderId === String(body.orderId));
      if (o && o.status === "OPEN") o.status = "CANCEL_REQUESTED";
      return json({ orderId: String(body.orderId) });
    }
    return json({ error: "not found" }, 404);
  }
  throw new Error("unexpected fetch " + url);
};

// --------------------------------------------------------------- the engine
const quiet = { log: console.log, error: console.error };
const logs = [];
console.log = (...a) => logs.push(a.join(" "));
console.error = (...a) => logs.push(a.join(" "));
const E = require("./nova-engine.cjs");
const { createDesk } = require("./etrade-desk.cjs");
E._setEtradeDesk(createDesk({ base: "http://etrade.test", token: () => TOKEN, pollMs: 10 }));

const T = (min) => ({ key: "2026-12-21", min, sec: 0, wd: "Mon" });
const order = (id) => et.orders.find((o) => o.orderId === String(id));
const fill = (id, px, qty) => Object.assign(order(id), { status: "EXECUTED", avgExecutionPrice: px, filledQuantity: qty ?? order(id).quantity });
// One slot per desk now. Most tests run with a single desk switched on, so
// pos() still means "the position" for them; posAt() names a desk when both
// are working.
const posAt = (desk) => E.state.auto.positions[desk];
const pos = () => posAt("ibkr") || posAt("etrade");
// Managing a position now depends on which desk's hours it is — an E*TRADE
// stop is not moved while E*TRADE is shut — so the clock is passed in rather
// than read off the wall. Without it these tests would pass or fail by the
// hour they happened to be run at. 10:00 ET unless a test says otherwise.
async function manage(t = T(600)) {
  for (const d of ["ibkr", "etrade"]) if (posAt(d)) { posAt(d).etCheckAt = 0; posAt(d).etMarkAt = 0; }
  await E.autoManage(t);
}
// AUTO caches the scanner's universe for five minutes, so every symbol the
// tests use is in it from the start; fresh() makes only one of them move.
ibkr.movers = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG", "HHH", "III", "JJJ", "KKK", "LLL"]
  .map((symbol, i) => ({ conid: 1001 + i, symbol }))
  // two funds: one the name gives away, one it does not (IBKR's VXUS: no "ETF" in the name)
  .concat([{ conid: 2001, symbol: "SOXL", name: "DIREXION DLY SEMI BULL 3X" }, { conid: 2002, symbol: "VXUS", name: "VG TOTAL INTL STOCK" }]);
function fresh(symbol, conid, last, prev, o) {
  E.state.auto.positions.ibkr = null;
  E.state.auto.positions.etrade = null;
  ibkr.holdings.clear();
  E.state.auto.lastScanAt = {};
  E.state.auto.lastEntryKey = {};
  for (const m of ibkr.movers) quote(m.conid, 10, 10); // flat: under autoMinMovePct
  quote(conid, last, prev, o);
}

// The fake IBKR order book is empty by design (these tests are about AUTO, not
// about IBKR's order plumbing), so a live IBKR entry never transitions out of
// "pending" by itself. This books the fill exactly as autoManageOne does when
// it sees the parent Filled: entry at the reference price, status open.
// Finish a live IBKR close: the shares leave the account and the next manage
// books the position out, which is the only way a live position reaches
// "closed" - autoCloseManual just sends the order.
async function settleIbkrClose(p) {
  ibkr.holdings.delete(p.conid);
  await manage(T(600));
  return p;
}

function fillIbkrEntry(p) {
  p.entry = p.ref;
  p.status = "open";
  // A filled entry means the shares are in the account. Without this the
  // close computes "nothing held" and books the position out without ever
  // sending an order, which would make an order-shape test pass vacuously.
  ibkr.holdings.set(p.conid, p.qty);
  return p;
}

// The E*TRADE equivalent: mark the entry filled so the position is "open"
// without driving a whole order-book round trip.
function fillEtradeEntry(p) {
  p.entry = p.ref;
  p.status = "open";
  p.etCheckAt = Date.now();   // skip the 5 s broker re-read on the next manage
  et.positions = [{ symbol: p.symbol, quantity: p.qty }];
  return p;
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    quiet.log("  PASS  " + name);
  } catch (e) {
    quiet.log("  FAIL  " + name + "\n        " + (e.stack || e.message).split("\n").slice(0, 3).join("\n        "));
    quiet.log("        engine log: " + logs.slice(-5).join(" | "));
    process.exitCode = 1;
  }
}

(async () => {
  await E.checkGateway();
  E.state.day = E.newDay("2026-12-21");
  E.setConfig({ autoBroker: "etrade" });
  Object.assign(E.state.config, { autoEnabled: true, autoPaper: false, autoReentryMinutes: 5 });

  await test("defaults: AUTO trades at E*TRADE, and shorts without being asked", async () => {
    assert.strictEqual(E.state.config.autoBroker, "etrade");
    // Nothing has been switched by hand at this point: a fresh state runs the
    // autoShortsV1 migration and comes up with the short side already on.
    assert.strictEqual(E.state.config.autoAllowShorts, true, "shorting is on out of the box");
    assert.strictEqual(E.state.config.autoLongOnly, false);
    assert.strictEqual(E.autoStatus().shortReady, true, "and ready, nothing being held");
    assert.strictEqual(E.autoStatus().broker, "etrade");
    assert.strictEqual(E.autoStatus().etrade.engineAccess, true);
  });

  await test("E*TRADE disconnected: no scan, no order anywhere", async () => {
    fresh("AAA", 1001, 100, 95);
    et.state = "EXPIRED";
    await E._setEtradeDesk(createDesk({ base: "http://etrade.test", token: () => TOKEN, pollMs: 10 }));
    await E.autoDecide(T(600));
    assert.strictEqual(pos(), null);
    assert.strictEqual(et.submits.length + ibkr.orders.length, 0);
    assert.ok(logs.some((l) => /AUTO waiting: E\*TRADE is EXPIRED/.test(l)));
    et.state = "CONNECTED";
    E._setEtradeDesk(createDesk({ base: "http://etrade.test", token: () => TOKEN, pollMs: 10 }));
  });

  await test("in IBKR's night session E*TRADE sends nothing", async () => {
    // 03:00 ET. IBKR routes the 23x5 night; E*TRADE's overnight session
    // carries ETFs only and AUTO trades no funds, so this desk is shut.
    fresh("AAA", 1001, 100, 95);
    await E.autoDecide(T(3 * 60));
    assert.strictEqual(pos(), null);
    assert.strictEqual(et.submits.length, 0);
  });

  await test("from 04:00 ET E*TRADE is in pre-market and does trade", async () => {
    // The hour this used to get wrong. E*TRADE's pre-market opens at 04:00,
    // not 07:00 - the old disclosure figure cost three hours every morning at
    // the desk holding most of the money.
    fresh("AAA", 1001, 100, 95);
    await E.autoDecide(T(4 * 60));
    assert.ok(pos(), "E*TRADE takes a pre-market trade from 04:00");
    assert.strictEqual(pos().broker, "etrade");
    const s = et.submits.at(-1);
    assert.strictEqual(s.marketSession, "EXTENDED", "and it goes as an extended-hours order");
    assert.strictEqual(s.priceType, "LIMIT", "E*TRADE takes limit orders only outside regular hours");
    await E.autoCloseManual("manual", "etrade", T(4 * 60));
    fresh("AAA", 1001, 100, 95);
  });

  await test("at 03:59 it is still shut; one minute later it is not", async () => {
    assert.strictEqual(E.deskSessionNow("etrade", T(3 * 60 + 59)), null);
    assert.strictEqual(E.deskSessionNow("etrade", T(4 * 60)), "pre", "04:00 sharp");
  });

  await test("regular hours: a cash-sized MARKET buy goes to E*TRADE, nothing to IBKR", async () => {
    fresh("AAA", 1001, 100, 95);
    await E.autoDecide(T(600));
    assert.ok(pos(), "a position was opened");
    assert.strictEqual(pos().broker, "etrade");
    assert.strictEqual(pos().status, "pending");
    const s = et.submits.at(-1);
    // 90% of $30,000 cash = $27,000 at $100 -> 270 shares
    assert.deepStrictEqual(
      { symbol: s.symbol, action: s.action, quantity: s.quantity, priceType: s.priceType, orderTerm: s.orderTerm, marketSession: s.marketSession },
      { symbol: "AAA", action: "BUY", quantity: 270, priceType: "MARKET", orderTerm: "GOOD_FOR_DAY", marketSession: "REGULAR" },
    );
    assert.strictEqual(pos().orders.parentId, order(et.nextId - 1).orderId);
    assert.strictEqual(ibkr.orders.length, 0, "IBKR got no order");
    assert.ok(et.headers.every((h) => h === TOKEN), "every E*TRADE call carried the engine token");
  });

  await test("the fill is read from E*TRADE's order book", async () => {
    fill(pos().orders.parentId, 100.05);
    et.positions = [{ symbol: "AAA", quantity: 270 }];
    await manage();
    assert.strictEqual(pos().status, "open");
    assert.strictEqual(pos().entry, 100.05);
  });

  await test("in profit: a GTC STOP sell goes in at the locked profit", async () => {
    quote(1001, 100.4, 95);
    await manage();
    const s = et.submits.at(-1);
    assert.strictEqual(s.action, "SELL");
    assert.strictEqual(s.priceType, "STOP");
    assert.strictEqual(s.orderTerm, "GOOD_UNTIL_CANCEL");
    assert.strictEqual(s.marketSession, "REGULAR");
    assert.strictEqual(s.quantity, 270);
    // +$75 on 270 shares from 100.05 -> 100.33
    assert.strictEqual(s.stopPrice, 100.33);
    assert.strictEqual(pos().trailArmed, true);
  });

  await test("the stop is NOT moved while E*TRADE is shut, however far IBKR runs", async () => {
    // IBKR's night session keeps marking this position to market until 04:00,
    // and E*TRADE takes nothing until 04:00. Moving the stop is a cancel
    // followed by a place, so a chase at 02:00 would strip the stop off and
    // then fail to put one back — hours of an open position with no exit, to
    // buy a trigger that only fires in regular hours anyway.
    const resting = pos().orders.trailId;
    const at = pos().trailStop;
    const cancels = et.cancels.length;
    const submits = et.submits.length;
    quote(1001, 140, 95);                     // a huge overnight run
    pos().trailAt = 0;
    await manage(T(2 * 60));                  // 02:00 ET — E*TRADE is shut
    assert.strictEqual(et.cancels.length, cancels, "nothing was cancelled at a shut desk");
    assert.strictEqual(et.submits.length, submits, "and nothing was sent");
    assert.strictEqual(pos().orders.trailId, resting, "the same stop is still resting");
    assert.strictEqual(pos().trailStop, at);
    assert.strictEqual(pos().trailArmed, true, "still protected, just not raised");
    // The peak went on being tracked, so the stop catches up the moment the
    // desk opens — the wait costs the position nothing.
    assert.ok(pos().peakPnl > 1000, `peak kept rising overnight: ${pos().peakPnl}`);
    pos().trailAt = 0;
    await manage(T(4 * 60));                  // 04:00 ET — E*TRADE opens
    assert.ok(et.submits.length > submits, "at 04:00 it places the raised stop");
    assert.ok(pos().trailStop > at, `and it is higher: ${at} -> ${pos().trailStop}`);
    // Put it back where the following tests expect it.
    quote(1001, 100.4, 95);
    pos().peakPnl = 91;
    pos().trailLevelUsd = 75;
    pos().trailAt = 0;
    await manage();
  });

  let firstStop;
  await test("the stop ratchets: old one seen CANCELLED, then the higher one placed", async () => {
    firstStop = pos().orders.trailId;
    quote(1001, 101.5, 95);
    pos().trailAt = 0;
    await manage();
    assert.ok(et.cancels.includes(firstStop), "old stop cancelled");
    assert.strictEqual(order(firstStop).status, "CANCELLED");
    const s = et.submits.at(-1);
    assert.strictEqual(s.priceType, "STOP");
    assert.ok(s.stopPrice > 100.33, `moved up to ${s.stopPrice}`);
    assert.notStrictEqual(pos().orders.trailId, firstStop);
  });

  await test("a cancel E*TRADE does not confirm leaves the old stop in place", async () => {
    et.stickyCancel = true;
    const before = et.submits.length;
    const keep = pos().orders.trailId;
    quote(1001, 103, 95);
    pos().trailAt = 0;
    await manage();
    assert.strictEqual(et.submits.length, before, "no new stop while the old one still holds the shares");
    assert.strictEqual(pos().orders.trailId, keep);
    assert.strictEqual(pos().trailArmed, true);
    et.stickyCancel = false;
    order(keep).status = "OPEN"; // the cancel never happened
  });

  await test("the stop fills: closed at the stop's own price, slot free", async () => {
    const id = pos().orders.trailId;
    fill(id, 101.1);
    et.positions = [];
    await manage();
    assert.strictEqual(pos(), null);
    const last = E.state.auto.closed[0];
    assert.strictEqual(last.exit, 101.1);
    assert.strictEqual(last.broker, "etrade");
    assert.match(last.why, /^trail/);
  });

  await test("after-hours: a DAY LIMIT in the EXTENDED session at the slip price", async () => {
    fresh("BBB", 1002, 50, 47);
    await E.autoDecide(T(17 * 60));
    const s = et.submits.at(-1);
    assert.strictEqual(s.symbol, "BBB");
    assert.strictEqual(s.priceType, "LIMIT");
    assert.strictEqual(s.marketSession, "EXTENDED");
    assert.strictEqual(s.orderTerm, "GOOD_FOR_DAY");
    assert.strictEqual(s.limitPrice, 50.15); // ask 50 + 0.3%
  });

  await test("a DAY limit that expires part-filled carries the filled shares", async () => {
    Object.assign(order(pos().orders.parentId), { status: "EXPIRED", filledQuantity: 100, avgExecutionPrice: 50.1 });
    et.positions = [{ symbol: "BBB", quantity: 100 }];
    await manage();
    assert.strictEqual(pos().status, "open");
    assert.strictEqual(pos().qty, 100);
    assert.strictEqual(pos().entry, 50.1);
  });

  await test("kill / hand close: a sell for auto's own shares, booked only when flat", async () => {
    quote(1002, 49.8, 47);
    await manage();
    const before = et.submits.length;
    await E.autoCloseManual("kill switch", undefined, T(600));
    assert.strictEqual(et.submits.length, before + 1);
    const s = et.submits.at(-1);
    assert.strictEqual(s.action, "SELL");
    assert.strictEqual(s.quantity, 100);
    // 10:00 ET: E*TRADE's own regular session, so a plain market order. This
    // used to accept either answer because the close read the wall clock and
    // the suite could not say what hour it was.
    assert.strictEqual(s.priceType, "MARKET");
    assert.strictEqual(s.marketSession, "REGULAR");
    assert.strictEqual(pos().closing, true, "still open until E*TRADE shows it gone");
    fill(pos().orders.closeId, 49.79);
    et.positions = [];
    await manage();
    assert.strictEqual(pos(), null);
    assert.strictEqual(E.state.auto.closed[0].why, "kill switch");
  });

  await test("close with a stop resting: the stop is cancelled first; unconfirmed cancel => no sell", async () => {
    fresh("CCC", 1003, 20, 19);
    await E.autoDecide(T(600));
    fill(pos().orders.parentId, 20);
    et.positions = [{ symbol: "CCC", quantity: pos().qty }];
    await manage();
    quote(1003, 20.6, 19);
    await manage();
    const stop = pos().orders.trailId;
    assert.ok(stop, "a profit stop is resting");
    et.stickyCancel = true;
    const before = et.submits.length;
    await assert.rejects(E.autoCloseManual("manual", undefined, T(600)), /not confirmed cancelling/);
    assert.strictEqual(et.submits.length, before, "no sell placed against shares the stop still holds");
    assert.strictEqual(pos().closing, undefined);
    et.stickyCancel = false;
    await E.autoCloseManual("manual", undefined, T(600));
    assert.strictEqual(order(stop).status, "CANCELLED");
    assert.strictEqual(et.submits.at(-1).action, "SELL");
    fill(pos().orders.closeId, 20.55);
    et.positions = [];
    await manage();
    assert.strictEqual(pos(), null);
  });

  await test("a submit that errors in transit but landed: the slot is kept and the order adopted", async () => {
    fresh("DDD", 1004, 10, 9);
    et.submitMode = "lost-landed";
    await E.autoDecide(T(600));
    et.submitMode = "ok";
    assert.ok(pos(), "slot kept");
    assert.ok(pos().lostSubmit);
    await manage();
    assert.strictEqual(pos().orders.parentId, order(et.nextId - 1).orderId);
    fill(pos().orders.parentId, 10);
    et.positions = [{ symbol: "DDD", quantity: pos().qty }];
    await manage();
    assert.strictEqual(pos().status, "open");
    // tidy: close it
    await E.autoCloseManual("manual", undefined, T(600));
    fill(pos().orders.closeId, 10);
    et.positions = [];
    await manage();
  });

  await test("a submit that never landed frees the slot only after 90 s of clean reads", async () => {
    fresh("EEE", 1005, 10, 9);
    et.submitMode = "lost-nothing";
    await E.autoDecide(T(600));
    et.submitMode = "ok";
    await manage();
    assert.ok(pos(), "still held at first");
    pos().lostSubmit.at -= 91000;
    await manage();
    assert.strictEqual(pos(), null);
    // like a failed IBKR entry: no trade happened, so none is booked
    assert.notStrictEqual(E.state.auto.closed[0]?.symbol, "EEE");
    assert.ok(logs.some((l) => /EEE E\*TRADE entry never reached the order book .* slot freed/.test(l)));
  });

  await test("shares sold by hand at E*TRADE: closed only after flat is seen twice", async () => {
    fresh("FFF", 1006, 30, 28);
    await E.autoDecide(T(600));
    fill(pos().orders.parentId, 30);
    et.positions = [{ symbol: "FFF", quantity: pos().qty }];
    await manage();
    et.positions = [];
    await manage();
    assert.ok(pos(), "one flat read in the first minute is not enough");
    pos().filledAt -= 120000;
    pos().flatSeenAt -= 31000;
    await manage();
    assert.strictEqual(pos(), null);
    assert.strictEqual(E.state.auto.closed[0].why, "closed at broker");
  });

  await test("an unreadable order book concludes nothing", async () => {
    fresh("GGG", 1007, 40, 38);
    await E.autoDecide(T(600));
    const id = pos().orders.parentId;
    E._setEtradeDesk(createDesk({ base: "http://etrade.test", token: () => "wrong-token-".repeat(4), pollMs: 10 }));
    await manage();
    assert.strictEqual(pos().status, "pending");
    assert.strictEqual(pos().orders.parentId, id);
    E._setEtradeDesk(createDesk({ base: "http://etrade.test", token: () => TOKEN, pollMs: 10 }));
    order(id).status = "CANCELLED";
    await manage();
    assert.strictEqual(pos(), null);
  });

  await test("a faller is a short now — and switched off it is no candidate again", async () => {
    // This used to read "never short", and the switch used to throw. Both
    // changed on purpose. What has NOT changed is that off means off, and the
    // rest of this file runs with it off so every test below still says what
    // it meant to say; the short side has its own block at the end.
    fresh("III", 1009, 90, 100, { high: 100, low: 89.5 }); // -10%, sitting on the low
    await E.autoDecide(T(600));
    assert.ok(pos() && pos().symbol === "III" && pos().dir === -1, "with nothing to go long, the faller is shorted");

    E.setConfig({ autoAllowShorts: false });
    assert.strictEqual(E.autoStatus().longOnly, true);
    fresh("III", 1009, 90, 100, { high: 100, low: 89.5 });
    await E.autoDecide(T(600));
    assert.strictEqual(pos(), null, "off: a faller is nothing at all");

    E.setConfig({ autoLongOnly: false });          // the old client's flag, a switch now
    assert.strictEqual(E.autoStatus().longOnly, false);
    E.setConfig({ autoAllowShorts: false });       // ...and left off for what follows
    assert.strictEqual(E.autoStatus().longOnly, true);
  });

  await test("no ETFs: a 3x fund and a fund with no tell-tale name both lose to a smaller stock", async () => {
    fresh("JJJ", 1010, 103, 100); // +3%, a company
    quote(2001, 115, 100, { industry: null }); // SOXL +15%: the name says fund
    quote(2002, 110, 100, { industry: null }); // VXUS +10%: no industry, and contract info has none either
    await E.autoDecide(T(600));
    assert.strictEqual(pos() && pos().symbol, "JJJ");
    const sc = E.autoStatus().lastScan;
    assert.ok(!sc.rows.some((r) => r.symbol === "SOXL" || r.symbol === "VXUS"), JSON.stringify(sc.rows.map((r) => r.symbol)));
    assert.ok(sc.skipped.funds >= 2, JSON.stringify(sc.skipped));
  });

  await test("a company the snapshot gives no industry for is looked up, and qualifies", async () => {
    fresh("KKK", 1011, 104, 100, { industry: null });
    ibkr.info.set(1011, { instrument_type: "STK", industry: "Biotechnology" });
    await E.autoDecide(T(600));
    assert.strictEqual(pos() && pos().symbol, "KKK");
    assert.strictEqual(E.autoStatus().lastScan.rows[0].industry, "Biotechnology");
  });

  await test("regular hours: a riser handing its gain back, and one on thin volume, are passed over", async () => {
    fresh("LLL", 1012, 108, 100, { high: 115, low: 100 }); // +8% but in the lower half of today's range
    quote(1011, 103, 100, { volume: 10000, avg: "5.0M" }); // KKK +3% on a trickle of volume
    await E.autoDecide(T(600));
    assert.strictEqual(pos(), null);
    const sk = E.autoStatus().lastScan.skipped;
    assert.ok(sk.fading >= 1 && sk.quiet >= 1, JSON.stringify(sk));
  });

  await test("best = biggest rise x relative volume, not just the biggest rise", async () => {
    fresh("III", 1009, 105, 100, { volume: 4000000, avg: "1.0M" }); // +5%, very heavy volume
    quote(1010, 109, 100, { volume: 400000, avg: "1.0M" }); // JJJ +9%, only a little busier than usual
    await E.autoDecide(T(600));
    assert.strictEqual(pos() && pos().symbol, "III");
    const rows = E.autoStatus().lastScan.rows;
    assert.deepStrictEqual(rows.map((r) => r.symbol), ["III", "JJJ"]);
    assert.ok(rows[0].score > rows[1].score);
  });

  await test("after hours: IBKR's after-hours gainers are scanned too, and the losers only with shorts on", async () => {
    E.setConfig({ autoAllowShorts: false });
    ibkr.scanTypes.length = 0;
    fresh("LLL", 1012, 108, 100, { high: 115, low: 100 }); // the range test is a regular-hours test
    await E.autoDecide(T(17 * 60));
    assert.ok(ibkr.scanTypes.includes("TOP_AFTER_HOURS_PERC_GAIN"), ibkr.scanTypes.join(","));
    assert.ok(!ibkr.scanTypes.some((s) => /LOSE/.test(s)), ibkr.scanTypes.join(","));
    assert.strictEqual(pos() && pos().symbol, "LLL");

    // Turning it on reaches the scan in this session too, and without waiting
    // for the five-minute universe window: the switch is part of its key.
    E.setConfig({ autoAllowShorts: true });
    ibkr.scanTypes.length = 0;
    fresh("LLL", 1012, 108, 100, { high: 115, low: 100 });
    await E.autoDecide(T(17 * 60));
    assert.ok(ibkr.scanTypes.includes("TOP_PERC_LOSE"), ibkr.scanTypes.join(","));
    assert.ok(ibkr.scanTypes.includes("TOP_AFTER_HOURS_PERC_GAIN"), "and the gainers are still asked for");
    assert.strictEqual(pos() && pos().symbol, "LLL", "the riser is still what gets taken");
    E.setConfig({ autoAllowShorts: false });
  });

  await test("autoBroker ibkr: the old IBKR path, untouched", async () => {
    E.setConfig({ autoBroker: "ibkr" });
    fresh("HHH", 1008, 25, 23);
    const before = et.submits.length;
    await E.autoDecide(T(600));
    assert.strictEqual(et.submits.length, before, "E*TRADE got nothing");
    assert.strictEqual(ibkr.orders.length, 1);
    assert.strictEqual(pos().broker, "ibkr");
    // IBKR's $5,000 of cash: 90% = $4,500 at $25 -> 180 shares
    assert.strictEqual(ibkr.orders[0].orders[0].quantity, 180);
    E.setConfig({ autoBroker: "etrade" });
  });

  await test("autoBroker rejects anything but ibkr / etrade", async () => {
    assert.throws(() => E.setConfig({ autoBroker: "schwab" }), /autoBroker/);
  });

  // ---- both desks at once -------------------------------------------
  //
  // This is what the single autoBroker setting made impossible: turning one
  // desk on turned the other off, so the money at the quiet desk sat idle.

  const bothDesks = () => E.setConfig({ autoDeskIbkr: true, autoDeskEtrade: true });

  await test("both desks on: one tick opens a trade at EACH, in different stocks", async () => {
    bothDesks();
    fresh("AAA", 1001, 105, 100);
    quote(1008, 25, 23);            // a second riser, for the second desk
    const etBefore = et.submits.length;
    const ibBefore = ibkr.orders.length;

    await E.autoDecide(T(600));

    assert.strictEqual(et.submits.length, etBefore + 1, "E*TRADE got exactly one order");
    assert.strictEqual(ibkr.orders.length, ibBefore + 1, "IBKR got exactly one order");
    assert.ok(posAt("ibkr"), "IBKR holds a position");
    assert.ok(posAt("etrade"), "E*TRADE holds a position");
    assert.strictEqual(posAt("ibkr").broker, "ibkr");
    assert.strictEqual(posAt("etrade").broker, "etrade");
    assert.notStrictEqual(
      posAt("ibkr").symbol, posAt("etrade").symbol,
      "the two desks are never put into the same stock",
    );
    // Each sized from its OWN cash: E*TRADE $30,000 -> 90% = $27,000;
    // IBKR $5,000 -> 90% = $4,500.
    assert.strictEqual(posAt("etrade").notional <= 27000, true);
    assert.strictEqual(posAt("ibkr").notional <= 4500, true);
  });

  await test("only one riser: the first desk takes it, the second takes nothing", async () => {
    bothDesks();
    fresh("AAA", 1001, 105, 100);   // exactly one name qualifies
    const etBefore = et.submits.length;
    const ibBefore = ibkr.orders.length;

    await E.autoDecide(T(600));

    const opened = (et.submits.length - etBefore) + (ibkr.orders.length - ibBefore);
    assert.strictEqual(opened, 1, "one qualifying stock means one order, not two");
  });

  await test("a desk already holding something is skipped; the flat one still trades", async () => {
    bothDesks();
    fresh("AAA", 1001, 105, 100);
    quote(1008, 25, 23);
    await E.autoDecide(T(600));     // both fill their slot
    assert.ok(posAt("ibkr") && posAt("etrade"));

    // Free ONE desk and let the clock move past the re-entry spacing.
    E.state.auto.positions.etrade = null;
    E.state.auto.lastScanAt = {};
    quote(1009, 40, 36);            // a third riser for the freed desk
    const ibBefore = ibkr.orders.length;
    const etBefore = et.submits.length;

    await E.autoDecide(T(610));

    assert.strictEqual(ibkr.orders.length, ibBefore, "the full desk got nothing");
    assert.strictEqual(et.submits.length, etBefore + 1, "the flat desk traded");
  });

  await test("the scan runs ONCE for two desks, not once each", async () => {
    bothDesks();
    fresh("AAA", 1001, 105, 100);
    quote(1008, 25, 23);
    ibkr.scanTypes.length = 0;
    E.state.auto.lastUniverseAt = 0;

    await E.autoDecide(T(600));

    // Whatever the scan asks IBKR for, it asks once — not twice over.
    const counts = {};
    for (const t of ibkr.scanTypes) counts[t] = (counts[t] || 0) + 1;
    for (const [t, n] of Object.entries(counts)) {
      assert.strictEqual(n, 1, `scanner ${t} was run ${n} times for one decision`);
    }
  });

  await test("closing names its desk; with two open it refuses to guess", async () => {
    bothDesks();
    fresh("AAA", 1001, 105, 100);
    quote(1008, 25, 23);
    await E.autoDecide(T(600));
    assert.ok(posAt("ibkr") && posAt("etrade"), "two positions are open");

    await assert.rejects(() => E.autoCloseManual("manual", undefined, T(600)), /say which desk/);

    // Named, it closes that one and leaves the other alone.
    const keep = posAt("ibkr").symbol;
    await E.autoCloseManual("manual", "etrade", T(600));
    assert.ok(posAt("ibkr"), "the IBKR position is untouched");
    assert.strictEqual(posAt("ibkr").symbol, keep);
  });

  await test("both desks off is refused — that is AUTO off, pretending to be on", async () => {
    bothDesks();
    assert.throws(
      () => E.setConfig({ autoDeskIbkr: false, autoDeskEtrade: false }),
      /At least one desk/,
    );
    // And the refusal changed nothing.
    assert.strictEqual(E.state.config.autoDeskIbkr, true);
    assert.strictEqual(E.state.config.autoDeskEtrade, true);
  });

  await test("the legacy autoBroker setting still means ONE desk", async () => {
    bothDesks();
    E.setConfig({ autoBroker: "ibkr" });
    assert.strictEqual(E.state.config.autoDeskIbkr, true);
    assert.strictEqual(E.state.config.autoDeskEtrade, false, "the other desk is switched off");
    E.setConfig({ autoBroker: "etrade" });
    assert.strictEqual(E.state.config.autoDeskIbkr, false);
    assert.strictEqual(E.state.config.autoDeskEtrade, true);
    bothDesks();
  });

  // ---- what it is doing, and for how long ------------------------------------

  const noteFor = (desk) => (E.autoStatus().desks.find((d) => d.id === desk) || {}).note;

  await test("every desk says why nothing opened, not just nothing", async () => {
    bothDesks();
    fresh("AAA", 1001, 10, 10);     // nothing moves: no candidate passes
    await E.autoDecide(T(600));
    for (const desk of ["ibkr", "etrade"]) {
      const n = noteFor(desk);
      assert.ok(n && n.text, `${desk} said nothing at all`);
      assert.match(n.text, /none passed the filters/, `${desk}: ${n && n.text}`);
      assert.ok(n.at > 0, "the note is timed, so the page can age it");
    }
  });

  await test("a desk that is holding says so, even with the market shut", async () => {
    bothDesks();
    fresh("AAA", 1001, 105, 100);
    await E.autoDecide(T(600));
    const held = posAt("ibkr") || posAt("etrade");
    assert.ok(held, "a trade should have opened");
    const desk = posAt("ibkr") ? "ibkr" : "etrade";
    await E.autoDecide(T(20 * 60 + 30));   // 20:30 ET — the daily 20:00-21:00 pause
    assert.match(noteFor(desk).text, /Holding AAA/);
    assert.match(noteFor(desk).text, /nothing new opens here/);
  });

  await test("a switched-off desk says it is off, not that it is waiting", async () => {
    E.setConfig({ autoDeskIbkr: true, autoDeskEtrade: false });
    fresh("AAA", 1001, 10, 10);
    await E.autoDecide(T(600));
    assert.match(noteFor("etrade").text, /Switched off/);
    bothDesks();
  });

  await test("with the market shut, the desks still say where they stand", async () => {
    // The tick stops before autoDecide when no session is open, so the note
    // has to be written on the way there — overnight is exactly when someone
    // opens the page to check the thing is alive.
    bothDesks();
    fresh("AAA", 1001, 10, 10);
    E.autoSayState(T(20 * 60 + 30));   // 20:30 ET — the daily 20:00-21:00 pause
    // Both are shut at this hour, and each names its OWN next open: IBKR goes
    // back to work at 21:00, E*TRADE not until 04:00.
    assert.match(noteFor("ibkr").text, /Market closed — IBKR opens 21:00 ET/);
    assert.match(noteFor("etrade").text, /Market closed — E\*TRADE opens 04:00 ET/);
  });

  await test("one desk shut, the other trading: the card says so instead of 'market closed'", async () => {
    // 02:00 ET — IBKR's night session, which E*TRADE has no part in: its own
    // overnight session is ETFs only and AUTO trades no funds. Saying "the
    // market is closed" on the E*TRADE card here is a plain lie, and these
    // are the hours a person is most likely to be looking.
    bothDesks();
    fresh("AAA", 1001, 10, 10);
    E.autoSayState(T(2 * 60));
    assert.match(noteFor("etrade").text, /E\*TRADE is shut until 04:00 ET — IBKR is open for the overnight session/);
    assert.doesNotMatch(noteFor("etrade").text, /Market closed/);
    assert.match(noteFor("ibkr").text, /Looking for a trade/);
  });

  await test("at 05:00 BOTH desks are in pre-market and both say so", async () => {
    // The regression this guards. E*TRADE's pre-market opens at 04:00, so by
    // 05:00 the two desks agree and neither card may claim to be shut.
    bothDesks();
    fresh("AAA", 1001, 10, 10);
    E.autoSayState(T(5 * 60));
    assert.match(noteFor("ibkr").text, /Looking for a trade/);
    assert.match(noteFor("etrade").text, /Looking for a trade/,
      "E*TRADE trades pre-market from 04:00 — it must not say it is shut");
  });

  await test("each desk's own clock is in the status, not one answer for both", async () => {
    bothDesks();
    const deskAt = (min) => Object.fromEntries(E.autoStatus(T(min)).desks.map((d) => [d.id, d]));
    // Nothing here depends on the hour this suite happens to run at: the
    // per-desk clock is asked directly.
    const night = T(2 * 60), open = T(4 * 60), pre = T(5 * 60), rth = T(600);
    assert.strictEqual(E.deskSessionNow("ibkr", night), "night");
    assert.strictEqual(E.deskSessionNow("etrade", night), null, "E*TRADE does not run the night");
    assert.strictEqual(E.deskSessionNow("ibkr", pre), "pre", "IBKR is in pre-market at 05:00");
    assert.strictEqual(E.deskSessionNow("etrade", pre), "pre", "and so is E*TRADE, from 04:00");
    assert.strictEqual(E.deskSessionNow("etrade", open), "pre", "04:00 sharp: E*TRADE opens");
    assert.strictEqual(E.deskSessionNow("etrade", rth), "rth");
    assert.strictEqual(E.deskOpensAt("etrade", night), "04:00");
    assert.strictEqual(E.deskOpensAt("ibkr", night), null, "IBKR is open, nothing to wait for");
    assert.strictEqual(E.deskOpensAt("ibkr", T(20 * 60 + 30)), "21:00", "the daily pause");
    assert.strictEqual(E.deskOpensAt("etrade", rth), null);
    // And the page is told, per desk, rather than left to work it out.
    const d = deskAt(2 * 60);
    assert.strictEqual(d.etrade.session, null);
    assert.strictEqual(d.etrade.opens, "04:00");
    assert.strictEqual(d.etrade.hours, "04:00–20:00 ET");
    assert.strictEqual(d.ibkr.hours, "21:00–20:00 ET");
  });

  await test("the armed clock is only reported while it is armed", async () => {
    const t0 = Date.now() - 90 * 60000;
    E.state.auto.armedAt = t0;
    E.state.config.autoEnabled = true;
    assert.strictEqual(E.autoStatus().armedAt, t0, "armed: the page gets the start time");
    E.state.config.autoEnabled = false;
    assert.strictEqual(E.autoStatus().armedAt, null, "off: there is no clock to run");
    E.state.config.autoEnabled = true;
  });

  // ---- the 23x5 session clock ------------------------------------------------
  //
  // IBKR routes US stocks 21:00 -> 20:00 ET the next day, Sunday 21:00 through
  // Friday 20:00, with a daily 20:00-21:00 pause. This decides when real orders
  // may be sent, so it is checked at every boundary rather than read over.

  // 2026-12-21 is a Monday; 2026-12-25 a Friday and a holiday; 2026-12-26 a
  // Saturday; 2026-12-27 a Sunday; 2026-12-24 an early close (13:00/17:00).
  const at = (key, wd, min) => ({ key, min, sec: 0, wd });

  await test("the session clock: a plain weekday, every boundary", async () => {
    const day = (min) => E.sessionNow(at("2026-12-22", "Tue", min));
    assert.strictEqual(day(0), "night", "midnight is the night session's morning leg");
    assert.strictEqual(day(3 * 60 + 59), "night");
    assert.strictEqual(day(4 * 60), "pre");
    assert.strictEqual(day(9 * 60 + 29), "pre");
    assert.strictEqual(day(9 * 60 + 30), "rth");
    assert.strictEqual(day(15 * 60 + 59), "rth");
    assert.strictEqual(day(16 * 60), "post");
    assert.strictEqual(day(19 * 60 + 59), "post");
    assert.strictEqual(day(20 * 60), null, "20:00-21:00 is the daily pause");
    assert.strictEqual(day(20 * 60 + 59), null);
    assert.strictEqual(day(21 * 60), "night", "the night reopens at 21:00");
    assert.strictEqual(day(23 * 60 + 59), "night");
  });

  await test("the session clock: the week opens Sunday 21:00 and shuts Friday 20:00", async () => {
    // Friday 2026-12-18: after-hours to 20:00, then nothing — Saturday does not trade.
    assert.strictEqual(E.sessionNow(at("2026-12-18", "Fri", 19 * 60 + 59)), "post");
    assert.strictEqual(E.sessionNow(at("2026-12-18", "Fri", 21 * 60)), null, "no night into Saturday");
    assert.strictEqual(E.sessionNow(at("2026-12-19", "Sat", 2 * 60)), null);
    assert.strictEqual(E.sessionNow(at("2026-12-19", "Sat", 12 * 60)), null);
    assert.strictEqual(E.sessionNow(at("2026-12-19", "Sat", 21 * 60)), null, "no night into Sunday");
    assert.strictEqual(E.sessionNow(at("2026-12-20", "Sun", 12 * 60)), null);
    assert.strictEqual(E.sessionNow(at("2026-12-20", "Sun", 20 * 60 + 59)), null);
    assert.strictEqual(E.sessionNow(at("2026-12-20", "Sun", 21 * 60)), "night", "Sunday 21:00 opens the week");
    assert.strictEqual(E.sessionNow(at("2026-12-21", "Mon", 2 * 60)), "night", "and runs into Monday");
  });

  await test("the session clock: no night session runs into a holiday", async () => {
    // 2026-12-25 is Christmas, a Friday. The Thursday evening before it is shut,
    // and 2026-12-24 is also an early close: regular ends 13:00, late ends 17:00.
    assert.strictEqual(E.sessionNow(at("2026-12-24", "Thu", 12 * 60 + 59)), "rth");
    assert.strictEqual(E.sessionNow(at("2026-12-24", "Thu", 13 * 60)), "post", "early close: 13:00-17:00");
    assert.strictEqual(E.sessionNow(at("2026-12-24", "Thu", 17 * 60)), null);
    assert.strictEqual(E.sessionNow(at("2026-12-24", "Thu", 21 * 60)), null, "no night into Christmas");
    assert.strictEqual(E.sessionNow(at("2026-12-25", "Fri", 2 * 60)), null, "the holiday has no morning leg");
    assert.strictEqual(E.sessionNow(at("2026-12-25", "Fri", 10 * 60)), null);
  });

  await test("every closed stretch says the next session opens 21:00", async () => {
    assert.strictEqual(E.nextSessionAt(at("2026-12-22", "Tue", 20 * 60 + 30)), "21:00", "the pause");
    assert.strictEqual(E.nextSessionAt(at("2026-12-19", "Sat", 12 * 60)), "21:00", "the weekend");
    assert.strictEqual(E.nextSessionAt(at("2026-12-25", "Fri", 10 * 60)), "21:00", "a holiday");
    assert.strictEqual(E.nextSessionAt(at("2026-12-22", "Tue", 2 * 60)), null, "open: nothing to wait for");
    assert.strictEqual(E.nextSessionAt(at("2026-12-22", "Tue", 10 * 60)), null);
  });

  await test("the overnight switch turns the night session off without touching the rest", async () => {
    const night = at("2026-12-22", "Tue", 2 * 60);
    E.setConfig({ autoOvernight: true });
    assert.strictEqual(E.autoSession(night), "night");
    E.setConfig({ autoOvernight: false });
    assert.strictEqual(E.sessionNow(night), "night", "the market is still open");
    assert.strictEqual(E.autoSession(night), null, "AUTO just will not trade it");
    assert.strictEqual(E.autoSession(at("2026-12-22", "Tue", 10 * 60)), "rth", "regular hours untouched");
    E.setConfig({ autoOvernight: true });
  });

  await test("E*TRADE sits out the night session; IBKR carries it", async () => {
    bothDesks();
    fresh("AAA", 1001, 105, 100);
    await E.autoDecide(at("2026-12-21", "Mon", 2 * 60));   // 02:00 — the night session
    assert.match(noteFor("etrade").text, /E\*TRADE is shut until 04:00 ET — IBKR is open for the overnight session/);
    assert.strictEqual(posAt("etrade"), null, "nothing opens at E*TRADE at night");
    assert.ok(posAt("ibkr"), "IBKR takes it");
    assert.strictEqual(posAt("ibkr").session, "night");
    // Outside regular hours the order must be a limit carrying outsideRTH: a
    // MKT is rejected there and a plain LMT is ignored until 09:30. The
    // gateway is posted { orders: [...] }, so the order is one level down —
    // read off the body directly this never checked anything.
    const o = ibkr.orders[ibkr.orders.length - 1].orders[0];
    assert.strictEqual(o.orderType, "LMT");
    assert.strictEqual(o.outsideRTH, true);
  });

  // ---- PRACTICE MODE ------------------------------------------------------
  //
  // The same engine on the same live market, sending no order anywhere. It is
  // how a rule gets watched for a week before money rides on it, so the two
  // things that must hold are: nothing reaches a broker, and it can never
  // slide back into real orders unnoticed.

  await test("practice mode: a trade is opened and tracked, and NO order reaches either broker", async () => {
    bothDesks();
    fresh("AAA", 1001, 100, 95);
    E.setConfig({ autoPaper: true, autoPaperNotionalUsd: 30000 });
    assert.strictEqual(E.autoStatus().paper, true);
    const etBefore = et.submits.length, ibBefore = ibkr.orders.length;

    await E.autoDecide(T(600));

    const p = posAt("ibkr") || posAt("etrade");
    assert.ok(p, "a practice position was opened");
    assert.strictEqual(p.kind, "paper");
    assert.strictEqual(p.status, "open");
    // $30,000 of practice money at $100 a share
    assert.strictEqual(p.qty, 300);
    assert.strictEqual(et.submits.length, etBefore, "E*TRADE got nothing");
    assert.strictEqual(ibkr.orders.length, ibBefore, "IBKR got nothing");
  });

  await test("practice mode: the profit stop is tracked and the exit is booked without an order", async () => {
    const desk = posAt("ibkr") ? "ibkr" : "etrade";
    const p = posAt(desk);
    const etBefore = et.submits.length, ibBefore = ibkr.orders.length;
    quote(1001, 100.4, 95);          // +$120 gross on 300 shares: past the +$75 lock
    await E.autoManage();
    assert.strictEqual(posAt(desk).trailArmed, true, "the stop is armed on paper");
    quote(1001, 100.2, 95);          // back under the lock
    await E.autoManage();
    assert.strictEqual(posAt(desk), null, "closed");
    const done = E.state.auto.closed[0];
    assert.strictEqual(done.kind, "paper");
    assert.match(done.why, /^trail/);
    assert.ok(done.pnl > 0 && done.pnl <= 80, `booked about the lock, got ${done.pnl}`);
    assert.strictEqual(et.submits.length + ibkr.orders.length, etBefore + ibBefore, "still no order anywhere");
    void p;
  });

  await test("the mode cannot be switched while a trade is open", async () => {
    fresh("AAA", 1001, 100, 95);
    await E.autoDecide(T(600));
    assert.ok(posAt("ibkr") || posAt("etrade"));
    assert.throws(() => E.setConfig({ autoPaper: false }), /trade is open/);
    assert.strictEqual(E.autoStatus().paper, true, "still practice");
    // tidy: close the practice trade by hand
    await E.autoCloseManual("manual", posAt("ibkr") ? "ibkr" : "etrade");
    assert.strictEqual(posAt("ibkr") || posAt("etrade"), null);
  });

  await test("practice -> real money always disarms: real orders need a fresh arm", async () => {
    E.state.config.autoEnabled = true;
    E.state.auto.armedAt = Date.now();
    E.setConfig({ autoPaper: false });
    assert.strictEqual(E.autoStatus().paper, false);
    assert.strictEqual(E.state.config.autoEnabled, false, "switched off by the change itself");
    assert.strictEqual(E.autoStatus().armedAt, null);
    // and nothing trades until someone arms it again
    fresh("AAA", 1001, 100, 95);
    const before = et.submits.length + ibkr.orders.length;
    await E.autoDecide(T(600));
    assert.strictEqual(et.submits.length + ibkr.orders.length, before);
    // real -> practice is the safe direction: it stays as it was
    E.state.config.autoEnabled = true;
    E.setConfig({ autoPaper: true });
    assert.strictEqual(E.state.config.autoEnabled, true);
    E.setConfig({ autoPaper: false });
    E.state.config.autoEnabled = true;
  });

  await test("the practice size is a setting, under the same ceiling as a real trade", async () => {
    assert.throws(() => E.setConfig({ autoPaperNotionalUsd: 100 }), /autoPaperNotionalUsd/);
    E.setConfig({ autoPaperNotionalUsd: 60000, autoMaxNotionalUsd: 50000 });
    assert.strictEqual(E.autoStatus().paperNotionalUsd, 60000);
    E.state.config.autoEnabled = false;
    E.setConfig({ autoPaper: true });
    E.state.config.autoEnabled = true;
    fresh("AAA", 1001, 100, 95);
    await E.autoDecide(T(600));
    const p = posAt("ibkr") || posAt("etrade");
    assert.strictEqual(p.qty, 500, "capped at the $50,000 ceiling, not $60,000");
    await E.autoCloseManual("manual", posAt("ibkr") ? "ibkr" : "etrade");
    E.setConfig({ autoPaper: false, autoPaperNotionalUsd: 30000 });
    E.state.config.autoEnabled = true;
  });

  // ---- the gateway's own plumbing failing ---------------------------------
  //
  // Live this cost a decision: the scan picked USAR as its best candidate,
  // /portfolio/U25901412/summary answered 500 "xcredserv comm failed ...
  // Connection refused", autoCashSize returned 0, and the trade was skipped
  // with the gateway still reporting itself authenticated.

  await test("a transient 500 from the gateway is retried, not read as no cash", async () => {
    E.setConfig({ autoBroker: "ibkr", autoPaper: false });
    E.state.config.autoEnabled = true;
    ibkr.summaryFail = 2;          // fails twice, then answers
    ibkr.summaryCalls = 0;
    fresh("CCC", 1003, 100, 95);
    await E.autoDecide(T(600));
    assert.ok(posAt("ibkr"), "the candidate must still be traded once the gateway recovers");
    assert.ok(ibkr.summaryCalls >= 3, `expected a retry, saw ${ibkr.summaryCalls} call(s)`);
    await E.autoCloseManual("manual", "ibkr");
  });

  await test("a gateway that keeps failing still skips rather than guessing a size", async () => {
    // The retry must not become "size it anyway". Sizing off a figure the
    // broker would not confirm is how an order goes out against money that is
    // not there.
    E.state.config.autoEnabled = true;
    ibkr.summaryFail = 99;
    fresh("DDD", 1004, 100, 95);
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("ibkr"), null, "no position without a readable balance");
    ibkr.summaryFail = 0;
  });

  await test("the portfolio endpoint is primed once per session, not per call", async () => {
    assert.ok(ibkr.portfolioPrimed >= 1, "never primed /portfolio/accounts");
    const before = ibkr.portfolioPrimed;
    await E.checkGateway();
    assert.strictEqual(ibkr.portfolioPrimed, before, "primed again on a session that never dropped");
  });

  // ---- the profit stop outside regular hours ------------------------------
  //
  // From the live log, five of these in ten seconds:
  //   AUTO MP could not set the profit stop at $42.12:
  //   invalid order attribute : Outside Regular Trading Hours
  // autoTrail runs every tick, IBKR takes no STP outside RTH, and nothing in
  // between stopped it trying again.

  await test("no stop order is sent to IBKR outside regular hours", async () => {
    E.state.config.autoEnabled = true;
    ibkr.rejectStopOutsideRth = true;
    ibkr.stopRejects = 0;
    fresh("EEE", 1005, 100, 95);
    await E.autoDecide(T(600));              // entered in regular hours
    const p = fillIbkrEntry(posAt("ibkr"));
    assert.ok(p, "a position to manage");
    quote(1005, 130, 95);                    // well past the +$75 trail

    // 05:00 ET - pre-market. Ten ticks, as the live engine would run.
    for (let i = 0; i < 10; i++) { p.trailAt = 0; await manage(T(5 * 60)); }

    assert.strictEqual(ibkr.stopRejects, 0,
      `sent ${ibkr.stopRejects} stop order(s) IBKR cannot accept before 09:30`);
    assert.strictEqual(p.trailArmed, false, "nothing is resting, and it does not claim otherwise");
    // The level is still tracked, so the page shows what is being protected
    // and the real order can go in at the right price when RTH opens.
    assert.ok(p.trailLevelUsd >= E.state.config.autoMinProfitUsd,
      `the level is tracked while it waits: $${p.trailLevelUsd}`);
    assert.ok(p.peakPnl > 1000, `and the peak keeps rising: ${p.peakPnl}`);
  });

  await test("the stop goes in the moment regular hours open", async () => {
    const p = posAt("ibkr");
    const before = ibkr.orders.length;
    // The flag models "IBKR will not take a stop right now", which stops being
    // true at 09:30. The fake has no clock of its own, so the test turns it
    // off at the point the real gateway would start accepting again.
    ibkr.rejectStopOutsideRth = false;
    p.trailAt = 0;
    await manage(T(10 * 60));                // 10:00 ET
    assert.ok(ibkr.orders.length > before, "the stop is placed once IBKR will take it");
    assert.strictEqual(p.trailArmed, true);
    assert.ok(p.trailStop > p.entry, `and it locks a profit: ${p.trailStop} vs entry ${p.entry}`);
    // The waiting level is honoured, not recomputed from scratch: what was
    // tracked overnight is what gets placed.
    assert.ok(p.trailLevelUsd >= E.state.config.autoMinProfitUsd);
    await E.autoCloseManual("manual", "ibkr");
  });

  // ---- the rule the owner asked for, written down -------------------------
  //
  // "jo trad loss ma jai to sell no karto" - a losing trade is never sold by
  // the engine. That is already how AUTO behaves, and it is a property worth
  // a test rather than a comment, because a very ordinary-looking edit would
  // undo it: a stop-loss setting, or dropping the Math.max floor.

  await test("a position deep under water is never sold by the engine", async () => {
    E.state.config.autoEnabled = true;
    fresh("FFF", 1006, 100, 95);
    await E.autoDecide(T(600));
    const p = fillIbkrEntry(posAt("ibkr"));
    assert.ok(p, "a position to test with");
    const ordersBefore = ibkr.orders.length;

    for (const px of [95, 85, 75, 65, 60]) {   // straight down, -40%
      quote(1006, px, 95);
      await manage(T(600));
    }

    assert.strictEqual(posAt("ibkr"), p, "still open");
    assert.ok(p.pnl < 0, `and still losing: ${p.pnl}`);
    assert.strictEqual(p.trailArmed, false, "no stop was armed, because it never went into profit");
    assert.strictEqual(ibkr.orders.length, ordersBefore, "no exit order was sent");
    await E.autoCloseManual("manual", "ibkr");
  });

  await test("the trail level can never be a loss, at any peak", async () => {
    // Direct on the arithmetic, so the invariant does not depend on a position
    // being set up just so.
    const min = E.state.config.autoMinProfitUsd;
    for (const peak of [0, 1, 74, 75, 100, 199, 200, 1000, 50000]) {
      const level = E.autoTrailLevelUsd({ peakPnl: peak });
      if (peak < min) {
        assert.strictEqual(level, null, `peak $${peak} must not arm anything`);
      } else {
        assert.ok(level >= min, `peak $${peak} gave $${level}, under the $${min} floor`);
        assert.ok(level > 0, `peak $${peak} gave a losing exit: $${level}`);
      }
    }
  });

  // ---- outside regular hours, a sell is a LIMIT or it is nothing ----------
  //
  // Pre-market and after-hours both brokers reject a market order. Every sell
  // AUTO can send - the profit stop, a hand close, the kill switch - has to
  // respect that, and the cost of getting it wrong is specific: the exit
  // order is cancelled first, so a rejected replacement leaves a live
  // position with no exit of any kind.

  await test("outside regular hours an IBKR close goes as a marketable LIMIT, never MKT", async () => {
    E.setConfig({ autoBroker: "ibkr", autoPaper: false });
    E.state.config.autoEnabled = true;
    fresh("GGG", 1007, 100, 95);
    await E.autoDecide(T(600));
    const p = fillIbkrEntry(posAt("ibkr"));
    assert.ok(p);
    quote(1007, 104, 95);

    await E.autoCloseManual("manual", "ibkr", T(5 * 60));   // 05:00 ET
    const sent = ibkr.orders.at(-1).orders[0];
    assert.strictEqual(sent.orderType, "LMT", "a MKT close is rejected before the bell");
    assert.strictEqual(sent.outsideRTH, true, "and a plain limit would just sit there");
    assert.strictEqual(sent.side, "SELL");
    assert.ok(sent.price > 0, `priced through the quote: ${sent.price}`);
    p.closing = false;
    await E.autoCloseManual("manual", "ibkr", T(600));
  });

  await test("in regular hours it is a plain MKT", async () => {
    E.state.config.autoEnabled = true;
    fresh("HHH", 1008, 100, 95);
    await E.autoDecide(T(600));
    const p = fillIbkrEntry(posAt("ibkr"));
    quote(1008, 104, 95);
    await E.autoCloseManual("manual", "ibkr", T(600));      // 10:00 ET
    const sent = ibkr.orders.at(-1).orders[0];
    assert.strictEqual(sent.orderType, "MKT");
    p.closing = false;
  });

  await test("no quote outside regular hours: it refuses BEFORE cancelling the stop", async () => {
    // The sequence that used to strip a live position of every exit order:
    // cancel the profit stop, then send a MKT that cannot be accepted before
    // the bell. The refusal now happens while the stop is still resting.
    E.state.config.autoEnabled = true;
    fresh("III", 1009, 100, 95);
    await E.autoDecide(T(600));
    const p = fillIbkrEntry(posAt("ibkr"));
    p.orders.trailId = "9999";
    p.trailArmed = true;
    p.last = 0; p.entry = 0; p.ref = 0;      // every price source gone

    const orders = ibkr.orders.length;
    const cancels = ibkr.cancels.length;
    await assert.rejects(
      () => E.autoCloseManual("manual", "ibkr", T(5 * 60)),
      /outside regular hours IBKR takes no market order/,
    );
    assert.strictEqual(ibkr.cancels.length, cancels, "the profit stop must still be resting");
    assert.strictEqual(ibkr.orders.length, orders, "and nothing doomed was sent");
    assert.ok(!p.closing, "the position is not left believing a close is in flight");

    p.last = 104; p.entry = 100; p.ref = 100;
    await E.autoCloseManual("manual", "ibkr", T(600));
  });

  await test("outside regular hours an E*TRADE close goes as an EXTENDED LIMIT", async () => {
    E.setConfig({ autoBroker: "etrade" });
    E.state.config.autoEnabled = true;
    fresh("JJJ", 1010, 100, 95);
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p, "an E*TRADE position");
    fillEtradeEntry(p);
    quote(1010, 104, 95);

    const before = et.submits.length;
    await E.autoCloseManual("manual", "etrade", T(5 * 60));  // 05:00 ET
    assert.ok(et.submits.length > before, "a close was sent");
    const sent = et.submits.at(-1);
    assert.strictEqual(sent.priceType, "LIMIT", "E*TRADE takes limit orders only in extended hours");
    assert.strictEqual(sent.marketSession, "EXTENDED");
    assert.strictEqual(sent.action, "SELL");
    assert.ok(sent.limitPrice > 0, `priced: ${sent.limitPrice}`);
  });

  // ---- one name, once ----------------------------------------------------
  //
  // From the live log of 2026-12-23:
  //   05:13:42  AUTO USAR closed (closed at broker) @ 5.96 -> +$13.64
  //   05:13:52  AUTO LIVE E*TRADE BUY 5105 USAR @~5.99
  // Ten seconds. The scan ranks by how far a name has moved, so the stock
  // just sold is still the one moving most and gets bought straight back,
  // higher than it was sold, paying the spread both ways. MP went the same
  // way on the other desk.
  //
  // NOTE on the clock: T() returns a FIXED fake day key while a closed
  // position carries a real Date.now(). The default cooldown (0 = rest of the
  // ET day) therefore cannot match inside this suite, so the end-to-end tests
  // below use the minutes path, and the day path is checked directly against
  // autoCoolingSymbols with a timestamp built for the purpose. Without that
  // split these tests would pass while exercising nothing.

  await test("a name traded and closed is not bought straight back", async () => {
    E.setConfig({ autoBroker: "ibkr", autoPaper: false, autoSymbolCooldownMin: 60 });
    E.state.config.autoEnabled = true;
    // Earlier tests in this file have closed AAA many times, and on the
    // minutes path every one of those is inside the window - which would
    // block the FIRST trade here and hide what this test is for.
    E.state.auto.closed = [];
    fresh("AAA", 1001, 100, 95);
    await E.autoDecide(T(600));
    const p = fillIbkrEntry(posAt("ibkr"));
    assert.ok(p, "the first trade opens normally");
    assert.strictEqual(p.symbol, "AAA");

    quote(1001, 104, 95);
    await E.autoCloseManual("manual", "ibkr", T(600));
    await settleIbkrClose(p);
    assert.strictEqual(posAt("ibkr"), null, "and closes");

    // AAA is still the biggest mover on the board, exactly as it was live.
    E.state.auto.lastScanAt = {};
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("ibkr"), null,
      "AAA was already traded - it must not be bought back the same minute");
  });

  await test("a different name is still traded while the first one cools", async () => {
    // The rule must sit out ONE stock, not stop the engine.
    E.state.config.autoEnabled = true;
    E.state.auto.lastScanAt = {};
    quote(1001, 10, 10);          // AAA stops moving
    quote(1002, 104, 95);         // BBB takes its place
    await E.autoDecide(T(600));
    const p = posAt("ibkr");
    assert.ok(p, "a fresh name is still available");
    assert.strictEqual(p.symbol, "BBB");
    fillIbkrEntry(p);
    quote(1002, 108, 95);
    await E.autoCloseManual("manual", "ibkr", T(600));
    await settleIbkrClose(p);
    assert.strictEqual(posAt("ibkr"), null);
  });

  await test("both desks share one cooling list", async () => {
    // Buying at E*TRADE what IBKR just sold is the same round trip wearing a
    // different hat, so the set is not per desk.
    const cooling = E.autoCoolingSymbols(T(600));
    assert.ok(cooling.has("AAA"), "AAA is cooling");
    assert.ok(cooling.has("BBB"), "and so is BBB");
  });

  await test("the cooldown expires, and the name comes back", async () => {
    // Age AAA's exit past the window rather than waiting for it.
    const aaa = E.state.auto.closed.find((c) => c.symbol === "AAA");
    assert.ok(aaa, "AAA is in the closed list");
    aaa.closed = Date.now() - 61 * 60000;
    assert.ok(!E.autoCoolingSymbols(T(600)).has("AAA"),
      "past the window it is tradable again");
  });

  await test("cooldown 0 means the rest of the ET day, not forever and not never", async () => {
    // The default, and the one the fake clock cannot reach end to end.
    E.setConfig({ autoSymbolCooldownMin: 0 });
    const now = new Date();
    const todayKey = E.et(now).key;
    const saved = E.state.auto.closed;
    E.state.auto.closed = [
      { symbol: "ZZZ", closed: now.getTime() },
      { symbol: "YYY", closed: now.getTime() - 26 * 60 * 60000 },  // yesterday
    ];
    const cooling = E.autoCoolingSymbols({ key: todayKey, min: 600, sec: 0, wd: "Mon" });
    assert.ok(cooling.has("ZZZ"), "closed today: sitting out");
    assert.ok(!cooling.has("YYY"), "closed yesterday: tradable again");
    E.state.auto.closed = saved;
    E.setConfig({ autoSymbolCooldownMin: 60 });
  });

  await test("the desk says why it is standing down, not just nothing", async () => {
    // A desk deliberately sitting out must not look like one that found
    // nothing - those call for opposite reactions.
    E.setConfig({ autoSymbolCooldownMin: 60 });
    E.state.config.autoEnabled = true;
    E.state.auto.positions.ibkr = null;
    E.state.auto.lastScanAt = {};
    quote(1002, 104, 95);         // BBB moving again, and BBB is cooling
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("ibkr"), null);
    assert.match(noteFor("ibkr").text, /BBB traded in the last 60 min/,
      `the card must name the stock and the rule: ${noteFor("ibkr").text}`);
    E.setConfig({ autoSymbolCooldownMin: 0 });
  });

  await test("pre-market scans the extended-hours gainers too, not just the day list", async () => {
    // Pre-market was the one extended session left off the extra mover list.
    // It is the session where the spread and move filters already cut hardest,
    // so starting from a narrower universe is exactly where it hurts most -
    // which is how two names ended up being the whole board.
    E.setConfig({ autoBroker: "ibkr", autoSymbolCooldownMin: 0, autoAllowShorts: false });
    E.state.config.autoEnabled = true;
    E.state.auto.closed = [];
    E.autoUniverseReset && E.autoUniverseReset();
    ibkr.scanTypes.length = 0;
    fresh("KKK", 1011, 108, 100);
    await E.autoDecide(T(5 * 60));        // 05:00 ET, pre-market
    assert.ok(ibkr.scanTypes.includes("TOP_AFTER_HOURS_PERC_GAIN"),
      `pre-market must see the extended movers: ${ibkr.scanTypes.join(",")}`);
    assert.ok(!ibkr.scanTypes.some((s) => /LOSE/.test(s)), "no losers scan while shorts are off");
  });

  await test("regular hours does NOT run the extended list", async () => {
    // It is a different tape with its own gainers scan; adding the
    // extended one there is a wasted paced request every refresh.
    E.state.config.autoEnabled = true;
    E.autoUniverseReset && E.autoUniverseReset();
    ibkr.scanTypes.length = 0;
    fresh("LLL", 1012, 108, 100, { high: 115, low: 100 });
    await E.autoDecide(T(600));
    assert.ok(!ibkr.scanTypes.includes("TOP_AFTER_HOURS_PERC_GAIN"), ibkr.scanTypes.join(","));
  });

  // ---- each desk is priced at its own venue ----------------------------------
  //
  // The scan can only see IBKR's book. Judging BOTH desks on it meant that the
  // morning IBKR's feed went delayed — it publishes no extended-hours book at
  // all in that state — the E*TRADE desk was handed an empty board and stood
  // still all through pre-market, with E*TRADE quoting those very names
  // two-sided and ready to fill.

  const etNote = (desk) => (E.autoStatus().desks.find((d) => d.id === desk) || {}).note;

  await test("pre-market: no IBKR book, but E*TRADE has one — the E*TRADE desk still trades", async () => {
    E.setConfig({ autoDeskIbkr: false, autoDeskEtrade: true, autoBroker: "etrade", autoSymbolCooldownMin: 0 });
    E.state.config.autoEnabled = true;
    E.state.auto.closed = [];
    et.quotes.clear();
    et.quoteCalls.length = 0;
    fresh("CCC", 1003, 106, 100, { bid: 0, ask: 0 });   // IBKR: a price, no book
    et.quotes.set("CCC", { last: 106, bid: 105.9, ask: 106.1, prevClose: 100 });
    await E.autoDecide(T(5 * 60));                      // 05:00 ET, pre-market
    const p = posAt("etrade");
    assert.ok(p, `the E*TRADE desk should have opened: ${etNote("etrade") && etNote("etrade").text}`);
    assert.strictEqual(p.symbol, "CCC");
    assert.ok(et.quoteCalls.includes("CCC"), "it must have asked E*TRADE for the price");
    // Priced off E*TRADE's ask, not IBKR's last.
    assert.strictEqual(p.ref, 106.1, "the reference price is E*TRADE's ask");
  });

  await test("the same name, same moment: the IBKR desk stands down — it has no bid", async () => {
    E.setConfig({ autoDeskIbkr: true, autoDeskEtrade: false, autoBroker: "ibkr" });
    E.state.config.autoEnabled = true;
    fresh("CCC", 1003, 106, 100, { bid: 0, ask: 0 });
    await E.autoDecide(T(5 * 60));
    assert.strictEqual(posAt("ibkr"), null, "nothing to sell into at IBKR: it must not buy");
    assert.match(etNote("ibkr").text, /two-sided/i, `the card must say why: ${etNote("ibkr").text}`);
  });

  await test("a wide E*TRADE spread is refused, however tight IBKR looks", async () => {
    E.setConfig({ autoDeskIbkr: false, autoDeskEtrade: true, autoBroker: "etrade", autoMaxSpreadPct: 1 });
    E.state.config.autoEnabled = true;
    et.quotes.clear();
    fresh("DDD", 1004, 106, 100);                       // IBKR: a 2c spread
    et.quotes.set("DDD", { last: 106, bid: 100, ask: 112, prevClose: 100 });  // E*TRADE: ~11%
    await E.autoDecide(T(5 * 60));
    assert.strictEqual(posAt("etrade"), null, "it must not cross an 11% spread");
    assert.match(etNote("etrade").text, /spread/i, etNote("etrade").text);
  });

  await test("the move is re-measured at E*TRADE, so a stale IBKR per-cent cannot buy", async () => {
    // Exactly what a delayed feed does: IBKR still showing the spike that has
    // already faded at the venue the order would go to.
    E.setConfig({ autoDeskIbkr: false, autoDeskEtrade: true, autoBroker: "etrade", autoMinMovePct: 2, autoMaxSpreadPct: 1 });
    E.state.config.autoEnabled = true;
    et.quotes.clear();
    fresh("EEE", 1005, 108, 100);                       // IBKR: +8%, quarter of an hour old
    et.quotes.set("EEE", { last: 100.5, bid: 100.45, ask: 100.55, prevClose: 100 }); // really +0.5%
    await E.autoDecide(T(5 * 60));
    assert.strictEqual(posAt("etrade"), null, "+0.5% is under the 2% it needs");
    assert.match(etNote("etrade").text, /EEE up 0\.5%/, etNote("etrade").text);
    et.quotes.clear();
  });

  await test("the top name being untradable at E*TRADE does not cost the whole cycle", async () => {
    // What actually happened on 24 Dec, live: IE ranked first on a 6.7% move
    // and quoted 4.99/6.24 at E*TRADE — a 22% spread. The desk refused it,
    // correctly, and then stopped looking. Every five minutes, at the same
    // name, while HSAI sat second with a 0.74% spread and passed everything.
    // The shortlist has to be walked, not sampled.
    E.setConfig({ autoDeskIbkr: false, autoDeskEtrade: true, autoBroker: "etrade",
      autoMinMovePct: 2, autoMaxSpreadPct: 1, autoSymbolCooldownMin: 0 });
    E.state.config.autoEnabled = true;
    E.state.auto.closed = [];
    et.quotes.clear();
    fresh("GGG", 1007, 110, 100);           // ranks first: +10%
    quote(1008, 105, 100);                  // HHH second: +5%
    et.quotes.set("GGG", { last: 110, bid: 99, ask: 121, prevClose: 100 });    // 20% spread
    et.quotes.set("HHH", { last: 105, bid: 104.9, ask: 105.1, prevClose: 100 }); // 0.19%
    await E.autoDecide(T(5 * 60));
    const p = posAt("etrade");
    assert.ok(p, `it should have fallen through to HHH: ${etNote("etrade") && etNote("etrade").text}`);
    assert.strictEqual(p.symbol, "HHH", "the top name was untradable; the next one was not");
    assert.strictEqual(p.ref, 105.1, "priced off HHH's E*TRADE ask");
    et.quotes.clear();
  });

  await test("when nothing on the board is tradable, the card names the misses", async () => {
    E.setConfig({ autoDeskIbkr: false, autoDeskEtrade: true, autoBroker: "etrade",
      autoMinMovePct: 2, autoMaxSpreadPct: 1 });
    E.state.config.autoEnabled = true;
    et.quotes.clear();
    fresh("III", 1009, 110, 100);
    et.quotes.set("III", { last: 110, bid: 99, ask: 121, prevClose: 100 });
    await E.autoDecide(T(5 * 60));
    assert.strictEqual(posAt("etrade"), null);
    assert.match(etNote("etrade").text, /none tradable at E\*TRADE/, etNote("etrade").text);
    assert.match(etNote("etrade").text, /III spread/, "the card must name the stock and the reason");
    et.quotes.clear();
  });

  await test("in regular hours neither desk needs a book — last still works", async () => {
    // The two-sided rule is an extended-hours rule. Inside regular hours a
    // missing book must not stop a trade, or this change would have switched
    // the engine off for the session it does most of its work in.
    E.setConfig({ autoDeskIbkr: true, autoDeskEtrade: false, autoBroker: "ibkr", autoMinMovePct: 2 });
    E.state.config.autoEnabled = true;
    et.quotes.clear();
    fresh("FFF", 1006, 106, 100, { bid: 0, ask: 0, high: 107, low: 100 });
    await E.autoDecide(T(600));                         // 10:00 ET, regular hours
    assert.ok(posAt("ibkr"), `regular hours must still trade: ${etNote("ibkr") && etNote("ibkr").text}`);
    assert.strictEqual(posAt("ibkr").symbol, "FFF");
  });

  // ===================================================================
  // THE BOOKS. What a closed trade made is what the broker's own fills say
  // it made — not the last quote the engine happened to be holding.
  // ===================================================================
  const N = require("./engine-notify.cjs");
  const realExited = N.exited;
  const notes = [];
  N.exited = (p) => notes.push({ symbol: p.symbol, pnl: p.pnl, settled: p.settled });
  const r2 = (v) => Math.round(v * 100) / 100;
  // An order as E*TRADE lists it once it has traded.
  const etFill = (symbol, action, qty, px, fees = 0, ordered = qty) => {
    const o = { orderId: String(et.nextId++), status: "EXECUTED", symbol, action, priceType: "LIMIT",
      quantity: ordered, filledQuantity: qty, avgExecutionPrice: px, estimatedFees: fees, estimatedCommission: 0,
      placedTime: Date.now(), executedTime: Date.now() };
    et.orders.push(o);
    return o;
  };
  // One E*TRADE trade, entered by the engine and filled.
  async function etOpen(symbol, conid, px) {
    E.setConfig({ autoDeskIbkr: false, autoDeskEtrade: true, autoBroker: "etrade", autoMinMovePct: 2, autoSymbolCooldownMin: 0 });
    E.state.config.autoEnabled = true;
    E._setEtradeSeen({ state: "CONNECTED", connected: true });
    et.quotes.clear();
    et.cash = 30000;
    fresh(symbol, conid, px, +(px * 0.95).toFixed(2));
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === symbol, `${symbol} was opened at E*TRADE`);
    fill(p.orders.parentId, px);
    et.positions = [{ symbol, quantity: p.qty }];
    await manage();
    assert.strictEqual(p.status, "open");
    return p;
  }
  // The account is flat in it: seen twice, the way the engine insists.
  async function etGone(p) {
    et.positions = [];
    await manage();
    p.filledAt -= 120000;
    p.flatSeenAt -= 31000;
    await manage();
    assert.strictEqual(posAt("etrade"), null, "the slot is free");
    return E.state.auto.closed[0];
  }
  et.orders.length = 0;
  et.positions = [];
  ibkr.holdings.clear();
  E.state.auto.closed = [];
  E.state.auto.positions.ibkr = null;
  E.state.auto.positions.etrade = null;

  await test("sold by hand at E*TRADE: booked at the price it SOLD at, not at the engine's quote", async () => {
    notes.length = 0;
    const p = await etOpen("AAA", 1001, 100);          // 270 shares at 100
    quote(1001, 98, 95);                               // the engine's price: two dollars under water
    await manage();
    assert.ok(p.pnl < -500, "by its own quote the trade is losing");
    etFill("AAA", "SELL", 270, 100.4, 0.56);           // by hand, at E*TRADE: sold ABOVE the entry
    const c = await etGone(p);
    assert.strictEqual(c.why, "closed at broker");
    assert.strictEqual(c.settled, "broker");
    assert.strictEqual(c.exit, 100.4, "the sale price, not the 98 quote");
    assert.strictEqual(c.fees, 0.56, "E*TRADE's own fee, and no commission");
    assert.strictEqual(c.pnl, r2(270 * 0.4 - 0.56), "a profit, as the account was paid");
    assert.deepStrictEqual(notes, [{ symbol: "AAA", pnl: 107.44, settled: "broker" }], "and that is the figure sent out");
    assert.strictEqual(E.autoStatus().realized, 107.44);
    assert.strictEqual(E.autoStatus().wins, 1);
    assert.strictEqual(E.autoStatus().estimated, 0);
  });

  await test("a sale in two pieces is booked at what both pieces fetched", async () => {
    const p = await etOpen("BBB", 1002, 50);           // 540 shares at 50
    etFill("BBB", "SELL", 140, 50.2, 0.14);
    et.positions = [{ symbol: "BBB", quantity: 400 }];
    await manage();
    assert.ok(posAt("etrade"), "400 still held: not closed");
    etFill("BBB", "SELL", 400, 50.3, 0.41);
    const c = await etGone(p);
    assert.strictEqual(c.exit, Math.round(((140 * 50.2 + 400 * 50.3) / 540) * 10000) / 10000);
    assert.strictEqual(c.pnl, r2(140 * 0.2 + 400 * 0.3 - 0.55));
    assert.strictEqual(c.soldQty, 540);
  });

  await test("an order that ended short pays the fee on what traded, not on what was asked", async () => {
    const p = await etOpen("CCC", 1003, 20);           // 1350 shares at 20
    // 2,700 offered, 1,350 sold, the rest cancelled: E*TRADE still quotes the
    // fee for all 2,700.
    Object.assign(etFill("CCC", "SELL", 1350, 20.1, 1.12, 2700), { status: "CANCELLED" });
    const c = await etGone(p);
    assert.strictEqual(c.fees, 0.56);
    assert.strictEqual(c.pnl, r2(1350 * 0.1 - 0.56));
  });

  await test("shares added by hand are part of the position: the result is the whole of it", async () => {
    notes.length = 0;
    const p = await etOpen("DDD", 1004, 50);           // the engine's own 540 at 50
    etFill("DDD", "BUY", 460, 49);                     // 460 more by hand: E*TRADE holds 1,000 at one average
    et.positions = [{ symbol: "DDD", quantity: 1000 }];
    await manage();
    etFill("DDD", "SELL", 1000, 49.8, 1.03);           // and sells them in one order
    const c = await etGone(p);
    // 540 @ 50 + 460 @ 49 cost 49,540; sold for 49,800
    assert.strictEqual(c.pnl, r2(49800 - 49540 - 1.03));
    assert.strictEqual(c.addedQty, 460);
    assert.strictEqual(c.qty, 540, "the engine's own entry is still on the record as it was");
    assert.strictEqual(c.exit, 49.8);
    assert.strictEqual(notes[0].pnl, 258.97);
  });

  await test("fills not readable at the close: an ESTIMATE, and no result is sent out", async () => {
    notes.length = 0;
    E.state.auto.closed = [];
    const p = await etOpen("EEE", 1005, 10);           // 2700 shares at 10
    quote(1005, 9.9, 9.5);
    await manage();
    et.failDated = true;                               // sold by hand, but the history cannot be read
    const sale = etFill("EEE", "SELL", 2700, 10.05, 0.56);
    const c = await etGone(p);
    assert.strictEqual(c.settled, "estimate");
    assert.strictEqual(c.exit, 9.9, "all the engine has is its last quote");
    assert.ok(c.pnl < 0);
    assert.strictEqual(notes.length, 0, "a quote is not sent out as a result");
    assert.strictEqual(E.autoStatus().estimated, 1, "and the page is told it is an estimate");
    assert.ok(logs.some((l) => /EEE closed .* ESTIMATE/.test(l)));

    // still unreadable a moment later: nothing changes, nothing is sent
    assert.strictEqual(await E.autoReconcile(true), 0);
    assert.strictEqual(notes.length, 0);

    // E*TRADE answers: the estimate is replaced and only now does the notice go
    et.failDated = false;
    assert.strictEqual(await E.autoReconcile(true), 1);
    assert.strictEqual(c.settled, "broker");
    assert.strictEqual(c.exit, 10.05);
    assert.strictEqual(c.pnl, r2(2700 * 0.05 - 0.56));
    assert.deepStrictEqual(notes, [{ symbol: "EEE", pnl: 134.44, settled: "broker" }]);
    assert.strictEqual(E.autoStatus().estimated, 0);
    assert.strictEqual(E.autoStatus().realized, 134.44);
    assert.ok(sale);
    // and it is not asked about again
    assert.strictEqual(await E.autoReconcile(true), 0);
  });

  await test("a broker that stays unreadable: the estimate goes out after three minutes, marked as one", async () => {
    notes.length = 0;
    E.state.auto.closed = [];
    const p = await etOpen("FFF", 1006, 30);
    et.failDated = true;
    const c = await etGone(p);
    assert.strictEqual(notes.length, 0);
    c.notifyPending -= 181000;
    await E.autoReconcile(true);
    assert.deepStrictEqual(notes.map((n) => [n.symbol, n.settled]), [["FFF", "estimate"]]);
    await E.autoReconcile(true);
    assert.strictEqual(notes.length, 1, "sent once");
    et.failDated = false;
  });

  await test("trades booked before the books existed are put right from E*TRADE's history", async () => {
    notes.length = 0;
    const buy = etFill("GGG", "BUY", 1000, 6.65);
    const sell = etFill("GGG", "SELL", 1000, 6.67, 0.14);
    buy.placedTime = buy.executedTime = Date.now() - 3 * 86400000;
    sell.placedTime = sell.executedTime = Date.now() - 2 * 86400000;
    // exactly what the old engine left behind: a loss, booked from a stale quote
    E.state.auto.closed = [{
      id: "auto-old-GGG", kind: "live", broker: "etrade", symbol: "GGG", conid: 1007, dir: 1, qty: 1000,
      entry: 6.65, ref: 6.65, status: "closed", opened: buy.placedTime - 500, closed: sell.executedTime + 40000,
      exit: 6.53, why: "closed at broker", pnl: -130.31, last: 6.53, orders: { parent: buy.orderId, parentId: buy.orderId },
    }];
    assert.strictEqual(E.autoStatus().realized, -130.31);
    assert.strictEqual(await E.autoReconcile(true), 1);
    const c = E.state.auto.closed[0];
    assert.strictEqual(c.exit, 6.67);
    assert.strictEqual(c.pnl, r2(1000 * 0.02 - 0.14));
    assert.strictEqual(E.autoStatus().realized, 19.86);
    assert.strictEqual(E.autoStatus().wins, 1);
    assert.strictEqual(notes.length, 0, "an old trade is corrected quietly, not announced again");
    assert.ok(logs.some((l) => /GGG: E\*TRADE's fills read .*was booked −\$130\.31 from a quote/.test(l)));
  });

  await test("the same name traded twice in a day: each trade is its own", async () => {
    const t0 = Date.now() - 86400000;
    const mk = (action, qty, px, fees, dt) => Object.assign(etFill("HHH", action, qty, px, fees), { placedTime: t0 + dt, executedTime: t0 + dt });
    const b1 = mk("BUY", 500, 6.0, 0, 0);
    mk("SELL", 500, 6.1, 0.06, 60000);
    const b2 = mk("BUY", 400, 6.2, 0, 120000);
    mk("BUY", 100, 6.1, 0, 180000);                    // by hand, into the second trade
    mk("SELL", 500, 6.3, 0.07, 240000);
    const old = (id, b, qty, entry, dt) => ({ id, kind: "live", broker: "etrade", symbol: "HHH", conid: 1008, dir: 1, qty,
      entry, ref: entry, status: "closed", opened: t0 + dt - 500, closed: t0 + dt + 100000, exit: entry, why: "closed at broker",
      pnl: 0, last: entry, orders: { parent: b.orderId, parentId: b.orderId } });
    E.state.auto.closed = [old("auto-2", b2, 400, 6.2, 120000), old("auto-1", b1, 500, 6.0, 0)];
    assert.strictEqual(await E.autoReconcile(true), 2);
    const [second, first] = E.state.auto.closed;
    assert.strictEqual(first.pnl, r2(500 * 0.1 - 0.06), "the first stops at its own sale");
    assert.strictEqual(second.pnl, r2(500 * 6.3 - (400 * 6.2 + 100 * 6.1) - 0.07), "the second starts at its own entry");
    assert.strictEqual(second.addedQty, 100);
  });

  await test("closed at IBKR: booked from IBKR's executions, with IBKR's commission", async () => {
    notes.length = 0;
    E.state.auto.closed = [];
    E.setConfig({ autoDeskIbkr: true, autoDeskEtrade: false, autoBroker: "ibkr", autoMinMovePct: 2 });
    E.state.config.autoEnabled = true;
    fresh("III", 1009, 25, 23.5);
    await E.autoDecide(T(600));
    const p = fillIbkrEntry(posAt("ibkr"));            // 180 shares at 25
    ibkr.trades = [
      { execution_id: "x1", conid: 1009, symbol: "III", side: "B", size: 180, price: "25.00", commission: "1.00", order_ref: p.orders.parent, trade_time_r: Date.now() },
      { execution_id: "x2", conid: 1009, symbol: "III", side: "S", size: 100, price: "25.60", commission: "1.00", order_ref: "by-hand", trade_time_r: Date.now() + 1 },
      { execution_id: "x3", conid: 1009, symbol: "III", side: "S", size: 80, price: "25.50", commission: "0.45", order_ref: "by-hand", trade_time_r: Date.now() + 2 },
      // another stock's trade in the same list is no part of this one
      { execution_id: "x4", conid: 1010, symbol: "JJJ", side: "S", size: 50, price: "9.00", commission: "1.00", order_ref: "other", trade_time_r: Date.now() + 3 },
    ];
    quote(1009, 24, 23.5);                             // the engine's own price says a loss
    ibkr.holdings.set(1009, 0);                        // sold out at the broker
    await manage();
    assert.strictEqual(posAt("ibkr"), null);
    const c = E.state.auto.closed[0];
    assert.strictEqual(c.settled, "broker");
    assert.strictEqual(c.exit, Math.round((4600 / 180) * 10000) / 10000);
    assert.strictEqual(c.fees, 2.45);
    assert.strictEqual(c.pnl, r2(4600 - 4500 - 2.45));
    assert.deepStrictEqual(notes, [{ symbol: "III", pnl: 97.55, settled: "broker" }]);
  });

  await test("IBKR dropped the commission off its executions: it is worked out, not left at nothing", async () => {
    E.state.auto.closed = [];
    fresh("KKK", 1011, 25, 23.5);
    await E.autoDecide(T(600));
    const p = fillIbkrEntry(posAt("ibkr"));
    ibkr.trades = [
      { execution_id: "y1", conid: 1011, symbol: "KKK", side: "B", size: 180, price: "25.00", order_ref: p.orders.parent, trade_time_r: Date.now() },
      { execution_id: "y2", conid: 1011, symbol: "KKK", side: "S", size: 180, price: "25.50", order_ref: "by-hand", trade_time_r: Date.now() + 1 },
    ];
    ibkr.holdings.set(1011, 0);
    await manage();
    const c = E.state.auto.closed[0];
    const fee = E.costs(180, 25, 25.5, 1, "ibkr");
    assert.ok(fee > 2, "a commission each way");
    assert.strictEqual(c.fees, r2(fee));
    assert.strictEqual(c.pnl, r2(90 - fee));
  });

  await test("an empty IBKR execution list is a flap, not a verdict", async () => {
    notes.length = 0;
    E.state.auto.closed = [];
    fresh("LLL", 1012, 25, 23.5);
    await E.autoDecide(T(600));
    const p = fillIbkrEntry(posAt("ibkr"));
    ibkr.trades = [];                                  // the gateway answers, with nothing
    quote(1012, 25.4, 23.5);
    ibkr.holdings.set(1012, 0);
    await manage();
    const c = E.state.auto.closed[0];
    assert.strictEqual(c.settled, "estimate");
    for (let i = 0; i < 40; i++) await E.autoReconcile(true);
    assert.ok(!c.settleDone, "forty empty answers do not close the question");
    assert.strictEqual(notes.length, 0);
    ibkr.trades = [
      { execution_id: "z1", conid: 1012, symbol: "LLL", side: "B", size: 180, price: "25.00", commission: "1.00", order_ref: p.orders.parent, trade_time_r: Date.now() },
      { execution_id: "z2", conid: 1012, symbol: "LLL", side: "S", size: 180, price: "25.70", commission: "1.10", order_ref: "by-hand", trade_time_r: Date.now() + 1 },
    ];
    assert.strictEqual(await E.autoReconcile(true), 1);
    assert.strictEqual(c.pnl, r2(180 * 0.7 - 2.1));
    assert.strictEqual(notes.length, 1);
    ibkr.trades = [];
  });

  await test("an IBKR trade older than IBKR's history stays an estimate, and says so", async () => {
    E.state.auto.closed = [{
      id: "auto-old-MMM", kind: "live", broker: "ibkr", symbol: "MMM", conid: 3001, dir: 1, qty: 100,
      entry: 40, ref: 40, status: "closed", opened: Date.now() - 9 * 86400000, closed: Date.now() - 8 * 86400000,
      exit: 40.5, why: "closed at broker", pnl: 48, last: 40.5, orders: { parent: "auto-old-MMM-1" },
    }];
    ibkr.trades = [{ execution_id: "w1", conid: 9999, symbol: "ZZZ", side: "B", size: 1, price: "1.00", commission: "1.00", order_ref: "x", trade_time_r: Date.now() }];
    assert.strictEqual(await E.autoReconcile(true), 0);
    const c = E.state.auto.closed[0];
    assert.strictEqual(c.settled, "estimate");
    assert.strictEqual(c.settleDone, true);
    assert.strictEqual(c.pnl, 48, "the figure is left alone");
    assert.strictEqual(E.autoStatus().estimated, 1);
    assert.strictEqual(await E.autoReconcile(true), 0, "and it is not asked about again");
    ibkr.trades = [];
  });

  await test("an open E*TRADE trade is priced at E*TRADE, with E*TRADE's costs", async () => {
    E.state.auto.closed = [];
    const p = await etOpen("EEE", 1005, 10);           // 2700 shares at 10
    quote(1005, 9.9, 9.5);                             // IBKR's feed: behind, and down
    et.quotes.set("EEE", { last: 10.02, bid: 10.01, ask: 10.03, prevClose: 9.5 });
    await manage();
    assert.strictEqual(p.last, 10.02, "E*TRADE's own price");
    // no commission at E*TRADE: only the fee on the sale
    assert.strictEqual(p.pnl, r2(2700 * 0.02 - 0.0000206 * 2700 * 10.02));
    assert.ok(p.pnl > 53 && p.pnl < 54, `+$54 less cents, not less a commission: ${p.pnl}`);

    // E*TRADE's quotes stop: its last price holds for a minute, then IBKR's stands in
    et.quoteFail = true;
    quote(1005, 9.91, 9.5);
    await manage();
    assert.strictEqual(p.last, 10.02);
    p.etLastAt -= 61000;
    p.etSeenAt -= 61000;
    await manage();
    assert.strictEqual(p.last, 9.91);
    et.quoteFail = false;
    et.quotes.clear();

    // tidy: sold by hand
    etFill("EEE", "SELL", 2700, 10.02, 0.56);
    await etGone(p);
  });

  await test("the cost of a round trip is the desk's own", async () => {
    const ib = E.costs(5000, 6.65, 6.67, 1, "ibkr");
    const etc = E.costs(5000, 6.65, 6.67, 1, "etrade");
    assert.ok(ib > 50, `IBKR: a commission a share, each way (${ib.toFixed(2)})`);
    assert.ok(etc > 0.6 && etc < 0.8, `E*TRADE: the fee on the sale only (${etc.toFixed(2)})`);
    assert.strictEqual(E.costs(5000, 6.65, 6.67, 1), ib, "no desk named means IBKR, as it always did");
  });

  await test("the walk itself: no entry, a short read, an oversale", async () => {
    const pos = { dir: 1, qty: 100, opened: 1000000, orders: { parentId: "7" } };
    const f = (id, side, qty, px, t, fee = 0) => ({ id, side, qty, px, t, fee, feeKnown: true });
    assert.strictEqual(E.settleWalk(pos, [f("9", "S", 100, 5, 2000000)]), null, "no entry among the fills: nothing is concluded");
    const short = E.settleWalk(pos, [f("7", "B", 100, 5, 1000100), f("8", "S", 40, 5.5, 1000200)]);
    assert.strictEqual(short.flat, false, "60 shares unaccounted for: not a result yet");
    // 150 sold where 100 were held: only the 100 are this trade's
    const over = E.settleWalk(pos, [f("7", "B", 100, 5, 1000100), f("8", "S", 150, 6, 1000200, 0.3)]);
    assert.strictEqual(over.flat, true);
    assert.strictEqual(over.outQty, 100);
    assert.strictEqual(Math.round(over.gross * 100) / 100, 100);
    assert.strictEqual(Math.round(over.fees * 100) / 100, 0.2, "and two thirds of that order's fee");
    // without an order id, the first buy at or after the trade was opened
    const byTime = E.settleWalk({ dir: 1, qty: 100, opened: 1000000, orders: {} },
      [f("1", "B", 100, 4, 500000), f("2", "S", 100, 4.5, 600000), f("3", "B", 100, 5, 1000100), f("4", "S", 100, 5.2, 1000200)]);
    assert.strictEqual(Math.round(byTime.gross * 100) / 100, 20, "an earlier round trip in the same name is not this trade");
  });

  // ===================================================================
  // THE MARK. What an open trade is worth now: E*TRADE's last trade, if it is
  // a trade of the session that is running.
  // ===================================================================
  const realUnder = N.underwater;
  const warned = [];
  N.underwater = (p, pct) => warned.push([p.symbol, Math.round(pct)]);
  // Seconds, as E*TRADE stamps a quote. The 21st is the tests' day; ET is UTC-5.
  const stamp = (day, h, m) => Date.UTC(2026, 11, day, h + 5, m) / 1000;
  const regular = (last, dateTimeUTC) => ({ last, bid: +(last - 0.01).toFixed(2), ask: last, extendedHours: false, dateTimeUTC });
  const extended = (last, dateTimeUTC) => ({ ...regular(last, dateTimeUTC), extendedHours: true, quoteStatus: "EH_REALTIME" });
  const clock = (h, m) => T(h * 60 + m);

  await test("at the opening bell yesterday's close is not this morning's price", async () => {
    E.state.auto.closed = [];
    E.state.auto.warnedAt = 0;
    warned.length = 0;
    const p = await etOpen("AAA", 1001, 100);           // 270 shares at 100
    quote(1001, 88, 88);                                // IBKR, all morning: Friday's close
    p.ibSeen = 88;
    et.quotes.set("AAA", extended(100.2, stamp(21, 9, 29)));
    await manage(clock(9, 29));
    assert.strictEqual(p.last, 100.2, "pre-market: the extended-hours trade");
    const peak = p.peakPnl;

    // 09:30:00. E*TRADE has gone over to the regular quote, and nothing has
    // traded in it yet: it carries Friday's close.
    et.quotes.set("AAA", regular(88, stamp(18, 16, 0)));
    await manage(clock(9, 30));
    assert.strictEqual(p.last, 100.2, "the last trade there was still stands");
    assert.strictEqual(p.peakPnl, peak);
    assert.strictEqual(warned.length, 0, "and no word of a 12% loss that never happened");

    et.quotes.set("AAA", regular(100.1, stamp(21, 9, 30)));
    await manage(clock(9, 30));
    assert.strictEqual(p.last, 100.1, "the first trade of the morning takes over");
  });

  await test("after the bell: the close counts, until something has traded after it", async () => {
    const p = posAt("etrade");
    const t0 = Date.now;
    try {
      // The mark compares a trade's stamp with when the last one was read, so
      // the wall clock has to be on the tests' day here.
      Date.now = () => stamp(21, 16, 0) * 1000 + 30000;
      p.etLastAt = p.etSeenAt = Date.now() - 1000;
      p.etTradeAt = stamp(21, 15, 59) * 1000;
      et.quotes.set("AAA", regular(100.5, stamp(21, 16, 0)));
      await manage(clock(16, 0));
      assert.strictEqual(p.last, 100.5, "the closing print is the last trade there is");
      Date.now = () => stamp(21, 16, 6) * 1000;
      et.quotes.set("AAA", extended(101.7, stamp(21, 16, 5)));
      await manage(clock(16, 6));
      assert.strictEqual(p.last, 101.7, "an after-hours trade is newer");
      et.quotes.set("AAA", regular(100.5, stamp(21, 16, 0)));
      await manage(clock(16, 6));
      assert.strictEqual(p.last, 101.7, "and the close does not come back over it");
    } finally {
      Date.now = t0;
    }
  });

  await test("while E*TRADE is shut its last price stands, until IBKR's moves", async () => {
    const p = posAt("etrade");
    p.etLastAt = Date.now() - 3600000;                  // an hour ago, at 19:59
    p.etSeenAt = p.etLastAt;
    p.ibSeen = 88;
    et.quotes.set("AAA", regular(100.5, stamp(21, 16, 0)));
    const asked = et.quoteCalls.length;
    await manage(clock(21, 10));                           // IBKR's night session; still showing 88
    assert.strictEqual(et.quoteCalls.length, asked, "a shut desk is not asked");
    assert.strictEqual(p.last, 101.7, "not the old close IBKR has been showing all day");
    assert.strictEqual(warned.length, 0);
    quote(1001, 101.2, 88);                             // it trades overnight
    await manage(clock(21, 11));
    assert.strictEqual(p.last, 101.2, "now IBKR's price is news");
    quote(1001, 101.25, 88);
    await manage(clock(21, 12));
    assert.strictEqual(p.last, 101.25);
    et.quotes.clear();
    quote(1001, 101.7, 95);
    etFill("AAA", "SELL", 270, 101.7, 0.57);
    await etGone(p);
  });

  await test("bought at the bell: a quote still on yesterday's close does not put it under water", async () => {
    E.state.auto.warnedAt = 0;
    warned.length = 0;
    const p = await etOpen("BBB", 1002, 50);            // up from Friday, bought in the first seconds
    p.etLast = p.etLastAt = p.etSeenAt = 0;             // nothing read for it yet
    quote(1002, 41, 41);
    p.ibSeen = 41;
    et.quotes.set("BBB", regular(41, stamp(18, 16, 0)));
    await manage(clock(9, 31));
    assert.strictEqual(p.last, 50, "its own fill is the last trade there is");
    assert.strictEqual(warned.length, 0);
    assert.ok(p.pnl > -1 && p.pnl <= 0, `down by the fee and no more: ${p.pnl}`);
    et.quotes.clear();
    etFill("BBB", "SELL", p.qty, 50.1, 0.56);
    await etGone(p);
  });

  await test("a trade at IBKR is priced from the live quote too, not from IBKR's delayed one", async () => {
    E.state.auto.closed = [];
    E.setConfig({ autoDeskIbkr: true, autoDeskEtrade: false, autoBroker: "ibkr", autoMinMovePct: 2 });
    E.state.config.autoEnabled = true;
    fresh("CCC", 1003, 25, 23.5);
    await E.autoDecide(T(600));
    const p = fillIbkrEntry(posAt("ibkr"));             // 180 shares at 25
    quote(1003, 25.6, 23.5);                            // where it was a quarter of an hour ago
    et.quotes.set("CCC", regular(24.9, stamp(21, 10, 0)));
    await manage();
    assert.strictEqual(p.last, 24.9);
    assert.ok(p.pnl < 0 && p.peakPnl < 1, "no profit, and no peak for a stop to hang from");
    assert.strictEqual(ibkr.orders.filter((o) => o.orders.some((x) => x.conid === 1003 && x.orderType === "STP")).length, 0);

    // E*TRADE is not connected: IBKR's price is what there is, as before.
    E._setEtradeSeen({ state: "DISCONNECTED", connected: false });
    p.etLastAt -= 61000;
    p.etSeenAt -= 61000;
    const asked = et.quoteCalls.length;
    quote(1003, 25.1, 23.5);
    await manage();
    assert.strictEqual(et.quoteCalls.length, asked, "and a desk that is off is not asked");
    assert.strictEqual(p.last, 25.1);
    E._setEtradeSeen({ state: "CONNECTED", connected: true });
    et.quotes.clear();
  });

  await test("two presses on Close send one order", async () => {
    const p = posAt("ibkr");
    const sells = () => ibkr.orders.filter((o) => o.orders.some((x) => x.conid === 1003 && x.side === "SELL")).length;
    const before = sells();
    const r = await Promise.allSettled([E.autoCloseManual("manual", "ibkr", T(600)), E.autoCloseManual("manual", "ibkr", T(600))]);
    assert.strictEqual(sells() - before, 1, "one sell for shares that can be sold once");
    assert.deepStrictEqual(r.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
    assert.ok(/already sent/.test(r.find((x) => x.status === "rejected").reason.message));
    await settleIbkrClose(p);
    assert.strictEqual(posAt("ibkr"), null);
  });

  await test("the loop and the Close button find the same sale: it is booked once", async () => {
    notes.length = 0;
    E.state.auto.closed = [];
    const p = await etOpen("DDD", 1004, 50);
    etFill("DDD", "SELL", p.qty, 50.2, 0.56);           // sold by hand
    et.positions = [];
    await manage();
    p.filledAt -= 120000;
    p.flatSeenAt -= 31000;
    let open;
    et.gate = new Promise((r) => { open = r; });        // E*TRADE takes its time over the history
    const both = [manage(), E.autoCloseManual("manual", "etrade", T(600))];
    await new Promise((r) => realSetTimeout(r, 30));
    assert.strictEqual(E.state.auto.closed.length, 0, "both are waiting on the same answer");
    open();
    await Promise.all(both);
    et.gate = null;
    assert.strictEqual(E.state.auto.closed.length, 1);
    assert.strictEqual(notes.length, 1, "and announced once");
    assert.strictEqual(E.state.auto.closed[0].settled, "broker");
  });

  await test("a booking that finishes late does not empty a slot a newer trade has taken", async () => {
    E.state.auto.closed = [];
    const p = await etOpen("EEE", 1005, 10);
    etFill("EEE", "SELL", p.qty, 10.05, 0.56);
    et.positions = [];
    await manage();
    p.filledAt -= 120000;
    p.flatSeenAt -= 31000;
    let open;
    et.gate = new Promise((r) => { open = r; });
    const late = manage();
    await new Promise((r) => realSetTimeout(r, 30));
    const newer = { ...p, id: "auto-newer", symbol: "FFF", status: "open" };
    E.state.auto.positions.etrade = newer;
    open();
    await late;
    et.gate = null;
    assert.strictEqual(posAt("etrade"), newer, "the newer trade is still being looked after");
    assert.strictEqual(E.state.auto.closed.length, 1);
    E.state.auto.positions.etrade = null;
  });

  await test("a trade held at IBKR longer than IBKR's own history still gets its real result", async () => {
    notes.length = 0;
    E.state.auto.closed = [];
    E.setConfig({ autoDeskIbkr: true, autoDeskEtrade: false, autoBroker: "ibkr", autoMinMovePct: 2 });
    E.state.config.autoEnabled = true;
    fresh("GGG", 1007, 25, 23.5);
    await E.autoDecide(T(600));
    const p = fillIbkrEntry(posAt("ibkr"));             // 180 shares at 25
    const day = 86400000;
    p.opened = Date.now() - 9 * day;
    const x = (id, side, size, price, ago, o = {}) => ({ execution_id: id, conid: 1007, symbol: "GGG", side, size, price: String(price),
      order_ref: side === "B" && id === "g1" ? p.orders.parent : "by-hand", trade_time_r: Date.now() - ago, ...o });
    ibkr.trades = [x("g1", "B", 180, 25, 9 * day - 5000, { commission: "1.03" })];
    await E.autoReconcile(true);
    assert.strictEqual(p.fills.length, 1, "put by on the first day");

    // The next day IBKR lists it without its commission, and 20 more bought by hand.
    p.fillsAt = 0;
    ibkr.trades = [x("g1", "B", 180, 25, 9 * day - 5000), x("g2", "B", 20, 24, 8 * day, { commission: "1.00" })];
    await E.autoReconcile(true);
    assert.deepStrictEqual(p.fills.map((f) => [f.id, f.fee]), [["g1", 1.03], ["g2", 1]], "the commission it did list is not forgotten");
    assert.strictEqual(E.autoStatus().position.fills, undefined, "none of this is sent to the page");

    // Nine days on, only the sale is still in IBKR's list.
    ibkr.trades = [x("g3", "S", 200, 26, 1000, { commission: "1.05" })];
    ibkr.holdings.set(1007, 0);
    await manage();
    const c = E.state.auto.closed[0];
    assert.strictEqual(c.settled, "broker");
    assert.strictEqual(c.fees, r2(1.03 + 1 + 1.05));
    assert.strictEqual(c.pnl, r2(200 * 26 - 180 * 25 - 20 * 24 - 3.08));
    assert.strictEqual(c.addedQty, 20);
    assert.strictEqual(c.fills, undefined, "and they are let go once the result is in");
    assert.strictEqual(notes.length, 1);
    ibkr.trades = [];
  });

  await test("executions put by settle a trade even when IBKR has nothing to list", async () => {
    const t0 = Date.now() - 8 * 86400000;
    const f = (id, side, qty, px, dt, fee) => ({ id, ref: id === "k1" ? "old-1" : "by-hand", conid: 1008, symbol: "HHH", t: t0 + dt, side, qty, px, fee, feeKnown: true });
    E.state.auto.closed = [{ id: "auto-old-HHH", kind: "live", broker: "ibkr", symbol: "HHH", conid: 1008, dir: 1, qty: 100,
      entry: 40, ref: 40, status: "closed", opened: t0 - 500, closed: t0 + 60000, exit: 39.9, why: "closed at broker", pnl: -12, last: 39.9,
      settled: "estimate", orders: { parent: "old-1" }, fills: [f("k1", "B", 100, 40, 0, 1), f("k2", "S", 100, 40.3, 50000, 1.02)] }];
    ibkr.trades = [];
    assert.strictEqual(await E.autoReconcile(true), 1);
    assert.strictEqual(E.state.auto.closed[0].pnl, r2(30 - 2.02));
    assert.strictEqual(E.autoStatus().estimated, 0);
    assert.strictEqual(E.autoStatus().closed[0].fills, undefined);
  });

  // -------------------------------------------------------------- shorting
  //
  // The engine was long-only for its whole life. Shorting is a switch now,
  // and these are the rules it has to keep: off unless turned on, and when
  // on, a short only while NOTHING is held long.

  const shortSetup = () => {
    E.setConfig({ autoDeskIbkr: false, autoDeskEtrade: true, autoBroker: "etrade",
      autoMinMovePct: 2, autoSymbolCooldownMin: 0 });
    E.state.config.autoEnabled = true;
    E._setEtradeSeen({ state: "CONNECTED", connected: true });
    et.quotes.clear();
    et.cash = 30000;
    E.state.auto.closed = [];
    ibkr.scanTypes.length = 0;
  };

  await test("switched off, off means off: a stock falling hard is no candidate", async () => {
    E.setConfig({ autoAllowShorts: false });
    shortSetup();
    assert.strictEqual(E.state.config.autoAllowShorts, false);
    assert.strictEqual(E.autoStatus().longOnly, true);
    assert.strictEqual(E.autoStatus().shortReady, false, "nothing held, and still no short");
    fresh("CCC", 1003, 19, 25, { high: 25, low: 18.9 });   // down 24%, on its low
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null, "nothing was opened");
    assert.ok(!ibkr.scanTypes.includes("TOP_PERC_LOSE"), "and the losers were never even asked for");
    assert.strictEqual(E.state.auto.lastScan.rows.length, 0, "the faller did not reach the board");
  });

  await test("shorts on and nothing held long: the faller is sold short, priced off the bid", async () => {
    E.setConfig({ autoAllowShorts: true });
    shortSetup();
    assert.strictEqual(E.autoStatus().longOnly, false);
    assert.strictEqual(E.autoStatus().allowShorts, true);
    assert.strictEqual(E.autoStatus().shortReady, true);
    const from = et.submits.length;
    fresh("CCC", 1003, 19, 25, { high: 25, low: 18.9 });
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "CCC", "a trade was opened in the faller");
    assert.strictEqual(p.dir, -1, "short");
    assert.ok(ibkr.scanTypes.includes("TOP_PERC_LOSE"), "today's losers were asked for");
    assert.strictEqual(p.ref, 18.98, "the bid — the side a short has to cross");
    const o = et.submits[from];
    assert.strictEqual(o.action, "SELL_SHORT");
    assert.strictEqual(o.symbol, "CCC");
    assert.strictEqual(o.priceType, "MARKET", "regular hours: a market order, as a long gets");
    assert.ok(p.limit < p.ref, "and the marketable limit it would use outside them sits BELOW the bid");
  });

  await test("a short carries no stop loss either, however far it runs against", async () => {
    const p = posAt("etrade");
    fill(p.orders.parentId, 18.98);
    et.positions = [{ symbol: "CCC", quantity: -p.qty }];   // E*TRADE shows it SHORT
    await manage();
    assert.strictEqual(p.status, "open", "the short is on at the broker");
    assert.strictEqual(p.qty, Math.floor((30000 * 0.9) / 18.98), "sized off free cash, as a long is");
    const from = et.submits.length;
    quote(1003, 23, 25, { high: 25, low: 18.9 });           // running hard AGAINST the short
    await manage();
    assert.ok(p.pnl < -5000, "deep under water");
    assert.strictEqual(et.submits.length, from, "and nothing is sent to cut it: no stop, by design");
    assert.ok(!p.trailArmed, "no trail either — it was never in profit");
    // Back in profit, and only then does the profit stop appear.
    quote(1003, 17.5, 25, { high: 25, low: 17.4 });
    await manage();
    assert.ok(p.pnl > 100, "a short makes money when the price falls");
    assert.ok(et.submits.length > from, "the profit stop arms, exactly as it does for a long");
    const s = et.submits[et.submits.length - 1];
    assert.strictEqual(s.action, "BUY_TO_COVER", "and it covers, rather than selling");
    assert.ok(s.stopPrice > 17.5, "a buy stop sits ABOVE the price for a short");
    E.state.auto.positions.etrade = null;
    et.positions = [];
  });

  await test("a short stands down while anything is held long, at either desk", async () => {
    shortSetup();
    fresh("DDD", 1004, 19, 25, { high: 25, low: 18.9 });
    // A long is already on at the OTHER desk.
    E.state.auto.positions.ibkr = { id: "auto-long-zzz", kind: "live", broker: "ibkr", symbol: "ZZZ",
      conid: 9999, dir: 1, qty: 10, entry: 10, ref: 10, last: 10, status: "open", opened: Date.now(), orders: {} };
    assert.strictEqual(E.autoStatus().allowShorts, true, "the switch has not moved");
    assert.strictEqual(E.autoStatus().shortReady, false, "and shorting is standing down");
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null, "no short while the long is on");

    // The long is let go; the same faller is taken on the next pass.
    E.state.auto.positions.ibkr = null;
    E.state.auto.lastScanAt = {};
    E.state.auto.lastEntryKey = {};
    assert.strictEqual(E.autoStatus().shortReady, true);
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "DDD" && p.dir === -1, "and taken once nothing is held long");
  });

  await test("a long still opens while a short is held: the long side keeps the right of way", async () => {
    const short = posAt("etrade");
    assert.ok(short && short.dir === -1, "the short from before is still on");
    E.setConfig({ autoDeskIbkr: true, autoDeskEtrade: true, autoMinMovePct: 2 });
    ibkr.holdings.clear();
    E.state.auto.lastScanAt = {};
    E.state.auto.lastEntryKey = {};
    for (const m of ibkr.movers) quote(m.conid, 10, 10);
    quote(1004, 19, 25, { high: 25, low: 18.9 });    // DDD, the short's own name, still falling
    quote(1005, 26, 25, { high: 26, low: 24.9 });    // EEE rising
    await E.autoDecide(T(600));
    const long = posAt("ibkr");
    assert.ok(long && long.symbol === "EEE" && long.dir === 1, "the riser was bought at IBKR");
    assert.strictEqual(posAt("etrade"), short, "and the short was left alone");
    assert.strictEqual(E.autoStatus().shortReady, false, "the long now closes the short side");
    E.state.auto.positions.ibkr = null;
    E.state.auto.positions.etrade = null;
  });

  await test("a faller that has bounced back up its range is fading too, and refused", async () => {
    shortSetup();
    // Down 24% on the day, but sitting in the TOP of today's range: the fall
    // is being bought back. Measured against the high it would look perfect.
    fresh("FFF", 1006, 19, 25, { high: 25, low: 10 });
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null, "not while it is coming back");
    assert.strictEqual(E.state.auto.lastScan.rows.length, 0);

    // The same name, the same fall, now pinned to the low.
    fresh("FFF", 1006, 19, 25, { high: 25, low: 18.5 });
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "FFF" && p.dir === -1, "that one is a short");
    const row = E.state.auto.lastScan.rows.find((r) => r.symbol === "FFF");
    assert.ok(row && row.dir === -1, "and the board shows it as a short");
    E.state.auto.positions.etrade = null;
  });

  await test("outside regular hours a short is still refused at IBKR with no book", async () => {
    shortSetup();
    E.setConfig({ autoDeskIbkr: true, autoDeskEtrade: false, autoBroker: "ibkr", autoPremarket: true });
    fresh("GGG", 1007, 19, 25, { bid: 0, ask: 0 });   // no two-sided quote at IBKR
    await E.autoDecide(T(5 * 60));                     // 05:00 ET, pre-market
    assert.strictEqual(posAt("ibkr"), null, "nothing to cover into: refused");
    fresh("GGG", 1007, 19, 25);                        // with a book, it goes
    await E.autoDecide(T(5 * 60));
    const p = posAt("ibkr");
    assert.ok(p && p.symbol === "GGG" && p.dir === -1);
    assert.strictEqual(ibkr.orders[ibkr.orders.length - 1].orders[0].side, "SELL", "sold to open");
    E.state.auto.positions.ibkr = null;
  });

  await test("a riser is taken ahead of a faller that has moved five times further", async () => {
    E.setConfig({ autoAllowShorts: true });
    shortSetup();
    fresh("HHH", 1008, 19, 25, { high: 25, low: 18.9 });   // down 24%, flawless short
    quote(1009, 26, 25, { high: 26, low: 24.9 });           // III, up only 4%
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "III" && p.dir === 1, "the long is taken, though it ranks lower");
    const rows = E.state.auto.lastScan.rows;
    assert.strictEqual(rows[0].symbol, "HHH", "the faller DID outrank it on the board");
    assert.ok(rows[0].score > rows.find((r) => r.symbol === "III").score);
    E.state.auto.positions.etrade = null;
  });

  await test("the faller is taken only once no riser on the board can be traded", async () => {
    E.setConfig({ autoAllowShorts: true });
    shortSetup();
    fresh("HHH", 1008, 19, 25, { high: 25, low: 18.9 });   // the short, clean
    quote(1009, 26, 25, { high: 26, low: 24.9 });           // the long...
    et.quotes.set("III", { last: 26, bid: 23, ask: 29, prevClose: 25 });  // ...24% wide at E*TRADE
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "HHH" && p.dir === -1, "the long could not be filled, so the short is");
    et.quotes.clear();
    E.state.auto.positions.etrade = null;
  });

  await test("longs switched off: a riser is no candidate, and the gainers are not asked for", async () => {
    E.setConfig({ autoAllowLongs: false, autoAllowShorts: true });
    shortSetup();
    assert.strictEqual(E.autoStatus().allowLongs, false);
    fresh("CCC", 1003, 26, 25, { high: 26, low: 24.9 });   // up 4%, flawless long
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null, "nothing was bought");
    assert.ok(!ibkr.scanTypes.includes("TOP_PERC_GAIN"), `gainers were asked for: ${ibkr.scanTypes.join(",")}`);
    assert.ok(ibkr.scanTypes.includes("MOST_ACTIVE"), "but the lists both sides use still are");
  });

  await test("short only: the faller is taken while the riser beside it is ignored", async () => {
    E.setConfig({ autoAllowLongs: false, autoAllowShorts: true });
    shortSetup();
    fresh("CCC", 1003, 26, 25, { high: 26, low: 24.9 });    // the riser
    quote(1004, 19, 25, { high: 25, low: 18.9 });            // DDD, the faller
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "DDD" && p.dir === -1, "the short, with the long switched off");
    assert.ok(!E.state.auto.lastScan.rows.some((r) => r.symbol === "CCC"), "the riser never reached the board");
    E.state.auto.positions.etrade = null;
  });

  await test("both sides off: no scan is run at all, and the card says which it is", async () => {
    E.setConfig({ autoAllowLongs: false, autoAllowShorts: false });
    shortSetup();
    fresh("CCC", 1003, 26, 25, { high: 26, low: 24.9 });
    quote(1004, 19, 25, { high: 25, low: 18.9 });
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null);
    assert.strictEqual(ibkr.scanTypes.length, 0, `the scanner was called: ${ibkr.scanTypes.join(",")}`);
    const note = E.autoStatus().desks.find((d) => d.id === "etrade").note;
    assert.ok(/both switched off/i.test(note.text), note.text);
  });

  await test("the losers get a reserved share of the universe, or the short side gets nothing", async () => {
    // The lists are asked for in order and the first AUTO_UNIVERSE_MAX names
    // kept; the losers list is asked for LAST. With enough risers ahead of it
    // its names fell off the end of the universe and were never even quoted,
    // so shorting was on, the scan dutifully asked, and the board stayed empty.
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: true });
    shortSetup();
    const ups = Array.from({ length: 130 }, (_, i) => ({ conid: 5001 + i, symbol: `UP${i + 1}` }));
    const downs = Array.from({ length: 10 }, (_, i) => ({ conid: 6001 + i, symbol: `DN${i + 1}` }));
    ibkr.moversByType.TOP_PERC_GAIN = ups;
    for (const m of ups) quote(m.conid, 10, 10);                         // flat: none of them qualifies
    for (const m of downs) quote(m.conid, 19, 25, { high: 25, low: 18.9 });
    try {
      // First, the old behaviour: the losers list simply not reached.
      ibkr.moversByType.TOP_PERC_LOSE = downs;
      E.state.auto.positions.ibkr = null;
      E.state.auto.positions.etrade = null;
      E.state.auto.lastScanAt = {};
      E.state.auto.lastEntryKey = {};
      E.autoUniverseReset();
      await E.autoDecide(T(600));
      const board = E.state.auto.lastScan.rows.map((r) => r.symbol);
      assert.ok(board.some((sb) => /^DN/.test(sb)),
        `130 risers ahead of them and the fallers still reached the board, got: ${board.join(",") || "(empty)"}`);
      // The reservation is a floor, not a split: the rest keep every place the
      // fallers do not need, so the universe is still full at 120.
      assert.strictEqual(E.state.auto.lastScan.scanned, 120);
      assert.strictEqual(board.filter((sb) => /^DN/.test(sb)).length, 10, "all ten of them, not a token few");
      const p = posAt("etrade");
      assert.ok(p && /^DN/.test(p.symbol) && p.dir === -1, "and one of them was traded");
      E.state.auto.positions.etrade = null;
    } finally {
      delete ibkr.moversByType.TOP_PERC_GAIN;
      delete ibkr.moversByType.TOP_PERC_LOSE;
      for (const m of [...ups, ...downs]) ibkr.quotes.delete(m.conid);
      E.autoUniverseReset();
    }
  });

  await test("a size E*TRADE refuses for funds is halved and tried again, not repeated", async () => {
    // E*TRADE's margin requirement is per security and is not published. USAR
    // was refused as a short at $33,100 with $36,777 of cash free, in the same
    // minute TGB was accepted as a long at exactly that size. Before this, the
    // next pass sent the identical order, and the one after that, for ever.
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: true, autoMinNotionalUsd: 500 });
    shortSetup();
    E.state.auto.sizeCaps = {};
    et.submits.length = 0;
    // 90% of $30,000 is $27,000, which this name will not take as a short.
    et.refuseAbove = { symbol: "III", action: "SELL_SHORT", price: 18.98, maxUsd: 20000 };
    fresh("III", 1009, 19, 25, { high: 25, low: 18.9 });
    await E.autoDecide(T(600));
    // A refusal still goes through the order-book check before the slot is
    // freed — an error on the way back is not proof the order never landed,
    // and that caution is not relaxed just because this one reads definite.
    assert.ok(posAt("etrade") && posAt("etrade").lostSubmit, "the slot is held while E*TRADE is asked");
    await manage();
    posAt("etrade").lostSubmit.at -= 91000;
    await manage();
    assert.strictEqual(posAt("etrade"), null, "and then freed, with nothing bought");
    const cap = E.state.auto.sizeCaps["etrade|III|S"];
    assert.ok(cap && cap.usd > 0, `the refusal was remembered: ${JSON.stringify(cap)}`);
    assert.ok(cap.usd < 27000 / 2 + 1 && cap.usd > 27000 / 2 - 100, `half of what was refused, got ${cap.usd}`);

    // Next pass: the smaller order, and E*TRADE takes it.
    E.state.auto.positions.etrade = null;
    E.state.auto.lastScanAt = {};
    E.state.auto.lastEntryKey = {};
    const before = et.submits.length;
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "III" && p.dir === -1, "the short went in at the smaller size");
    const sent = et.submits.slice(before).filter((o) => o.symbol === "III");
    assert.strictEqual(sent.length, 1, "one order, not a retry storm");
    assert.ok(sent[0].quantity * 18.98 <= 20000, `under the broker's limit: ${sent[0].quantity} shares`);
    assert.strictEqual(E.state.auto.sizeCaps["etrade|III|S"], undefined, "and taking it clears the memory");
    et.refuseAbove = null;
    E.state.auto.positions.etrade = null;
  });

  await test("only that name and that side shrink: a long in the same stock is untouched", async () => {
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: true });
    shortSetup();
    E.state.auto.sizeCaps = { "etrade|III|S": { usd: 9000, at: Date.now() } };
    et.submits.length = 0;
    fresh("III", 1009, 26, 25, { high: 26, low: 24.9 });   // the same name, RISING
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "III" && p.dir === 1, "bought, as before");
    assert.ok(p.qty * p.ref > 20000, `full size, not the short's cap: $${Math.round(p.qty * p.ref)}`);
    E.state.auto.sizeCaps = {};
    E.state.auto.positions.etrade = null;
  });

  await test("a name refused down past the minimum is left alone rather than asked again", async () => {
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: true, autoMinNotionalUsd: 500 });
    shortSetup();
    E.state.auto.sizeCaps = { "etrade|III|S": { usd: 0, at: Date.now() } };
    ibkr.scanTypes.length = 0;
    et.submits.length = 0;
    fresh("III", 1009, 19, 25, { high: 25, low: 18.9 });
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null);
    assert.strictEqual(et.submits.filter((o) => o.symbol === "III").length, 0, "no order was sent at all");
    assert.ok(E.state.auto.lastScan.rows.some((r) => r.symbol === "III"), "it is still on the board, just not taken");
    E.state.auto.sizeCaps = {};
  });

  await test("shorting is a switch, and autoLongOnly is read as its inverse", async () => {
    E.setConfig({ autoLongOnly: true });
    assert.strictEqual(E.state.config.autoAllowShorts, false);
    assert.strictEqual(E.state.config.autoLongOnly, true);
    assert.strictEqual(E.autoStatus().shortReady, false, "off means no short, whatever is held");
    E.setConfig({ autoLongOnly: false });               // an older client's way in
    assert.strictEqual(E.state.config.autoAllowShorts, true);
    assert.strictEqual(E.state.config.autoLongOnly, false);
    E.setConfig({ autoAllowShorts: false });            // and the new one
    assert.strictEqual(E.state.config.autoLongOnly, true);
    assert.strictEqual(E.autoStatus().allowShorts, false);
  });

  // ------------------------------------------------- twice a day, once earned
  //
  // The old rule was: traded once, blocked until tomorrow. 2026-12-31 is the
  // case against it — five names on the whole board, all five closed in
  // profit, and the desk flat for the rest of the session with nothing left it
  // was allowed to touch. The new rule lets a name be taken a second time and
  // only a second time, and only when the first one was right.

  // An exit "today", where today is the fake clock's day: T(600) is
  // 2026-12-21 at 10:00 ET, which is 15:00 UTC. Reading the real wall clock
  // here would put these trades on a different ET day from the one the engine
  // is being told it is, and every count would come back zero.
  const closedToday = (hourEt = 10) => Date.UTC(2026, 11, 21, hourEt + 5, 0, 0);
  const closedDaysAgo = (n) => Date.UTC(2026, 11, 21 - n, 15, 0, 0);

  await test("a winner may be taken a second time the same day", async () => {
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: false, autoSymbolCooldownMin: 0,
      autoMaxEntriesPerDay: 2, autoMaxNotionalUsd: 50000 });
    shortSetup();
    E.state.auto.closed = [{ symbol: "AAA", closed: closedToday(9), pnl: 92.22 }];
    fresh("AAA", 1001, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "AAA", "the name the engine read right is taken again");
    E.state.auto.positions.etrade = null;
    E.state.auto.closed = [];
  });

  await test("and not a third time, however well both went", async () => {
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: false, autoSymbolCooldownMin: 0,
      autoMaxEntriesPerDay: 2 });
    shortSetup();
    E.state.auto.closed = [
      { symbol: "AAA", closed: closedToday(9), pnl: 92.22 },
      { symbol: "AAA", closed: closedToday(10), pnl: 140.5 },
    ];
    fresh("AAA", 1001, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null, "two is the limit");
    assert.match(noteFor("etrade").text, /AAA already traded 2× today/,
      `and the card says so: ${noteFor("etrade").text}`);
    E.state.auto.closed = [];
  });

  await test("a loser is finished for the day on the first trade, not the second", async () => {
    // BILI, -$672.20. The board is ranked by movement, so a name that just
    // went wrong is usually still near the top of it; letting the count alone
    // decide would buy the same wrong read straight back.
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: false, autoSymbolCooldownMin: 0,
      autoMaxEntriesPerDay: 2 });
    shortSetup();
    E.state.auto.closed = [{ symbol: "AAA", closed: closedToday(9), pnl: -672.2 }];
    fresh("AAA", 1001, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null, "one loss and the name is done");
    assert.match(noteFor("etrade").text, /AAA lost today/,
      `and the card says which rule it was: ${noteFor("etrade").text}`);
    assert.strictEqual(E.autoCoolingReasons(T(600)).get("AAA"), "lost");
    E.state.auto.closed = [];
  });

  await test("a win then a loss closes the name too, with one entry left unused", async () => {
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: false, autoSymbolCooldownMin: 0,
      autoMaxEntriesPerDay: 3 });
    shortSetup();
    E.state.auto.closed = [
      { symbol: "AAA", closed: closedToday(9), pnl: 92.22 },
      { symbol: "AAA", closed: closedToday(10), pnl: -310 },
    ];
    fresh("AAA", 1001, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null, "the loss ends it, not the count");
    assert.strictEqual(E.autoCoolingReasons(T(600)).get("AAA"), "lost", "and 'lost' is what it reports");
    E.setConfig({ autoMaxEntriesPerDay: 2 });
    E.state.auto.closed = [];
  });

  await test("a scratch is not a win: nothing was read right, so there is no second go", async () => {
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: false, autoSymbolCooldownMin: 0,
      autoMaxEntriesPerDay: 2 });
    shortSetup();
    E.state.auto.closed = [{ symbol: "AAA", closed: closedToday(9), pnl: 0 }];
    fresh("AAA", 1001, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null, "a round trip that made nothing earns nothing");
    E.state.auto.closed = [];
  });

  await test("the minute cooldown still holds on top: twice a day is not twice a minute", async () => {
    shortSetup();                      // this resets the cooldown, so set it after
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: false, autoMaxEntriesPerDay: 2,
      autoSymbolCooldownMin: 60 });
    E.state.auto.closed = [{ symbol: "AAA", closed: Date.now() - 5 * 60000, pnl: 92.22 }];
    fresh("AAA", 1001, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    assert.strictEqual(posAt("etrade"), null, "a second go is allowed, but not five minutes later");
    assert.strictEqual(E.autoCoolingReasons(T(600)).get("AAA"), "waiting");
    E.setConfig({ autoSymbolCooldownMin: 0 });
    E.state.auto.closed = [];
  });

  await test("yesterday's loss is yesterday's: the day starts clean", async () => {
    E.setConfig({ autoAllowLongs: true, autoAllowShorts: false, autoSymbolCooldownMin: 0,
      autoMaxEntriesPerDay: 2, autoMaxNotionalUsd: 50000 });
    shortSetup();
    E.state.auto.closed = [{ symbol: "AAA", closed: closedDaysAgo(3), pnl: -672.2 }];
    fresh("AAA", 1001, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    assert.ok(posAt("etrade") && posAt("etrade").symbol === "AAA", "a new day, and nothing is held against it");
    E.state.auto.positions.etrade = null;
    E.state.auto.closed = [];
  });

  // ---------------------------------------------------------------- margin
  //
  // The switch that decides whose money a trade spends. Off, sizing comes from
  // cash and a margin call on the position is arithmetically impossible. On,
  // it comes from buying power, and with no stop loss anywhere in this design
  // a forced liquidation becomes the only stop the position would ever have.
  // These tests pin both halves, because the whole value of the default is
  // that nothing can quietly move it.

  await test("margin is off to begin with, and a restart does not invent it", async () => {
    assert.strictEqual(E.state.config.autoUseMargin, false, "off, without anyone setting it");
    assert.strictEqual(E.autoStatus().useMargin, false);
    assert.strictEqual(E.autoStatus().sizing, "cash-only");
    E.setConfig({ autoUseMargin: "yes" });              // a client sending a string
    assert.strictEqual(E.state.config.autoUseMargin, true, "read as a boolean, not stored as a string");
    assert.strictEqual(E.autoStatus().sizing, "margin");
    E.setConfig({ autoUseMargin: 0 });
    assert.strictEqual(E.state.config.autoUseMargin, false);
    E.setConfig({ autoFundsPct: 90 });                  // any other write
    assert.strictEqual(E.state.config.autoUseMargin, false, "and is not disturbed by one");
  });

  await test("off, a trade is sized from cash however much buying power there is", async () => {
    E.setConfig({ autoUseMargin: false, autoAllowLongs: true, autoAllowShorts: false,
      autoMaxNotionalUsd: 200000 });
    shortSetup();
    et.buyingPower = 120000;        // four times the cash, as a margin account reads
    et.submits.length = 0;
    fresh("AAA", 1001, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "AAA", "it was bought");
    // 90% of $30,000 of cash, not 90% of $120,000 of buying power.
    assert.ok(p.qty * p.ref < 30000, `cash-sized: $${Math.round(p.qty * p.ref)}`);
    assert.ok(p.qty * p.ref > 25000, `and not smaller than that: $${Math.round(p.qty * p.ref)}`);
    E.state.auto.positions.etrade = null;
    et.buyingPower = null;
  });

  await test("on, the same trade reaches the buying power, and says so", async () => {
    E.setConfig({ autoUseMargin: true, autoAllowLongs: true, autoAllowShorts: false,
      autoMaxNotionalUsd: 200000 });
    shortSetup();
    et.buyingPower = 120000;
    et.submits.length = 0;
    fresh("AAA", 1001, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "AAA", "it was bought");
    // 90% of $120,000. Far past the $30,000 the account actually holds, which
    // is the entire point and the entire risk.
    assert.ok(p.qty * p.ref > 100000, `borrowed: $${Math.round(p.qty * p.ref)}`);
    assert.strictEqual(E.autoStatus().sizing, "margin", "and the page is told which money it is");
    assert.strictEqual(E.autoStatus().useMargin, true);
    E.state.auto.positions.etrade = null;
    et.buyingPower = null;
    E.setConfig({ autoUseMargin: false });
  });

  await test("on, a cash account borrows nothing: there is nothing there to borrow", async () => {
    // E*TRADE sends no buying-power field for a cash account. The switch must
    // then change nothing rather than size from whatever happens to be null.
    E.setConfig({ autoUseMargin: true, autoAllowLongs: true, autoAllowShorts: false,
      autoMaxNotionalUsd: 200000 });
    shortSetup();
    et.buyingPower = null;
    et.submits.length = 0;
    fresh("AAA", 1001, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    const p = posAt("etrade");
    assert.ok(p && p.symbol === "AAA", "it was bought");
    assert.ok(p.qty * p.ref < 30000, `still cash-sized: $${Math.round(p.qty * p.ref)}`);
    E.state.auto.positions.etrade = null;
    E.setConfig({ autoUseMargin: false });
  });

  await test("on at IBKR, what IBKR itself allows still binds: no order it has refused", async () => {
    // Buying power is not permission. availablefunds is IBKR's own statement of
    // what may be committed and excessliquidity is the distance to a call;
    // sizing past either would just send orders the broker has already said no
    // to. So the switch lifts the cash constraint and nothing else.
    E.setConfig({ autoDeskIbkr: true, autoDeskEtrade: false, autoBroker: "ibkr",
      autoUseMargin: true, autoAllowLongs: true, autoAllowShorts: false,
      autoMinMovePct: 2, autoSymbolCooldownMin: 0, autoMaxNotionalUsd: 200000 });
    E.state.config.autoEnabled = true;
    E.state.auto.positions.ibkr = null;
    E.state.auto.lastScanAt = {};
    E.state.auto.lastEntryKey = {};
    ibkr.orders.length = 0;
    // A real margin account: $10,000 of cash, $40,000 of buying power, but
    // IBKR will only let $12,000 of it be committed right now.
    ibkr.summary = { avail: 12000, excess: 12000, cash: 10000, bp: 40000, netliq: 20000 };
    fresh("BBB", 1002, 26, 25, { high: 26, low: 24.9 });
    await E.autoDecide(T(600));
    const p = posAt("ibkr");
    assert.ok(p && p.symbol === "BBB", "it was bought");
    const usd = p.qty * p.ref;
    assert.ok(usd > 10000, `past the cash, which is what the switch does: $${Math.round(usd)}`);
    assert.ok(usd <= 12000 * 0.9 + 30, `but not past what IBKR allows: $${Math.round(usd)}`);
    E.state.auto.positions.ibkr = null;
    ibkr.summary = { avail: 5000, excess: 5000, cash: 5000, bp: 20000, netliq: 9700 };
    E.setConfig({ autoUseMargin: false, autoDeskIbkr: false, autoDeskEtrade: true, autoBroker: "etrade" });
  });

  N.underwater = realUnder;
  N.exited = realExited;

  quiet.log(`\n${passed} passed`);
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (_) {}
  process.exit(process.exitCode || 0);
})().catch((e) => {
  quiet.error(e);
  process.exit(1);
});
