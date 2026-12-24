// Checks for the reads behind the Analysis and Combined pages.
//
//   node scripts/test-desks.mjs        (Node 23.6 or newer: it reads the .ts files as they are)
//
// test-pnl.mjs checks the rules. This checks that the loader keeps to them at
// the places where it calls them: the real src/lib/trade-store.ts and
// src/lib/api/ibkr.ts run here, unchanged, against a gateway and a saved
// history that are made up below (one account, one made-up stock). A rule
// that is right in trade-merge.ts and not called where it should be passes
// every test there, and the page still prints a total with the fills of a
// desk it shows as unread in it.

import { registerHooks } from "node:module";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

// ------------------------------------------------- the page's modules, as they are

const SRC = path.join(import.meta.dirname, "..", "src");
const SRC_URL = `${pathToFileURL(SRC).href}/`;
// The one module that is not run: the database client. What stands in for it
// is `savedHistory` below.
const DATABASE = "data:text/javascript,export const supabase = globalThis.__desksTestDatabase;";
// What Vite would have put in place of import.meta.env.
globalThis.__desksTestEnv = { DEV: true };

const isFile = (p) => statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
const sourceFile = (p) => [p, `${p}.ts`, `${p}.tsx`, path.join(p, "index.ts")].find(isFile);

registerHooks({
  // "@/…" and the extension-less imports, as the bundler resolves them. A
  // "?copy=N" on a module is handed on to everything it imports, so that each
  // check below can have modules that remember nothing from the one before.
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    if (!parent.startsWith(SRC_URL)) return nextResolve(specifier, context);
    if (specifier === "@/integrations/supabase/client") return { url: DATABASE, shortCircuit: true };
    const from = specifier.startsWith("@/")
      ? path.join(SRC, specifier.slice(2))
      : specifier.startsWith(".")
        ? path.resolve(path.dirname(fileURLToPath(parent.replace(/\?.*$/, ""))), specifier)
        : null;
    if (from === null) return nextResolve(specifier, context);
    const file = sourceFile(from);
    if (!file) throw new Error(`test-desks: ${specifier} (imported by ${parent}) is not a file under src`);
    return { url: pathToFileURL(file).href + (parent.match(/\?copy=\d+$/)?.[0] ?? ""), shortCircuit: true };
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(SRC_URL)) return nextLoad(url, context);
    const source = readFileSync(fileURLToPath(url.replace(/\?.*$/, "")), "utf8").replaceAll("import.meta.env", "globalThis.__desksTestEnv");
    return { format: "module-typescript", source, shortCircuit: true };
  },
});

let copies = 0;
/** The loader and the IBKR layer under it, with nothing kept from an earlier check. */
async function fresh() {
  const copy = `?copy=${++copies}`;
  const at = (file) => pathToFileURL(path.join(SRC, "lib", file)).href + copy;
  return { store: await import(at("trade-store.ts")), ibkr: await import(at("api/ibkr.ts")) };
}

let passed = 0;
let failed = 0;
const ok = (name, cond, detail = "") => {
  if (cond) passed += 1;
  else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? `  — ${detail}` : ""}`);
  }
};
const section = (title) => console.log(`\n${title}`);

// ------------------------------------------------- the gateway and the saved history

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * What the gateway answers. A number in place of a list is a refusal with that
 * status. `asked` is every question put to it, in order.
 */
const gateway = { fills: [], orders: [], positions: [], asked: [], unanswered: [] };
const DROP_POSITIONS = "POST /ibkr/portfolio/U1/positions/invalidate";
const READ_POSITIONS = "GET /ibkr/portfolio/U1/positions/0";

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url, "http://page.test");
  const question = `${init?.method ?? "GET"} ${url.pathname}`;
  gateway.asked.push(question);
  const list = (v, wrap = (x) => x) => (typeof v === "number" ? json({ error: `refused (${v})` }, v) : json(wrap(v)));
  switch (question) {
    case "POST /ibkr/iserver/auth/status":
      return json({ authenticated: true, connected: true, competing: false });
    case "GET /ibkr/iserver/accounts":
      return json({ accounts: ["U1"], selectedAccount: "U1" });
    case "GET /ibkr/portfolio/accounts":
      return json([]);
    case "GET /ibkr/iserver/account/trades":
      return list(gateway.fills);
    case "GET /ibkr/iserver/account/orders":
      return list(gateway.orders, (orders) => ({ orders }));
    case DROP_POSITIONS:
      return json({ message: "success" });
    case READ_POSITIONS:
      return list(gateway.positions);
    case "GET /ibkr/portfolio/U1/ledger":
      return json({ BASE: { realizedpnl: 0 } });
  }
  gateway.unanswered.push(question);
  return json({ error: `this file has no answer for ${question}` }, 500);
};

/** The saved history: one table a desk, or none. `refuse` fails every read and write with it. */
const savedHistory = new Map();
const noTable = (table) => ({ code: "PGRST205", message: `Could not find the table 'public.${table}' in the schema cache` });
const EXPIRED = { code: "PGRST301", message: "JWT expired" };

globalThis.__desksTestDatabase = {
  from(table) {
    const t = savedHistory.get(table);
    const failure = !t ? noTable(table) : t.refuse;
    return {
      async upsert(rows) {
        if (failure) return { error: failure };
        for (const r of rows) if (!t.rows.some((x) => x.execution_id === r.execution_id)) t.rows.push(r);
        return { error: null };
      },
      select() {
        let range = null;
        const read = async () => {
          if (failure) return { data: null, error: failure, count: null };
          const all = [...t.rows].sort((a, b) => (a.traded_at < b.traded_at ? 1 : -1));
          return { data: range ? all.slice(range[0], range[1] + 1) : all, error: null, count: all.length };
        };
        const query = {
          order: () => query,
          range: (from, to) => ((range = [from, to]), query),
          limit: (n) => ((range = [0, n - 1]), query),
          then: (resolve, reject) => read().then(resolve, reject),
        };
        return query;
      },
    };
  },
};

/** Set the scene: what the gateway answers, and the saved history ("empty", "refused" or "none"). */
function world({ fills, orders, positions, history }) {
  Object.assign(gateway, { fills, orders, positions, asked: [] });
  savedHistory.clear();
  if (history !== "none") savedHistory.set("ibkr_trades", { rows: [], refuse: history === "refused" ? EXPIRED : null });
}

// One made-up stock: 100 shares held, bought at 10.00 and marked at 11.00.
const HELD = [{ conid: 1, ticker: "ZZZT", contractDesc: "ZZZT", position: 100, avgCost: 10, mktPrice: 11, mktValue: 1100, unrealizedPnl: 100, assetClass: "STK" }];
/** The purchase behind it, as the list of fills gives it. */
const bought = (agoMs) => [
  { execution_id: "0000e0d5.6769a1b2.01.01", symbol: "ZZZT", side: "B", size: 100, price: "10.00", commission: "1.00", net_amount: 1000, order_ref: "nova-1", order_id: 7, trade_time_r: Date.now() - agoMs },
];
/** An order that has filled, which the list of fills does not have yet. Its stamp is when it was SENT. */
const justSold = (sentAgoMs = 20_000) => [
  { orderId: 9, conid: 1, ticker: "ZZZT", side: "S", orderType: "LMT", totalSize: 100, filledQuantity: 100, price: 11, avgPrice: "11.00", status: "Filled", timeInForce: "DAY", order_ref: "nova-2", lastExecutionTime_r: Date.now() - sentAgoMs },
];

const { nothingRead } = await import(pathToFileURL(path.join(SRC, "lib", "trade-merge.ts")).href);

// ------------------------------------------------- 1. the order list and an unread desk

section("1. A desk whose fills and saved history both went unread carries nothing into a total");
for (const [history, words] of [
  ["refused", "the saved history refuses"],
  ["none", "there is no saved history"],
]) {
  world({ fills: 503, orders: justSold(), positions: HELD, history });
  const { store } = await fresh();
  const h = await store.getBrokerHistoryLive("ibkr");
  ok(`the list of fills refuses and ${words}: the desk is unread`, !h.liveOk && !h.archiveOk && nothingRead(h));
  ok("…and nothing from its order list is laid on it", h.trades.length === 0, `${h.trades.length} row(s)`);
}
{
  world({ fills: 503, orders: justSold(), positions: HELD, history: "empty" });
  const { store } = await fresh();
  const h = await store.getBrokerHistoryLive("ibkr");
  ok(
    "a saved history that answers, even with nothing in it: the order list stands in for the fills",
    !h.liveOk && h.archiveOk && h.ordersOk === true && h.trades.length === 1 && h.trades[0].orderRef === "provisional" && h.trades[0].quantity === 100,
    JSON.stringify(h.trades),
  );
  ok("…and the desk is not called unread", !nothingRead(h));
}

// ------------------------------------------------- 2. the order list after "no orders"

section("2. \"No orders\", and then a read that fails");
{
  world({ fills: 503, orders: [], positions: [], history: "empty" });
  const { store, ibkr } = await fresh();
  const none = await ibkr.getOrdersForFills();
  gateway.orders = 500;
  const threw = await ibkr.getOrdersForFills().then(
    () => false,
    () => true,
  );
  ok("an empty list is nothing to stand on: the failed read is a failed read", none.length === 0 && threw);
  const h = await store.getBrokerHistoryLive("ibkr");
  ok("…and the loader says the order list was not read", h.ordersOk === false && h.trades.length === 0);
}
{
  world({ fills: 503, orders: justSold(), positions: [], history: "empty" });
  const { store, ibkr } = await fresh();
  const listed = await ibkr.getOrdersForFills();
  gateway.orders = 500;
  const stood = await ibkr.getOrdersForFills().catch(() => null);
  ok("a list that had an order in it stands in for the read that failed", listed.length === 1 && stood?.length === 1);
  const h = await store.getBrokerHistoryLive("ibkr");
  ok("…so the fill it shows stays in the day's figure", h.ordersOk === true && h.trades.length === 1 && h.trades[0].orderRef === "provisional");
}

// ------------------------------------------------- 3. open positions, fresh or kept

section("3. When the gateway is told to drop its copy of the positions before they are read");
{
  /** What the SECOND read of a page asks the gateway: the first drops the copy whatever the desk says. */
  const secondRead = async (scene) => {
    world(scene);
    const { store } = await fresh();
    await store.loadDesk("ibkr");
    const from = gateway.asked.length;
    const desk = await store.loadDesk("ibkr");
    const asked = gateway.asked.slice(from);
    return { store, desk, asked, drops: asked.filter((q) => q === DROP_POSITIONS).length };
  };

  for (const [history, words] of [
    ["refused", "saved history refusing"],
    ["none", "no saved history"],
  ]) {
    const r = await secondRead({ fills: 503, orders: justSold(), positions: HELD, history });
    ok(`fills unread, ${words}: the desk is unread and what it holds was read`, r.store.deskUnread(r.desk) && r.desk.positions?.length === 1);
    ok(
      "…it has no fill in hand to say it has not just traded, so the copy is dropped on every read",
      r.drops === 1 && r.asked.indexOf(DROP_POSITIONS) < r.asked.indexOf(READ_POSITIONS),
      r.asked.join(" | "),
    );
  }

  const quiet = await secondRead({ fills: bought(3 * 86_400_000), orders: [], positions: HELD, history: "empty" });
  ok("a desk that was read and last traded days ago: the positions are read", !quiet.store.deskUnread(quiet.desk) && quiet.desk.positions?.length === 1);
  ok("…and the gateway's copy is left alone", quiet.drops === 0 && quiet.asked.includes(READ_POSITIONS), quiet.asked.join(" | "));

  // A desk with a counting start: a fill from before it is not part of what
  // the profit pages add up.
  const before = quiet.store.COUNT_FROM_MS.ibkr - 86_400_000;
  const old = { ...bought(0)[0], execution_id: "0000e0d5.6769a1b2.01.02", trade_time_r: before };
  const cut = await secondRead({ fills: [...bought(3 * 86_400_000), old], orders: [], positions: HELD, history: "empty" });
  ok("a fill from before IBKR's counting start is left out of the desk", cut.desk.history.trades.length === 1 && cut.desk.history.trades[0].time >= quiet.store.COUNT_FROM_MS.ibkr);
  ok("…and E*TRADE has no such start: its history is handed on whole", quiet.store.countedFrom("etrade", { trades: [{ time: 1 }] }).trades.length === 1);
  ok("the desk still carries its whole history's total, dated from the earlier fill", cut.desk.whole !== null && cut.desk.whole.firstMs === before);
  ok("…and a desk with nothing left out carries none", quiet.desk.whole === null);

  const busy = await secondRead({ fills: bought(30_000), orders: [], positions: HELD, history: "empty" });
  ok("a desk that traded half a minute ago: the copy is dropped first", busy.drops === 1 && busy.asked.indexOf(DROP_POSITIONS) < busy.asked.indexOf(READ_POSITIONS), busy.asked.join(" | "));

  // The order rested for ten minutes before it filled, so the row it gives is
  // stamped ten minutes ago: it is the order list that says the fill is new.
  const listed = await secondRead({ fills: bought(3 * 86_400_000), orders: justSold(10 * 60_000), positions: [], history: "empty" });
  ok(
    "a fill known from the order list alone, whatever its stamp: dropped first as well",
    listed.desk.history.trades.some((t) => t.orderRef === "provisional") && listed.drops === 1 && listed.asked.indexOf(DROP_POSITIONS) < listed.asked.indexOf(READ_POSITIONS),
    listed.asked.join(" | "),
  );
}

ok("the gateway was asked nothing this file has no answer for", gateway.unanswered.length === 0, [...new Set(gateway.unanswered)].join(", "));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
