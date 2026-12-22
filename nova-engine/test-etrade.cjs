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

// ------------------------------------------------------------------ fake IBKR
const ibkr = { quotes: new Map(), movers: [], orders: [], scanTypes: [], info: new Map() };
// A quote as IBKR's snapshot sends it. By default an operating company
// ("Technology"), holding its high, on ten times its normal volume.
function quote(conid, last, prevClose, o = {}) {
  ibkr.quotes.set(conid, {
    conid, 31: last, 84: +(last - 0.02).toFixed(2), 86: last, 7741: prevClose,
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
  positions: [],         // { symbol, quantity }
  orders: [],            // newest last
  nextId: 100,
  stickyCancel: false,   // cancels stay CANCEL_REQUESTED
  submitMode: "ok",      // ok | lost-landed | lost-nothing
  submits: [],
  cancels: [],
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
      return json({ contracts: ibkr.movers.map((m) => ({ con_id: m.conid, symbol: m.symbol, company_name: m.name || m.symbol + " Corp", sec_type: "STK" })) });
    }
    const info = p.match(/^\/iserver\/contract\/(\d+)\/info$/);
    if (info) return json(ibkr.info.get(Number(info[1])) || { instrument_type: "STK" });
    if (p === "/iserver/marketdata/snapshot") {
      const ids = (u.searchParams.get("conids") || "").split(",").map(Number);
      return json(ids.map((c) => ibkr.quotes.get(c)).filter(Boolean));
    }
    if (/^\/iserver\/account\/U1\/orders$/.test(p) && method === "POST") {
      ibkr.orders.push(body);
      return json([{ order_id: String(9000 + ibkr.orders.length) }]);
    }
    if (p === "/iserver/account/orders") return json({ orders: [] });
    if (/^\/portfolio\/U1\/position\//.test(p)) return json([]);
    if (/^\/portfolio\/U1\/summary$/.test(p)) {
      return json({ availablefunds: { amount: 5000 }, excessliquidity: { amount: 5000 }, totalcashvalue: { amount: 5000 }, buyingpower: { amount: 20000 }, netliquidation: { amount: 9700 } });
    }
    return json({ error: "not found" }, 404);
  }

  if (u.host === "etrade.test") {
    const p = u.pathname;
    if (p === "/api/status") return json({ state: et.state, accountIdKey: et.state === "CONNECTED" ? "KEY1" : null });
    et.headers.push(opts.headers && opts.headers["X-Nova-Engine"]);
    if (!opts.headers || opts.headers["X-Nova-Engine"] !== TOKEN) return json({ error: "engine access refused" }, 403);
    if (p === "/api/accounts/KEY1/balance") return json({ cash: et.cash, netAccountValue: et.netValue, accountType: "MARGIN" });
    if (p === "/api/accounts/KEY1/portfolio") {
      return json(et.positions.map((x) => ({ symbol: x.symbol, securityType: "EQ", quantity: x.quantity, raw: { positionType: x.quantity < 0 ? "SHORT" : "LONG" } })));
    }
    if (p === "/api/accounts/KEY1/orders" && method === "GET") {
      // a requested cancel lands on the next read, unless told to hang
      for (const o of et.orders) if (o.status === "CANCEL_REQUESTED" && !et.stickyCancel) o.status = "CANCELLED";
      const sym = u.searchParams.get("symbol");
      return json(et.orders.filter((o) => !sym || o.symbol === sym).slice().reverse());
    }
    if (p === "/api/accounts/KEY1/orders/submit") {
      et.submits.push(body);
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
const pos = () => E.state.auto.position;
async function manage() {
  if (pos()) pos().etCheckAt = 0;
  await E.autoManage();
}
// AUTO caches the scanner's universe for five minutes, so every symbol the
// tests use is in it from the start; fresh() makes only one of them move.
ibkr.movers = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG", "HHH", "III", "JJJ", "KKK", "LLL"]
  .map((symbol, i) => ({ conid: 1001 + i, symbol }))
  // two funds: one the name gives away, one it does not (IBKR's VXUS: no "ETF" in the name)
  .concat([{ conid: 2001, symbol: "SOXL", name: "DIREXION DLY SEMI BULL 3X" }, { conid: 2002, symbol: "VXUS", name: "VG TOTAL INTL STOCK" }]);
function fresh(symbol, conid, last, prev, o) {
  E.state.auto.position = null;
  E.state.auto.lastScanAt = 0;
  for (const m of ibkr.movers) quote(m.conid, 10, 10); // flat: under autoMinMovePct
  quote(conid, last, prev, o);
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

  await test("defaults: AUTO trades at E*TRADE", async () => {
    assert.strictEqual(E.state.config.autoBroker, "etrade");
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

  await test("before 07:00 ET there is no E*TRADE pre-market: nothing is sent", async () => {
    fresh("AAA", 1001, 100, 95);
    await E.autoDecide(T(5 * 60));
    assert.strictEqual(pos(), null);
    assert.strictEqual(et.submits.length, 0);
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
    await E.autoCloseManual("kill switch");
    assert.strictEqual(et.submits.length, before + 1);
    const s = et.submits.at(-1);
    assert.strictEqual(s.action, "SELL");
    assert.strictEqual(s.quantity, 100);
    assert.ok(s.priceType === "MARKET" ? s.marketSession === "REGULAR" : s.marketSession === "EXTENDED");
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
    await assert.rejects(E.autoCloseManual("manual"), /not confirmed cancelling/);
    assert.strictEqual(et.submits.length, before, "no sell placed against shares the stop still holds");
    assert.strictEqual(pos().closing, undefined);
    et.stickyCancel = false;
    await E.autoCloseManual("manual");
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
    await E.autoCloseManual("manual");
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

  await test("never short: a stock falling hard is no candidate, and shorts cannot be switched on", async () => {
    fresh("III", 1009, 90, 100); // -10%
    await E.autoDecide(T(600));
    assert.strictEqual(pos(), null);
    assert.throws(() => E.setConfig({ autoLongOnly: false }), /long-only/);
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

  await test("after hours: IBKR's after-hours gainers are scanned too; no losers scan at all", async () => {
    ibkr.scanTypes.length = 0;
    fresh("LLL", 1012, 108, 100, { high: 115, low: 100 }); // the range test is a regular-hours test
    await E.autoDecide(T(17 * 60));
    assert.ok(ibkr.scanTypes.includes("TOP_AFTER_HOURS_PERC_GAIN"), ibkr.scanTypes.join(","));
    assert.ok(!ibkr.scanTypes.some((s) => /LOSE/.test(s)), ibkr.scanTypes.join(","));
    assert.strictEqual(pos() && pos().symbol, "LLL");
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

  quiet.log(`\n${passed} passed`);
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (_) {}
  process.exit(process.exitCode || 0);
})().catch((e) => {
  quiet.error(e);
  process.exit(1);
});
