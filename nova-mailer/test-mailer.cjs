// Tests for the mailer's money arithmetic. Run: node test-mailer.cjs
//
// Only the pure parts are covered, and deliberately so: nova-mailer.cjs opens
// a Postgres pool and an SMTP transport at require time, so anything touching
// I/O would need a live server to say anything at all. What matters here is
// that the reported profit is the profit the accounts actually made, and that
// is pure arithmetic over a list of fills.

const assert = require("assert");

// nodemailer and pg live in /var/www/admin-api/node_modules on the server and
// are not installed beside this repo. Both are constructed at import time and
// neither is reachable from the arithmetic below, so they are stubbed rather
// than installed. Any test that actually called them would fail loudly here,
// which is the point: this file must never send mail or touch the database.
const Module = require("module");
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "nodemailer") return { createTransport: () => ({ sendMail: notHere("sendMail") }) };
  if (request === "pg") return { Pool: class { query() { return notHere("query")(); } } };
  return realLoad.call(this, request, ...rest);
};
function notHere(what) {
  return () => { throw new Error(`test tried to use ${what} — these tests do no I/O`); };
}

const { realizedPnl, etradeFillsFrom, brokerName } = require("./nova-mailer.cjs");
Module._load = realLoad;

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

// 2026-12-22 09:40 ET and onwards, so every fill lands on one known ET day.
const DAY = "2026-12-22";
const at = (min) => Date.UTC(2026, 11, 22, 14, 40 + min); // 09:40 ET = 14:40 UTC
const fill = (o) => ({
  symbol: "AAA", side: "BUY", quantity: 100, price: 10,
  commission: 0, netAmount: 0, broker: "ibkr", time: at(0), ...o,
});
const round = (n) => Math.round(n * 100) / 100;

console.log("\nrealizedPnl — one desk");

test("a closed round trip books its profit on the closing day", () => {
  const { perDay, perSym } = realizedPnl([
    fill({ side: "BUY", quantity: 100, price: 10, time: at(0) }),
    fill({ side: "SELL", quantity: 100, price: 12, time: at(5) }),
  ]);
  assert.strictEqual(round(perDay.get(DAY)), 200);
  assert.strictEqual(round(perSym.get("AAA")), 200);
});

test("an open position books nothing", () => {
  const { perDay, perSym } = realizedPnl([fill({ side: "BUY" })]);
  assert.strictEqual(perDay.size, 0);
  assert.strictEqual(perSym.size, 0);
});

test("a loss is reported as a loss, not hidden", () => {
  const { perSym } = realizedPnl([
    fill({ side: "BUY", quantity: 100, price: 10, time: at(0) }),
    fill({ side: "SELL", quantity: 100, price: 8, time: at(5) }),
  ]);
  assert.strictEqual(round(perSym.get("AAA")), -200);
});

test("a partial close books only the shares that closed", () => {
  const { perSym } = realizedPnl([
    fill({ side: "BUY", quantity: 100, price: 10, time: at(0) }),
    fill({ side: "SELL", quantity: 40, price: 12, time: at(5) }),
  ]);
  assert.strictEqual(round(perSym.get("AAA")), 80); // 40 x $2
});

console.log("\nrealizedPnl — two desks, the reason this was rewritten");

test("the same symbol open at both desks does not cross-match", () => {
  // Bought at IBKR for 10, bought at E*TRADE for 20, sold ONLY the E*TRADE
  // lot at 21. The honest answer is +100. Pooling the books would pair the
  // sell against the cheaper IBKR lot and report +1,100 of profit that no
  // account ever made.
  const { perSym, perDay } = realizedPnl([
    fill({ broker: "ibkr", side: "BUY", quantity: 100, price: 10, time: at(0) }),
    fill({ broker: "etrade", side: "BUY", quantity: 100, price: 20, time: at(1) }),
    fill({ broker: "etrade", side: "SELL", quantity: 100, price: 21, time: at(5) }),
  ]);
  assert.strictEqual(round(perSym.get("AAA")), 100);
  assert.strictEqual(round(perDay.get(DAY)), 100);
});

test("a sell at one desk cannot close a position held only at the other", () => {
  // Nothing is open at E*TRADE, so its sell opens a SHORT there and closes
  // nothing. The IBKR lot stays open. Realized: nothing at all.
  const { perSym } = realizedPnl([
    fill({ broker: "ibkr", side: "BUY", quantity: 100, price: 10, time: at(0) }),
    fill({ broker: "etrade", side: "SELL", quantity: 100, price: 21, time: at(5) }),
  ]);
  assert.strictEqual(perSym.size, 0);
});

test("both desks round-trip the same symbol and the totals add up", () => {
  const { perSym } = realizedPnl([
    fill({ broker: "ibkr", side: "BUY", quantity: 100, price: 10, time: at(0) }),
    fill({ broker: "ibkr", side: "SELL", quantity: 100, price: 11, time: at(2) }),   // +100
    fill({ broker: "etrade", side: "BUY", quantity: 50, price: 20, time: at(3) }),
    fill({ broker: "etrade", side: "SELL", quantity: 50, price: 18, time: at(4) }),  // -100
  ]);
  assert.strictEqual(round(perSym.get("AAA")), 0);
});

test("a row written before the broker column existed counts as IBKR", () => {
  const { perSym } = realizedPnl([
    { symbol: "AAA", side: "BUY", quantity: 100, price: 10, time: at(0) },           // no broker
    fill({ broker: "ibkr", side: "SELL", quantity: 100, price: 12, time: at(5) }),
  ]);
  assert.strictEqual(round(perSym.get("AAA")), 200);
});

console.log("\netradeFillsFrom");

const order = (o) => ({
  id: "1001", status: "Filled", symbol: "aaa", action: "BUY",
  quantity: 100, filledQty: 100, avgPrice: 10, limitPrice: 0,
  placedTime: at(0), ...o,
});

test("a filled order becomes one fill, namespaced and upper-cased", () => {
  const [f] = etradeFillsFrom([order()], new Set());
  assert.strictEqual(f.executionId, "etrade:1001");
  assert.strictEqual(f.symbol, "AAA");
  assert.strictEqual(f.broker, "etrade");
  assert.strictEqual(f.side, "BUY");
  assert.strictEqual(f.quantity, 100);
  assert.strictEqual(f.price, 10);
  assert.strictEqual(f.netAmount, 1000);
});

test("an order still working is left alone until it settles", () => {
  assert.strictEqual(etradeFillsFrom([order({ status: "Working" })], new Set()).length, 0);
});

test("a cancelled order that filled part of itself still counts", () => {
  // Those shares really traded. Dropping them would leave the position open in
  // the statement and the P&L short by whatever they made.
  const [f] = etradeFillsFrom([order({ status: "Cancelled", filledQty: 40 })], new Set());
  assert.strictEqual(f.quantity, 40);
  assert.strictEqual(f.netAmount, 400);
});

test("a cancelled order that filled nothing is not a trade", () => {
  assert.strictEqual(
    etradeFillsFrom([order({ status: "Cancelled", filledQty: 0 })], new Set()).length, 0);
});

test("an order already announced is not announced again", () => {
  assert.strictEqual(
    etradeFillsFrom([order()], new Set(["etrade:1001"])).length, 0);
});

test("an IBKR execution id cannot collide with an E*TRADE order id", () => {
  // The seen-set is shared. If 1001 were not namespaced, an IBKR execution
  // numbered 1001 would silently swallow this E*TRADE fill.
  const [f] = etradeFillsFrom([order()], new Set(["1001"]));
  assert.strictEqual(f.executionId, "etrade:1001");
});

test("SELL_SHORT is a sell and BUY_TO_COVER is a buy", () => {
  const [s] = etradeFillsFrom([order({ id: "1", action: "SELL_SHORT" })], new Set());
  const [b] = etradeFillsFrom([order({ id: "2", action: "BUY_TO_COVER" })], new Set());
  assert.strictEqual(s.side, "SELL");
  assert.strictEqual(b.side, "BUY");
});

test("with no average price the limit price stands in", () => {
  const [f] = etradeFillsFrom([order({ avgPrice: 0, limitPrice: 9.5 })], new Set());
  assert.strictEqual(f.price, 9.5);
});

test("an order with no usable price at all is skipped, not booked at zero", () => {
  // A fill at $0 would wreck the FIFO average for every later fill in that
  // symbol. Better absent than wrong.
  assert.strictEqual(
    etradeFillsFrom([order({ avgPrice: 0, limitPrice: 0 })], new Set()).length, 0);
});

test("fills come back oldest first", () => {
  const got = etradeFillsFrom([
    order({ id: "3", placedTime: at(9) }),
    order({ id: "1", placedTime: at(1) }),
    order({ id: "2", placedTime: at(5) }),
  ], new Set());
  assert.deepStrictEqual(got.map((f) => f.executionId),
    ["etrade:1", "etrade:2", "etrade:3"]);
});

test("a missing placedTime falls back to now rather than 1970", () => {
  // Epoch 0 would file the trade under 1969-12-31 ET and it would never appear
  // on any daily statement.
  const now = at(3);
  const [f] = etradeFillsFrom([order({ placedTime: 0 })], new Set(), now);
  assert.strictEqual(f.time, now);
});

test("an empty or absent order book is not an error", () => {
  assert.strictEqual(etradeFillsFrom([], new Set()).length, 0);
  assert.strictEqual(etradeFillsFrom(null, new Set()).length, 0);
});

console.log("\nbrokerName");

test("each desk prints its own name and anything unknown reads as IBKR", () => {
  assert.strictEqual(brokerName("ibkr"), "IBKR");
  assert.strictEqual(brokerName("etrade"), "E*TRADE");
  assert.strictEqual(brokerName(undefined), "IBKR");
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
