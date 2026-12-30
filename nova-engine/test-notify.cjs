"use strict";
// What the auto-trader's notices say. Run: node nova-engine/test-notify.cjs
//
// The mail goes to a fake transport, so nothing can leave this machine: the
// name "nodemailer" is answered here before Node looks for the real one.

const assert = require("assert");
const path = require("path");
const Module = require("module");

const sent = [];
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "nodemailer") return { createTransport: () => ({ sendMail: async (m) => { sent.push(m); } }) };
  if (request === "pg") return { Pool: class { async query() { return { rows: [] }; } } };
  return realLoad.call(this, request, ...rest);
};
Object.assign(process.env, {
  ENV_PATH: path.join(__dirname, "no-such.env"),
  NOVA_PUSH_PATH: path.join(__dirname, "no-such-push.cjs"),
  GMAIL_USER: "nobody@example.invalid", GMAIL_APP_PASS: "x", PGHOST: "",
});
const err = console.error;
console.error = () => {};
const N = require("./engine-notify.cjs");
console.error = err;
Module._load = realLoad;

let passed = 0;
async function test(name, fn) {
  sent.length = 0;
  try {
    await fn();
    passed++;
    console.log("  PASS  " + name);
  } catch (e) {
    console.log("  FAIL  " + name + "\n        " + e.message);
    process.exitCode = 1;
  }
}
const text = () => sent.map((m) => `${m.subject} ${m.html}`).join("\n").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const trade = (o) => ({ kind: "live", broker: "etrade", symbol: "AAA", dir: 1, qty: 100, ref: 10, entry: 10, last: 9, pnl: -100,
  target: null, opened: Date.now() - 3600000, why: "closed at broker", ...o });

(async () => {
  await test("an entry says when the profit stop goes in, not a target of nothing", async () => {
    N.entered(trade(), { minProfitUsd: 100 });
    assert.ok(!/\$0\.00/.test(text()), text());
    assert.ok(/up \+\$100\.00/.test(text()));
    assert.ok(/Stop loss NONE/.test(text()));
  });

  await test("the warning on a losing trade names the desk that is held up", async () => {
    N.underwater(trade(), 10, { minProfitUsd: 100 });
    assert.ok(!/\$0\.00/.test(text()), text());
    assert.ok(/Down 10\.0%/.test(text()));
    assert.ok(/nothing new at E\*TRADE/.test(text()));
  });

  await test("a result is the broker's figure; an estimate says it is one, in the subject", async () => {
    N.exited(trade({ pnl: 102.05, exit: 10.2, fees: 0.7, settled: "broker" }));
    assert.ok(/\+\$102\.05/.test(sent[0].subject) && !/ESTIMATE/.test(text()));
    sent.length = 0;
    N.exited(trade({ pnl: -50, exit: 9.5, settled: "estimate" }));
    assert.ok(/ESTIMATE/.test(sent[0].subject));
  });

  console.log(`\n${passed} passed`);
})();
