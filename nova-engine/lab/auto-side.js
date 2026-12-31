// Does AUTO's trade work SHORT? — long vs short under AUTO's own rules.
//
//   node auto-side.js            both sides, default settings
//   node auto-side.js 50000      a different notional
//
// This is NOT bt.js. bt.js tests the old intraday day-engine: opening range,
// a real stop, flattened at 15:55. AUTO is a different trade and the question
// asked here is specific to it:
//
//   entry   a stock already up (long) or down (short) at least autoMinMovePct
//           on the day, ranked by that move times how heavily it is trading
//   size    a fixed notional, cash, no leverage
//   stop    NONE. Nothing rests at the broker until the trade is ahead.
//   trail   once profit reaches minProfit a stop goes in at exactly that, and
//           ratchets: give back giveBack while the win is small, or bigTrailPct
//           of the peak once it passes bigProfit
//   hold    until that trail fills. The same session, or days later.
//
// The point of the exercise: a long with no stop has a floor — the worst case
// is the stock going to zero, and 100% of notional. A short with no stop has
// no ceiling. Whether that matters in practice is a question about the TAIL,
// not about the win rate, so the win rate is the least interesting number
// printed below.
//
// Data: lab/data/*.json from fetch.js — 5m bars, REGULAR HOURS ONLY. AUTO does
// much of its trading pre-market, which this cannot see; the comparison
// between the two sides is still fair, since neither side sees it.

const fs = require("fs");
const path = require("path");
const DIR = path.join(__dirname, "data");
const ETF = new Set(
  "SPY QQQ IWM TQQQ SQQQ SOXL SOXS TNA UVXY TSLL NVDL CONL MSTU".split(" ")
);

const ET_OFF = -4 * 3600;
const etDate = (t) => new Date((t + ET_OFF) * 1000).toISOString().slice(0, 10);
const etMin = (t) => {
  const d = new Date((t + ET_OFF) * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};

// AUTO's live settings, as deployed.
const CFG = {
  notional: Number(process.argv[2]) || 34000,
  minMovePct: 2,
  minPrice: 5,
  minProfit: 100,     // autoMinProfitUsd
  giveBack: 40,       // autoGiveBackUsd
  bigProfit: 200,     // autoBigProfitUsd
  bigTrailPct: 25,    // autoBigTrailPct
  maxSpreadPct: 1,    // cannot be checked on bars; noted, not applied
  maxMovePct: 50,     // past this it is a corporate action, not a mover
};

// Costs: E*TRADE is commission-free on equities; SEC + FINRA fees are charged
// on the SELL side either way, which for a short is the ENTRY.
const sellFees = (sh, px) => 0.0000278 * sh * px + Math.min(0.000166 * sh, 8.3);
// Half a cent a share each way, which is generous on a 1%-spread name.
const SLIP = 0.005;

// ---------- load ----------
const syms = {};
const dropped = [];
for (const f of fs.readdirSync(DIR)) {
  const j = JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));
  if (ETF.has(j.s)) continue;
  const days = new Map();
  for (const b of j.m5) {
    const m = etMin(b.t);
    if (m < 570 || m >= 960) continue;
    const k = etDate(b.t);
    if (!days.has(k)) days.set(k, []);
    days.get(k).push({ ...b, m, t: b.t });
  }
  for (const [k, arr] of days) arr.sort((a, b) => a.m - b.m);

  // Average volume from the daily series, but PREVIOUS CLOSE from the 5m
  // series itself — the previous session's last bar.
  //
  // Yahoo's daily bars are split-adjusted over a year; the 60-day 5m series is
  // adjusted over its own window. Mixing them makes a split look like a crash:
  // the first run of this had the short side "entering on -48.9%" in PARA and
  // earning $34k doing it, which is a 2-for-1 split and not a price move at
  // all. Taking both numbers from the same series cannot disagree with itself.
  const d1 = j.d1.map((b) => ({ ...b, k: etDate(b.t) }));
  const avgAt = new Map();
  for (let i = 15; i < d1.length; i++) {
    let vol = 0;
    for (let k = i - 14; k < i; k++) vol += d1[k].v;
    avgAt.set(d1[i].k, vol / 14);
  }
  const prior = new Map();
  const ks = [...days.keys()].sort();
  for (let i = 1; i < ks.length; i++) {
    const prevBars = days.get(ks[i - 1]);
    const prevClose = prevBars && prevBars.length ? prevBars[prevBars.length - 1].c : 0;
    const avgVol = avgAt.get(ks[i]);
    if (!(prevClose > 0) || !(avgVol > 0)) continue;
    // Corporate-action guard. Even taking both numbers from the 5m series,
    // a reverse split inside the window leaves a step that reads as a 300%
    // move — PARA on 3 Nov, which on the first clean run was five of the ten
    // worst trades and set the sign of the whole answer. No stock in this
    // universe opens 60% away from its own last print; that is an accountant,
    // not a trade.
    const bars = days.get(ks[i]);
    const jump = Math.abs(bars[0].o / prevClose - 1);
    let worstStep = 0;
    for (let b = 1; b < bars.length; b++) {
      worstStep = Math.max(worstStep, Math.abs(bars[b].o / bars[b - 1].c - 1));
    }
    if (jump > 0.6 || worstStep > 0.3) { dropped.push(`${j.s} ${ks[i]}`); continue; }
    prior.set(ks[i], { avgVol, prevClose });
  }
  syms[j.s] = { s: j.s, days, prior };
}
const allDates = [
  ...new Set(Object.values(syms).flatMap((s) => [...s.days.keys()])),
].sort();

// Share of a normal day's volume done by each minute — the engine's own curve,
// so "unusually busy" means the same thing here as it does live.
const VOL_CURVE = [[0, 0], [30, 0.17], [60, 0.27], [120, 0.42], [180, 0.53], [240, 0.64], [300, 0.75], [360, 0.88], [390, 1]];
function volFractionAt(min) {
  const x = Math.min(390, Math.max(0, min - 570));
  for (let i = 1; i < VOL_CURVE.length; i++) {
    const [x1, y1] = VOL_CURVE[i];
    if (x <= x1) {
      const [x0, y0] = VOL_CURVE[i - 1];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return 1;
}

// A flat timeline of every 5m slot in the window, so a position can be carried
// across days exactly as AUTO carries one.
const slots = [];
for (const d of allDates) {
  const mins = new Set();
  for (const s of Object.values(syms)) for (const b of s.days.get(d) || []) mins.add(b.m);
  for (const m of [...mins].sort((a, b) => a - b)) slots.push({ d, m });
}

/** Every symbol's state at one slot: price, move on the day, relative volume. */
function board(slot) {
  const out = [];
  for (const s of Object.values(syms)) {
    const bars = s.days.get(slot.d);
    if (!bars) continue;
    const b = bars.find((x) => x.m === slot.m);
    if (!b) continue;
    const pr = s.prior.get(slot.d);
    if (!pr || !(pr.prevClose > 0) || !(pr.avgVol > 0)) continue;
    if (b.c < CFG.minPrice) continue;
    let cum = 0;
    for (const x of bars) { if (x.m > slot.m) break; cum += x.v; }
    const frac = volFractionAt(slot.m) || 0.01;
    out.push({
      s: s.s, bar: b, px: b.c,
      chgPct: (b.c / pr.prevClose - 1) * 100,
      rvol: cum / (pr.avgVol * frac),
    });
  }
  return out;
}
const BOARD = slots.map(board);

/** AUTO's exit: no stop, a trail that arms only in profit and never falls. */
function trailLevel(peak, locked) {
  if (peak < CFG.minProfit) return null;
  const lvl = peak >= CFG.bigProfit ? peak * (1 - CFG.bigTrailPct / 100) : peak - CFG.giveBack;
  return Math.max(CFG.minProfit, lvl, locked || 0);
}

function run(dir) {
  const trades = [];
  let pos = null;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const rows = BOARD[i];

    // ---- manage an open position first, exactly as autoManage does ----
    if (pos) {
      const row = rows.find((r) => r.s === pos.s);
      if (row) {
        const b = row.bar;
        pos.bars++;
        // Best price seen this bar, on our side.
        const best = dir > 0 ? b.h : b.l;
        const peak = dir * (best - pos.entry) * pos.qty;
        if (peak > pos.peak) pos.peak = peak;
        const lvl = trailLevel(pos.peak, pos.locked);
        if (lvl != null) {
          pos.locked = lvl;
          // The price that locks in `lvl`, and whether this bar traded through it.
          const stopPx = pos.entry + dir * (lvl / pos.qty);
          const hit = dir > 0 ? b.l <= stopPx : b.h >= stopPx;
          if (hit && !pos.armedThisBar) {
            const px = dir > 0 ? Math.min(stopPx, b.o) : Math.max(stopPx, b.o);
            close(px, "trail");
            continue;
          }
        }
        pos.armedThisBar = false;
        pos.lastPx = b.c;
      }
    }

    if (pos) continue;              // one position at a time, as AUTO has

    // ---- otherwise look for an entry ----
    const cands = rows
      .filter((r) => Math.abs(r.chgPct) <= CFG.maxMovePct)
      .filter((r) => (dir > 0 ? r.chgPct >= CFG.minMovePct : r.chgPct <= -CFG.minMovePct))
      .map((r) => ({ ...r, score: Math.abs(r.chgPct) * Math.min(r.rvol || 1, 5) }))
      .sort((a, b) => b.score - a.score);
    const c = cands[0];
    if (!c) continue;
    const entry = c.px + dir * SLIP;
    const qty = Math.floor(CFG.notional / entry);
    if (qty < 1) continue;
    pos = {
      s: c.s, entry, qty, dir, peak: 0, locked: 0, bars: 0,
      openedAt: `${slot.d} ${String(Math.floor(slot.m / 60)).padStart(2, "0")}:${String(slot.m % 60).padStart(2, "0")}`,
      openedIdx: i, chgPct: c.chgPct, lastPx: c.px,
      armedThisBar: true,          // never stopped out on the entry bar itself
    };
  }
  // Anything still open at the end is marked out, as a real open trade would be.
  if (pos) close(pos.lastPx, "still open");

  function close(px, why) {
    const exit = px - pos.dir * SLIP;
    const gross = pos.dir * (exit - pos.entry) * pos.qty;
    const sellPx = pos.dir > 0 ? exit : pos.entry;
    const net = gross - sellFees(pos.qty, sellPx);
    trades.push({
      s: pos.s, dir: pos.dir, entry: pos.entry, exit, qty: pos.qty, why,
      bars: pos.bars, hours: (pos.bars * 5) / 60, net, chgPct: pos.chgPct,
      openedAt: pos.openedAt,
      adverse: pos.dir > 0 ? (pos.entry - Math.min(pos.entry, exit)) / pos.entry * 100
                           : (Math.max(pos.entry, exit) - pos.entry) / pos.entry * 100,
    });
    pos = null;
  }
  return trades;
}

function stats(ts) {
  const n = ts.length;
  if (!n) return null;
  const wins = ts.filter((t) => t.net > 0);
  const loss = ts.filter((t) => t.net <= 0);
  const gw = wins.reduce((a, t) => a + t.net, 0);
  const gl = Math.abs(loss.reduce((a, t) => a + t.net, 0));
  let eq = 0, peak = 0, dd = 0;
  for (const t of ts) { eq += t.net; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak); }
  const sorted = ts.map((t) => t.net).sort((a, b) => a - b);
  return {
    n,
    win: +((wins.length / n) * 100).toFixed(1),
    net: +gw.toFixed(0) - +gl.toFixed(0),
    pf: gl ? +(gw / gl).toFixed(2) : Infinity,
    avgWin: +(gw / (wins.length || 1)).toFixed(0),
    avgLoss: -+(gl / (loss.length || 1)).toFixed(0),
    worst: +sorted[0].toFixed(0),
    worstPct: +(ts.reduce((a, t) => Math.max(a, t.adverse), 0)).toFixed(1),
    dd: +dd.toFixed(0),
    medHours: +ts.map((t) => t.hours).sort((a, b) => a - b)[Math.floor(n / 2)].toFixed(1),
    maxHours: +Math.max(...ts.map((t) => t.hours)).toFixed(1),
  };
}

/**
 * Every qualifying entry, measured on its own.
 *
 * run() above is faithful to AUTO — one position at a time — and that is
 * exactly why it cannot answer the question: a single trade that never comes
 * back holds the only slot for the rest of the window, so 60 days produced
 * sixteen long trades and the answer was really about one of them. Here each
 * signal is taken independently and carried to its own end, which gives a
 * distribution to look at instead of an anecdote.
 *
 * One entry per symbol per day, at the first bar that qualifies, so the same
 * move is not counted a dozen times as it drifts along.
 */
function runIndependent(dir) {
  const trades = [];
  for (const sx of Object.values(syms)) {
    for (let di = 0; di < allDates.length; di++) {
      const d = allDates[di];
      const bars = sx.days.get(d);
      const pr = sx.prior.get(d);
      if (!bars || !pr) continue;

      // first qualifying bar of this day
      let ent = null;
      for (const b of bars) {
        if (b.c < CFG.minPrice) continue;
        const chg = (b.c / pr.prevClose - 1) * 100;
        if (Math.abs(chg) > CFG.maxMovePct) continue;
        if (dir > 0 ? chg >= CFG.minMovePct : chg <= -CFG.minMovePct) { ent = { b, chg }; break; }
      }
      if (!ent) continue;

      const entry = ent.b.c + dir * SLIP;
      const qty = Math.floor(CFG.notional / entry);
      if (qty < 1) continue;

      // walk forward from the NEXT bar, across days, to the end of the data
      let peak = 0, locked = 0, nbars = 0, lastPx = ent.b.c, done = null;
      outer:
      for (let k = di; k < allDates.length; k++) {
        const bs = sx.days.get(allDates[k]);
        if (!bs) continue;
        for (const b of bs) {
          if (k === di && b.m <= ent.b.m) continue;
          nbars++;
          lastPx = b.c;
          const best = dir > 0 ? b.h : b.l;
          peak = Math.max(peak, dir * (best - entry) * qty);
          const lvl = trailLevel(peak, locked);
          if (lvl != null) {
            locked = lvl;
            const stopPx = entry + dir * (lvl / qty);
            if (dir > 0 ? b.l <= stopPx : b.h >= stopPx) {
              done = { px: dir > 0 ? Math.min(stopPx, b.o) : Math.max(stopPx, b.o), why: "trail" };
              break outer;
            }
          }
        }
      }
      const px = done ? done.px : lastPx;
      const why = done ? done.why : "still open";
      const exit = px - dir * SLIP;
      const gross = dir * (exit - entry) * qty;
      const net = gross - sellFees(qty, dir > 0 ? exit : entry);
      trades.push({
        s: sx.s, dir, entry, exit, qty, why, bars: nbars, hours: (nbars * 5) / 60,
        net, chgPct: ent.chg, openedAt: `${d} ${String(Math.floor(ent.b.m / 60)).padStart(2, "0")}:${String(ent.b.m % 60).padStart(2, "0")}`,
        adverse: dir > 0 ? ((entry - Math.min(entry, exit)) / entry) * 100
                         : ((Math.max(entry, exit) - entry) / entry) * 100,
      });
    }
  }
  return trades;
}

const long = run(1);
const short = run(-1);

console.log(`dropped ${dropped.length} symbol-days as corporate actions`);
console.log(`symbols ${Object.keys(syms).length}  days ${allDates.length} (${allDates[0]} → ${allDates.at(-1)})`);
console.log(`notional $${CFG.notional}  ·  enter at ${CFG.minMovePct}% on the day  ·  NO STOP  ·  trail arms at +$${CFG.minProfit}\n`);
const line = (name, s) =>
  s && console.log(
    name.padEnd(7),
    `n${String(s.n).padStart(4)}`,
    `win ${String(s.win).padStart(5)}%`,
    `net $${String(s.net).padStart(7)}`,
    `pf ${String(s.pf).padStart(5)}`,
    `avgW $${String(s.avgWin).padStart(5)}`,
    `avgL $${String(s.avgLoss).padStart(6)}`,
    `worst $${String(s.worst).padStart(7)}`,
    `maxDD $${String(s.dd).padStart(7)}`,
    `held med ${String(s.medHours).padStart(5)}h max ${String(s.maxHours).padStart(6)}h`
  );
line("LONG", stats(long));
line("SHORT", stats(short));

console.log("\n--- the five worst trades each way (this is the whole question) ---");
for (const [name, ts] of [["LONG", long], ["SHORT", short]]) {
  const w = ts.slice().sort((a, b) => a.net - b.net).slice(0, 5);
  console.log(` ${name}`);
  for (const t of w) {
    console.log(
      `   ${t.s.padEnd(6)} ${t.openedAt}  entered on ${t.chgPct >= 0 ? "+" : ""}${t.chgPct.toFixed(1)}%` +
      `  held ${String(t.hours.toFixed(1)).padStart(6)}h  went ${t.adverse.toFixed(1)}% against  net $${t.net.toFixed(0)}  (${t.why})`
    );
  }
}

const stillOpen = (ts) => ts.filter((t) => t.why === "still open");
console.log(`\nunfinished at the end of the window: long ${stillOpen(long).length}, short ${stillOpen(short).length}`);

// ---- the independent sample: where the real answer is -----------------------
const iLong = runIndependent(1);
const iShort = runIndependent(-1);
console.log("\n=== every signal taken on its own (one per symbol-day) ===");
line("LONG", stats(iLong));
line("SHORT", stats(iShort));

const tail = (ts, name) => {
  const s = ts.map((t) => t.net).sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const big = (x) => ts.filter((t) => t.net <= -x).length;
  console.log(
    ` ${name.padEnd(6)} worst $${String(Math.round(q(0))).padStart(7)}` +
    `  1% $${String(Math.round(q(0.01))).padStart(7)}` +
    `  5% $${String(Math.round(q(0.05))).padStart(6)}` +
    `  median $${String(Math.round(q(0.5))).padStart(5)}` +
    `  | losses over $2k: ${String(big(2000)).padStart(3)}` +
    `  over $5k: ${String(big(5000)).padStart(3)}` +
    `  over $10k: ${String(big(10000)).padStart(3)}`
  );
};
console.log("\n--- the tail, which is the whole question ---");
tail(iLong, "LONG");
tail(iShort, "SHORT");

const worstAdverse = (ts) => Math.max(...ts.map((t) => t.adverse));
console.log(`\nfurthest a trade ever went against the position: long ${worstAdverse(iLong).toFixed(1)}%, short ${worstAdverse(iShort).toFixed(1)}%`);
console.log(`never came back inside the window: long ${iLong.filter((t) => t.why === "still open").length}/${iLong.length}, short ${iShort.filter((t) => t.why === "still open").length}/${iShort.length}`);

// ---- what AUTO actually picks: the BEST-ranked name, not every name ---------
//
// The sample above takes every signal, which measures the signal. AUTO takes
// one: the biggest move weighted by how much heavier than normal it is
// trading. If the ranking is worth anything, the top of it should behave
// differently from the body — and if it does not, the ranking is decoration.
function topRanked(trades, perDay) {
  const byDay = new Map();
  for (const t of trades) {
    const d = t.openedAt.slice(0, 10);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(t);
  }
  const out = [];
  for (const [, list] of byDay) {
    list.sort((a, b) => Math.abs(b.chgPct) - Math.abs(a.chgPct));
    out.push(...list.slice(0, perDay));
  }
  return out;
}
console.log("\n=== only the best-ranked names each day, as AUTO picks ===");
for (const k of [1, 3, 5]) {
  line(`LONG t${k}`, stats(topRanked(iLong, k)));
  line(`SHORT t${k}`, stats(topRanked(iShort, k)));
}

// ---- does the answer survive different assumptions? ------------------------
//
// One backtest on one window is an opinion. If the long/short ordering flips
// when the entry threshold or the hour of entry changes, nothing here is worth
// acting on; if it holds every way round, it is worth acting on.
console.log("\n=== sensitivity: is SHORT ever the better side? ===");
console.log("setting                         LONG net    SHORT net   better");
for (const move of [2, 3, 5, 8]) {
  for (const after of [570, 600, 660]) {
    CFG.minMovePct = move;
    const L = topRanked(runIndependent(1).filter((t) => mins(t) >= after), 1);
    const S = topRanked(runIndependent(-1).filter((t) => mins(t) >= after), 1);
    const ls = stats(L), ss = stats(S);
    if (!ls || !ss) continue;
    const better = ls.net >= ss.net ? "LONG" : "SHORT";
    console.log(
      `move>=${String(move).padStart(2)}%  from ${String(Math.floor(after / 60)).padStart(2)}:${String(after % 60).padStart(2, "0")} ET  ` +
      `n${String(ls.n).padStart(3)}/${String(ss.n).padStart(3)}   ` +
      `$${String(ls.net).padStart(8)}  $${String(ss.net).padStart(8)}   ${better}`
    );
  }
}
function mins(t) {
  const hhmm = t.openedAt.slice(11);
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
}
CFG.minMovePct = 2;
