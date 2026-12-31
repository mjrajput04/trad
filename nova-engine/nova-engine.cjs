// NOVA Engine — server-side intraday "Stocks in Play" trader (PM2: nova-engine).
//
// Strategy (validated in the 5-min lab, Oct 2026 — see ENGINE_NOTES below):
//   09:36 ET  IBKR scanners (gappers, % movers, hot-by-volume, most active) →
//             liquid US stocks; keep those with relative volume of the first
//             5-min bar >= minRv (vs prior days) and an opening gap >= minGapPct.
//   09:45 ET  15-min opening range (09:30–09:45). Trade a stock only when its
//             gap, its own first 15 minutes AND SPY's first 15 minutes all point
//             the same way. Top N by relative volume, market entry.
//   Exits     stop = other side of the 15-min range; target = +targetUsd on the
//             position (quick profit); anything still open is flattened 15:55.
//   Guards    risk per trade in $, notional cap, daily loss limit (halts and
//             flattens), equity >= $25.5k for live (PDT), kill switch.
//
// Modes: off (scan only) · paper (simulated fills on live IBKR quotes) ·
//        live (real IBKR bracket orders: MKT entry + STP stop + LMT target).
//
// HTTP API on 127.0.0.1:ENGINE_PORT, exposed by nginx at /engine-api/. Every
// route except /health needs a Supabase access token of CONTROL_EMAIL.

const http = require("http");
const fs = require("fs");
const path = require("path");

// ---- env (reuses admin-api's .env for SUPABASE_URL / SUPABASE_ANON) ----
const ENV_PATH = process.env.ENV_PATH || "/var/www/admin-api/.env";
try {
  for (const line of fs.readFileSync(ENV_PATH, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch (e) {
  console.error("cannot read env:", e.message);
}
const PORT = Number(process.env.ENGINE_PORT || 8066);
// Same as nova-mailer: go through ibkr-proxy (8002), not the raw gateway.
const GW = process.env.GW_URL || "http://127.0.0.1:8002/v1/api";
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON = process.env.SUPABASE_ANON;
const CONTROL_EMAIL = (process.env.CONTROL_EMAIL || "vivekvora3226@gmail.com").toLowerCase();
const DATA_DIR = process.env.ENGINE_DATA || path.join(__dirname, "data");
const JOURNAL_DIR = path.join(DATA_DIR, "journal");
fs.mkdirSync(JOURNAL_DIR, { recursive: true });

// E*TRADE: where AUTO's orders and cash live when autoBroker is "etrade". The
// market data still comes from IBKR; see etrade-desk.cjs for the proxy link.
if (!process.env.ETRADE_ENGINE_TOKEN_FILE) process.env.ETRADE_ENGINE_TOKEN_FILE = path.join(DATA_DIR, "etrade-engine.token");
let etrade = require("./etrade-desk.cjs").createDesk();

// ---------------------------------------------------------------------------
// Config + persisted state
// ---------------------------------------------------------------------------
const DEFAULT_CONFIG = {
  riskUsd: 50,          // $ lost if the stop is hit (sizes the position)
  targetUsd: 30,        // $ profit taken per trade (lab-tested 20–50 at risk 50)
  topN: 5,              // max trades per day
  side: "both",         // both | long
  maxNotional: 12000,   // $ cap per position
  dailyLossLimit: 200,  // realized+open loss that halts the day and flattens
  minRv: 2,             // first-5-min volume vs its average
  minGapPct: 1,         // opening gap, % (same sign as the trade)
  minPrice: 5,
  minAtr: 0.5,

  // ---- AUTO mode (see the AUTO block further down) ----
  //
  // SIZING IS CASH-ONLY BY DEFAULT, AND THAT IS THE MARGIN-CALL GUARANTEE.
  // A long position bought with settled cash cannot be margin-called: there is
  // no loan to call. The moment sizing is allowed to borrow, a drawdown can
  // force a liquidation at the worst possible price — and this strategy holds
  // losers indefinitely, which is exactly the shape that gets liquidated. So
  // the trade is sized from each broker's AVAILABLE FUNDS, not from buying
  // power (which is the leveraged number: IBKR showed $4,685 of buying power
  // against $1,171 actually free).
  //
  // autoUseMargin below lifts that guarantee, on purpose and by hand. Nothing
  // turns it on automatically and a restart does not remember it as anything
  // but what was last saved; it is off here so that the safe shape is what an
  // account gets by default.
  // Equity floor before AUTO may arm. 0 = no floor, which is the default by
  // explicit request. Raise it to 25500 to have the engine enforce PDT itself.
  // Note the broker enforces FINRA 4210 regardless of what is set here.
  minEquityUsd: 0,
  autoEnabled: false,       // the on/off switch the control account owns

  // ---- which desks AUTO trades at ------------------------------------
  //
  // BOTH, INDEPENDENTLY. These used to be one setting, autoBroker, holding
  // either "ibkr" or "etrade" — so turning one desk on turned the other off,
  // and the money at the quiet desk sat idle. They are two accounts at two
  // firms with two balances; there is no reason one has to wait for the
  // other. Each desk gets its own switch and its own position slot, and
  // sizes from its own free cash.
  //
  // What stays true per desk: ONE trade at a time. And no two desks are put
  // into the same stock at once — that is one bigger position wearing two
  // hats, and it doubles the concentration the one-at-a-time rule exists to
  // avoid. The scanner, quotes and bars come from IBKR whichever desk trades.
  autoDeskIbkr: true,
  autoDeskEtrade: true,
  // Legacy, kept so an older client and the E*TRADE test suite still work.
  // Setting it turns ONE desk on and the other off; the two switches above
  // are what the engine actually reads.
  autoBroker: "etrade",
  // PRACTICE MODE. true = AUTO does everything it would do for real — scans,
  // picks, sizes, tracks the profit stop, mails and pushes (marked [PAPER]) —
  // but sends no order to either broker. It exists so a rule can be watched
  // on the live market for a week before money rides on it. Switched on the
  // Engine page (see setConfig for the two guards around the switch).
  autoPaper: false,
  autoPaperNotionalUsd: 30000, // size of a practice trade: there is no balance to size from
  autoFundsPct: 90,         // % of a broker's available CASH to commit to one trade
  autoMaxNotionalUsd: 50000,// hard ceiling per position, whatever the account holds
  autoMinNotionalUsd: 50,   // enough to buy a share and cover the commission

  // ---- the profit rule ----
  //
  // There is no fixed take-profit any more. A winner is allowed to keep
  // winning; what is protected is the profit already made:
  //
  //   below autoMinProfitUsd   nothing rests at the broker, the trade is free
  //                            to develop (and there is still NO stop loss)
  //   at autoMinProfitUsd      a protective stop goes in at exactly this much
  //                            profit — from here the trade cannot end red
  //   above it                 the stop follows the high, giving back at most
  //                            autoGiveBackUsd
  //   past autoBigProfitUsd    the trail widens to a PERCENTAGE of the peak so
  //                            a big move has room to breathe instead of being
  //                            clipped by a fixed dollar amount
  autoMinProfitUsd: 75,     // arm the trail here; the trade can never exit below it
  autoGiveBackUsd: 40,      // $ handed back from the peak while profit is small
  autoBigProfitUsd: 200,    // past this peak, switch to the percentage trail
  autoBigTrailPct: 25,      // % of peak profit given back once past autoBigProfitUsd

  // Shorting. ON, and it needs nothing done by hand: arm AUTO and the short
  // side is simply there, as the owner asked for it.
  //
  // It is still not symmetric with going long, and the asymmetry is not a
  // matter of taste: a long that goes wrong stops at zero, so the worst case
  // is the notional and the account survives it. A short that goes wrong has
  // no ceiling, and "no stop loss" does not mean "no exit" — it means the
  // BROKER picks the exit, by margin call, at the worst available price. The
  // lab says the same thing from the other end: see lab/auto-side.js, where
  // the short side is worse than the long side at AUTO's own selection, and
  // neither side shows an edge that survives changing the assumptions.
  //
  // That is why the long side keeps FIRST REFUSAL. Every pass looks at the
  // risers first and takes the best one it can; a faller is reached only when
  // no riser on the board could be traded (autoEnterDesk orders the shortlist
  // longs-first), and only while NOTHING is held long at either desk
  // (autoShortAllowedNow). So the short side is what AUTO does instead of
  // sitting idle, never what it does in preference to a long.
  //
  // Both sides are switches, so either can be turned off again, and off means
  // off. Both off is allowed and means what it says: keep looking after what
  // is open, start nothing new. It is not the same as disarming, which also
  // stops the clock on re-entry and says so on every card.
  // Borrowing. OFF, and switching it on changes what a losing trade can do.
  //
  // With it off, a trade is paid for out of cash the account actually holds:
  // the worst case is the money put in, and a margin call on the resulting
  // position is arithmetically impossible. With it on, the size comes from
  // BUYING POWER, which is the broker's money as well as yours — and this
  // engine sets NO STOP LOSS and holds a loser for as long as it takes, which
  // is exactly the shape that ends in a forced liquidation at the broker's
  // chosen moment and price. The two settings are not a preference between
  // sizes; they are a choice about who decides when a bad trade ends.
  autoUseMargin: false,
  autoAllowLongs: true,
  autoAllowShorts: true,
  autoLongOnly: false,      // derived from autoAllowShorts; kept for status readers.
  // What "the best name" has to show in regular hours (see autoScan):
  autoMinRangePos: 0.6,     // price in the top 40% of today's range — holding the move, not fading
  autoMinRvol: 1.5,         // trading at least 1.5x its normal volume for this time of day
  autoReentryMinutes: 5,    // how often to look for the next trade while flat. 0 = once a day
  // Once a name has been traded and closed, how long before AUTO may buy it
  // again. 0 = not again today, which is the default.
  //
  // Without this the engine churned one stock. A winner closes, the next scan
  // runs seconds later, and the name that just moved enough to be picked is
  // still the name moving most — so it is bought straight back. On
  // 2026-12-23 USAR was closed at +$13.64 and re-bought ten seconds later,
  // and MP the same way. Each round trip pays the spread twice and re-enters
  // higher, which is how a profitable exit becomes a worse position.
  autoSymbolCooldownMin: 0,
  // How many times one name may be entered in an ET day.
  //
  // It was effectively 1: traded once, blocked until tomorrow. That is too
  // blunt on a day when the whole board is five names and the engine has
  // already been right about all five — 2026-12-31 ended with TGB, HBM, YOU,
  // USAR and IONQ all closed in profit, all five still the only qualifying
  // names on the board, and the desk sitting flat for the rest of the session
  // because of a rule meant to stop churn.
  //
  // The second go has to be EARNED, and that is the other half of this rule
  // (see autoCoolingSymbols): a name that lost is finished for the day, first
  // trade or not. Re-entering a loser is the churn the original rule existed
  // to stop; re-entering a name the engine read correctly is not.
  autoMaxEntriesPerDay: 2,
  autoWarnPct: 5,           // warn by push+mail when an open auto trade is this far down

  // ---- when AUTO may trade -------------------------------------------
  //
  // AUTO used to be allowed to open only between 09:45 and 15:55, because it
  // picked from the opening-bell engine's list and that list did not exist
  // outside those hours. It has its own scan now (autoScan), which works off
  // live quotes rather than the opening range, so it can run whenever the
  // market is open in any form. Pre-market is 04:00-09:30 ET and after-hours
  // 16:00-20:00 ET; both are thinner and wider than the regular session,
  // which is what autoMaxSpreadPct is for.
  autoPremarket: true,
  autoAfterHours: true,
  // IBKR's 23x5 night session, 21:00-04:00 ET. E*TRADE does not run it, so
  // that desk sits out whatever this says.
  autoOvernight: true,

  // ---- what AUTO looks for -------------------------------------------
  //
  // One momentum rule, applied the same way in every session: a stock that is
  // moving today, with a quote tight enough to get in and out of. Nothing here
  // depends on the opening bell.
  autoMinMovePct: 2,        // % from the previous close before a name is worth a look
  autoMaxSpreadPct: 1,      // widest bid/ask, % of mid - pre-market spreads can be brutal
  autoLimitSlipPct: 0.3,    // how far THROUGH the quote a marketable limit may reach
};
const LIMITS = {
  riskUsd: [10, 500], targetUsd: [5, 500], topN: [1, 10], maxNotional: [500, 50000],
  dailyLossLimit: [20, 3000], minRv: [1, 10], minGapPct: [0, 20], minPrice: [1, 1000], minAtr: [0, 20],
  minEquityUsd: [0, 200000],
  autoFundsPct: [5, 100], autoMaxNotionalUsd: [500, 200000], autoMinNotionalUsd: [1, 10000],
  autoPaperNotionalUsd: [500, 200000],
  autoMinProfitUsd: [10, 5000], autoGiveBackUsd: [5, 2000],
  autoBigProfitUsd: [50, 20000], autoBigTrailPct: [5, 60],
  autoReentryMinutes: [0, 240], autoWarnPct: [1, 50],
  autoSymbolCooldownMin: [0, 1440], autoMaxEntriesPerDay: [1, 5],
  autoMinMovePct: [0.2, 30], autoMaxSpreadPct: [0.05, 5], autoLimitSlipPct: [0.05, 3],
  autoMinRangePos: [0, 1], autoMinRvol: [0, 20],
};
const ENTRY_MIN = 9 * 60 + 45;   // 09:45 ET decision
const ENTRY_LAST_MIN = ENTRY_MIN + 3; // give up on today's entries after 09:48
const SCAN_MIN = 9 * 60 + 36;    // first 5-min bar is complete
const FLAT_MIN = 15 * 60 + 55;
const LIVE_MIN_EQUITY = 25500;   // PDT line + buffer

const STATE_PATH = path.join(DATA_DIR, "state.json");
const state = {
  mode: "paper", // first boot paper-trades; LIVE is only ever armed by hand
  config: { ...DEFAULT_CONFIG },
  day: null,
  // AUTO lives OUTSIDE state.day on purpose. Its position is held until the
  // target fills, which may be weeks — a day-scoped array would lose it at the
  // next rollover, and flattenAll() would close it at 15:55.
  // ONE SLOT PER DESK. It was a single `position`, which is what made the
  // desks exclusive: whichever one was chosen owned the only slot there was.
  // lastEntryKey and lastScanAt are per desk for the same reason — IBKR
  // having just entered must not hold E*TRADE's next scan back.
  auto: {
    positions: { ibkr: null, etrade: null },
    closed: [], lastEntryKey: {}, lastScanAt: {}, warnedAt: 0,
    // When the switch was last turned on, and one line per desk saying what
    // it is doing right now (see autoSay).
    armedAt: null, notes: {},
  },
  log: [],
};
try {
  const s = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  Object.assign(state, s, {
    config: { ...DEFAULT_CONFIG, ...(s.config || {}) },
    auto: {
      positions: { ibkr: null, etrade: null },
      closed: [], lastEntryKey: {}, lastScanAt: {}, warnedAt: 0,
      armedAt: null, notes: {},
      ...(s.auto || {}),
    },
  });
  // Carry a position saved under the old single slot into its desk's slot.
  // Doing this before anything else runs means no code path ever has to know
  // the old shape — and a live trade is never dropped by an upgrade.
  const legacy = state.auto.position;
  if (legacy && legacy.status !== "closed") {
    const d = legacy.broker === "etrade" ? "etrade" : "ibkr";
    if (!state.auto.positions[d]) state.auto.positions[d] = legacy;
  }
  delete state.auto.position;
  if (!state.auto.positions || typeof state.auto.positions !== "object") {
    state.auto.positions = { ibkr: null, etrade: null };
  }
  for (const d of ["ibkr", "etrade"]) {
    if (!(d in state.auto.positions)) state.auto.positions[d] = null;
  }
  // The two timers were single numbers under the old shape.
  if (typeof state.auto.lastEntryKey !== "object" || state.auto.lastEntryKey === null) state.auto.lastEntryKey = {};
  if (typeof state.auto.lastScanAt !== "object" || state.auto.lastScanAt === null) state.auto.lastScanAt = {};
} catch (_) {}
// One-time move off the opening-bell settings. AUTO ran once a day at 09:45
// because that was the only moment its candidate list existed; it scans for
// itself now and is meant to look for the next trade as soon as it is flat.
// Only the setting that pinned it to that one moment is touched.
if (!state.config.autoSchemaV2) {
  state.config.autoSchemaV2 = true;
  if (!(state.config.autoReentryMinutes > 0)) {
    state.config.autoReentryMinutes = DEFAULT_CONFIG.autoReentryMinutes;
  }
}

// One-time move onto the short side. A config saved while shorting was still
// something to turn on by hand carries autoAllowShorts:false, and a default
// alone would never reach it — the saved value wins. The owner asked for the
// short side to be there without anything being switched, so it is turned on
// once, here, and after that the setting is theirs again: switch it off and it
// stays off, because autoShortsV1 is already written.
if (!state.config.autoShortsV1) {
  state.config.autoShortsV1 = true;
  state.config.autoAllowShorts = true;
}
// autoLongOnly is a READING of autoAllowShorts, never a second source of
// truth: an old saved state carries the flag but not the switch.
for (const k of ["autoUseMargin", "autoAllowLongs", "autoAllowShorts"]) {
  if (typeof state.config[k] !== "boolean") state.config[k] = DEFAULT_CONFIG[k];
}
state.config.autoLongOnly = !state.config.autoAllowShorts;

// A count, not a flag, and it decides how often money is put at risk in one
// name — so it is clamped to its bounds here rather than trusted. A saved
// config written before it existed has nothing to clamp and keeps the default.
{
  const [lo, hi] = LIMITS.autoMaxEntriesPerDay;
  // Number(), not num(): this runs at load time and num is declared further
  // down the file, so reaching for it here is a reference error at boot.
  const n = Math.round(Number(state.config.autoMaxEntriesPerDay));
  state.config.autoMaxEntriesPerDay = Number.isFinite(n) && n >= lo && n <= hi
    ? n
    : DEFAULT_CONFIG.autoMaxEntriesPerDay;
}

// One-time move off the single-desk setting. A saved config that only knew
// autoBroker had exactly one desk working and the other idle; both are turned
// on, which is the point of the change. Anyone who wants one desk only can
// switch the other off afterwards and that choice sticks.
if (!state.config.autoDesksV1) {
  state.config.autoDesksV1 = true;
  state.config.autoDeskIbkr = true;
  state.config.autoDeskEtrade = true;
}

// Never come back up in LIVE after a crash/restart — a human re-arms it.
if (state.mode === "live") state.mode = "paper";
// ...and never come back up ARMED. The auto-trader opens real positions that
// nothing will close automatically at a loss, so a restart must not silently
// resume hunting for a new one. The open position is kept and still managed.
if (state.config.autoEnabled) {
  state.config.autoEnabled = false;
  state.autoDisarmedOnBoot = true;
  state.auto.armedAt = null;   // the clock starts again when a person re-arms
}

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(STATE_PATH + ".tmp", JSON.stringify(state));
      fs.renameSync(STATE_PATH + ".tmp", STATE_PATH);
    } catch (e) {
      console.error("save:", e.message);
    }
  }, 300);
}

function log(level, msg) {
  const e = { t: Date.now(), level, msg };
  state.log.push(e);
  if (state.log.length > 300) state.log = state.log.slice(-300);
  console.log(`[${level}] ${msg}`);
  save();
}

// ---------------------------------------------------------------------------
// Time (US/Eastern)
// ---------------------------------------------------------------------------
const ET_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hourCycle: "h23", weekday: "short",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
function et(d = new Date()) {
  const p = {};
  for (const x of ET_FMT.formatToParts(d)) p[x.type] = x.value;
  return { key: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute, sec: +p.second, wd: p.weekday };
}
// NYSE full holidays + early (13:00) closes, 2026–2027.
const HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03",
  "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05",
  "2027-09-06", "2027-11-25", "2027-12-24",
]);
const EARLY_CLOSE = new Set(["2026-11-27", "2026-12-24", "2027-11-26"]);
const isTradingDay = (t) => !["Sat", "Sun"].includes(t.wd) && !HOLIDAYS.has(t.key);
const flatMinFor = (key) => (EARLY_CLOSE.has(key) ? 12 * 60 + 55 : FLAT_MIN);

// ---- the whole US week, not just the regular session ---------------------
//
// Since 2026-12-06 IBKR routes US stocks 23x5: an outside-RTH limit trades from
// 21:00 ET through 20:00 ET the next day, Sunday 21:00 to Friday 20:00, with a
// daily 20:00-21:00 pause. So the day is four sessions, not three:
//
//   night  21:00-04:00   pre  04:00-09:30   rth  09:30-16:00   post  16:00-20:00
//
// On an early-close day the regular session ends 13:00 and the late one 17:00.
// This is the same clock as quant-forge-os/src/lib/session.ts and
// nova-flutter/lib/util/session.dart — one definition, three places. The engine
// adds one thing they leave out: it will not open a night session that runs
// into a holiday or the weekend, because it sends real orders and those would
// simply be rejected.
//
// One rule outside 09:30-16:00 is easy to forget: a MKT order is REJECTED and a
// LMT is IGNORED unless it carries outsideRTH. Every order AUTO sends outside
// regular hours therefore goes as a marketable limit with that flag — see
// autoPlace/autoCloseManual.
const PRE_OPEN_MIN = 4 * 60;
const RTH_OPEN_MIN = 9 * 60 + 30;
const NIGHT_OPEN_MIN = 21 * 60;   // 21:00 ET, after the 20:00-21:00 pause
const rthCloseMinFor = (key) => (EARLY_CLOSE.has(key) ? 13 * 60 : 16 * 60);
const postCloseMinFor = (key) => (EARLY_CLOSE.has(key) ? 17 * 60 : 20 * 60);

const WD_INDEX = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** The calendar day after this one, as much of `t` as isTradingDay needs. */
function etDayAfter(t) {
  const [y, m, d] = t.key.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return { key: next.toISOString().slice(0, 10), wd: WD_INDEX[next.getUTCDay()] };
}
/**
 * Is the evening leg of the night session — 21:00 to midnight — open tonight?
 *
 * It belongs to TOMORROW's trading day, which is what makes Friday evening
 * closed and Sunday evening open, and what keeps the engine out of a night
 * that runs into a holiday.
 */
const nightEveningOpen = (t) => isTradingDay(etDayAfter(t));

/** Which US session is running: "night" | "pre" | "rth" | "post" | null. */
function sessionNow(t) {
  // 00:00-04:00 is the morning leg of a night that began yesterday evening;
  // it belongs to today, so today has to be a trading day.
  if (t.min < PRE_OPEN_MIN) return isTradingDay(t) ? "night" : null;
  if (!isTradingDay(t)) {
    // Saturday and Sunday still have an evening: Sunday 21:00 opens the week.
    return t.min >= NIGHT_OPEN_MIN && nightEveningOpen(t) ? "night" : null;
  }
  if (t.min < RTH_OPEN_MIN) return "pre";
  if (t.min < rthCloseMinFor(t.key)) return "rth";
  if (t.min < postCloseMinFor(t.key)) return "post";
  if (t.min < NIGHT_OPEN_MIN) return null;   // the daily 20:00-21:00 pause
  return nightEveningOpen(t) ? "night" : null;
}

const SESSION_LABEL = {
  night: "the overnight session", pre: "pre-market",
  rth: "regular hours", post: "after-hours",
};

/**
 * When the next session opens, as "HH:MM ET", for the status payload.
 *
 * Every closed stretch now ends at 21:00: the pause, the weekend, a holiday,
 * and the hours after an early close all run into the next night session, and
 * the night runs straight into pre-market at 04:00 with no gap between them.
 */
function nextSessionAt(t) {
  return sessionNow(t) ? null : "21:00";
}

// ---------------------------------------------------------------------------
// Gateway access
// ---------------------------------------------------------------------------
// `retry` re-sends on 429 (gateway pacing). Only for reads — never for orders.
async function gw(p, { method = "GET", body, timeout = 15000, retry = method === "GET" } = {}) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(GW + p, {
      method,
      headers: { "Content-Type": "application/json", "User-Agent": "nova-engine" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
    const text = await r.text();
    if (r.status === 429 && retry && attempt < 4) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    // The gateway's own plumbing failing, not a refusal: "xcredserv comm
    // failed during getEvents due to Connection refused" is its credential
    // service having momentarily lost the upstream, and it clears by itself
    // in a second or two. Untreated it costs a whole decision — a 500 on
    // /portfolio/{id}/summary makes autoCashSize return 0, and the best
    // candidate of the scan is skipped for a reason that is not real.
    //
    // GET only, which `retry` already encodes: replaying a POST here could
    // place a second order.
    if (r.status >= 500 && retry && attempt < 3) {
      await sleep(700 * (attempt + 1));
      continue;
    }
    let j = null;
    try { j = text ? JSON.parse(text) : null; } catch { j = text; }
    if (!r.ok) {
      const e = new Error(`${r.status} ${p.split("?")[0]}: ${String(text).slice(0, 160)}`);
      e.status = r.status;
      throw e;
    }
    return j;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => {
  const n = parseFloat(String(v ?? "").replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n) => Math.round(n * 100) / 100;
const round4 = (n) => Math.round(n * 10000) / 10000;
// IBKR formats volumes for people: "52.1M", "980K". num() would read 52.1.
const vol = (v) => {
  const m = String(v ?? "").trim().match(/^([0-9]*\.?[0-9]+)\s*([KMB])?$/i);
  return m ? parseFloat(m[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] || "").toUpperCase()] || 1) : 0;
};

// Small concurrency pool so the engine never hogs the shared gateway.
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      try { out[k] = await fn(items[k]); } catch (e) { out[k] = { error: e.message }; }
    }
  }));
  return out;
}

let gwStatus = { ok: false, authenticated: false, checked: 0, account: null };
// Whether /portfolio/accounts has been called since the gateway last came up.
// Cleared when the session drops, because the next one must be primed again.
let gwPortfolioPrimed = false;
async function checkGateway() {
  try {
    const s = await gw("/iserver/auth/status", { method: "POST", timeout: 8000 });
    gwStatus.authenticated = !!s?.authenticated;
    gwStatus.ok = true;
    if (gwStatus.authenticated && !gwStatus.account) {
      const a = await gw("/iserver/accounts").catch((e) => { console.error("accounts:", e.message); return null; });
      gwStatus.account = a?.selectedAccount || a?.accounts?.[0] || null;
      // IBKR's Client Portal API wants /portfolio/accounts called once per
      // session before any other /portfolio route. /iserver/accounts above is
      // the TRADING side and does not stand in for it: skip this and the
      // first /portfolio/{id}/summary can answer 500 from a gateway that
      // reports itself authenticated — exactly the state AUTO was in when it
      // skipped a candidate it had already picked.
      if (gwStatus.account && !gwPortfolioPrimed) {
        await gw("/portfolio/accounts")
          .then(() => { gwPortfolioPrimed = true; })
          .catch((e) => console.error("portfolio/accounts:", e.message));
      }
    }
  } catch (e) {
    gwStatus.ok = false;
    gwStatus.authenticated = false;
    // The session is gone; the next one needs its own priming call.
    gwPortfolioPrimed = false;
  }
  gwStatus.checked = Date.now();
  return gwStatus.authenticated;
}

// Snapshots: the first request for a conid only opens the subscription.
const subscribed = new Set();
// 70/71 day high/low, 7762 today's volume (a plain count), 7282 average daily
// volume ("52.1M" — see vol()), 7280 industry: every operating company has
// one and an ETF does not, which is how AUTO tells them apart.
const SNAP_FIELDS = "31,84,86,7295,7741,55,70,71,7762,7282,7280";
async function snapshot(conids) {
  const ids = [...new Set(conids)].filter(Boolean);
  if (!ids.length) return new Map();
  const fresh = ids.filter((c) => !subscribed.has(c));
  for (let i = 0; i < fresh.length; i += 50) {
    await gw(`/iserver/marketdata/snapshot?conids=${fresh.slice(i, i + 50).join(",")}&fields=${SNAP_FIELDS}`).catch(() => null);
    fresh.slice(i, i + 50).forEach((c) => subscribed.add(c));
  }
  if (fresh.length) await sleep(800);
  const out = new Map();
  const read = async (list) => {
    for (let i = 0; i < list.length; i += 50) {
      const rows = await gw(`/iserver/marketdata/snapshot?conids=${list.slice(i, i + 50).join(",")}&fields=${SNAP_FIELDS}`).catch(() => []);
      for (const d of Array.isArray(rows) ? rows : []) {
        if (!(num(d["31"]) > 0)) continue;
        out.set(Number(d.conid), {
          last: num(d["31"]), bid: num(d["84"]), ask: num(d["86"]),
          open: num(d["7295"]), prevClose: num(d["7741"]), t: Date.now(),
          high: num(d["70"]), low: num(d["71"]),
          volume: num(d["7762"]), avgVolume: vol(d["7282"]),
          industry: typeof d["7280"] === "string" && d["7280"].trim() ? d["7280"].trim() : null,
        });
      }
    }
  };
  await read(ids);
  // A just-opened subscription often answers empty once; ask again for the gaps.
  const missing = ids.filter((c) => !out.has(c));
  if (missing.length) { await sleep(700); await read(missing); }
  return out;
}

// 5-min bars grouped by ET day.
async function bars5(conid, period) {
  const j = await gw(`/iserver/marketdata/history?conid=${conid}&period=${period}&bar=5min&outsideRth=false`, { timeout: 20000 });
  const days = new Map();
  for (const b of j?.data || []) {
    const t = et(new Date(b.t));
    if (t.min < 570 || t.min >= 960) continue;
    if (!days.has(t.key)) days.set(t.key, []);
    days.get(t.key).push({ m: t.min, o: num(b.o), h: num(b.h), l: num(b.l), c: num(b.c), v: num(b.v) });
  }
  for (const v of days.values()) v.sort((a, b) => a.m - b.m);
  return days;
}

// ---------------------------------------------------------------------------
// Day lifecycle
// ---------------------------------------------------------------------------
function newDay(key) {
  return {
    key, phase: "closed", scanned: false, decided: false, flattened: false,
    halted: false, haltReason: "", scanAt: 0, decideAt: 0,
    universe: 0, candidates: [], spy: null, positions: [], realized: 0, entryMode: null,
  };
}

function rollDay(t) {
  if (state.day && state.day.key === t.key) return;
  if (state.day) writeJournal(state.day);
  state.day = newDay(t.key);
  log("info", `new session ${t.key}`);
}

function writeJournal(day) {
  if (!day || !day.positions.length) return;
  const closed = day.positions.filter((p) => p.status === "closed");
  const wins = closed.filter((p) => p.pnl > 0).length;
  const summary = {
    key: day.key, mode: day.entryMode, trades: closed.length, wins,
    pnl: round2(closed.reduce((a, p) => a + p.pnl, 0)),
    positions: day.positions, candidates: day.candidates.slice(0, 30), haltReason: day.haltReason,
  };
  try { fs.writeFileSync(path.join(JOURNAL_DIR, `${day.key}.json`), JSON.stringify(summary)); } catch (e) { console.error(e); }
}

// ---------------------------------------------------------------------------
// 1) Scan — build today's "stocks in play" shortlist (09:36–09:44)
// ---------------------------------------------------------------------------
const ETF_RE = /\b(ETF|ETN|FUND|TRUST|PROSHARES|DIREXION|ISHARES|SPDR|INVESCO QQQ|LEVERAGED|INVERSE|ULTRA|BULL|BEAR|[0-9]X)\b/i;
const SCANS = ["HIGH_OPEN_GAP", "LOW_OPEN_GAP", "TOP_PERC_GAIN", "TOP_PERC_LOSE", "HOT_BY_VOLUME", "MOST_ACTIVE"];
// AUTO's net, across every major US exchange (STK.US.MAJOR). The two GAP
// scanners are left out on purpose: a gap is a fact about the opening auction,
// so they say nothing at 05:00 or at 18:00, which are hours AUTO trades.
//
// Split by which side can use them, because each side can now be switched off
// and a list only one side can trade is a wasted paced request when that side
// is off.
//
//   UP      — risers only. Nothing in these can ever be a short.
//   NEUTRAL — "what the money is in": heaviest by shares and by dollars,
//             unusual volume, fastest volume. These carry risers AND fallers,
//             so both sides use them.
//   DOWN    — today's losers, the mirror of TOP_PERC_GAIN.
const AUTO_SCANS_UP = ["TOP_PERC_GAIN"];
const AUTO_SCANS_NEUTRAL = ["MOST_ACTIVE", "MOST_ACTIVE_USD", "HOT_BY_VOLUME", "TOP_VOLUME_RATE"];
// After the close IBKR keeps a separate after-hours gainers list, added in
// that session. There is no after-hours losers list to mirror it with.
const AUTO_SCANS_UP_POST = ["TOP_AFTER_HOURS_PERC_GAIN"];
const AUTO_SCANS_DOWN = ["TOP_PERC_LOSE"];
// 120, not more: IBKR serves about 100 market-data lines at once.
const AUTO_UNIVERSE_MAX = 120;
// ...of which the losers list is GUARANTEED this many whenever both sides are
// on. Without a reservation the short side got nothing at all: the lists are
// asked for in order and the first 120 names kept, the losers scan runs last,
// and the four or five lists ahead of it already fill the cap on their own. So
// shorting was switched on, the scan dutifully asked for the losers, and every
// name it returned fell off the end of the universe before it was ever quoted.
// A third of the budget is enough to rank a short side against and still
// leaves the long side the 80 names it had before any of this.
const AUTO_UNIVERSE_DOWN_MIN = 40;

// Share of a normal day's volume traded by each minute of the regular session
// (09:30 = 0). Volume is U-shaped — heavy at the open and the close — so a
// straight line would call every stock "unusually busy" at 10:00. Rough, but
// it is only used to put today's running volume on the same footing as the
// 90-day average.
const VOL_CURVE = [[0, 0], [30, 0.17], [60, 0.27], [120, 0.42], [180, 0.53], [240, 0.64], [300, 0.75], [360, 0.88], [390, 1]];
function volFractionAt(min) {
  const x = Math.min(390, Math.max(0, min - (9 * 60 + 30)));
  for (let i = 1; i < VOL_CURVE.length; i++) {
    const [x1, y1] = VOL_CURVE[i];
    const [x0, y0] = VOL_CURVE[i - 1];
    if (x <= x1) return Math.max(0.05, y0 + ((x - x0) / (x1 - x0)) * (y1 - y0));
  }
  return 1;
}

let scanBusy = false;
async function scan() {
  if (scanBusy || Date.now() < (state.day.nextScanAt || 0)) return;
  scanBusy = true;
  const day = state.day;
  const cfg = state.config;
  try {
    // The 09:30 bar can take a few seconds to publish; retry until SPY has it.
    const spyToday = (await bars5(SPY_CONID, "1d")).get(day.key);
    if (!spyToday || !spyToday.length || spyToday[0].m !== 570) return;

    const uni = new Map();
    for (const type of SCANS) {
      const r = await gw("/iserver/scanner/run", {
        method: "POST",
        retry: true,
        body: {
          instrument: "STK", location: "STK.US.MAJOR", type,
          filter: [
            { code: "priceAbove", value: cfg.minPrice },
            { code: "avgVolumeAbove", value: 1000000 },
            { code: "marketCapAbove1e6", value: 500 },
          ],
        },
      }).catch((e) => { log("warn", `scanner ${type}: ${e.message}`); return null; });
      for (const c of r?.contracts || []) {
        const conid = Number(c.con_id || c.conidex);
        if (!conid || c.sec_type !== "STK" || ETF_RE.test(c.company_name || "")) continue;
        if (!uni.has(conid)) uni.set(conid, { conid, symbol: c.symbol, name: c.company_name || "", scans: [] });
        uni.get(conid).scans.push(type);
      }
      await sleep(1100); // scanner pacing: 1 req/s
    }
    day.universe = uni.size;
    if (!uni.size) { log("warn", "scanners returned nothing — retrying in 30s"); day.nextScanAt = Date.now() + 30000; return; }

    // Gap pre-filter from one snapshot pass, so history is fetched only for real gappers.
    const snaps = await snapshot([...uni.keys()]);
    const gappers = [...uni.values()].filter((u) => {
      const s = snaps.get(u.conid);
      if (!s || !s.open || !s.prevClose) return true; // unknown → let history decide
      return Math.abs(s.open / s.prevClose - 1) * 100 >= cfg.minGapPct;
    }).slice(0, 60);

    const rows = await pool(gappers, 2, async (u) => {
      const days = await bars5(u.conid, "2w");
      const today = days.get(day.key);
      if (!today || !today.length || today[0].m !== 570) return { ...u, skip: "no 09:30 bar" };
      const prior = [...days.keys()].filter((k) => k < day.key).sort();
      const firstVols = prior.map((k) => days.get(k)).filter((b) => b.length && b[0].m === 570).map((b) => b[0].v);
      if (firstVols.length < 5) return { ...u, skip: "short history" };
      const avg = firstVols.reduce((a, b) => a + b, 0) / firstVols.length;
      const rv = avg > 0 ? today[0].v / avg : 0;
      const prevDay = days.get(prior[prior.length - 1]);
      const prevClose = prevDay[prevDay.length - 1].c;
      // ATR from the daily ranges inside the 5-min history
      let trs = 0, n = 0, pc = null;
      for (const k of prior) {
        const b = days.get(k);
        const h = Math.max(...b.map((x) => x.h)), l = Math.min(...b.map((x) => x.l));
        if (pc != null) { trs += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)); n++; }
        pc = b[b.length - 1].c;
      }
      const atr = n ? trs / n : 0;
      const open = today[0].o;
      const gapPct = prevClose ? (open / prevClose - 1) * 100 : 0;
      let skip = "";
      if (open < cfg.minPrice) skip = "price";
      else if (atr < cfg.minAtr) skip = "ATR";
      else if (rv < cfg.minRv) skip = `RV ${rv.toFixed(1)}`;
      else if (Math.abs(gapPct) < cfg.minGapPct) skip = `gap ${gapPct.toFixed(1)}%`;
      return { ...u, rv: round2(rv), gapPct: round2(gapPct), atr: round2(atr), open, prevClose, skip };
    });

    day.candidates = rows
      .filter((r) => r && !r.error && r.rv != null)
      .sort((a, b) => (a.skip ? 1 : 0) - (b.skip ? 1 : 0) || b.rv - a.rv)
      .slice(0, 60)
      .map((r) => ({ ...r, status: r.skip ? "filtered" : "watch", reason: r.skip || "" }));
    day.scanned = true;
    day.scanAt = Date.now();
    const live = day.candidates.filter((c) => c.status === "watch").length;
    log("info", `scan: ${uni.size} movers → ${gappers.length} gappers → ${live} in play (RV≥${cfg.minRv}, gap≥${cfg.minGapPct}%)`);
  } catch (e) {
    log("error", `scan failed: ${e.message}`);
  } finally {
    scanBusy = false;
    save();
  }
}

// ---------------------------------------------------------------------------
// 2) Decide — 15-min range + triple alignment, then enter (09:45)
// ---------------------------------------------------------------------------
const SPY_CONID = 756733;
function range15(days, key) {
  const b = (days.get(key) || []).filter((x) => x.m >= 570 && x.m < 585);
  if (b.length < 3 || b[0].m !== 570 || b[2].m !== 580) return null;
  return { h: Math.max(...b.map((x) => x.h)), l: Math.min(...b.map((x) => x.l)), o: b[0].o, c: b[2].c };
}

let decideBusy = false;
async function decide() {
  if (decideBusy) return;
  decideBusy = true;
  const day = state.day;
  const cfg = state.config;
  try {
    const spyDays = await bars5(SPY_CONID, "1d");
    const spy = range15(spyDays, day.key);
    if (!spy) return; // 09:40 bar not published yet → next tick retries
    const spyDir = Math.sign(spy.c - spy.o);
    day.spy = { dir: spyDir, o: spy.o, c: spy.c, chgPct: round2((spy.c / spy.o - 1) * 100) };

    // Only a stock whose gap points with SPY can qualify, so skip the others
    // without a history call; then walk by RV and stop once topN qualify.
    const watch = day.candidates.filter((c) => c.status === "watch");
    for (const c of watch) {
      if (Math.sign(c.gapPct) !== spyDir) { c.status = "filtered"; c.reason = "gap against SPY"; }
      else if (cfg.side === "long" && c.gapPct < 0) { c.status = "filtered"; c.reason = "short (long-only)"; }
    }
    const queue = watch.filter((c) => c.status === "watch").sort((a, b) => b.rv - a.rv);
    let qualified = 0;
    for (let i = 0; i < queue.length && qualified < cfg.topN; i += 2) {
      const res = await pool(queue.slice(i, i + 2), 2, async (c) => {
        try { return { c, r: range15(await bars5(c.conid, "1d"), day.key) }; } catch { return { c, r: null }; }
      });
      for (const { c, r } of res) {
        if (!r) { c.status = "filtered"; c.reason = "no 15m range"; continue; }
        c.dir = Math.sign(r.c - r.o);
        c.orH = r.h; c.orL = r.l;
        c.move15 = round2((r.c / r.o - 1) * 100);
        if (!c.dir) { c.status = "filtered"; c.reason = "flat 15m"; }
        else if (Math.sign(c.gapPct) !== c.dir) { c.status = "filtered"; c.reason = "15m against gap"; }
        else if (c.dir !== spyDir) { c.status = "filtered"; c.reason = "against SPY"; }
        else { c.status = "qualified"; qualified++; }
      }
    }
    queue.filter((c) => c.status === "watch").forEach((c) => { c.status = "filtered"; c.reason = `rank > top ${cfg.topN}`; });
    const picks = day.candidates.filter((c) => c.status === "qualified").sort((a, b) => b.rv - a.rv).slice(0, cfg.topN);
    day.candidates.filter((c) => c.status === "qualified" && !picks.includes(c)).forEach((c) => { c.status = "filtered"; c.reason = `rank > top ${cfg.topN}`; });
    day.decided = true;
    day.decideAt = Date.now();
    day.entryMode = state.mode;
    log("info", `09:45 SPY 15m ${day.spy.chgPct > 0 ? "+" : ""}${day.spy.chgPct}% → ${picks.length} pick(s): ${picks.map((p) => `${p.symbol}${p.dir > 0 ? "▲" : "▼"}`).join(" ") || "none"}`);

    if (state.mode === "off") { picks.forEach((p) => { p.status = "picked"; p.reason = "engine off"; }); return; }
    if (state.mode === "live") {
      const ok = await liveEquityOk();
      if (!ok) { picks.forEach((p) => { p.status = "picked"; p.reason = "live blocked (equity)"; }); return; }
    }
    const snaps = await snapshot(picks.map((p) => p.conid));
    for (const p of picks) {
      try { await enter(p, snaps.get(p.conid)); } catch (e) { p.status = "error"; p.reason = e.message.slice(0, 80); log("error", `${p.symbol} entry: ${e.message}`); }
    }
  } catch (e) {
    log("error", `decide failed: ${e.message}`);
  } finally {
    decideBusy = false;
    save();
  }
}

// ---------------------------------------------------------------------------
// What the broker will actually accept, learned from being refused
// ---------------------------------------------------------------------------
//
// E*TRADE sets its own margin requirement per security and does not publish
// it. USAR, a $6 miner, was refused as a SHORT at $33,100 with $36,777 of cash
// free — in the same minute that TGB was accepted as a LONG at exactly that
// size, and on a day USAR itself had already been bought three times. So the
// refusal was not about the account and not about the size in general: it was
// about shorting THAT stock.
//
// Before this, a refusal freed the slot and the next pass sent the identical
// order, every few minutes, for ever. Nothing below tries to model E*TRADE's
// rules. It remembers what was refused and asks for half of it next time, for
// that symbol and that direction only, so one difficult name cannot shrink
// every other trade. A size the broker accepts clears the memory, and so does
// six hours passing.
const SIZE_CAP_MS = 6 * 3600000;
// What a refusal looks like when it is about money rather than the order.
const FUNDS_REFUSED_RE = /insufficient funds|buying power|not enough (cash|funds)|exceeds? your/i;

const sizeCapKey = (desk, symbol, dir) =>
  `${desk}|${String(symbol || "").toUpperCase()}|${dir > 0 ? "L" : "S"}`;

/** The most this desk may commit to this name on this side, or Infinity. */
function autoSizeCap(desk, symbol, dir) {
  const caps = state.auto.sizeCaps;
  const k = sizeCapKey(desk, symbol, dir);
  const c = caps && caps[k];
  if (!c) return Infinity;
  if (Date.now() - c.at > SIZE_CAP_MS) { delete caps[k]; return Infinity; }
  return c.usd;
}

/** The broker said no for want of money: ask for half as much next time. */
function autoRememberRefusal(desk, symbol, dir, triedUsd) {
  const caps = state.auto.sizeCaps || (state.auto.sizeCaps = {});
  const half = Math.floor(Math.max(0, triedUsd) / 2);
  // Below the minimum there is no smaller order worth sending, so the cap is
  // set to zero and deskMayTake stops offering this name on this side at all.
  const usd = half >= state.config.autoMinNotionalUsd ? half : 0;
  caps[sizeCapKey(desk, symbol, dir)] = { usd, at: Date.now() };
  log("warn",
    `AUTO ${symbol} ${dir > 0 ? "long" : "short"} at ${deskName(desk)}: ` +
    `$${Math.round(triedUsd)} refused for want of funds — ` +
    (usd ? `$${usd} will be tried next time` : "nothing smaller is worth trading, leaving it for now"));
  save();
}

/** The broker took it: forget whatever it refused before. */
function autoClearRefusal(desk, symbol, dir) {
  const caps = state.auto.sizeCaps;
  const k = sizeCapKey(desk, symbol, dir);
  if (caps && caps[k]) { delete caps[k]; save(); }
}

/**
 * How big a trade this account can pay for.
 *
 * Returns the dollar notional to commit, or 0 with a reason logged.
 *
 * By default the figure is CASH, never buying power: buying power is the
 * leveraged number and spending it means borrowing. This design holds a loser
 * for as long as it takes, so a borrowed position is the one shape that can
 * end in a forced liquidation — the broker choosing the moment and the price,
 * which is a stop loss in all but name and the one thing the whole design
 * avoids. Out of cash, a margin call on the resulting position is
 * arithmetically impossible.
 *
 * autoUseMargin switches that off, deliberately and by hand. It is a real
 * choice and not a sizing preference, so it is read here, in the one place it
 * changes anything, and said out loud in every line this function logs.
 */
async function autoCashSize(symbol, broker = "ibkr", dir = 1) {
  // Deliberately the same figure for a short as for a long, though a short
  // does not SPEND cash — it posts collateral. Sizing it off free cash anyway
  // keeps a short no larger than money actually in the account, so the loss
  // has to pass 100% of the position before it reaches borrowed money. It is
  // the most conservative reading available and the one that matches what the
  // card says the trade costs.
  const cfg = state.config;
  let room;
  let detail;
  const margin = !!cfg.autoUseMargin;
  if (broker === "etrade") {
    // E*TRADE's "cash available for investment" is already the unborrowed
    // figure; its margin buying power is reported separately, and is used only
    // when someone has switched borrowing on.
    try {
      const b = await etrade.balance();
      const bp = b.buyingPower > 0 ? b.buyingPower : b.cash;
      room = Math.max(margin ? bp : b.cash, 0);
      detail = margin
        ? `E*TRADE buying power $${bp.toFixed(0)} — BORROWED, cash is $${b.cash.toFixed(0)}`
        : `E*TRADE cash available for investment $${b.cash.toFixed(0)}, margin not used`;
    } catch (e) {
      log("warn", `auto ${symbol}: cannot read the E*TRADE balance (${e.message}) — skipping`);
      return 0;
    }
  } else {
    let sum;
    try {
      sum = await gw(`/portfolio/${gwStatus.account}/summary`);
    } catch (e) {
      log("warn", `auto ${symbol}: cannot read the account summary (${e.message}) — skipping`);
      return 0;
    }

    const avail = num(sum?.availablefunds?.amount);
    const excess = num(sum?.excessliquidity?.amount);
    const cash = num(sum?.totalcashvalue?.amount);
    const bp = num(sum?.buyingpower?.amount);

    // The binding constraint is whichever of these is smallest and positive.
    // availablefunds is what may be committed; excessliquidity is the distance
    // to a margin call; cash above zero means nothing is currently borrowed.
    // Negative cash (an existing loan) is not a reason to borrow more, so it
    // clamps to zero rather than being ignored.
    //
    // With borrowing switched on, cash stops being a constraint — that is the
    // whole of what the switch does — but availablefunds and excessliquidity
    // stay, because they are IBKR's own statement of what this account may
    // commit and how far it is from a call. Ignoring those would not be
    // leverage, it would be sending orders the broker has already said no to.
    room = margin
      ? Math.min(Math.max(avail, 0), Math.max(excess, 0), Math.max(bp, 0))
      : Math.min(Math.max(avail, 0), Math.max(excess, 0), Math.max(cash, 0));
    detail =
      `available $${avail.toFixed(0)}, excess liq $${excess.toFixed(0)}, cash $${cash.toFixed(0)}, ` +
      `buying power $${bp.toFixed(0)}` + (margin ? " — IN USE, it is borrowed money" : " — not used, it is borrowed money");
  }

  // ...and never more than the broker has already refused to take for this
  // name on this side. See autoRememberRefusal: the requirement is the
  // broker's and is not published, so the only honest source for it is what
  // the broker has actually said no to.
  const cap = autoSizeCap(broker, symbol, dir);
  const notional = Math.min(
    room * (cfg.autoFundsPct / 100),
    cfg.autoMaxNotionalUsd,
    cap,
  );

  if (notional < cfg.autoMinNotionalUsd) {
    log("warn",
      `auto ${symbol}: only $${room.toFixed(0)} ${margin ? "of buying power" : "of cash free"} (${detail}) — ` +
      `below the $${cfg.autoMinNotionalUsd} minimum, skipping`);
    return 0;
  }

  log("info",
    `auto ${symbol}: sizing $${notional.toFixed(0)} from $${room.toFixed(0)} ` +
    `${margin ? "buying power" : "free cash"} ` +
    `at ${broker === "etrade" ? "E*TRADE" : "IBKR"} (${cfg.autoFundsPct}%), ` +
    `${margin ? "ON MARGIN — borrowed" : "no leverage"}` +
    (Number.isFinite(cap) && cap <= notional
      ? ` — held to $${Math.round(cap)}, what ${deskName(broker)} refused last time halved`
      : ""));
  return notional;
}

/**
 * Read equity and say whether it clears the PDT line — WITHOUT blocking.
 *
 * This used to refuse to arm below $25,500. It no longer does, by explicit
 * request: the account that clears PDT is at E*TRADE, and this check can only
 * see IBKR, so it was refusing on the strength of the wrong balance.
 *
 * The rule itself has not gone away and is not ours to waive. FINRA 4210 is
 * enforced by the BROKER: 4+ day trades in 5 business days under $25,000 of
 * equity and they restrict the account for 90 days, whatever this code thinks.
 * So the number is still read, still logged, and still reported in status —
 * it just does not stand in the way.
 */
async function equityInfo(broker = "ibkr") {
  try {
    let nl;
    if (broker === "etrade") {
      nl = (await etrade.balance()).netValue;
    } else {
      const acct = gwStatus.account;
      const s = await gw(`/portfolio/${acct}/summary`);
      nl = num(s?.netliquidation?.amount);
    }
    const min = state.config.minEquityUsd;
    const ok = !(min > 0) || nl >= min;
    if (!ok) {
      log("warn",
        `PDT NOTICE: net liquidation $${nl.toFixed(0)} is under $${min} — ` +
        `trading anyway as configured, but the broker may restrict day trading`);
    }
    return { readable: true, netLiquidation: nl, pdtOk: nl >= LIVE_MIN_EQUITY, blocked: !ok };
  } catch (e) {
    log("warn", `cannot read the account summary (${e.message})`);
    return { readable: false, netLiquidation: 0, pdtOk: false, blocked: false };
  }
}

/** Blocks only when minEquityUsd is set above zero. Default: never blocks. */
async function liveEquityOk() {
  const info = await equityInfo();
  return !info.blocked;
}

// What a round trip costs, BY DESK. IBKR charges a commission per share each
// way plus the regulatory fees. E*TRADE charges no commission on US stocks —
// only the regulatory fee on the sale, $20.60 per million sold on every fill
// in this account's book. The IBKR figure used to be applied at both desks,
// which made every E*TRADE trade read about a cent a share worse than it was:
// on a few thousand shares that is most of the profit the trade was after.
const ETRADE_SELL_FEE = 0.0000206;
function costs(sh, entry, exit, dir, desk) {
  const sellPx = dir > 0 ? exit : entry;
  if (desk === "etrade") return ETRADE_SELL_FEE * sh * sellPx;
  const comm = (px) => Math.min(Math.max(1, 0.005 * sh), 0.01 * sh * px);
  return comm(entry) + comm(exit) + 0.0000278 * sh * sellPx + Math.min(0.000166 * sh, 8.3);
}

async function enter(p, q) {
  const cfg = state.config;
  const day = state.day;
  const dir = p.dir;
  const ref = q ? (dir > 0 ? q.ask || q.last : q.bid || q.last) : 0;
  if (!(ref > 0)) throw new Error("no live quote");
  const stop = round2(dir > 0 ? p.orL : p.orH);
  let stopDist = dir > 0 ? ref - stop : stop - ref;
  if (stopDist <= 0) { p.status = "filtered"; p.reason = "price already past stop"; return; }
  stopDist = Math.max(stopDist, 0.02, 0.05 * (p.atr || 0));
  const qty = Math.min(Math.floor(cfg.riskUsd / stopDist), Math.floor(cfg.maxNotional / ref));
  if (qty < 1) { p.status = "filtered"; p.reason = "size < 1 share"; return; }
  const target = round2(ref + dir * Math.max(0.01, cfg.targetUsd / qty));
  const pos = {
    id: `eng-${day.key.replace(/-/g, "")}-${p.symbol}`,
    kind: state.mode, symbol: p.symbol, conid: p.conid, dir, qty,
    entry: null, ref: round2(ref), stop, target, riskUsd: round2(stopDist * qty),
    status: "pending", opened: Date.now(), closed: null, exit: null, why: "", pnl: 0, last: ref,
    orders: {},
  };
  // Track the position BEFORE submitting: if the submit errors half-way the
  // order may still exist at IBKR, and liveStep/flatten find it by cOID.
  day.positions.push(pos);
  if (state.mode === "paper") {
    pos.entry = round2(ref + dir * 0.01);
    pos.status = "open";
  } else {
    try {
      await placeBracket(pos);
    } catch (e) {
      pos.why = `submit error: ${e.message.slice(0, 60)}`;
      throw e;
    }
  }
  p.status = "entered";
  log("trade", `${pos.kind.toUpperCase()} ${dir > 0 ? "BUY" : "SHORT"} ${qty} ${p.symbol} @~${pos.ref} stop ${stop} target ${target} (risk $${pos.riskUsd})`);
}

// ---------------------------------------------------------------------------
// Live order plumbing (bracket at IBKR so protection survives an engine crash)
// ---------------------------------------------------------------------------
async function submit(orders) {
  let resp = await gw(`/iserver/account/${gwStatus.account}/orders`, { method: "POST", body: { orders } });
  for (let i = 0; i < 8; i++) {
    const first = Array.isArray(resp) ? resp[0] : resp;
    if (!first) throw new Error("empty order response");
    if (first.order_id) return Array.isArray(resp) ? resp : [resp];
    if (first.error) throw new Error(String(first.error));
    if (first.id) {
      resp = await gw(`/iserver/reply/${first.id}`, { method: "POST", body: { confirmed: true } });
      continue;
    }
    throw new Error(`unexpected order response ${JSON.stringify(first).slice(0, 160)}`);
  }
  throw new Error("order not confirmed");
}

async function placeBracket(pos) {
  if (!gwStatus.account) throw new Error("no IBKR account");
  const acctId = gwStatus.account;
  const side = pos.dir > 0 ? "BUY" : "SELL";
  const close = pos.dir > 0 ? "SELL" : "BUY";
  const cOID = `${pos.id}-${Date.now() % 100000}`;
  pos.orders = { parent: cOID, sl: `${cOID}-sl`, tp: `${cOID}-tp` };
  await submit([
    { acctId, conid: pos.conid, cOID, orderType: "MKT", side, quantity: pos.qty, tif: "DAY" },
    { acctId, conid: pos.conid, cOID: pos.orders.sl, parentId: cOID, orderType: "STP", side: close, quantity: pos.qty, price: pos.stop, tif: "DAY" },
    { acctId, conid: pos.conid, cOID: pos.orders.tp, parentId: cOID, orderType: "LMT", side: close, quantity: pos.qty, price: pos.target, tif: "DAY" },
  ]);
}

// Map our cOIDs → IBKR order rows. An empty or failed list during a session
// flap does NOT mean anything was cancelled, so nothing is concluded from it.
async function liveOrders() {
  const j = await gw("/iserver/account/orders").catch(() => null);
  const rows = j?.orders || [];
  const byRef = new Map();
  for (const o of rows) if (o.order_ref) byRef.set(o.order_ref, o);
  byRef.rows = rows;
  return byRef;
}

const TERMINAL = ["Filled", "Cancelled", "Inactive"];
// Bracket child by our cOID; if IBKR did not keep the child's ref, fall back to
// the same contract + closing side + order type.
function findChild(book, p, kind) {
  const byRef = book.get(kind === "sl" ? p.orders.sl : p.orders.tp);
  if (byRef) return byRef;
  const side = p.dir > 0 ? "SELL" : "BUY";
  const type = kind === "sl" ? /^stop/i : /^limit/i;
  return (book.rows || []).find((o) =>
    Number(o.conid) === p.conid && o.side === side && type.test(o.orderType || "") &&
    Number(o.totalSize || 0) === p.qty && o.order_ref !== p.orders.parent);
}

async function cancelOrder(orderId) {
  if (!orderId) return;
  await gw(`/iserver/account/${gwStatus.account}/order/${orderId}`, { method: "DELETE" }).catch((e) => log("warn", `cancel ${orderId}: ${e.message}`));
}

async function livePositionQty(conid) {
  const rows = await gw(`/portfolio/${gwStatus.account}/position/${conid}`).catch(() => null);
  const r = Array.isArray(rows) ? rows.find((x) => Number(x.conid) === conid) : null;
  return r ? num(r.position) : null;
}

// livePositionQty() returns null both when the request failed and when IBKR
// returned no row, so a caller cannot tell "cannot read" from "flat". Before
// cancelling an exit order or declaring a position closed we need that apart:
// this one throws when the read fails and returns 0 only for a real flat.
// How many of ITS OWN shares auto still has at the broker, ignoring anything
// held in the same symbol before it entered.
function autoHeldQty(pos, acctQty) {
  return Math.max(0, Math.round(Math.abs(acctQty) - Math.abs(pos.qtyBefore || 0)));
}

async function positionQtyOrThrow(conid) {
  const rows = await gw(`/portfolio/${gwStatus.account}/position/${conid}`);
  const r = Array.isArray(rows) ? rows.find((x) => Number(x.conid) === conid) : null;
  return r ? num(r.position) : 0;
}

// ---------------------------------------------------------------------------
// 3) Manage open positions (every ~2s)
// ---------------------------------------------------------------------------
let manageBusy = false;
async function manage() {
  if (manageBusy) return;
  manageBusy = true;
  const day = state.day;
  try {
    const open = day.positions.filter((p) => (p.status === "open" || p.status === "pending") && !p.closing);
    if (!open.length) return;
    const quotes = await snapshot(open.map((p) => p.conid));
    const live = open.some((p) => p.kind === "live") ? await liveOrders() : null;

    for (const p of open) {
      if (p.closing) continue; // a flatten/kill started while quotes were loading
      const q = quotes.get(p.conid);
      if (q && q.last > 0) p.last = q.last;
      if (p.kind === "paper") paperStep(p, q);
      else if (live) liveStep(p, live);
      if (p.status === "open" && p.entry) {
        p.pnl = round2(p.dir * (p.last - p.entry) * p.qty - costs(p.qty, p.entry, p.last, p.dir));
      }
    }
    day.realized = round2(day.positions.filter((p) => p.status === "closed").reduce((a, p) => a + p.pnl, 0));
    const openPnl = day.positions.filter((p) => p.status === "open").reduce((a, p) => a + p.pnl, 0);
    if (!day.halted && day.realized + openPnl <= -state.config.dailyLossLimit) {
      day.halted = true;
      day.haltReason = `daily loss limit −$${state.config.dailyLossLimit} hit`;
      log("warn", `${day.haltReason} — flattening`);
      await flattenAll("loss limit");
    }
  } catch (e) {
    log("error", `manage: ${e.message}`);
  } finally {
    manageBusy = false;
    save();
  }
}

function closePos(p, px, why) {
  p.exit = round2(px);
  p.why = why;
  p.status = "closed";
  p.closed = Date.now();
  p.last = p.exit;
  p.pnl = round2(p.dir * (p.exit - p.entry) * p.qty - costs(p.qty, p.entry, p.exit, p.dir));
  log("trade", `${p.kind.toUpperCase()} ${p.symbol} closed (${why}) @ ${p.exit} → ${p.pnl >= 0 ? "+" : "−"}$${Math.abs(p.pnl).toFixed(2)}`);
}

// Paper fills are deliberately pessimistic: stops fill one cent through,
// targets need the bid/ask to reach the level.
function paperStep(p, q) {
  if (!q || !(q.last > 0)) return;
  const bid = q.bid || q.last, ask = q.ask || q.last;
  if (p.dir > 0) {
    if (q.last <= p.stop || bid <= p.stop) return closePos(p, Math.min(p.stop, bid) - 0.01, "stop");
    if (bid >= p.target || q.last >= p.target + 0.01) return closePos(p, p.target, "target");
  } else {
    if (q.last >= p.stop || ask >= p.stop) return closePos(p, Math.max(p.stop, ask) + 0.01, "stop");
    if (ask <= p.target || q.last <= p.target - 0.01) return closePos(p, p.target, "target");
  }
}

function liveStep(p, byRef) {
  const parent = byRef.get(p.orders.parent);
  const sl = findChild(byRef, p, "sl");
  const tp = findChild(byRef, p, "tp");
  if (parent) p.orders.parentId = parent.orderId;
  if (sl) p.orders.slId = sl.orderId;
  if (tp) p.orders.tpId = tp.orderId;
  if (p.status === "pending" && parent) {
    if (parent.status === "Filled") {
      p.entry = num(parent.avgPrice) || p.ref;
      p.status = "open";
      log("trade", `LIVE ${p.symbol} entry filled @ ${p.entry}`);
    } else if (["Cancelled", "Inactive"].includes(parent.status)) {
      p.status = "cancelled";
      p.why = `entry ${parent.status}`;
      log("warn", `LIVE ${p.symbol} entry ${parent.status}`);
    }
  }
  if (p.status !== "open") return;
  if (sl?.status === "Filled") return closePos(p, num(sl.avgPrice) || p.stop, "stop");
  if (tp?.status === "Filled") return closePos(p, num(tp.avgPrice) || p.target, "target");
}

// ---------------------------------------------------------------------------
// Flatten (EOD, loss limit, kill switch, manual close)
// ---------------------------------------------------------------------------
// One close at a time per position: the kill switch, the loss limit and the
// EOD flatten can overlap, and a second MKT close would flip the position.
async function closeOne(p, why) {
  if (p.closing || (p.status !== "open" && p.status !== "pending")) return;
  p.closing = true;
  try {
    await closeOneInner(p, why);
  } finally {
    p.closing = false;
  }
}

async function closeOneInner(p, why) {
  if (p.status === "pending" && p.kind === "paper") { p.status = "cancelled"; p.why = why; return; }
  if (p.kind === "paper") {
    const q = (await snapshot([p.conid])).get(p.conid);
    const px = q ? (p.dir > 0 ? q.bid || q.last : q.ask || q.last) : p.last;
    return closePos(p, px - p.dir * 0.01, why);
  }
  // live: cancel the bracket, confirm the children are dead, then close only
  // what is really held. A MKT close is NEVER sent while a stop/target child
  // might still be working — if it filled afterwards the position would flip.
  // Anything unclear returns without closing; callers retry on the next tick.
  const book = await liveOrders();
  const par = book.get(p.orders.parent);
  if (!par) {
    // Not in the order book: never placed, or the book is unreadable (flap).
    const held = await livePositionQty(p.conid);
    if (p.status === "pending" && held != null && Math.sign(held) !== p.dir) {
      p.status = "cancelled";
      p.why = `${why} (entry never filled)`;
      return;
    }
    if (!p.warnedBook) { p.warnedBook = true; log("warn", `LIVE ${p.symbol}: orders not visible at IBKR — retrying close`); }
    return;
  }
  for (const o of [findChild(book, p, "sl"), findChild(book, p, "tp"), par]) {
    if (o && !TERMINAL.includes(o.status)) await cancelOrder(o.orderId);
  }
  let after = book, sl, tp;
  for (let i = 0; i < 4; i++) {
    await sleep(1500);
    after = await liveOrders();
    sl = findChild(after, p, "sl");
    tp = findChild(after, p, "tp");
    if (sl?.status === "Filled") return closePos(p, num(sl.avgPrice) || p.stop, "stop");
    if (tp?.status === "Filled") return closePos(p, num(tp.avgPrice) || p.target, "target");
    if (after.get(p.orders.parent) && (!sl || TERMINAL.includes(sl.status)) && (!tp || TERMINAL.includes(tp.status))) break;
    sl = tp = { status: "unknown" };
  }
  if (!after.get(p.orders.parent) || (sl && !TERMINAL.includes(sl.status)) || (tp && !TERMINAL.includes(tp.status))) {
    log("warn", `LIVE ${p.symbol}: bracket not confirmed cancelled — retrying close`);
    return;
  }
  if (p.status === "pending") {
    const pp = after.get(p.orders.parent);
    if (pp.status !== "Filled") { p.status = "cancelled"; p.why = why; return; }
    p.entry = num(pp.avgPrice) || p.ref;
  }
  const held = await livePositionQty(p.conid);
  if (held == null) {
    if (!p.warnedPos) { p.warnedPos = true; log("error", `LIVE ${p.symbol}: cannot read position — retrying; close by hand if this repeats`); }
    return;
  }
  const qty = Math.min(p.qty, Math.abs(held));
  if (qty < 1 || Math.sign(held) !== p.dir) {
    log("warn", `LIVE ${p.symbol}: nothing left to close (held ${held})`);
    return closePos(p, p.last, `${why} (already flat)`);
  }
  const ref = `${p.orders.parent}-x${Date.now() % 1000}`;
  await submit([{ acctId: gwStatus.account, conid: p.conid, cOID: ref, orderType: "MKT", side: p.dir > 0 ? "SELL" : "BUY", quantity: qty, tif: "DAY" }]);
  await sleep(2000);
  const final = await liveOrders();
  // Belt and braces: kill any closing-side order still working on this contract
  // (a bracket child IBKR listed under an unexpected ref/type).
  const closeSide = p.dir > 0 ? "SELL" : "BUY";
  for (const o of final.rows || []) {
    if (Number(o.conid) === p.conid && o.side === closeSide && o.order_ref !== ref && !TERMINAL.includes(o.status) &&
        String(o.order_ref || "").startsWith(p.orders.parent)) {
      log("warn", `LIVE ${p.symbol}: cancelling leftover order ${o.orderId}`);
      await cancelOrder(o.orderId);
    }
  }
  const fill = final.get(ref);
  const q = (await snapshot([p.conid])).get(p.conid);
  closePos(p, num(fill?.avgPrice) || q?.last || p.last, why);
}

async function flattenAll(why) {
  const day = state.day;
  for (const p of day.positions.filter((x) => x.status === "open" || x.status === "pending")) {
    try { await closeOne(p, why); } catch (e) { log("error", `${p.symbol} flatten: ${e.message}`); }
  }
  day.realized = round2(day.positions.filter((p) => p.status === "closed").reduce((a, p) => a + p.pnl, 0));
  save();
}

// ===========================================================================
// AUTO — one position at a time, sized in CASH, profit trailed, NO stop loss
// ===========================================================================
//
// This is a different trade from the intraday one above, and deliberately so.
// What it does, and what that means:
//
//   size      autoFundsPct% of the broker's AVAILABLE CASH, capped at
//             autoMaxNotionalUsd. Not buying power: that is borrowed money,
//             and a borrowed position held through a drawdown is what gets
//             margin-called. Cash-only means a margin call cannot happen.
//             There is no stop, so there is no stop
//             distance to size from. Risk per trade is the WHOLE notional.
//             autoUseMargin switches the source to buying power. It is off
//             unless a person turns it on, and turning it on means a drawdown
//             CAN be force-liquidated by the broker — which, with no stop of
//             our own, is the only stop the position would ever have.
//   entry     the same 09:45 setup the intraday engine uses (gap, own first
//             15 minutes and SPY's first 15 minutes all agreeing) because that
//             is the only entry in this codebase with lab evidence behind it.
//             autoReentryMinutes > 0 also rescans while flat.
//   exit      nothing rests until the trade has earned autoMinProfitUsd. Then
//             a GTC stop goes in at exactly that profit and RATCHETS upward as
//             the high advances — giving back autoGiveBackUsd, or
//             autoBigTrailPct% once the peak clears autoBigProfitUsd. A winner
//             is never capped; the profit already made is never given back
//             below the floor. That is the ONLY exit
//             the engine places. No stop, no end-of-day flatten, no time stop.
//   held      until that limit fills — the same session, or months later.
//
// The arithmetic to keep in mind: the win is open-ended but the
// loss is not capped at all, so the break-even hit rate is high. At $12k
// notional and a $75 target, a 3% adverse move costs ~$360, which five winners
// pay for. Someone asked for this knowingly; it is written down here so the
// next person to read the file does not think it was an oversight.
//
// One position at a time also means an underwater trade blocks every future
// trade. underwater() pushes and mails a warning so that is never a surprise.

// Notifications must never be able to stop the engine from trading, so even
// the require is guarded: a broken notifier degrades to silence, not a crash.
let notify;
try {
  notify = require("./engine-notify.cjs");
} catch (e) {
  console.error("[engine] engine-notify failed to load — trading WITHOUT notifications:", e.message);
  notify = {
    entered() {}, exited() {}, underwater() {}, closeFailed() {},
    // The test must answer even here. Silence from the stub would look exactly
    // like a push that was sent and never arrived, when in fact the notifier
    // never loaded at all — which is the single most useful thing to know.
    async testPush() {
      return { ok: false, sent: 0, devices: 0, dead: 0, why: [`engine-notify failed to load: ${e.message}`] };
    },
  };
}

// ---------------------------------------------------------------------------
// The desks
// ---------------------------------------------------------------------------
const DESKS = ["ibkr", "etrade"];

/** This desk's open position, or null. */
const autoPos = (desk) => state.auto.positions[desk] || null;
const setAutoPos = (desk, pos) => { state.auto.positions[desk] = pos; };
/** Every position that is not finished, in desk order. */
const autoOpenPositions = () =>
  DESKS.map((d) => autoPos(d)).filter((p) => p && p.status !== "closed");

// A position with a close order in flight is deliberately NOT flat: the shares
// may still be at the broker, so the slot stays taken until the broker confirms.
function autoFlat(desk) {
  if (desk === undefined) return DESKS.every((d) => autoFlat(d));
  const pos = autoPos(desk);
  return !pos || (pos.status === "closed" && !pos.closing);
}

/** The desks AUTO is switched on for, in order. */
function autoEnabledDesks() {
  const c = state.config;
  return DESKS.filter((d) => (d === "ibkr" ? c.autoDeskIbkr : c.autoDeskEtrade));
}

/**
 * One line saying what AUTO is doing at this desk, right now.
 *
 * The decision loop is a column of quiet `return`s: from outside, "nothing
 * qualified", "this desk is already holding something" and "the engine is not
 * running at all" look identical — an empty screen. So every exit says why,
 * and remembers WHEN it started saying it, which is what turns "waiting" into
 * "waiting 4m". The text is for a person to read, not for code to branch on.
 */
function autoSay(desk, text) {
  const n = state.auto.notes || (state.auto.notes = {});
  const cur = n[desk];
  if (!cur || cur.text !== text) { n[desk] = { text, at: Date.now() }; save(); }
}
const autoSayAll = (text) => { for (const d of DESKS) autoSay(d, text); };
const autoNote = (desk) => (state.auto.notes || {})[desk] || null;

/** Symbols AUTO already holds anywhere — no desk opens a second lot of one. */
const autoHeldSymbols = () =>
  new Set(autoOpenPositions().map((p) => String(p.symbol || "").toUpperCase()));

/**
 * Names AUTO should leave alone for now, and why.
 *
 * Built from state.auto.closed rather than a separate list, so it survives a
 * restart for free and cannot drift out of step with what was actually
 * traded. Both desks share one count: buying a name at E*TRADE because IBKR
 * just sold it is the same round trip wearing a different hat.
 *
 * Three ways a name goes on this list, and they are not the same rule:
 *
 *   lost     it closed down today. Finished for the day whatever the count
 *            says. The engine read that name wrong once and the board is
 *            ranked by movement, so the loser is usually still near the top
 *            of it — this is the rule that stops the same wrong read being
 *            paid for twice.
 *   count    it has been entered autoMaxEntriesPerDay times today (2). A
 *            correct read earns a second go and nothing earns a third.
 *   waiting  autoSymbolCooldownMin is set and the last exit is inside that
 *            window. A plain timer, and it applies on top of the above, not
 *            instead: "no more than twice a day" holds at any cooldown.
 *
 * Returns a Map of symbol -> "lost" | "count" | "waiting" so a caller can say
 * which it was; a Set would make a name the engine is finished with look
 * identical to one it is merely waiting on.
 */
function autoCoolingReasons(t = et()) {
  const mins = state.config.autoSymbolCooldownMin;
  const max = Math.max(1, Math.round(num(state.config.autoMaxEntriesPerDay) || 1));
  const out = new Map();
  const today = new Map();   // symbol -> { n, lost }
  for (const p of state.auto.closed) {
    const sym = String(p.symbol || "").toUpperCase();
    if (!sym || !p.closed) continue;
    // A plain timer, measured from the exit, whatever day it falls in.
    if (mins > 0 && p.closed >= Date.now() - mins * 60000) out.set(sym, "waiting");
    if (et(new Date(p.closed)).key !== t.key) continue;
    const e = today.get(sym) || { n: 0, lost: false };
    e.n += 1;
    // Scratch counts as lost: a second go is for a read that was RIGHT, and
    // a round trip that made nothing was not. pnl is already net of costs.
    if (!(num(p.pnl) > 0)) e.lost = true;
    today.set(sym, e);
  }
  for (const [sym, e] of today) {
    if (e.lost) out.set(sym, "lost");
    else if (e.n >= max && out.get(sym) !== "lost") out.set(sym, "count");
  }
  return out;
}

/** Just the names, for the callers that only need to exclude them. */
function autoCoolingSymbols(t = et()) {
  return new Set(autoCoolingReasons(t).keys());
}

/** Is the auto-trader allowed to open something right now? */
/** Is AUTO trading for real right now? Armed means live unless autoPaper. */
function autoLive() {
  return !state.config.autoPaper;
}

/**
 * The single desk label older callers still ask for.
 *
 * There is no "the" desk any more — both can be on at once. This answers with
 * the one that is on when exactly one is, and otherwise with the legacy
 * setting, purely so log lines and old clients have something to print.
 */
function autoDesk() {
  const on = autoEnabledDesks();
  if (on.length === 1) return on[0];
  return state.config.autoBroker === "ibkr" ? "ibkr" : "etrade";
}
/** How to say which desks are working, for a log line. */
const deskList = () => {
  const on = autoEnabledDesks();
  return on.length ? on.map(deskName).join(" + ") : "no desk";
};
/** The desk an existing position lives at. Anything opened before E*TRADE support is IBKR's. */
const posBroker = (pos) => (pos && pos.broker === "etrade" ? "etrade" : "ibkr");
const deskName = (b) => (b === "etrade" ? "E*TRADE" : "IBKR");

// ---- each desk keeps its own hours ----------------------------------------
//
// THE TWO DESKS ARE NOT OPEN AT THE SAME TIMES, and every part of AUTO that
// cares has to ask which desk rather than ask "the market":
//
//   IBKR     night 21:00-04:00 · pre 04:00-09:30 · rth · post 16:00-20:00
//   E*TRADE                      pre 07:00-09:30 · rth · post 16:00-20:00
//
// So from 20:00 to 07:00 IBKR is trading and E*TRADE is shut — nine hours of
// every weekday night in which one engine-wide answer is wrong for one desk or
// the other. sessionNow() stays the MARKET clock; this is the DESK clock, and
// the auto-trader runs on this one.
// E*TRADE's pre-market opens at 04:00 ET, the same hour as IBKR's.
//
// This said 07:00 until it was checked against E*TRADE's current pages. 07:00
// is their OLD extended-hours disclosure; when the exchanges moved to 23/5 on
// 2026-12-06 E*TRADE widened the pre-market session to 04:00–09:30, and their
// knowledge articles of 2026-09-17 and 2026-12-07 both say 04:00. The stale
// figure cost three hours of every morning at the desk holding most of the
// money, and it failed silently: the card simply said "shut until 07:00" and
// everything downstream believed it.
const ETRADE_PRE_OPEN_MIN = 4 * 60;
const DESK_HOURS = {
  ibkr: { night: true, preOpenMin: PRE_OPEN_MIN, opensWhenShut: "21:00", window: "21:00–20:00 ET" },
  // night: false is NOT an oversight and did not change with the above.
  // E*TRADE does run an overnight session (20:00–04:00, Sun–Thu), but it
  // carries ETFs only — individual stocks are promised for early 2027. AUTO
  // trades stocks and explicitly excludes funds, so there is nothing for it
  // to do there until that lands. IBKR carries the night on its own.
  etrade: { night: false, preOpenMin: ETRADE_PRE_OPEN_MIN, opensWhenShut: "04:00", window: "04:00–20:00 ET" },
};
const deskHours = (desk) => DESK_HOURS[desk] || DESK_HOURS.ibkr;

/** Which session THIS DESK is trading right now: "night"|"pre"|"rth"|"post"|null. */
function deskSessionNow(desk, t) {
  const s = sessionNow(t);
  if (!s) return null;
  const h = deskHours(desk);
  if (s === "night" && !h.night) return null;        // only IBKR routes 23x5
  if (s === "pre" && t.min < h.preOpenMin) return null;
  return s;
}

/**
 * When this desk's next window opens, "HH:MM", or null while it is open.
 *
 * One constant each, and that is not a shortcut: every closed stretch in
 * IBKR's week — the 20:00-21:00 pause, the weekend, a holiday, the hours after
 * an early close — ends at the next 21:00, and every one of E*TRADE's ends at
 * the next 07:00. Two clocks, one answer each.
 */
function deskOpensAt(desk, t) {
  return deskSessionNow(desk, t) ? null : deskHours(desk).opensWhenShut;
}

/** Is this session one AUTO is allowed to trade at all? A switch, not a clock. */
function sessionEnabled(s) {
  if (s === "pre") return !!state.config.autoPremarket;
  if (s === "post") return !!state.config.autoAfterHours;
  if (s === "night") return !!state.config.autoOvernight;
  return true;                          // regular hours have no switch
}

/**
 * The session AUTO may open a trade in right now, or null.
 *
 * Pre-market, after-hours and the night each have their own switch, so any one
 * can be turned off without touching the others or the regular session.
 */
function autoSession(t) {
  const s = sessionNow(t);
  return s && sessionEnabled(s) ? s : null;
}

/** The same question for ONE desk: its own hours, with the switches applied. */
function autoDeskSession(desk, t) {
  const s = deskSessionNow(desk, t);
  return s && sessionEnabled(s) ? s : null;
}

function autoArmed(t, desk) {
  const cfg = state.config;
  if (!cfg.autoEnabled) return false;
  if (desk !== undefined) {
    if (!autoEnabledDesks().includes(desk)) return false;
    if (!autoFlat(desk)) return false;
    // This desk's clock, not the market's: at 02:00 IBKR is armed and E*TRADE
    // is not, and asking one question for both is what made E*TRADE claim to
    // be looking for a trade at an hour it cannot send one.
    return !!autoDeskSession(desk, t);
  }
  // AUTO is deliberately INDEPENDENT of the day engine's off/paper/live mode.
  // They are two different strategies sharing one process, and requiring the
  // day engine to be switched on before AUTO could trade meant two switches
  // for one decision — and a silent dead end when only one of them was set.
  // Arming AUTO is the whole decision, and the typed confirmation guards it.
  if (!autoFlat()) return false;                 // one at a time, always
  // No 09:45 gate any more. AUTO brings its own candidates, so it is bound by
  // nothing but whether a session is open and whether that session is enabled.
  return !!autoSession(t);
}

// ---------------------------------------------------------------------------
// AUTO's own scan — one momentum rule, every session
// ---------------------------------------------------------------------------
//
// This replaces AUTO's old dependence on the opening-bell engine's candidate
// list. That list was built from the first five-minute bar and the SPY's first
// fifteen minutes, so it simply did not exist before 09:45 or after the close,
// and AUTO inherited those hours whether or not they suited it.
//
// What it looks for is deliberately plain, because it has to mean the same
// thing at 04:10 as at 15:10: a stock that is MOVING today, priced above the
// penny range, with a two-sided quote tight enough to get into and out of.
// That last test is what makes it safe outside regular hours — pre-market a
// great many names show a last price and no real market behind it, and a
// marketable limit into a $2-wide spread is how an account donates money.
let autoScanBusy = false;
let autoUniverse = { at: 0, rows: [] };
// Drop the cached universe so the next scan rebuilds it. Only the tests call
// this; live, the five-minute window and the session key do the same job.
function autoUniverseReset() { autoUniverse = { at: 0, rows: [] }; }

/** The tradable universe, refreshed at most every few minutes (scanner pacing). */
async function autoMovers(session) {
  const cfg = state.config;
  // The two switches are part of the cache key, not just the session: each one
  // decides which scanner lists are asked for, and without this a side turned
  // on would not be scanned for until the five-minute window happened to run
  // out — so the first minutes after the change would quietly ignore it.
  const sides = `${cfg.autoAllowLongs ? "L" : ""}${cfg.autoAllowShorts ? "S" : ""}`;
  if (Date.now() - autoUniverse.at < 5 * 60000 && autoUniverse.rows.length &&
      autoUniverse.session === session && autoUniverse.sides === sides) {
    return autoUniverse.rows;
  }
  const uni = new Map();
  const funds = new Set(); // ETFs the scanners returned, dropped by name before anything else
  // Every session outside regular hours is the same thin tape, so they all
  // get the extra extended-hours mover list; IBKR has no separate pre-market
  // or night one.
  //
  // Pre-market was left out of this, which was an oversight rather than a
  // decision: it is extended hours by every other measure in this file, and
  // the regular gainers list ranks on a day that has barely started. Fewer
  // names reached the filters in the session where the filters already cut
  // the hardest.
  const extended = session !== "rth";
  const lists = [];
  if (cfg.autoAllowLongs) lists.push(...AUTO_SCANS_UP);
  lists.push(...AUTO_SCANS_NEUTRAL);
  if (cfg.autoAllowLongs && extended) lists.push(...AUTO_SCANS_UP_POST);
  // Last, and on purpose: it is the one list whose names cannot be reached by
  // any other, so it is also the one given a reserved share of the cap below.
  if (cfg.autoAllowShorts) lists.push(...AUTO_SCANS_DOWN);
  const downOnly = new Set(AUTO_SCANS_DOWN);
  for (const type of lists) {
    const r = await gw("/iserver/scanner/run", {
      method: "POST",
      retry: true,
      body: {
        instrument: "STK", location: "STK.US.MAJOR", type,
        filter: [
          { code: "priceAbove", value: cfg.minPrice },
          { code: "avgVolumeAbove", value: 1000000 },
          { code: "marketCapAbove1e6", value: 500 },
        ],
      },
    }).catch((e) => { log("warn", `auto scanner ${type}: ${e.message}`); return null; });
    for (const c of r?.contracts || []) {
      const conid = Number(c.con_id || c.conidex);
      if (!conid || c.sec_type !== "STK") continue;
      if (ETF_RE.test(c.company_name || "")) { funds.add(conid); continue; }
      // down: this name was reached ONLY by the losers list. A faller that is
      // also one of the day's most active is already in, and keeps its place.
      if (!uni.has(conid)) uni.set(conid, { conid, symbol: c.symbol, name: c.company_name || "", down: downOnly.has(type) });
    }
    await sleep(1100); // scanner pacing: 1 req/s
  }
  if (uni.size) {
    autoUniverse = { at: Date.now(), session, sides, funds: funds.size, rows: autoUniverseTrim([...uni.values()], cfg) };
  }
  return autoUniverse.rows;
}

/**
 * Cut the universe to the market-data budget, without starving a side.
 *
 * Plain truncation keeps whichever names were found first, and the losers list
 * is asked for last, so with both sides on the short side could be handed an
 * empty board while the scan log cheerfully said it had looked. When only one
 * side is on there is nothing to protect and the order already is the ranking,
 * so the plain cut is the right one.
 */
function autoUniverseTrim(rows, cfg) {
  if (rows.length <= AUTO_UNIVERSE_MAX) return rows;
  if (!(cfg.autoAllowLongs && cfg.autoAllowShorts)) return rows.slice(0, AUTO_UNIVERSE_MAX);
  const down = rows.filter((r) => r.down);
  const rest = rows.filter((r) => !r.down);
  const keepDown = Math.min(down.length, AUTO_UNIVERSE_DOWN_MIN);
  return [...rest.slice(0, AUTO_UNIVERSE_MAX - keepDown), ...down.slice(0, keepDown)];
}

// An operating company has an industry; an ETF, ETN or fund has none (IBKR
// answers AAPL "Computers", SPY nothing at all). IBKR files closed-end funds
// under a fund industry, so those count as funds too.
const FUND_INDUSTRY_RE = /\b(funds?|etf|etn|closed-end|investment compan)/i;
const industryCache = new Map(); // conid -> industry, or "" for a fund

/**
 * The stock's industry, or "" for a fund, or null when it cannot be told.
 * Null is never bought: AUTO trades companies, and "could not check" is not
 * "is a company". A fund's "" is cached — it will not turn into a company.
 */
async function industryOf(row) {
  if (row.industry) {
    industryCache.set(row.conid, row.industry);
  } else if (!industryCache.has(row.conid)) {
    try {
      const info = await gw(`/iserver/contract/${row.conid}/info`);
      industryCache.set(row.conid, String(info?.industry || info?.category || "").trim());
    } catch (_) {
      return null;
    }
  }
  const ind = industryCache.get(row.conid);
  return ind && FUND_INDUSTRY_RE.test(ind) ? "" : ind;
}

/**
 * Rank what is worth buying right now. Returns [] rather than throwing: a scan
 * that cannot see the market must leave AUTO flat, not guess.
 */
async function autoScan(session, t = et()) {
  if (autoScanBusy) return [];
  autoScanBusy = true;
  const cfg = state.config;
  try {
    const movers = await autoMovers(session);
    if (!movers.length) return [];
    const snaps = await snapshot(movers.map((m) => m.conid));

    const rows = [];
    const skipped = { funds: autoUniverse.funds || 0, fading: 0, quiet: 0 };
    for (const m of movers) {
      const q = snaps.get(m.conid);
      if (!q || !(q.last > 0) || !(q.prevClose > 0)) continue;
      if (q.last < cfg.minPrice) continue;
      // Moving by at least autoMinMovePct, either way. Up is a long; down is a
      // short, and only when shorting is switched on — with it off, a faller
      // is not a candidate however hard it is moving, which is what this file
      // did unconditionally for its whole life before.
      const chgPct = (q.last / q.prevClose - 1) * 100;
      const dir = cfg.autoAllowLongs && chgPct >= cfg.autoMinMovePct ? 1
        : cfg.autoAllowShorts && chgPct <= -cfg.autoMinMovePct ? -1
        : 0;
      if (!dir) continue;
      // A two-sided quote is required OUTSIDE regular hours — with no bid
      // there is nothing to sell into later — but WHOSE book settles that is
      // a per-desk question, so it is asked in autoEnterDesk and not here.
      //
      // It used to be asked here, against IBKR's book, for both desks. IBKR
      // serves this account delayed data (field 6509 = "D") and a delayed US
      // equity feed publishes no extended-hours book at all, so on a morning
      // when IBKR went quiet every single pre-market candidate was dropped —
      // including the ones E*TRADE was quoting two-sided and would have
      // filled. The E*TRADE desk is now judged on E*TRADE's own quote; the
      // IBKR desk is still judged on this one, below, exactly as before.
      const twoSided = q.bid > 0 && q.ask > 0 && q.ask >= q.bid;
      const mid = twoSided ? (q.bid + q.ask) / 2 : q.last;
      const spreadPct = twoSided ? ((q.ask - q.bid) / mid) * 100 : 0;
      if (twoSided && spreadPct > cfg.autoMaxSpreadPct) continue;
      // No ETFs, ETNs or funds — by name here, by industry below.
      if (ETF_RE.test(m.name || "")) { skipped.funds++; continue; }

      // In regular hours, where today's range and volume are real:
      //  - holding the move: the price sits in the part of today's range the
      //    move is heading for. A riser handing back its gain is turning, not
      //    strong — and MIRRORED for a short, where "holding it" means sitting
      //    near today's LOW. Measuring a faller against the top of its range
      //    would reject exactly the ones that are falling hardest.
      //  - real participation: today's volume against what this stock
      //    normally trades by this time of day (relative volume).
      let rangePos = null;
      let rvol = null;
      if (session === "rth") {
        if (q.high > q.low && q.low > 0) {
          const up = (q.last - q.low) / (q.high - q.low);
          rangePos = dir > 0 ? up : 1 - up;
          if (rangePos < cfg.autoMinRangePos) { skipped.fading++; continue; }
        }
        // No volume figures (a fresh subscription often answers without them)
        // is not a pass: the name waits for the next scan rather than skip
        // the one test that says money is actually going into it.
        if (!(q.volume > 0 && q.avgVolume > 0)) { skipped.quiet++; continue; }
        rvol = q.volume / (q.avgVolume * volFractionAt(t.min));
        if (rvol < cfg.autoMinRvol) { skipped.quiet++; continue; }
      }
      rows.push({
        conid: m.conid, symbol: m.symbol, name: m.name, industry: q.industry,
        dir,
        // Whether IBKR had a book on it. Final for the IBKR desk; for the
        // E*TRADE desk it says nothing, and is re-asked at that venue.
        twoSided,
        chgPct: round2(chgPct), spreadPct: round2(spreadPct),
        rvol: rvol == null ? null : round2(rvol),
        rangePos: rangePos == null ? null : round2(rangePos),
        // The best name: the biggest MOVE, weighted by how much heavier than
        // normal it is trading (capped, so one freak print cannot win alone).
        // Absolute, so a 6% faller and a 6% riser rank alike and the two sides
        // compete on the same scale.
        score: round2(Math.abs(chgPct) * Math.min(rvol ?? 1, 5)),
        last: q.last, bid: q.bid, ask: q.ask,
      });
    }
    rows.sort((a, b) => b.score - a.score);

    // The industry test, best first, until a dozen real companies are in
    // hand. Usually answered by the snapshot itself; otherwise one contract
    // lookup per name, cached.
    const ranked = [];
    for (const r of rows) {
      if (ranked.length >= 12) break;
      const ind = await industryOf(r);
      if (!ind) { skipped.funds++; continue; }
      ranked.push({ ...r, industry: ind });
    }

    state.auto.lastScan = {
      // The trading day this scan belongs to. A scan survives a restart, so
      // without it the page cannot tell "found nothing a minute ago" from
      // "this is yesterday morning's list" — and the second one, shown plain,
      // reads as a list of names the auto-trader is refusing to buy.
      key: t.key,
      at: Date.now(), session, scanned: movers.length, skipped,
      rows: ranked.map((r) => ({
        symbol: r.symbol, chgPct: r.chgPct, spreadPct: r.spreadPct, last: r.last, dir: r.dir,
        rvol: r.rvol, score: r.score, industry: r.industry, twoSided: r.twoSided,
      })),
    };
    return ranked;
  } catch (e) {
    log("error", `auto scan failed: ${e.message}`);
    return [];
  } finally {
    autoScanBusy = false;
  }
}

/**
 * May a SHORT be opened right now?
 *
 * Two conditions, and both have to hold.
 *
 *   1. shorting is switched on (autoAllowShorts, on by default), and
 *   2. NOTHING is held long at either desk.
 *
 * This is the standing-down test, not the whole priority rule: even when it
 * says yes, autoEnterDesk still tries every riser before any faller, so a
 * short is what happens when the long side came up empty.
 *
 * The second is the owner's rule and it is a good one. Long and short at the
 * same time is not a hedge here — the two trades are picked independently,
 * from different names, so the account ends up carrying the full risk of both
 * with the comfort of neither. It also keeps the thing legible: at any moment
 * this engine is either long the market or short it, never arguing with
 * itself. A long already open means the short side simply waits.
 *
 * Note what this does NOT say: it does not stop a long opening while a short
 * is held. The desks fill in order and that asymmetry is deliberate — the
 * long side is the researched one, and it keeps the right of way.
 */
function autoShortAllowedNow() {
  if (!state.config.autoAllowShorts) return false;
  return !autoOpenPositions().some((p) => p.dir > 0);
}

/** Which sides are switched on, for the ARM line and the log. */
function autoSidesLine() {
  const c = state.config;
  if (c.autoAllowLongs && c.autoAllowShorts) {
    return "LONG and SHORT — risers are tried first and a faller is only taken when none could be, " +
      "and never while anything is held long; a short carries no ceiling on its loss and the broker, " +
      "not this engine, ends one that runs";
  }
  if (c.autoAllowLongs) return "LONG ONLY";
  if (c.autoAllowShorts) {
    return "SHORT ONLY — nothing will be bought, and a short carries no ceiling on its loss";
  }
  return "BOTH SIDES OFF — what is open is still managed, nothing new is opened";
}

/**
 * Open the auto position from today's qualified candidates.
 *
 * The asymmetry between the sides is real and is not a matter of taste. A long
 * held forever can at worst go to zero; a naked short held forever has no
 * ceiling, and a squeeze plus a margin call force-liquidates at the worst
 * available price — which is a stop loss, just one chosen by the broker
 * instead of by you. The short side is therefore the second choice and the
 * code says so in the only place that can enforce it: the shortlist this walks
 * is ordered longs-first, so a faller is reached only once every riser has
 * been tried and refused. It also stands down entirely whenever anything is
 * held long, and it can still be switched off for good.
 */
/**
 * Look for a trade at every desk that is switched on, flat and ready.
 *
 * THE SCAN RUNS ONCE. It is a scanner sweep plus a snapshot of a hundred-odd
 * names, so running it per desk would double the load on the gateway for an
 * answer that is identical both times. The ranked list is built once and each
 * desk takes the best name still free.
 */
/**
 * Where each desk stands, in one line each.
 *
 * This is called from the tick on EVERY pass, including the one that goes no
 * further because the market is shut — which is exactly when someone opens the
 * page and wants to know the thing is alive. Leaving it inside autoDecide left
 * it unreachable overnight, and a status that only exists while the market is
 * open is no status at all.
 */
function autoSayState(t) {
  const cfg = state.config;
  for (const desk of DESKS) {
    const pos = autoPos(desk);
    if (pos && pos.status !== "closed") {
      const pnl = pos.pnl || 0;
      autoSay(desk, `Holding ${pos.symbol} · ${pos.qty} sh · ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(0)}`
        + (pos.closing ? " · close order sent" : pos.trailArmed ? " · profit stop set" : "")
        + " — nothing new opens here until it closes");
      continue;
    }
    if (!cfg.autoEnabled) { autoSay(desk, "Auto-trader is off"); continue; }
    if (!autoEnabledDesks().includes(desk)) { autoSay(desk, "Switched off — no new trades here"); continue; }
    // From here on it is THIS desk's clock. Both cards used to read off the
    // market's, so between 21:00 and 07:00 E*TRADE announced a session it has
    // no part in and a 04:00 open that is not its own.
    const open = deskSessionNow(desk, t);
    if (!open) { autoSay(desk, deskClosedNote(desk, t)); continue; }
    if (!sessionEnabled(open)) {
      autoSay(desk, `${upFirst(SESSION_LABEL[open])} is open here, but it is switched off for the auto-trader`);
      continue;
    }
    autoSay(desk, "Looking for a trade");
  }
}

const upFirst = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/**
 * What a shut desk says — which depends on whether the OTHER one is trading.
 *
 * "Market closed" is simply false once the two clocks disagree: at 02:00 IBKR
 * is in the night session and E*TRADE is shut, and a card that blames the
 * market for that sends someone hunting a fault that is not there. So a desk
 * that is alone in being closed says so, and names the hour it opens.
 */
function deskClosedNote(desk, t) {
  const opens = deskOpensAt(desk, t);
  const other = DESKS.find((d) => d !== desk);
  const otherOpen = other ? deskSessionNow(other, t) : null;
  if (otherOpen) {
    return `${deskName(desk)} is shut until ${opens} ET — ${deskName(other)} is open for ${SESSION_LABEL[otherOpen]}`;
  }
  return `Market closed — ${deskName(desk)} opens ${opens} ET`;
}

async function autoDecide(t) {
  const cfg = state.config;

  // Before any decision, every desk says where it stands.
  autoSayState(t);
  if (!cfg.autoEnabled) return;

  const ready = [];
  // The session the ready desks are trading. One value, not one per desk: the
  // two desks differ in WHETHER they are open, never in which session it is,
  // so the scan below is still a single sweep.
  let session = null;
  for (const desk of autoEnabledDesks()) {
    // Shut at this desk, or holding, or the session is switched off:
    // autoSayState has already written which of those on the card.
    if (!autoArmed(t, desk)) continue;
    const ds = autoDeskSession(desk, t);
    if (!autoReentryReady(desk, t)) {
      const waited = Date.now() - (state.auto.lastScanAt[desk] || 0);
      const left = Math.max(1, Math.ceil((cfg.autoReentryMinutes * 60000 - waited) / 60000));
      autoSay(desk, `Waiting ${left}m before the next look — it spaces its entries`);
      continue;
    }
    if (desk === "etrade" && autoLive()) {
      // E*TRADE's session expires at midnight ET and needs a person to renew
      // it. Until then there is nowhere to send an order, so do not even scan.
      const es = await etrade.status();
      if (!es.connected) {
        autoSay(desk, `E*TRADE is ${es.state} — authorise it on the Broker page`);
        if (Date.now() - (state.auto.etradeWarnAt || 0) > 30 * 60000) {
          state.auto.etradeWarnAt = Date.now();
          log("warn", `AUTO waiting: E*TRADE is ${es.state} — authorise it on the Broker page`);
        }
        continue;
      }
    }
    session = ds;
    ready.push(desk);
  }
  if (!ready.length) return;

  // Both sides switched off. Nothing a scan could find would be tradable, so
  // it is not run — five paced scanner requests and a hundred market-data
  // lines every refresh, for a list nothing may be taken from. The card says
  // which it is, because "both sides off" and "nothing qualified" look
  // identical from the page and mean completely different things.
  if (!cfg.autoAllowLongs && !cfg.autoAllowShorts) {
    for (const desk of ready) autoSay(desk, "Long and short are both switched off — nothing new will be opened");
    return;
  }

  for (const desk of ready) {
    state.auto.lastScanAt[desk] = Date.now();
    autoSay(desk, "Scanning the market…");
  }

  let picks = await autoScan(session, t);
  // Longs always. Shorts only while the switch is on AND nothing is held
  // long — checked here, once the scan is back, because what is held can
  // change between one refresh and the next. The fallers that survive this
  // are still only reached after every riser has been tried: autoEnterDesk
  // puts the longs ahead of them in the list it walks.
  const shorts = autoShortAllowedNow();
  picks = picks.filter((c) => (c.dir > 0 ? cfg.autoAllowLongs : shorts));
  if (!picks.length) {
    const n = (state.auto.lastScan && state.auto.lastScan.scanned) || 0;
    for (const desk of ready) autoSay(desk, `Scanned ${n} names — none passed the filters, it looks again shortly`);
    return;
  }

  for (const desk of ready) {
    // Re-read flatness each time round: the desk before this one may have
    // just filled a slot, and a desk that lost its own slot mid-loop must not
    // open a second trade.
    if (!autoFlat(desk)) continue;
    await autoEnterDesk(t, desk, session, picks)
      .catch((e) => log("error", `autoDecide ${deskName(desk)}: ${e.message}`));
  }
}

/** Has this desk waited out the re-entry spacing since its last look? */
function autoReentryReady(desk, t) {
  const cfg = state.config;
  const day = state.day;
  if (cfg.autoReentryMinutes <= 0) return state.auto.lastEntryKey[desk] !== day.key;
  return Date.now() - (state.auto.lastScanAt[desk] || 0) >= cfg.autoReentryMinutes * 60000;
}

/**
 * Can THIS desk trade this candidate, on what the scan already knows?
 *
 * Outside regular hours a two-sided quote is required: with no bid there is
 * nothing to sell into. The scan can only see IBKR's book, so that answer is
 * final for the IBKR desk and says nothing at all about E*TRADE's — which is
 * asked again, against E*TRADE's own quote, in autoEnterDesk. Inside regular
 * hours neither desk needs it; both fall back to last.
 */
function deskMayTake(desk, c, session) {
  // Re-asked per desk, not once per scan: the desk before this one in the
  // loop may have just opened a long, and that closes the short side for the
  // rest of this pass.
  if (c.dir > 0 && !state.config.autoAllowLongs) return false;
  if (c.dir < 0 && !autoShortAllowedNow()) return false;
  // This desk has refused this name on this side down to nothing. Offering it
  // again only buys another refusal and another cycle spent.
  if (autoSizeCap(desk, c.symbol, c.dir) === 0) return false;
  if (session === "rth") return true;
  if (desk === "etrade") return true; // decided on E*TRADE's own quote
  return c.twoSided === true;
}

/**
 * The best name on the shortlist that E*TRADE will actually let us trade.
 *
 * One quote request for the whole list, then the list walked in rank order:
 * the first name that has a two-sided E*TRADE book, a spread inside
 * autoMaxSpreadPct AT E*TRADE, and is still up autoMinMovePct AT E*TRADE,
 * wins. Everything is measured where the order goes, because the alternative
 * is sizing an E*TRADE trade off IBKR's delayed opinion of the price.
 *
 * Returns null and writes the reason on the desk's card. The reason names the
 * closest miss rather than the top of the list, so the card says "its spread
 * is 1.05%" instead of the unhelpful "nothing passed".
 */
async function etradePickFrom(free, session, cfg, desk) {
  let quotes;
  try {
    quotes = await etrade.quotes(free.map((c) => c.symbol));
  } catch (e) {
    log("warn", `auto: E*TRADE quotes failed (${e.message})`);
    autoSay(desk, "E*TRADE did not answer with quotes — looking again shortly");
    return null;
  }

  const misses = [];
  for (const c of free) {
    const q = quotes.get(String(c.symbol || "").toUpperCase());
    if (!q) { misses.push(`${c.symbol} not quoted`); continue; }

    const two = q.bid > 0 && q.ask > 0 && q.ask >= q.bid;
    if (session !== "rth" && !two) { misses.push(`${c.symbol} has no bid`); continue; }

    const mid = two ? (q.bid + q.ask) / 2 : q.last;
    const spreadPct = two && mid > 0 ? ((q.ask - q.bid) / mid) * 100 : 0;
    if (two && spreadPct > cfg.autoMaxSpreadPct) {
      misses.push(`${c.symbol} spread ${spreadPct.toFixed(2)}%`);
      continue;
    }

    // The move, re-measured at E*TRADE. A name can rank high on a stale
    // IBKR per-cent and be flat by the time the order would go in.
    const chgPct = q.prevClose > 0 ? round2((q.last / q.prevClose - 1) * 100) : c.chgPct;
    // Direction matters here: a short's move is NEGATIVE, so comparing it
    // against the threshold raw would refuse every short there is.
    const moved = c.dir > 0 ? chgPct : -chgPct;
    if (moved < cfg.autoMinMovePct) {
      misses.push(`${c.symbol} ${c.dir > 0 ? "up" : "down"} ${Math.abs(chgPct)}%`);
      continue;
    }

    const ref = c.dir > 0 ? q.ask || q.last : q.bid || q.last;
    if (!(ref > 0)) { misses.push(`${c.symbol} has no price`); continue; }
    return { p: c, ref, chgPct };
  }

  autoSay(
    desk,
    `${free.length} name(s) on the board, none tradable at E*TRADE yet — ` +
      `${misses.slice(0, 4).join(", ")}${misses.length > 4 ? `, +${misses.length - 4} more` : ""}`
  );
  return null;
}

async function autoEnterDesk(t, desk, session, picks) {
  const cfg = state.config;
  const day = state.day;

  // No two desks in the same stock. Holding one name at both firms is one
  // bigger position with extra steps, and it doubles the concentration that
  // one-trade-at-a-time exists to limit.
  //
  // And nothing the day is finished with: see autoCoolingReasons. The scan is
  // ranked by how far a name has moved, so the stock just sold is usually
  // still top of the list — left to itself the engine buys it straight back.
  // Twice is allowed and only after a win, which is the difference between
  // taking the same good read again and paying for the same bad one twice.
  const taken = autoHeldSymbols();
  const coolingWhy = autoCoolingReasons(t);
  const cooling = new Set(coolingWhy.keys());
  const sym = (c) => String(c.symbol || "").toUpperCase();
  // Only the names THIS desk could trade. The IBKR desk needs IBKR's book
  // outside regular hours; the E*TRADE desk is answered by E*TRADE's own
  // quote further down, so nothing is ruled out for it here. Filtering before
  // the pick matters: picks.find takes one name and gives up, so a top-ranked
  // name this desk cannot trade used to cost it the whole cycle.
  const usable = picks.filter((c) => deskMayTake(desk, c, session));
  // LONGS FIRST, and the order is the whole rule: inside each side the ranking
  // the scan produced is kept, but every riser is tried before any faller. The
  // pick below walks this list and takes the first name it can trade, so a
  // short is reached only when NO riser on the board could be traded — which
  // is what "check long first, and short only if nothing went long" means in
  // code. Ranking the two sides together on absolute move would let a 24%
  // faller push a perfectly tradable 5% riser out of the way, and the long
  // side is the one with the record behind it.
  const freeAll = usable.filter((c) => !taken.has(sym(c)) && !cooling.has(sym(c)));
  const free = [...freeAll.filter((c) => c.dir > 0), ...freeAll.filter((c) => c.dir < 0)];
  if (!free.length) {
    if (picks.length && !usable.length && session !== "rth") {
      autoSay(desk, `${picks.length} name(s) found, but ${deskName(desk)} has no two-sided quote on any of them yet`);
      return;
    }
    // Say which it was, or a desk that is deliberately standing down looks
    // identical to one that found nothing at all.
    // Say which rule held each one back. "Already traded today" covered three
    // different situations and made a name that is finished look the same as
    // one that is merely waiting on a clock.
    const blocked = usable.filter((c) => cooling.has(sym(c))).map(sym);
    if (blocked.length) {
      const mins = state.config.autoSymbolCooldownMin;
      const max = state.config.autoMaxEntriesPerDay;
      const pick = (r) => blocked.filter((x) => coolingWhy.get(x) === r);
      const parts = [];
      const lost = pick("lost");
      const count = pick("count");
      const waiting = pick("waiting");
      if (lost.length) parts.push(`${lost.join(", ")} lost today — done with ${lost.length > 1 ? "them" : "it"} until tomorrow`);
      if (count.length) parts.push(`${count.join(", ")} already traded ${max}× today`);
      if (waiting.length) parts.push(`${waiting.join(", ")} traded in the last ${mins} min`);
      autoSay(desk, `${parts.join(" · ")} — waiting for a different name`);
    }
    return;
  }

  // The name this desk will actually take, and the price it will pay, from
  // the venue that will fill it.
  //
  // THE WHOLE SHORTLIST IS CONSIDERED, not just the top of it. Taking the
  // best-ranked name and giving up when it fails is how the E*TRADE desk
  // stood still through a morning with eight tradable names on the board: IE
  // ranked first on a 6.7% move, its E*TRADE spread was 22%, and the desk
  // abandoned the cycle there — every five minutes, at the same name, while
  // HSAI sat second at 4.9% with a 0.74% spread, passing every test.
  let p = null;
  let ref = 0;
  let chgPct = 0;
  if (desk === "etrade" && autoLive()) {
    const chosen = await etradePickFrom(free, session, cfg, desk);
    if (!chosen) return;                 // etradePickFrom has said why on the card
    ({ p, ref, chgPct } = chosen);
  } else {
    p = free[0];
    // The scan's quote is IBKR's — the right book for this desk.
    ref = p.dir > 0 ? p.ask || p.last : p.bid || p.last;
    chgPct = p.chgPct;
  }
  if (!(ref > 0)) { log("warn", `auto ${p.symbol}: no live quote`); return; }

  // Never trade a symbol the account is already in. Auto's exit sizing, its
  // target order and its broker-flatten detection all read the account's
  // position in this conid; sharing that conid with the day engine or a
  // hand-placed trade would tangle the two books together.
  let qtyBefore = 0;
  if (autoLive()) {
    try {
      qtyBefore = desk === "etrade" ? await etrade.positionQty(p.symbol) : await positionQtyOrThrow(p.conid);
    } catch (e) {
      log("warn", `auto ${p.symbol}: cannot read the account position (${e.message}) — skipping`);
      return;
    }
    if (Math.abs(qtyBefore) >= 1) {
      log("warn", `auto ${p.symbol}: account already holds ${qtyBefore} shares — skipping`);
      return;
    }
  }

  // Cash-only sizing. In practice mode there is no account to read, so the
  // trade is the practice size, under the same hard ceiling a real one has.
  const notional = autoLive()
    ? await autoCashSize(p.symbol, desk, p.dir)
    : Math.min(cfg.autoMaxNotionalUsd, cfg.autoPaperNotionalUsd);
  if (!(notional > 0)) return;

  const qty = Math.floor(notional / ref);
  if (qty < 1) { log("warn", `auto ${p.symbol}: $${notional.toFixed(0)} buys < 1 share at ${ref}`); return; }

  const pos = {
    id: `auto-${day.key.replace(/-/g, "")}-${p.symbol}-${Date.now() % 100000}`,
    kind: autoLive() ? "live" : "paper",
    broker: desk,                     // the desk this position lives at, for its whole life
    symbol: p.symbol, conid: p.conid, dir: p.dir, qty,
    qtyBefore,                        // shares of this symbol held before auto entered
    session,                          // which session it was opened in — decides MKT vs marketable LMT
    chgPct,                           // the move that got it picked, as THIS desk's venue measures it
    entry: null, ref: round2(ref),
    // The worst price the entry may pay. Outside regular hours this IS the
    // order; inside them it is kept for the record.
    limit: round2(ref * (1 + p.dir * cfg.autoLimitSlipPct / 100)),
    // No fixed take-profit any more: the winner runs and the trail protects it.
    target: null,
    peakPnl: 0,                       // best unrealized profit seen, $
    trailArmed: false,                // true once the protective stop is resting
    trailStop: null,                  // the price that stop currently sits at
    stop: null,                       // no LOSS stop. Deliberately null, not 0.
    notional: round2(qty * ref),
    status: "pending", opened: Date.now(), openedKey: day.key,
    closed: null, exit: null, why: "", pnl: 0, last: ref, orders: {},
    ibSeen: p.last || 0,              // IBKR's price at this moment: see autoMark
  };
  setAutoPos(desk, pos);
  state.auto.lastEntryKey[desk] = day.key;

  if (pos.kind === "paper") {
    pos.entry = round2(ref + p.dir * 0.01);
    pos.status = "open";
  } else {
    try {
      await autoPlace(pos);
      // The broker took this size. Whatever it refused before is history.
      autoClearRefusal(desk, p.symbol, p.dir);
    } catch (e) {
      // A refusal about MONEY is the broker stating its requirement for this
      // name, and the same order will be refused again for ever unless the
      // size changes. Everything else is an order problem or an outage, and
      // shrinking the trade would be the wrong answer to it.
      if (FUNDS_REFUSED_RE.test(e.message || "")) {
        autoRememberRefusal(desk, p.symbol, p.dir, qty * ref);
      }
      if (desk === "etrade") {
        // An E*TRADE submit is preview -> place -> verify over HTTP, and an
        // error on the way back does not prove the order never landed. Keep
        // the slot and let autoManageEtrade() look for it in the order book;
        // it frees the slot only after a clean read that shows nothing.
        pos.lostSubmit = { at: Date.now(), action: p.dir > 0 ? "BUY" : "SELL_SHORT", error: e.message.slice(0, 120) };
        pos.orders = { parent: null, parentId: null, trail: null, trailId: null };
        log("error", `AUTO ${p.symbol} E*TRADE entry: ${e.message} — checking the order book before freeing the slot`);
        save();
        return;
      }
      pos.status = "closed";
      pos.why = `submit error: ${e.message.slice(0, 60)}`;
      pos.closed = Date.now();
      setAutoPos(desk, null);
      log("error", `auto ${p.symbol} entry: ${e.message}`);
      save();
      return;
    }
  }
  log("trade", `AUTO ${pos.kind.toUpperCase()} ${deskName(desk)} ${pos.dir > 0 ? "BUY" : "SHORT"} ${qty} ${p.symbol} @~${pos.ref} ` +
    `(${SESSION_LABEL[session]}, ${chgPct > 0 ? "+" : ""}${chgPct}% today, $${round2(qty * ref)} cash) — ` +
    `runs free, trail arms at +$${cfg.autoMinProfitUsd}, NO STOP LOSS`);
  notify.entered(pos, exitRule());
  save();
}

/**
 * Entry at market, take-profit GTC. Two orders, not three.
 *
 * The target is GTC, not DAY: a DAY limit expires at the close and the
 * position would sit with no resting exit at all until the engine noticed.
 */
async function autoPlace(pos) {
  if (posBroker(pos) === "etrade") return autoPlaceEtrade(pos);
  if (!gwStatus.account) throw new Error("no IBKR account");
  const acctId = gwStatus.account;
  const side = pos.dir > 0 ? "BUY" : "SELL";
  const close = pos.dir > 0 ? "SELL" : "BUY";
  const cOID = `${pos.id}`.slice(0, 40);
  // Entry only. There is no take-profit limit to attach any more — the exit is
  // a protective stop that does not exist until the trade is actually in
  // profit, placed by autoTrail() once it crosses autoMinProfitUsd.
  pos.orders = { parent: cOID, tp: null, trail: `${cOID}-tr` };

  // OUTSIDE REGULAR HOURS A MARKET ORDER IS REJECTED, and a limit without the
  // outsideRTH flag is accepted and then ignored until 09:30 — which looks
  // exactly like a working order that never fills. Pre-market and after-hours
  // entries therefore go as a MARKETABLE LIMIT: priced through the quote far
  // enough to fill, and no further, so a thin book cannot fill it at any price
  // it likes. Inside regular hours a plain market order is still the fastest
  // and the spread is tight enough that it costs nothing to use it.
  const outside = pos.session !== "rth";
  await submit([
    outside
      ? {
          acctId, conid: pos.conid, cOID,
          orderType: "LMT", price: pos.limit,
          side, quantity: pos.qty, tif: "DAY", outsideRTH: true,
        }
      : { acctId, conid: pos.conid, cOID, orderType: "MKT", side, quantity: pos.qty, tif: "DAY" },
  ]);
  void close;
}

/**
 * The same entry at E*TRADE: market in regular hours, a marketable DAY limit
 * in the EXTENDED session outside them (E*TRADE takes nothing else there).
 * E*TRADE has no client order ref to look an order up by later, so the order
 * is tracked by the id E*TRADE hands back.
 */
async function autoPlaceEtrade(pos) {
  const outside = pos.session !== "rth";
  pos.orders = { parent: null, parentId: null, trail: null, trailId: null };
  const r = await etrade.submit({
    symbol: pos.symbol,
    action: pos.dir > 0 ? "BUY" : "SELL_SHORT",
    quantity: pos.qty,
    priceType: outside ? "LIMIT" : "MARKET",
    ...(outside ? { limitPrice: pos.limit } : {}),
    orderTerm: "GOOD_FOR_DAY",
    marketSession: outside ? "EXTENDED" : "REGULAR",
  });
  pos.orders.parent = r.orderId;
  pos.orders.parentId = r.orderId;
  if (!r.verified) {
    log("warn", `AUTO ${pos.symbol}: E*TRADE took order #${r.orderId} but it is not in the order book yet — tracking it by id`);
  }
}

/**
 * Where the protective stop belongs right now, in dollars of profit.
 *
 * Returns null while the trade has not yet earned autoMinProfitUsd — there is
 * deliberately nothing resting before then, so an ordinary wobble after entry
 * cannot end the trade.
 */
function autoTrailLevelUsd(pos) {
  const cfg = state.config;
  const peak = pos.peakPnl || 0;
  if (peak < cfg.autoMinProfitUsd) return null;
  // Small win: give back a fixed amount. Big win: give back a share of it, so
  // a move that keeps going is not clipped by a dollar figure chosen for a
  // much smaller trade.
  const level = peak >= cfg.autoBigProfitUsd
    ? peak * (1 - cfg.autoBigTrailPct / 100)
    : peak - cfg.autoGiveBackUsd;
  // A trail RATCHETS: it may rise, never fall. Without this the switch from
  // the fixed give-back to the percentage one actually loosens protection at
  // the crossover — at a $199 peak the fixed rule protects $159, while the
  // percentage rule at $200 protects only $150. Clamping to the level already
  // reached means a better trade can never end up with a worse stop.
  return Math.max(cfg.autoMinProfitUsd, level, pos.trailLevelUsd || 0);
}

/** The share price that locks in a given dollar profit. */
function autoPriceForProfit(pos, profitUsd) {
  const base = pos.entry ?? pos.ref;
  return round2(base + pos.dir * (profitUsd / pos.qty));
}

/**
 * Keep the protective stop where autoTrailLevelUsd() says it belongs.
 *
 * Called on every manage tick once the position is open. It does nothing at
 * all until the trade has earned autoMinProfitUsd, then places a real
 * broker-held stop and raises it as the high advances. Cancel-and-replace
 * rather than modify: it is the one sequence both brokers support identically,
 * and the window it opens is one tick on a position that is already in profit.
 *
 * The stop is never lowered, so this cannot be used to widen a loss. If the
 * replacement fails after the cancel, trailArmed goes false and the next tick
 * puts a fresh one in.
 */
async function autoTrail(pos, t = et()) {
  if (pos.kind !== "live" || pos.status !== "open" || pos.closing) return;
  const want = autoTrailLevelUsd(pos);
  if (want == null) return;                       // not in profit enough yet

  const price = autoPriceForProfit(pos, want);
  if (posBroker(pos) === "etrade") return autoTrailEtrade(pos, want, price, t);

  // NOT OUTSIDE REGULAR HOURS. IBKR's extended and 23x5 sessions are
  // limit-only: a STP sent then is refused with "invalid order attribute :
  // Outside Regular Trading Hours". Because autoTrail runs on every tick,
  // that refusal repeated every two seconds — a wall of identical errors in
  // the log, and not one of the attempts could ever have worked.
  //
  // Waiting costs the position nothing, which is the point. An IBKR stop does
  // not trigger outside regular hours either, so a stop that cannot be placed
  // until 09:30 would not have fired before 09:30 in any case. The level goes
  // on being tracked from the peak, and the real order goes in at the right
  // price the moment the session opens.
  //
  // A stop already resting from an earlier regular session is GTC and is left
  // exactly where it is: this returns before any cancel.
  if (sessionNow(t) !== "rth") {
    pos.trailLevelUsd = want;
    pos.trailStop = price;
    if (!pos.trailArmed && Date.now() - (pos.trailShutAt || 0) > 30 * 60000) {
      pos.trailShutAt = Date.now();
      log("warn", `AUTO ${pos.symbol}: the profit stop waits for regular hours (09:30 ET) — ` +
        `IBKR takes no stop order before then. Peak +$${(pos.peakPnl || 0).toFixed(0)}, ` +
        `nothing is resting at the broker.`);
    }
    return;
  }

  // Only act when the level actually moves, or nothing is resting yet.
  if (pos.trailArmed && pos.trailStop != null && Math.abs(price - pos.trailStop) < 0.01) return;

  const side = pos.dir > 0 ? "SELL" : "BUY";
  const cOID = `${pos.orders.trail || pos.id + "-tr"}`.slice(0, 36) + String(Date.now() % 1000);

  try {
    if (pos.trailArmed && pos.orders.trailId) {
      await cancelOrder(pos.orders.trailId);
      pos.trailArmed = false;
    }
    const resp = await submit([{
      acctId: gwStatus.account, conid: pos.conid, cOID,
      orderType: "STP", side, quantity: pos.qty, price, tif: "GTC",
      outsideRTH: true,
    }]);
    pos.orders.trail = cOID;
    pos.orders.trailId = Array.isArray(resp) ? resp[0]?.order_id : resp?.order_id;
    pos.trailArmed = true;
    pos.trailStop = price;
    pos.trailLevelUsd = want;
    log("trade",
      `AUTO ${pos.symbol} profit stop → $${price} (locks +$${want.toFixed(0)}, peak +$${(pos.peakPnl || 0).toFixed(0)})`);
    save();
  } catch (e) {
    pos.trailArmed = false;
    log("warn", `AUTO ${pos.symbol} could not set the profit stop at $${price}: ${e.message}`);
  }
}

/**
 * The profit stop at E*TRADE. Same rule, three differences:
 *
 *   - E*TRADE confirms a cancel later (CANCEL_REQUESTED first), and a sell
 *     placed while the old stop still holds the shares is rejected. So the
 *     old stop must be seen CANCELLED before the new one goes in; if it is
 *     not, the old one stays and the move is retried — the profit it locks is
 *     lower, never none.
 *   - every replace is a cancel + preview + place + verify, so the stop moves
 *     at most every 15 s and by at least 5 cents.
 *   - E*TRADE stops trigger in the regular session only.
 *   - and it moves only while E*TRADE itself is open; see below.
 */
async function autoTrailEtrade(pos, want, price, t = et()) {
  // NOT WHILE E*TRADE IS SHUT. The mark-to-market price keeps arriving from
  // IBKR all night, so without this the stop would be chased from 20:00 to
  // 07:00 at a desk that is closed — and a move is a CANCEL followed by a
  // place, so each refused attempt leaves the position with no stop at all
  // until the next one. The stop triggers in regular hours only, so waiting
  // costs nothing: the peak goes on being tracked and the stop catches up to
  // it the moment E*TRADE opens.
  if (!deskSessionNow("etrade", t)) {
    if (!pos.trailArmed && Date.now() - (pos.trailShutAt || 0) > 30 * 60000) {
      pos.trailShutAt = Date.now();
      log("warn", `AUTO ${pos.symbol}: the profit stop waits for E*TRADE to open (${deskOpensAt("etrade", t)} ET) — ` +
        `peak +$${(pos.peakPnl || 0).toFixed(0)}, nothing is resting at the broker`);
    }
    return;
  }
  if (pos.trailArmed && pos.trailStop != null && Math.abs(price - pos.trailStop) < 0.05) return;
  // Every attempt — placed, failed or left waiting on a cancel — stamps trailAt,
  // so a stop E*TRADE keeps refusing is retried every 15 s, not every tick.
  if (pos.trailAt && Date.now() - pos.trailAt < 15000) return;
  const action = pos.dir > 0 ? "SELL" : "BUY_TO_COVER";
  try {
    if (pos.trailArmed && pos.orders.trailId) {
      await etrade.cancel(pos.orders.trailId);
      const old = await etrade.waitFinal(pos.symbol, pos.orders.trailId);
      if (old.status === "Filled") {
        return autoBookClose(pos, old.avgPrice || pos.trailStop || pos.last, `trail +$${(pos.trailLevelUsd || 0).toFixed(0)}`);
      }
      if (old.status === "Working") {
        pos.trailAt = Date.now();
        log("warn", `AUTO ${pos.symbol}: E*TRADE has not confirmed the old stop's cancel — keeping it at $${pos.trailStop}, retrying`);
        return;
      }
      pos.trailArmed = false;
      pos.orders.trailId = null;
    }
    const r = await etrade.submit({
      symbol: pos.symbol,
      action,
      quantity: pos.qty,
      priceType: "STOP",
      stopPrice: price,
      orderTerm: "GOOD_UNTIL_CANCEL",
      marketSession: "REGULAR",
    });
    pos.orders.trail = r.orderId;
    pos.orders.trailId = r.orderId;
    pos.trailArmed = true;
    pos.trailStop = price;
    pos.trailLevelUsd = want;
    pos.trailAt = Date.now();
    log("trade",
      `AUTO ${pos.symbol} E*TRADE profit stop → $${price} (locks +$${want.toFixed(0)}, peak +$${(pos.peakPnl || 0).toFixed(0)}; ` +
      `triggers in regular hours only)`);
    save();
  } catch (e) {
    pos.trailArmed = false;
    pos.trailAt = Date.now();
    log("warn", `AUTO ${pos.symbol} could not set the E*TRADE profit stop at $${price}: ${e.message}`);
  }
}

/** Watch the open auto position: fills, P&L, and the underwater warning. */
/**
 * Walk every desk's open position.
 *
 * Each is managed on its own: a gateway outage at one desk must not stop the
 * other's stop from being raised, and an error in one must not skip the next.
 */
async function autoManage(t = et()) {
  for (const desk of DESKS) {
    const pos = autoPos(desk);
    if (!pos || pos.status === "closed") continue;
    // A paper trade needs nothing live. An E*TRADE position is managed even
    // with IBKR down — its fills, its stop and its close are E*TRADE's, and
    // only the mark-to-market price goes stale.
    const reachable = pos.kind === "paper" || desk === "etrade" || gwStatus.authenticated;
    if (!reachable) continue;
    await autoManageOne(pos, t).catch((e) => log("error", `autoManage ${deskName(desk)}: ${e.message}`));
  }
}

// The clock is PASSED DOWN from the tick rather than read again here. Managing
// a position now turns on what hours its own desk keeps, and a function that
// calls et() for itself cannot be asked what it would do at 02:00 — which is
// the one hour where the two desks disagree most.
async function autoManageOne(pos, t = et()) {
  const cfg = state.config;

  const q = (await snapshot([pos.conid])).get(pos.conid);
  const ib = q && q.last > 0 ? q.last : 0;
  // A live position is priced at E*TRADE, whichever desk holds it: autoMark().
  const px = pos.kind === "live" ? await autoMark(pos, ib, t) : ib;
  if (px > 0) pos.last = px;

  if (pos.kind === "paper") {
    if (pos.status === "open" && q && q.last > 0) {
      const live = round2(pos.dir * (q.last - pos.entry) * pos.qty - costs(pos.qty, pos.entry, q.last, pos.dir, posBroker(pos)));
      pos.peakPnl = Math.max(pos.peakPnl || 0, live);
      const want = autoTrailLevelUsd(pos);
      if (want != null) {
        pos.trailLevelUsd = want;
        pos.trailStop = autoPriceForProfit(pos, want);
        pos.trailArmed = true;
        if (live <= want) return autoClosePos(pos, pos.trailStop, `trail +$${want.toFixed(0)}`);
      }
    }
  } else if (posBroker(pos) === "etrade") {
    if (await autoManageEtrade(pos)) return;
  } else if (pos.closing) {
    // A hand close / kill is in flight. Book it only when IBKR says we are
    // actually out; if the close order came back rejected, say so loudly —
    // the shares are still there and the take-profit has been cancelled.
    const held = await positionQtyOrThrow(pos.conid).catch(() => null);
    if (held !== null && autoHeldQty(pos, held) < 1) {
      return autoBookClose(pos, pos.last, pos.closeWhy || "manual");
    }
    const book = await liveOrders();
    const co = book && (book.get(pos.orders.close) ||
      (book.rows || []).find((o) => Number(o.conid) === pos.conid &&
        o.side === (pos.dir > 0 ? "SELL" : "BUY") && /^market/i.test(o.orderType || "")));
    if (co && ["Cancelled", "Inactive", "Rejected"].includes(co.status)) {
      pos.closing = false;
      pos.orders.close = null;
      log("error", `AUTO ${pos.symbol} close order ${co.status} — STILL OPEN with no exit order. ` +
        `Outside regular hours IBKR rejects MKT; close it with a limit in TWS.`);
      notify.closeFailed(pos, co.status);
      save();
      return;
    }
    // Still working. Nag once a minute so a close that never fills is visible.
    if (Date.now() - (pos.closeSentAt || 0) > 60000) {
      pos.closeSentAt = Date.now();
      log("warn", `AUTO ${pos.symbol} close still unfilled (${pos.closeWhy}) — holding the slot`);
    }
    save();
    return;
  } else {
    const book = await liveOrders();
    if (book) {
      // Same lookup liveStep() uses: the parent by its own cOID, the exit by
      // findChild, which falls back to matching conid/side/type when IBKR has
      // dropped our order_ref.
      const parent = book.get(pos.orders.parent);
      if (parent) pos.orders.parentId = parent.orderId;
      if (pos.status === "pending" && parent) {
        if (parent.status === "Filled") {
          pos.entry = num(parent.avgPrice) || pos.ref;
          pos.status = "open";
          pos.filledAt = Date.now();
          log("trade", `AUTO ${pos.symbol} entry filled @ ${pos.entry}`);
        } else if (["Cancelled", "Inactive"].includes(parent.status)) {
          pos.status = "closed";
          pos.why = `entry ${parent.status}`;
          pos.closed = Date.now();
          setAutoPos(posBroker(pos), null);
          log("warn", `AUTO ${pos.symbol} entry ${parent.status}`);
          save();
          return;
        }
      }
      // The only resting exit is the profit stop, and it exists only once the
      // trade has earned autoMinProfitUsd. Look it up by our own cOID.
      const tr = pos.orders.trail ? book.get(pos.orders.trail) : null;
      if (tr) pos.orders.trailId = tr.orderId;
      if (pos.status === "open" && tr && tr.status === "Filled") {
        const px = num(tr.avgPrice) || pos.trailStop || pos.last;
        return autoBookClose(pos, px, `trail +$${(pos.trailLevelUsd || 0).toFixed(0)}`);
      }
      // A cancelled/rejected stop leaves the profit unprotected — rearm next tick.
      if (tr && ["Cancelled", "Inactive", "Rejected"].includes(tr.status)) {
        pos.trailArmed = false;
      }
      // The broker flattened it — a margin call, a hard-to-borrow recall, or
      // someone closing it in TWS. Treat the position as gone rather than
      // reporting a P&L for shares that are not there.
      if (pos.status === "open") {
        const live = await livePositionQty(pos.conid).catch(() => null);
        if (live !== null && autoHeldQty(pos, live) < 1) {
          return autoBookClose(pos, pos.last, "closed at broker");
        }
      }
    }
  }

  if (pos.status === "open" && pos.entry) {
    pos.pnl = round2(pos.dir * (pos.last - pos.entry) * pos.qty - costs(pos.qty, pos.entry, pos.last, pos.dir, posBroker(pos)));
    // The peak is what the trail hangs from, so it is recorded before anything
    // else can act on it, and it only ever rises.
    pos.peakPnl = Math.max(pos.peakPnl || 0, pos.pnl);
    if (pos.kind === "live") await autoTrail(pos, t);
    const downPct = pos.dir * (pos.last / pos.entry - 1) * -100;
    // Once a day at most, or a losing trade would push every single tick.
    if (downPct >= cfg.autoWarnPct && Date.now() - (state.auto.warnedAt || 0) > 86400000) {
      state.auto.warnedAt = Date.now();
      log("warn", `AUTO ${pos.symbol} down ${downPct.toFixed(1)}% — no stop, blocking new trades`);
      notify.underwater(pos, downPct, exitRule());
    }
  }
  save();
}

/**
 * autoManage() for a position at E*TRADE: a lost entry, the entry fill, the
 * profit stop's fill, a close in flight, and shares that left the account.
 * Returns true when it has dealt with the position and autoManage() should
 * stop there; false lets the P&L and the trail run as usual.
 *
 * The broker is read at most every 5 s — E*TRADE is REST and rate-limited (the
 * price has its own read, see autoMark). An unreadable order book or portfolio
 * concludes NOTHING: empty during a hiccup is not gone.
 */
async function autoManageEtrade(pos) {
  if (Date.now() - (pos.etCheckAt || 0) < 5000) return !!pos.closing || pos.status !== "open";
  pos.etCheckAt = Date.now();

  let book = null;
  try {
    book = await etrade.orders(pos.symbol);
  } catch (e) {
    if (Date.now() - (state.auto.etBookWarnAt || 0) > 5 * 60000) {
      state.auto.etBookWarnAt = Date.now();
      log("warn", `AUTO ${pos.symbol}: cannot read the E*TRADE order book (${e.message}) — concluding nothing`);
    }
  }
  const byId = new Map((book || []).map((o) => [o.id, o]));

  // A hand close / kill is in flight: booked only once E*TRADE shows us out.
  if (pos.closing) {
    const held = await etrade.positionQty(pos.symbol).catch(() => null);
    const co = pos.orders.closeId ? byId.get(String(pos.orders.closeId)) : null;
    if (held !== null && autoHeldQty(pos, held) < 1) {
      await autoBookClose(pos, (co && co.avgPrice) || pos.last, pos.closeWhy || "manual");
      return true;
    }
    if (co && (co.status === "Cancelled" || co.status === "Rejected")) {
      pos.closing = false;
      pos.orders.close = null;
      pos.orders.closeId = null;
      log("error", `AUTO ${pos.symbol} E*TRADE close order ${co.rawStatus} — STILL OPEN with no exit order. ` +
        `Close it on E*TRADE with a limit order.`);
      notify.closeFailed(pos, co.rawStatus);
      save();
      return true;
    }
    if (Date.now() - (pos.closeSentAt || 0) > 60000) {
      pos.closeSentAt = Date.now();
      log("warn", `AUTO ${pos.symbol} close still unfilled at E*TRADE (${pos.closeWhy}) — holding the slot`);
    }
    save();
    return true;
  }
  if (!book) return pos.status !== "open";

  // An entry whose submit errored on the way back: find it, or free the slot
  // once 90 s of clean reads have shown nothing.
  if (pos.status === "pending" && !pos.orders.parentId && pos.lostSubmit) {
    const found = book.find((o) =>
      o.action === pos.lostSubmit.action &&
      (o.placedTime === 0 || o.placedTime >= pos.opened - 5000) &&
      o.status !== "Cancelled" && o.status !== "Rejected");
    if (found) {
      pos.orders.parent = found.id;
      pos.orders.parentId = found.id;
      log("warn", `AUTO ${pos.symbol}: the errored E*TRADE entry did land — order #${found.id}, tracking it`);
      delete pos.lostSubmit;
      notify.entered(pos, exitRule());
      save();
    } else if (Date.now() - pos.lostSubmit.at > 90000) {
      pos.status = "closed";
      pos.why = `submit error: ${pos.lostSubmit.error.slice(0, 60)}`;
      pos.closed = Date.now();
      setAutoPos(posBroker(pos), null);
      log("error", `AUTO ${pos.symbol} E*TRADE entry never reached the order book (${pos.lostSubmit.error}) — slot freed`);
      save();
      return true;
    } else {
      return true;
    }
  }

  // Entry fill. A DAY limit that expires part-filled still leaves shares.
  const parent = pos.orders.parentId ? byId.get(String(pos.orders.parentId)) : null;
  if (pos.status === "pending" && parent) {
    const dead = parent.status === "Cancelled" || parent.status === "Rejected";
    if (parent.status === "Filled" || (dead && parent.filledQty > 0)) {
      pos.entry = parent.avgPrice || pos.ref;
      if (parent.filledQty > 0 && parent.filledQty !== pos.qty) {
        log("warn", `AUTO ${pos.symbol}: E*TRADE filled ${parent.filledQty} of ${pos.qty} — carrying ${parent.filledQty}`);
        pos.qty = parent.filledQty;
      }
      pos.status = "open";
      pos.filledAt = Date.now();
      log("trade", `AUTO ${pos.symbol} entry filled @ ${pos.entry} (E*TRADE)`);
    } else if (dead) {
      pos.status = "closed";
      pos.why = `entry ${parent.rawStatus}`;
      pos.closed = Date.now();
      setAutoPos(posBroker(pos), null);
      log("warn", `AUTO ${pos.symbol} E*TRADE entry ${parent.rawStatus}`);
      save();
      return true;
    }
  }

  // The profit stop filled: out, at its own price.
  const tr = pos.orders.trailId ? byId.get(String(pos.orders.trailId)) : null;
  if (pos.status === "open" && tr && tr.status === "Filled") {
    await autoBookClose(pos, tr.avgPrice || pos.trailStop || pos.last, `trail +$${(pos.trailLevelUsd || 0).toFixed(0)}`);
    return true;
  }
  // Cancelled or rejected from outside (the E*TRADE app, an expiry): the
  // profit is unprotected — autoTrail() puts a new one in.
  if (tr && (tr.status === "Cancelled" || tr.status === "Rejected")) {
    pos.trailArmed = false;
    pos.orders.trailId = null;
    log("warn", `AUTO ${pos.symbol}: E*TRADE profit stop ${tr.rawStatus} — re-arming`);
  }

  // The shares left the account (sold by hand in E*TRADE, a borrow recall).
  // E*TRADE's portfolio can trail an execution by seconds, so flat has to be
  // seen twice, 30 s apart, and not in the first minute after the fill.
  if (pos.status === "open") {
    const live = await etrade.positionQty(pos.symbol).catch(() => null);
    if (live !== null && autoHeldQty(pos, live) < 1) {
      if (!pos.flatSeenAt) pos.flatSeenAt = Date.now();
      else if (Date.now() - pos.flatSeenAt > 30000 && Date.now() - (pos.filledAt || pos.opened) > 60000) {
        await autoBookClose(pos, pos.last, "closed at broker");
        return true;
      }
    } else if (live !== null) {
      pos.flatSeenAt = null;
    }
  }
  return pos.status !== "open";
}

// ---------------------------------------------------------------------------
// What a closed trade made: the broker's fills, not the engine's last quote
// ---------------------------------------------------------------------------
//
// A trade used to be booked out at pos.last — whatever price the engine had
// last been shown. That is a quote, and a quote is not a sale. For a position
// sold by hand at the broker it was not even a recent quote: the E*TRADE desk
// was marked from IBKR's feed, which is delayed and publishes nothing outside
// regular hours. Sales made above the entry were written down below it, and
// the notice, the page and the running total all said "loss" for a trade the
// account had been paid a profit on.
//
// So the result is now read from where it actually happened. Every fill of
// the symbol since the trade's own entry, at the price and fee the broker
// reports, walked at average cost until the shares are gone. When the fills
// cannot be read the old figure still stands in, but it is marked an
// ESTIMATE, the notice waits for the real one, and autoReconcile() keeps
// asking until the broker answers.

/** IBKR's executions since `sinceMs`, oldest first, shaped like etrade.fills(). */
async function ibkrFills(sinceMs) {
  // `days` reaches back past today; the plain route is the current day only.
  const rows = await gw("/iserver/account/trades?days=7");
  if (!Array.isArray(rows)) throw new Error("IBKR executions unreadable");
  return rows
    .map((r) => ({
      id: String(r.execution_id || ""),
      ref: r.order_ref || null,
      conid: Number(r.conid),
      symbol: String(r.symbol || "").toUpperCase(),
      t: Number(r.trade_time_r) || 0,
      side: String(r.side || "").toUpperCase().startsWith("B") ? "B" : "S",
      qty: Math.abs(num(r.size)),
      px: num(r.price),
      fee: Math.abs(num(r.commission)),
      // IBKR drops the commission off an execution after a day or so. A
      // missing figure is not a free trade: the caller prices it instead.
      feeKnown: r.commission !== undefined && r.commission !== null && String(r.commission).trim() !== "",
    }))
    .filter((f) => f.qty > 0 && f.px > 0 && f.t >= (sinceMs || 0) - 60000)
    .sort((a, b) => a.t - b.t);
}

/**
 * One trade's result from the fills that made it. Pure: fills in, figures out.
 *
 * It starts at the trade's own entry order and walks forward at average cost
 * until the shares are gone. Shares bought by hand along the way belong to the
 * same position — the broker keeps ONE average for a symbol, and the sale that
 * ends it sells them all — so they are part of the result. A sale of more than
 * is held counts only up to what is held.
 *
 * Returns null when the entry is not among the fills; `flat: false` when the
 * fills do not yet account for every share (a read that is behind the tape).
 */
function settleWalk(pos, fills) {
  const openSide = pos.dir > 0 ? "B" : "S";
  const o = pos.orders || {};
  let start = fills.findIndex((f) =>
    (f.id && o.parentId && f.id === String(o.parentId)) || (f.ref && o.parent && f.ref === String(o.parent)));
  if (start < 0) start = fills.findIndex((f) => f.side === openSide && f.t >= (pos.opened || 0) - 5000);
  if (start < 0) return null;

  const dir = pos.dir > 0 ? 1 : -1;
  let held = 0, cost = 0, gross = 0, fees = 0, feesKnown = true;
  let inQty = 0, outQty = 0, outVal = 0, endAt = 0, flat = false;
  for (let i = start; i < fills.length; i++) {
    const f = fills[i];
    if (f.side === openSide) {
      held += f.qty;
      cost += f.qty * f.px;
      inQty += f.qty;
      fees += f.fee || 0;
      if (!f.feeKnown) feesKnown = false;
      continue;
    }
    const q = Math.min(f.qty, held);
    if (!(q > 0)) continue;
    const avg = cost / held;
    gross += dir * (f.px - avg) * q;
    cost -= avg * q;
    held -= q;
    outQty += q;
    outVal += q * f.px;
    fees += (f.fee || 0) * (q / f.qty);
    if (!f.feeKnown) feesKnown = false;
    endAt = f.t;
    if (held < 0.5) { flat = true; break; }
  }
  if (!(outQty > 0)) return { flat: false };
  return { flat, exit: outVal / outQty, gross, fees, feesKnown, inQty, outQty, endAt };
}

/**
 * Put a trade's IBKR executions by, on the trade itself, and return them all.
 *
 * IBKR lists seven days and no more. A trade held longer than that has lost
 * its own entry by the time it is sold, and its result could only ever be an
 * estimate. The commission goes sooner still, a day after the fill. So what
 * IBKR says while the trade is open is kept: one row per execution, and of two
 * readings of one execution the one that still carries its commission.
 */
function keepFills(pos, rows) {
  const by = new Map((pos.fills || []).map((f) => [f.id, f]));
  for (const f of rows) {
    if (f.conid !== Number(pos.conid) || f.t < (pos.opened || 0) - 60000) continue;
    const had = by.get(f.id);
    if (!had || (f.feeKnown && !had.feeKnown)) by.set(f.id, f);
  }
  pos.fills = [...by.values()].sort((a, b) => a.t - b.t);
  return pos.fills;
}

/** This position's result as its own broker reports it, or null. */
async function autoBrokerResult(pos) {
  const since = (pos.opened || Date.now()) - 60000;
  if (posBroker(pos) === "etrade") return settleWalk(pos, await etrade.fills(pos.symbol, since));
  return settleWalk(pos, keepFills(pos, await ibkrFills(since)));
}

/** Write a result read from the broker onto a position. */
function applySettle(pos, res) {
  // The broker's fee when it gave one. IBKR's goes missing after a day, and
  // then the commission is worked out rather than left at nothing.
  const fees = res.feesKnown ? res.fees : costs(res.outQty, pos.entry ?? pos.ref, res.exit, pos.dir, posBroker(pos));
  pos.exit = round4(res.exit);
  pos.last = pos.exit;
  pos.fees = round2(fees);
  pos.pnl = round2(res.gross - fees);
  pos.settled = "broker";
  pos.soldQty = Math.round(res.outQty);
  // Shares that joined the position after the engine's own entry.
  pos.addedQty = Math.max(0, Math.round(res.inQty - pos.qty));
  if (res.endAt) pos.exitAt = res.endAt;
  delete pos.fills;                    // they have said what they had to say
}

const signedUsd = (v) => `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}`;

// Trades being booked out right now, by id. In memory only: a restart in the
// middle of a booking simply finds the position still open and books it then.
const booking = new Set();

/**
 * Book a LIVE position out: ask the broker what it sold for first. `px` is
 * only what stands in when the broker cannot be read.
 *
 * Asking takes a moment, and the Close button does not wait for the trading
 * loop: both can find the same position gone and come here with it. The second
 * one leaves it to the first, or the trade would be in the books twice.
 */
async function autoBookClose(pos, px, why) {
  if (pos.status === "closed" || booking.has(pos.id)) return;
  booking.add(pos.id);
  try {
    let res = null;
    if (pos.kind === "live") {
      res = await autoBrokerResult(pos).catch((e) => {
        log("warn", `AUTO ${pos.symbol}: cannot read the ${deskName(posBroker(pos))} fills yet (${e.message}) — booking an estimate, to be corrected`);
        return null;
      });
    }
    autoClosePos(pos, px, why, res && res.flat ? res : null);
  } finally {
    booking.delete(pos.id);
  }
}

function autoClosePos(pos, px, why, res = null) {
  if (pos.status === "closed") return;
  pos.why = why;
  pos.status = "closed";
  pos.closed = Date.now();
  if (res) {
    applySettle(pos, res);
  } else {
    pos.exit = round2(px);
    pos.last = pos.exit;
    pos.pnl = round2(pos.dir * (pos.exit - (pos.entry ?? pos.ref)) * pos.qty - costs(pos.qty, pos.entry ?? pos.ref, pos.exit, pos.dir, posBroker(pos)));
    // A practice trade has no broker to ask, so its figure IS the result. A
    // live one booked from a quote is an estimate until the fills are read.
    pos.settled = pos.kind === "live" ? "estimate" : "paper";
  }
  state.auto.closed.unshift(pos);
  state.auto.closed = state.auto.closed.slice(0, 200);
  // Only its own slot: never one a newer trade has taken since.
  if (autoPos(posBroker(pos)) === pos) setAutoPos(posBroker(pos), null);
  state.auto.warnedAt = 0;
  const note = pos.settled === "broker"
    ? ` — ${deskName(posBroker(pos))}'s own fill${pos.addedQty ? `, ${pos.addedQty} shares added by hand included` : ""}`
    : pos.settled === "estimate" ? " — ESTIMATE from the last quote, the broker's fill is not read yet" : "";
  log("trade", `AUTO ${pos.symbol} closed (${why}) @ ${pos.exit} → ${signedUsd(pos.pnl)}${note}`);
  // An estimate is not sent out as a result. The notice waits for the real
  // figure; autoReconcile() sends it, or the estimate — labelled — if the
  // broker stays unreadable for three minutes.
  if (pos.settled === "estimate") pos.notifyPending = Date.now();
  else notify.exited(pos);
  save();
}

/**
 * Put the broker's figure on every closed trade that is still an estimate.
 *
 * Runs beside the trading loop, never inside it: reading two order books must
 * not hold up managing an open position. One read per desk covers every
 * waiting trade. It also repairs the trades booked before this existed — they
 * carry no `settled` mark, so they are asked about once like any other.
 *
 * The same read puts by the executions of the trade that is OPEN at IBKR,
 * every ten minutes: see keepFills().
 */
let settleBusy = false;
let settleAt = 0;
const SETTLE_EVERY_MS = 20000;
const KEEP_FILLS_EVERY_MS = 10 * 60000;
const IBKR_FILL_REACH_MS = 6.5 * 86400000; // /trades?days=7 goes no further back
async function autoReconcile(force = false) {
  if (settleBusy || (!force && Date.now() - settleAt < SETTLE_EVERY_MS)) return 0;
  const waiting = state.auto.closed.filter((p) => p.kind === "live" && p.settled !== "broker" && !p.settleDone);
  const held = autoPos("ibkr");
  const keep = held && held.kind === "live" && held.status === "open" &&
    Date.now() - (held.fillsAt || 0) > KEEP_FILLS_EVERY_MS ? held : null;
  if (!waiting.length && !keep) return 0;
  settleBusy = true;
  settleAt = Date.now();
  let fixed = 0;
  try {
    for (const desk of DESKS) {
      const mine = waiting.filter((p) => posBroker(p) === desk);
      const open = desk === "ibkr" ? keep : null;
      if (!mine.length && !open) continue;
      const readable = desk === "etrade" ? !!etradeSeen.connected : !!gwStatus.authenticated;
      let fills = null;
      if (readable) {
        const since = Math.min(...(open ? [...mine, open] : mine).map((p) => p.opened || p.closed || Date.now())) - 60000;
        try {
          fills = desk === "etrade" ? await etrade.fills(null, since) : await ibkrFills(since);
        } catch (_) {
          fills = null;
        }
        // An empty IBKR list is what a session flap looks like. It is not
        // "nothing traded", and it does not use up a trade's attempts.
        if (desk === "ibkr" && fills && !fills.length) fills = null;
      }
      if (open && fills && open.status === "open") { keepFills(open, fills); open.fillsAt = Date.now(); }
      for (const p of mine) {
        // What was put by while the trade was open counts even when IBKR has
        // nothing to say at the moment.
        const own = desk === "etrade"
          ? fills && fills.filter((f) => f.symbol === String(p.symbol || "").toUpperCase())
          : fills || (p.fills && p.fills.length) ? keepFills(p, fills || []) : null;
        if (own) {
          const res = settleWalk(p, own);
          if (fills) p.settleTries = (p.settleTries || 0) + 1;
          if (res && res.flat) {
            const was = p.pnl;
            applySettle(p, res);
            fixed++;
            if (Math.abs(was - p.pnl) >= 0.01) {
              log("info", `AUTO ${p.symbol}: ${deskName(desk)}'s fills read — sold @ ${p.exit}, ${signedUsd(p.pnl)} (was booked ${signedUsd(was)} from a quote)`);
            }
            if (p.notifyPending) { p.notifyPending = 0; notify.exited(p); }
            continue;
          }
          // Past the broker's reach, or asked many times with a readable book:
          // the estimate is all there will ever be, and it stays marked as one.
          const old = Date.now() - (p.closed || 0);
          if (fills && ((desk === "ibkr" && old > IBKR_FILL_REACH_MS) || (p.settleTries >= 30 && old > 10 * 60000))) {
            p.settleDone = true;
            p.settled = "estimate";
            delete p.fills;
          }
        }
        if (p.notifyPending && Date.now() - p.notifyPending > 180000) {
          p.notifyPending = 0;
          p.settled = "estimate";
          notify.exited(p);
        }
      }
    }
  } finally {
    settleBusy = false;
  }
  save();
  return fixed;
}

/**
 * Is this E*TRADE quote's price a trade of the session that is running?
 *
 * `last` is the last trade of whichever session E*TRADE is quoting, and at the
 * edges that is not the one on the clock. At 09:30:00 it is yesterday's close
 * until the first trade of the morning prints. `since` is when the last price
 * that counted was traded: after the bell the regular close is still the last
 * trade there is, but not once something has traded after it.
 */
function quoteIsNow(q, session, t, since = 0) {
  const at = q.t > 0 ? et(new Date(q.t)) : null;
  if (at && at.key !== t.key) return false;                    // another day's trade
  if (q.extendedHours) return session !== "rth";
  if (session === "rth") return !at || at.min >= RTH_OPEN_MIN;
  return session === "post" && !!at && q.t >= since;
}

/**
 * What a live position is worth now: the stock's last trade, as E*TRADE
 * reports it, at BOTH desks. 0 when there is no price at all.
 *
 * It was IBKR's snapshot. IBKR serves this account delayed data, so that price
 * is a quarter of an hour old in regular hours and mostly stands still outside
 * them. The open P&L on the page was that far behind the broker's own screen,
 * and the profit stop was worked out from it: a gain that was there fifteen
 * minutes ago asks for a stop above where the stock is now — refused at
 * E*TRADE, and at IBKR a sale on the spot. E*TRADE's quote is live, and a
 * share is the same share at either desk.
 *
 * When E*TRADE has no trade of this session to show, the last price that did
 * count stands: for ten minutes while it answers, for one while it does not.
 * After that, and while E*TRADE is shut, IBKR's price takes over — once it has
 * MOVED. An IBKR price that has not changed since is the old close, not news,
 * and marking a trade at it invents a loss, or a peak the stop would then hang
 * from for good.
 */
const MARK_EVERY_MS = 4000;
const MARK_QUIET_MS = 10 * 60000;
async function autoMark(pos, ib, t) {
  const session = deskSessionNow("etrade", t);
  const began = pos.filledAt || pos.opened || 0;
  // Nothing read yet: what the trade itself was entered at is the last price.
  if (!(pos.etLast > 0) && Date.now() - began < MARK_QUIET_MS) {
    pos.etLast = pos.entry || pos.ref;
    pos.etLastAt = pos.etTradeAt = began;
    pos.ibSeen = pos.ibSeen || ib;
  }
  const ask = session && (posBroker(pos) === "etrade" || etradeSeen.connected);
  if (ask && Date.now() - (pos.etMarkAt || 0) >= MARK_EVERY_MS) {
    pos.etMarkAt = Date.now();
    try {
      const q = (await etrade.quotes([pos.symbol], 4000)).get(String(pos.symbol || "").toUpperCase());
      if (q) pos.etSeenAt = Date.now();
      if (q && q.last > 0 && quoteIsNow(q, session, t, pos.etTradeAt || 0)) {
        pos.etLast = q.last;
        pos.etLastAt = Date.now();
        // An extended-hours price is newer than any regular one, whatever stamp
        // it came with: from here on the regular close is old.
        pos.etTradeAt = q.extendedHours ? Date.now() : q.t || Date.now();
        pos.ibSeen = ib || pos.ibSeen || 0;
      }
    } catch (_) {
      // Asked again in half a minute, not in four seconds: a proxy that is
      // hanging must not be waited on every pass.
      pos.etMarkAt = Date.now() + 26000;
    }
  }
  if (pos.etLast > 0) {
    const age = Date.now() - (pos.etLastAt || 0);
    const answers = Date.now() - (pos.etSeenAt || 0) < 60000;
    const hold = answers ? MARK_QUIET_MS : pos.etSeenAt ? 60000 : 0;
    if (session && age < hold) return pos.etLast;
    if (!(ib > 0) || ib === pos.ibSeen) return pos.etLast;
    pos.ibSeen = 0;                    // IBKR has moved: its price is news from here on
  }
  return ib;
}

/** What gets a trade out, for the notices: there is no price target any more. */
const exitRule = () => ({ minProfitUsd: state.config.autoMinProfitUsd });

/**
 * Close the auto position by hand — the only loss exit this design has.
 *
 * Sending the close order is NOT the same as being out. Outside regular hours
 * IBKR rejects MKT (the 23x5 night book takes limit orders only), and a
 * rejected close with the take-profit already cancelled would leave the shares
 * sitting there unprotected. So this marks the position `closing` and leaves
 * it open; autoManage() books it only once IBKR reports the account flat. A
 * `closing` position still fails autoFlat(), so no second trade can open while
 * a close is unconfirmed.
 */
/**
 * Close one desk's position by hand. With no stop loss this is the only exit
 * from a loser, so it names its desk rather than guessing: closing "the"
 * position when two are open would be a coin flip with real money.
 */
async function autoCloseManual(why = "manual", desk, t = et()) {
  if (desk === undefined) {
    const open = autoOpenPositions();
    if (!open.length) throw new Error("No open auto position");
    if (open.length > 1) {
      throw new Error(`Two positions are open (${open.map((o) => `${deskName(posBroker(o))} ${o.symbol}`).join(", ")}) — say which desk to close`);
    }
    desk = posBroker(open[0]);
  }
  if (!DESKS.includes(desk)) throw new Error(`Unknown desk ${desk}`);
  const pos = autoPos(desk);
  if (!pos || pos.status === "closed") throw new Error(`No open auto position at ${deskName(desk)}`);
  if (pos.closing || closeSending.has(pos.id)) throw new Error(`Close already sent for ${pos.symbol} — waiting for the fill`);

  if (pos.kind === "paper") { autoClosePos(pos, pos.last, why); return pos; }
  // `closing` goes up only once the broker has the order, and getting there
  // takes several reads. A second press in that gap would send a second sell
  // for shares the first has already sold.
  closeSending.add(pos.id);
  try {
    return posBroker(pos) === "etrade" ? await autoCloseEtrade(pos, why, t) : await autoCloseIbkr(pos, why, t);
  } finally {
    closeSending.delete(pos.id);
  }
}
const closeSending = new Set();

/** autoCloseManual() at IBKR. */
async function autoCloseIbkr(pos, why, t) {

  // Read the real quantity BEFORE cancelling anything: if the gateway cannot
  // be reached we must not strip the exit order off a live position.
  let acctQty;
  try {
    acctQty = await positionQtyOrThrow(pos.conid);
  } catch (e) {
    throw new Error(`Cannot read the ${pos.symbol} position at IBKR (${e.message}) — not closing blind`);
  }

  // The account figure covers EVERY share of this symbol — the day engine's,
  // the ones bought by hand, and auto's. Closing acctQty would liquidate those
  // other holdings too. Auto sells back only what auto bought: its own size,
  // and never more than is actually there to sell.
  const mine = Math.abs(acctQty) - Math.abs(pos.qtyBefore || 0);
  const sellQty = Math.min(pos.qty, Math.max(0, Math.round(mine)));

  // Price the exit BEFORE anything is cancelled.
  //
  // Outside regular hours IBKR rejects a market order, so the close has to be
  // a marketable limit — and a limit needs a price. Without a quote there was
  // a fallback to MKT, which outside RTH is an order that cannot fill, sent
  // AFTER the protective stop has already been cancelled: the one sequence
  // that leaves a live position with no exit order of any kind.
  //
  // So the refusal happens here, while the stop is still resting. Not closing
  // is a bad outcome; not closing AND having thrown the stop away is a worse
  // one, and it is the one that used to happen.
  const outside = sessionNow(t) !== "rth";
  const ref = pos.last > 0 ? pos.last : pos.entry || pos.ref;
  if (outside && !(ref > 0)) {
    throw new Error(
      `No quote for ${pos.symbol}, and outside regular hours IBKR takes no market order — ` +
      `nothing was cancelled and the profit stop is still in place. Try again when a quote ` +
      `returns, or close it with a limit in TWS.`
    );
  }

  if (pos.orders.trailId || pos.orders.trail) await cancelOrder(pos.orders.trailId || pos.orders.trail);
  if (pos.orders.tpId || pos.orders.tp) await cancelOrder(pos.orders.tpId || pos.orders.tp);
  if (pos.status === "pending" && (pos.orders.parentId || pos.orders.parent)) {
    await cancelOrder(pos.orders.parentId || pos.orders.parent);
  }

  if (sellQty < 1) { await autoBookClose(pos, pos.last, why); return pos; }
  if (sellQty < pos.qty) {
    log("warn", `AUTO ${pos.symbol}: only ${sellQty} of ${pos.qty} shares still held — closing that much`);
  }

  const cOID = `${pos.id}x${Date.now() % 100000}`.slice(0, 40);
  // Same rule as the entry: outside regular hours every order is a marketable
  // limit carrying the outside-RTH flag. `outside` and `ref` were settled
  // above, before the cancels, so by here a limit price is guaranteed to
  // exist whenever one is needed.
  const side = pos.dir > 0 ? "SELL" : "BUY";
  const limit = round2(ref * (1 - pos.dir * state.config.autoLimitSlipPct / 100));
  await submit([
    outside
      ? {
          acctId: gwStatus.account, conid: pos.conid, cOID,
          orderType: "LMT", price: limit,
          side, quantity: sellQty, tif: "DAY", outsideRTH: true,
        }
      : {
          acctId: gwStatus.account, conid: pos.conid, cOID, orderType: "MKT",
          side, quantity: sellQty, tif: "DAY",
        },
  ]);
  pos.closeLimit = outside ? limit : null;
  pos.closing = true;
  pos.closeWhy = why;
  pos.orders.close = cOID;
  pos.closeSentAt = Date.now();
  log("warn", `AUTO ${pos.symbol} close order sent (${why}) — position stays open until IBKR confirms`);
  save();
  return pos;
}

/**
 * autoCloseManual() at E*TRADE. The same rules — read the real quantity first,
 * sell back only auto's own shares, stay `closing` until the account is flat —
 * plus one of E*TRADE's: a resting stop holds the shares, and a sell placed
 * against them is rejected. So the stop (and a still-working entry) must be
 * seen CANCELLED before the close goes in; if E*TRADE has not confirmed it,
 * this throws and leaves the stop where it is rather than closing half-blind.
 */
async function autoCloseEtrade(pos, why, t = et()) {
  let acctQty;
  try {
    acctQty = await etrade.positionQty(pos.symbol);
  } catch (e) {
    throw new Error(`Cannot read the ${pos.symbol} position at E*TRADE (${e.message}) — not closing blind`);
  }

  const toCancel = [pos.orders.trailId, pos.status === "pending" ? pos.orders.parentId : null].filter(Boolean);
  for (const id of toCancel) {
    await etrade.cancel(id).catch((e) => log("warn", `E*TRADE cancel #${id}: ${e.message}`));
    const o = await etrade.waitFinal(pos.symbol, id);
    if (o.status === "Working") {
      throw new Error(`E*TRADE has not confirmed cancelling order #${id} yet — try the close again in a few seconds`);
    }
    if (String(id) === String(pos.orders.trailId)) {
      pos.orders.trailId = null;
      pos.trailArmed = false;
      if (o.status === "Filled") {
        // The profit stop beat us to it: already out, at its price.
        await autoBookClose(pos, o.avgPrice || pos.trailStop || pos.last, `trail +$${(pos.trailLevelUsd || 0).toFixed(0)}`);
        return pos;
      }
    } else if (o.filledQty > 0 && pos.status === "pending") {
      pos.entry = o.avgPrice || pos.ref;
      pos.qty = o.filledQty;
      pos.status = "open";
      pos.filledAt = Date.now();
    }
  }
  if (toCancel.length) {
    // What is held may have changed while the cancels settled (an entry that
    // filled at the last moment). If the re-read fails, the first one stands.
    acctQty = await etrade.positionQty(pos.symbol).catch(() => acctQty);
  }

  const mine = Math.abs(acctQty) - Math.abs(pos.qtyBefore || 0);
  const sellQty = Math.min(pos.qty, Math.max(0, Math.round(mine)));
  if (sellQty < 1) { await autoBookClose(pos, pos.last, why); return pos; }
  if (sellQty < pos.qty) {
    log("warn", `AUTO ${pos.symbol}: only ${sellQty} of ${pos.qty} shares still held at E*TRADE — closing that much`);
  }

  // Extended hours at E*TRADE take DAY limits only; in regular hours, or when
  // E*TRADE is shut, a market order (queued for its next regular session).
  // deskSessionNow is E*TRADE's own clock, so the night — IBKR's alone — comes
  // back null here and is treated as shut, which is what it is at this desk.
  const s = deskSessionNow("etrade", t);
  const extended = s === "pre" || s === "post";
  const ref = pos.last > 0 ? pos.last : pos.entry || pos.ref;
  const limit = round2(ref * (1 - pos.dir * state.config.autoLimitSlipPct / 100));
  const useLimit = extended && ref > 0;
  const r = await etrade.submit({
    symbol: pos.symbol,
    action: pos.dir > 0 ? "SELL" : "BUY_TO_COVER",
    quantity: sellQty,
    priceType: useLimit ? "LIMIT" : "MARKET",
    ...(useLimit ? { limitPrice: limit } : {}),
    orderTerm: "GOOD_FOR_DAY",
    marketSession: useLimit ? "EXTENDED" : "REGULAR",
  });
  pos.orders.close = r.orderId;
  pos.orders.closeId = r.orderId;
  pos.closeLimit = useLimit ? limit : null;
  pos.closing = true;
  pos.closeWhy = why;
  pos.closeSentAt = Date.now();
  log("warn",
    `AUTO ${pos.symbol} E*TRADE close order #${r.orderId} sent (${why}` +
    `${useLimit ? `, limit $${limit} in extended hours` : s === "rth" ? ", market" : ", market — queued for the next regular session"}` +
    `) — position stays open until E*TRADE confirms`);
  save();
  return pos;
}

/** One position, dressed for the page. */
function autoPosView(pos) {
  if (!pos) return null;
  const { fills, ...rest } = pos;      // the executions put by are for the books, not the page
  return {
    ...rest,
    heldDays: Math.max(0, Math.round((Date.now() - pos.opened) / 86400000)),
    downPct: pos.entry ? round2(pos.dir * (pos.last / pos.entry - 1) * -100) : 0,
  };
}

// The clock is an argument so the per-desk hours below can be ASKED about an
// hour other than this one — which is how they are tested, and the only way a
// difference that only shows up at 02:00 can be checked at all.
function autoStatus(nowEt = et()) {
  // Walked once: this status is polled by every open page, several times a
  // minute, and it reads the whole closed list.
  const coolingWhy = autoCoolingReasons(nowEt);
  // `pos` is kept for clients that still read a single position — the Flutter
  // app, and anything else written before the desks became independent. It is
  // whichever one is open, or the first of two. Everything current reads
  // `positions` and `desks` instead.
  const open = autoOpenPositions();
  const pos = open[0] || null;
  const cfg = state.config;
  const closed = state.auto.closed;
  const wins = closed.filter((p) => p.pnl > 0).length;
  return {
    enabled: !!cfg.autoEnabled,
    disarmedOnBoot: !!state.autoDisarmedOnBoot,
    fundsPct: cfg.autoFundsPct,
    maxNotionalUsd: cfg.autoMaxNotionalUsd,
    minProfitUsd: cfg.autoMinProfitUsd,
    giveBackUsd: cfg.autoGiveBackUsd,
    bigProfitUsd: cfg.autoBigProfitUsd,
    bigTrailPct: cfg.autoBigTrailPct,
    // Stated so no UI has to guess which money a trade spends.
    sizing: cfg.autoUseMargin ? "margin" : "cash-only",
    // Where new trades go. Both desks can be on at once and each carries its
    // own position, so this is a list — `broker` is the legacy single answer.
    broker: autoDesk(),
    // When the switch was last turned on, so the page can run a clock on it.
    // Null while it is off, and after a restart, which always disarms.
    armedAt: cfg.autoEnabled ? state.auto.armedAt || null : null,
    desks: DESKS.map((d) => ({
      id: d,
      name: deskName(d),
      enabled: autoEnabledDesks().includes(d),
      flat: autoFlat(d),
      // THIS DESK'S OWN CLOCK, so a page never has to work out from one market
      // session which desks it applies to. IBKR runs the 23x5 night and opens
      // pre-market at 04:00; E*TRADE does neither.
      session: deskSessionNow(d, nowEt),           // "night"|"pre"|"rth"|"post"|null
      opens: deskOpensAt(d, nowEt),                // "HH:MM" while it is shut
      hours: deskHours(d).window,                  // the whole week, in one string
      tradable: !!autoDeskSession(d, nowEt),       // open AND the session is switched on
      position: autoPosView(autoPos(d)),
      note: autoNote(d),   // { text, at } — what this desk is doing right now
    })),
    etrade: {
      state: etradeSeen.state,
      connected: !!etradeSeen.connected,
      engineAccess: etrade.hasToken(),   // the server-to-server token is installed
    },
    paper: !!cfg.autoPaper,  // AUTO runs for real unless this is set
    paperNotionalUsd: cfg.autoPaperNotionalUsd,
    live: autoLive(),
    minEquityUsd: cfg.minEquityUsd,   // 0 = no floor; the broker still enforces PDT
    pdtLine: LIVE_MIN_EQUITY,
    longOnly: !state.config.autoAllowShorts,
    useMargin: !!state.config.autoUseMargin,
    allowLongs: !!state.config.autoAllowLongs,
    allowShorts: !!state.config.autoAllowShorts,
    // Shorting can be on and still standing down, because a long is held.
    // Two different facts, and a page that shows only the switch would say
    // "shorts ON" through an afternoon in which no short could open.
    shortReady: autoShortAllowedNow(),
    reentryMinutes: cfg.autoReentryMinutes,
    symbolCooldownMin: cfg.autoSymbolCooldownMin,
    // How many times one name may be entered in a day, and why each name
    // currently on the list is on it: "lost" | "count" | "waiting".
    maxEntriesPerDay: cfg.autoMaxEntriesPerDay,
    coolingWhy: Object.fromEntries(coolingWhy),
    // What is sitting out right now, so the page can say why a name that is
    // clearly top of the scan is not being bought.
    cooling: [...coolingWhy.keys()],
    // When it may trade, and what it hunts for. The page shows these rather
    // than the old 09:36 / 09:45 / 15:55 schedule, which AUTO no longer uses.
    premarket: !!cfg.autoPremarket,
    afterHours: !!cfg.autoAfterHours,
    overnight: !!cfg.autoOvernight,
    minMovePct: cfg.autoMinMovePct,
    maxSpreadPct: cfg.autoMaxSpreadPct,
    limitSlipPct: cfg.autoLimitSlipPct,
    // The last pass of AUTO's own scan: what it looked at and what stood out.
    lastScan: state.auto.lastScan || null,
    stopLoss: null,          // stated explicitly so no UI can imply one exists
    flat: autoFlat(),
    closing: !!pos?.closing, // a hand close is sent but not confirmed filled
    position: autoPosView(pos),
    positions: {
      ibkr: autoPosView(autoPos("ibkr")),
      etrade: autoPosView(autoPos("etrade")),
    },
    closed: closed.slice(0, 50).map(({ fills, ...p }) => p),
    trades: closed.length,
    wins,
    losses: closed.length - wins,
    realized: round2(closed.reduce((a, p) => a + p.pnl, 0)),
    // How many of those results are the engine's estimate, not the broker's
    // own fills — so a page can say so instead of printing them as fact.
    estimated: closed.filter((p) => p.kind === "live" && p.settled !== "broker").length,
  };
}

// ---------------------------------------------------------------------------
// Main clock
// ---------------------------------------------------------------------------
let ticking = false;
let lastGwCheck = 0;
let lastEtCheck = 0;
let etradeSeen = { state: "UNKNOWN", connected: false };
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const t = et();
    rollDay(t);
    const day = state.day;
    // The whole US session now, not the regular one: AUTO trades pre-market
    // and after-hours, so the loop has to be awake for them.
    const session = sessionNow(t);
    const marketWindow = !!session;
    if (Date.now() - lastGwCheck > (marketWindow ? 20000 : 120000)) { lastGwCheck = Date.now(); await checkGateway(); }
    if (Date.now() - lastEtCheck > (marketWindow ? 20000 : 120000)) { lastEtCheck = Date.now(); etradeSeen = await etrade.status(true); }
    // Closed trades still booked from a quote: ask the brokers. Not awaited —
    // an open position is never kept waiting on a bookkeeping read.
    autoReconcile().catch((e) => log("error", `autoReconcile: ${e.message}`));
    // Say where each desk stands first — this pass may stop right here, and
    // "closed" is precisely when someone checks whether the thing is alive.
    autoSayState(t);
    if (!marketWindow) {
      day.phase = "closed";
      return;
    }
    day.session = session;
    day.phase = session === "pre" ? "premarket" : session === "post" ? "afterhours" : "open";

    // MANAGE FIRST, ALWAYS. An open position is money at risk; finding the
    // next trade is not. If one of them has to be skipped because the gateway
    // is slow, it must never be this one. autoManage decides per desk whether
    // that desk is reachable, so there is nothing to gate out here.
    await autoManage(t).catch((e) => log("error", `autoManage: ${e.message}`));
    // Then look for an entry. autoDecide re-checks the session, the arm switch
    // and the re-entry spacing for itself, so this stays one call.
    if (gwStatus.authenticated) {
      await autoDecide(t).catch((e) => log("error", `autoDecide: ${e.message}`));
    }

    // THE OPENING-BELL ENGINE IS DORMANT.
    //
    // It is the strategy this process was built around: scan at 09:36, enter
    // on the 15-minute range at 09:45, flatten at 15:55. AUTO replaced it —
    // it has its own scan, it runs every session, and it is the only thing on
    // the Engine page now. The code below is left in place rather than torn
    // out of a process that is holding real positions, but nothing reaches it
    // while mode is "off", which is where it stays and where it comes back up
    // after every restart.
    if (state.mode !== "off") {
      const flatMin = flatMinFor(t.key);
      if (t.min < SCAN_MIN) { /* before the first complete bar */ }
      else if (t.min < ENTRY_MIN) {
        if (!day.scanned && gwStatus.authenticated) await scan();
      } else if (!day.decided && t.min < ENTRY_LAST_MIN) {
        if (!day.scanned && gwStatus.authenticated) await scan();
        if (day.scanned && gwStatus.authenticated) await decide();
      } else if (t.min < flatMin) {
        if (!day.decided) {
          day.decided = true;
          log("warn", "missed the 09:45 window (gateway down or engine started late) — no entries today");
        }
        if (gwStatus.authenticated) await manage();
      } else if (!day.flattened) {
        // Retried every tick until nothing is left open: brackets are DAY
        // orders, so a position that survives 16:00 would sit unprotected.
        if (gwStatus.authenticated || day.positions.every((p) => p.kind === "paper")) await flattenAll("eod");
        day.flattened = !day.positions.some((p) => p.status === "open" || p.status === "pending");
        if (day.flattened) writeJournal(day);
        else if (t.min >= 16 * 60 && !day.flattenWarned) {
          day.flattenWarned = true;
          log("error", "EOD flatten incomplete — check IBKR positions by hand");
        }
      }
    }
  } catch (e) {
    log("error", `tick: ${e.message}`);
  } finally {
    ticking = false;
  }
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------
const tokenCache = new Map(); // token -> {email, until}
async function authEmail(req) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) return null;
  const c = tokenCache.get(token);
  if (c && c.until > Date.now()) return c.email;
  if (!SUPABASE_URL || !SUPABASE_ANON) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (!r || !r.ok) return null;
  const u = await r.json().catch(() => ({}));
  const email = (u.email || "").toLowerCase();
  tokenCache.set(token, { email, until: Date.now() + 60_000 });
  if (tokenCache.size > 200) tokenCache.delete(tokenCache.keys().next().value);
  return email;
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = "";
    req.on("data", (d) => { s += d; if (s.length > 1e5) req.destroy(); });
    req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } });
  });
}

function status() {
  const day = state.day || newDay(et().key);
  const open = day.positions.filter((p) => p.status === "open");
  const closed = day.positions.filter((p) => p.status === "closed");
  return {
    now: Date.now(), et: et(), mode: state.mode, config: state.config,
    auto: autoStatus(),
    gateway: { authenticated: gwStatus.authenticated, ok: gwStatus.ok, checked: gwStatus.checked, account: gwStatus.account ? `${gwStatus.account.slice(0, 3)}…${gwStatus.account.slice(-3)}` : null },
    day: {
      key: day.key, phase: day.phase, scanned: day.scanned, decided: day.decided, halted: day.halted,
      haltReason: day.haltReason, universe: day.universe, scanAt: day.scanAt, decideAt: day.decideAt,
      spy: day.spy, entryMode: day.entryMode, candidates: day.candidates,
      positions: day.positions,
      realized: round2(closed.reduce((a, p) => a + p.pnl, 0)),
      unrealized: round2(open.reduce((a, p) => a + p.pnl, 0)),
      wins: closed.filter((p) => p.pnl > 0).length, losses: closed.filter((p) => p.pnl <= 0).length,
    },
    log: state.log.slice(-80),
    schedule: { scan: "09:36", entry: "09:45", flatten: EARLY_CLOSE.has(day.key) ? "12:55" : "15:55" },
    // What AUTO is bound by now: which session is open, which ones it is
    // allowed to trade, and when the next one starts if none is.
    session: (() => {
      const t = et();
      const now = sessionNow(t);
      return {
        now,                                   // "pre" | "rth" | "post" | null
        label: now ? SESSION_LABEL[now] : "closed",
        tradable: !!autoSession(t),            // open AND enabled for AUTO
        premarket: state.config.autoPremarket,
        afterHours: state.config.autoAfterHours,
        overnight: state.config.autoOvernight,
        opens: nextSessionAt(t),               // "HH:MM" when nothing is open
        hours: {
          night: "21:00–04:00",
          pre: "04:00–09:30",
          rth: `09:30–${EARLY_CLOSE.has(day.key) ? "13:00" : "16:00"}`,
          post: `${EARLY_CLOSE.has(day.key) ? "13:00" : "16:00"}–${EARLY_CLOSE.has(day.key) ? "17:00" : "20:00"}`,
        },
      };
    })(),
  };
}

function history() {
  const files = fs.readdirSync(JOURNAL_DIR).filter((f) => f.endsWith(".json")).sort().slice(-90);
  return files.map((f) => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(JOURNAL_DIR, f), "utf8"));
      return { key: j.key, mode: j.mode, trades: j.trades, wins: j.wins, pnl: j.pnl, haltReason: j.haltReason,
        positions: (j.positions || []).filter((p) => p.status === "closed").map((p) => ({ symbol: p.symbol, dir: p.dir, qty: p.qty, entry: p.entry, exit: p.exit, why: p.why, pnl: p.pnl, kind: p.kind })) };
    } catch { return null; }
  }).filter(Boolean);
}

function setConfig(body) {
  const next = { ...state.config };
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    if (body[k] === undefined) continue;
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`${k} must be between ${lo} and ${hi}`);
    next[k] = k === "topN" ? Math.round(v) : v;
  }
  if (body.side !== undefined) {
    if (!["both", "long"].includes(body.side)) throw new Error("side must be both or long");
    next.side = body.side;
  }
  // The session switches are booleans, so LIMITS (a numeric range check) has
  // nothing to say about them.
  for (const k of ["autoPremarket", "autoAfterHours", "autoOvernight", "autoDeskIbkr", "autoDeskEtrade"]) {
    if (body[k] !== undefined) next[k] = !!body[k];
  }
  // Each side is a switch. autoLongOnly is still accepted as the short side's
  // inverse so an older client can reach it. Both off is allowed — it means
  // "open nothing new" and autoDecide says exactly that on the card.
  if (body.autoUseMargin !== undefined) next.autoUseMargin = !!body.autoUseMargin;
  if (body.autoAllowLongs !== undefined) next.autoAllowLongs = !!body.autoAllowLongs;
  if (body.autoAllowShorts !== undefined) next.autoAllowShorts = !!body.autoAllowShorts;
  else if (body.autoLongOnly !== undefined) next.autoAllowShorts = !body.autoLongOnly;
  next.autoLongOnly = !next.autoAllowShorts;
  // Legacy single-desk setting. It still means what it used to — THIS desk
  // and not the other — so an older client keeps behaving the way it reads.
  // New clients send autoDeskIbkr / autoDeskEtrade and can have both.
  if (body.autoBroker !== undefined) {
    if (!["ibkr", "etrade"].includes(body.autoBroker)) throw new Error("autoBroker must be ibkr or etrade");
    next.autoBroker = body.autoBroker;
    if (body.autoDeskIbkr === undefined) next.autoDeskIbkr = body.autoBroker === "ibkr";
    if (body.autoDeskEtrade === undefined) next.autoDeskEtrade = body.autoBroker === "etrade";
  }
  // Both desks off is not a setting, it is AUTO switched off while claiming
  // to be on. Refuse it and say so rather than leaving a silent dead end.
  if (next.autoDeskIbkr === false && next.autoDeskEtrade === false) {
    throw new Error("At least one desk must stay on — turn AUTO off instead");
  }
  // Practice <-> real money. Two guards:
  //  - not while a trade is open. A position is practice or real for its whole
  //    life; flipping the mode under it would leave the page describing a
  //    real trade as a rehearsal, or the other way round.
  //  - going to REAL always disarms. Arming is where the typed confirmation
  //    and the broker checks live, and a rehearsal must never turn into real
  //    orders because someone flipped a switch on a system that was running.
  if (body.autoPaper !== undefined && !!body.autoPaper !== !!state.config.autoPaper) {
    if (DESKS.some((d) => !autoFlat(d))) {
      throw new Error("A trade is open — close it before switching between practice and real money");
    }
    next.autoPaper = !!body.autoPaper;
    if (!next.autoPaper && next.autoEnabled) {
      next.autoEnabled = false;
      state.auto.armedAt = null;
      log("warn", "AUTO → OFF: switched from practice to REAL money — arm it again to confirm");
    }
  }
  state.config = next;
  log("info", `config updated: ${JSON.stringify(body)}`);
}

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(obj));
  };
  try {
    const url = new URL(req.url, "http://x");
    const p = url.pathname.replace(/^\/engine-api/, "");
    // Unauthenticated on purpose — it says whether the process is up and what
    // the clock says, and nothing about the account or its positions.
    if (p === "/health") {
      const t = et();
      return send(200, {
        ok: true,
        mode: state.mode,
        phase: state.day?.phase,
        session: sessionNow(t),
        // Which desks can actually take an order right now. Market hours are
        // public facts, so this says nothing the endpoint is meant to withhold
        // — and "the market is open" has not meant "both desks are" since
        // IBKR started routing the night session.
        desks: {
          ibkr: deskSessionNow("ibkr", t) || `shut until ${deskOpensAt("ibkr", t)}`,
          etrade: deskSessionNow("etrade", t) || `shut until ${deskOpensAt("etrade", t)}`,
        },
        armed: !!state.config.autoEnabled,
        paper: !!state.config.autoPaper,
      });
    }
    const email = await authEmail(req);
    if (!email) return send(401, { error: "Sign in required" });
    if (email !== CONTROL_EMAIL) return send(403, { error: "Not available for this account" });

    // Send one push to this account's phones and say what happened.
    //
    // POST, not GET, because it has an effect out in the world: a browser or
    // proxy that prefetches a GET would ring the owner's phone unasked. It
    // reaches real handsets, so it sits behind the same owner-only check as
    // everything else below, and it answers 200 only when FCM actually took
    // the message — a failure here must not read as a success on the page.
    if (req.method === "POST" && p === "/push/test") {
      const r = await notify.testPush();
      return send(r.ok ? 200 : 503, r);
    }
    if (req.method === "GET" && p === "/status") return send(200, status());
    if (req.method === "GET" && p === "/history") return send(200, history());
    if (req.method === "POST" && p === "/config") {
      try {
        setConfig(await readBody(req));
      } catch (e) {
        return send(400, { error: e.message });
      }
      save();
      return send(200, status());
    }
    if (req.method === "POST" && p === "/mode") {
      const b = await readBody(req);
      if (!["off", "paper", "live"].includes(b.mode)) return send(400, { error: "bad mode" });
      if (b.mode === "live") {
        if (b.confirm !== "LIVE") return send(400, { error: "Type LIVE to arm real-money trading" });
        if (!(await checkGateway())) return send(409, { error: "IBKR session is not authenticated" });
        if (!(await liveEquityOk())) return send(409, { error: `Net liquidation must be ≥ $${LIVE_MIN_EQUITY} (PDT)` });
      }
      state.mode = b.mode;
      log("warn", `mode → ${b.mode.toUpperCase()} (by ${email})`);
      save();
      return send(200, status());
    }
    // ---- AUTO: the one switch the control account flips from app or web ----
    //
    // Arming asks for confirmation the same way live mode does, because this
    // opens real positions that NOTHING will close at a loss. Disarming is
    // one tap with no ceremony: making someone type a word to stop a trading
    // system is how you end up with a system that will not stop.
    if (req.method === "POST" && p === "/auto") {
      const b = await readBody(req);
      const on = b.enabled === true;
      if (on) {
        if (b.confirm !== "AUTO") {
          return send(400, { error: 'Type AUTO to arm the no-stop auto-trader' });
        }
        // These guards used to hang off the day engine's mode. With AUTO
        // decoupled, that left arming with NO checks at all — state.mode is
        // "off" on this box, so the branch never ran. They key off AUTO's own
        // live/paper flag now.
        if (autoLive()) {
          // IBKR is needed either way: it supplies the scanner and the quotes.
          if (!(await checkGateway())) return send(409, { error: "IBKR session is not authenticated (it supplies AUTO's market data)" });
          const desk = autoDesk();
          if (desk === "etrade") {
            if (!etrade.hasToken()) {
              return send(409, { error: "The engine has no E*TRADE access token on the server yet — it cannot place E*TRADE orders" });
            }
            const es = await etrade.status(true);
            etradeSeen = es;
            if (!es.connected) return send(409, { error: `E*TRADE is ${es.state} — authorise it on the Broker page first` });
          }
          // No equity floor by default. The figure is still read so the PDT
          // position is on the record rather than silently ignored.
          const eq = await equityInfo(desk);
          if (eq.blocked) {
            return send(409, { error: `Net liquidation $${eq.netLiquidation.toFixed(0)} is under the configured floor of $${state.config.minEquityUsd}` });
          }
          if (eq.readable && !eq.pdtOk) {
            log("warn", `AUTO armed at $${eq.netLiquidation.toFixed(0)} — under the $${LIVE_MIN_EQUITY} PDT line; the broker may restrict day trading`);
          }
        }
      }
      state.config.autoEnabled = on;
      state.auto.armedAt = on ? Date.now() : null;
      state.autoDisarmedOnBoot = false;
      log("warn", `AUTO → ${on ? "ARMED" : "OFF"} (by ${email})${on ? `${autoLive() ? "" : " · PRACTICE MODE, no real orders"} · trades at ${deskList()} · one trade per desk · ${state.config.autoFundsPct}% of each desk's ${state.config.autoUseMargin ? "BUYING POWER per trade (ON MARGIN — borrowed)" : "free CASH per trade (no leverage)"} · profit stop arms at +$${state.config.autoMinProfitUsd} then trails · NO STOP LOSS · ${autoSidesLine()}` : ""}`);
      save();
      return send(200, status());
    }
    // Close the auto position by hand. With no stop this is the only way out
    // of a loser, so it is a first-class route, not buried in /close.
    if (req.method === "POST" && p === "/auto/close") {
      // `broker` says which desk to close. It is optional only while exactly
      // one position is open; with two, autoCloseManual refuses rather than
      // picking one, because picking one would be a coin flip with real money.
      const b = await readBody(req).catch(() => ({}));
      const desk = b && b.broker !== undefined ? String(b.broker) : undefined;
      let closed;
      try {
        closed = await autoCloseManual("manual", desk);
      } catch (e) {
        return send(400, { error: e.message });
      }
      log("warn", `AUTO ${deskName(posBroker(closed))} ${closed.symbol} closed by hand (${email})`);
      return send(200, status());
    }
    if (req.method === "POST" && p === "/kill") {
      state.mode = "off";
      log("warn", `KILL SWITCH by ${email} — flattening everything, engine OFF`);
      if (state.day) { state.day.halted = true; state.day.haltReason = "kill switch"; await flattenAll("kill switch"); }
      // The auto position lives outside the day, so flattenAll cannot see it.
      // A kill switch that left a naked no-stop position open would be a kill
      // switch in name only.
      state.config.autoEnabled = false;
      state.auto.armedAt = null;
      // Every desk, not "the" desk: a kill switch that closed one of two open
      // positions and left the other naked would be a kill switch in name only.
      for (const d of DESKS) {
        const ap = autoPos(d);
        if (ap && ap.status !== "closed") {
          await autoCloseManual("kill switch", d).catch((e) => log("error", `auto kill ${deskName(d)}: ${e.message}`));
        }
      }
      save();
      return send(200, status());
    }
    if (req.method === "POST" && p === "/close") {
      const b = await readBody(req);
      const pos = state.day?.positions.find((x) => x.id === b.id && (x.status === "open" || x.status === "pending"));
      if (!pos) return send(404, { error: "No such open position" });
      await closeOne(pos, "manual");
      save();
      return send(200, status());
    }
    return send(404, { error: "not found" });
  } catch (e) {
    console.error(e);
    send(500, { error: e.message });
  }
});

if (require.main === module) {
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`nova-engine on 127.0.0.1:${PORT} · mode ${state.mode} · gateway ${GW}`);
    rollDay(et());
    checkGateway().then(() => log("info", `engine up · mode ${state.mode.toUpperCase()} · IBKR ${gwStatus.authenticated ? "authenticated" : "NOT authenticated"}`));
  });
  setInterval(tick, 2000);
  process.on("SIGTERM", () => { if (state.day) writeJournal(state.day); try { fs.writeFileSync(STATE_PATH, JSON.stringify(state)); } catch (_) {} process.exit(0); });
  process.on("unhandledRejection", (e) => console.error("unhandled:", e));
}

// Exposed for the offline replay test (test-replay.cjs); not used in production.
module.exports = {
  state, newDay, scan, decide, manage, flattenAll, checkGateway, server, status, et, enter, snapshot,
  // AUTO, for test-etrade.cjs: the E*TRADE desk is swapped for a fake there.
  autoDecide, autoManage, autoCloseManual, autoStatus, setConfig, autoScan, autoSayState,
  // The trail level, exported so the "never exits at a loss" rule can be
  // tested on the arithmetic itself rather than inferred from a position.
  autoTrailLevelUsd, autoCoolingSymbols, autoCoolingReasons, autoUniverseReset,
  // The session clock: it decides when real orders may be sent, so it is tested.
  // deskSessionNow / deskOpensAt are the per-desk half of it — the two desks
  // keep different hours and every entry, stop and status line turns on that.
  sessionNow, nextSessionAt, autoSession, deskSessionNow, deskOpensAt, autoDeskSession,
  // The books: what a closed trade made, read from the broker's own fills.
  settleWalk, autoReconcile, costs,
  // What an open trade is marked at.
  autoMark, quoteIsNow,
  _setEtradeDesk: (d) => { etrade = d; },
  _setEtradeSeen: (s) => { etradeSeen = s; },
};
