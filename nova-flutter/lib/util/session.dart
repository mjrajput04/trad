// US equity session clock in New York time — a port of
// quant-forge-os/src/lib/session.ts.
//
// Since 2026-12-06 IBKR routes US stocks 23x5: an order flagged outside-RTH can
// execute from 9:00 PM to 8:00 PM ET the next day, Sunday 9 PM through Friday
// 8 PM, with a daily 8–9 PM pause (IBKR release notes, TWS 4.2 "23x5 US Stock
// Exchange Hours"; the old OVERNIGHT destination was retired the same day and
// SMART routing carries the night session). E*TRADE keeps the classic
// pre-market / after-hours window.
// Exchange holidays and half days are not modelled.

import '../models/broker.dart';
import 'market_clock.dart';

enum UsSession { overnight, pre, open, after, pause, closed }

/// New York weekday (0 = Sunday) and minutes since midnight.
///
/// The web reads these out of `Intl.DateTimeFormat`; Dart has no tz database in
/// core, so [MarketClock] derives the offset from the US DST rules the exchange
/// calendar follows. One DST implementation for the whole app.
({int day, int mins}) etClock([DateTime? now]) {
  final et = now == null ? MarketClock.nowEt() : MarketClock.toEt(now.toUtc());
  // Dart counts Mon=1..Sun=7; JS counts Sun=0..Sat=6.
  final day = et.weekday == DateTime.sunday ? 0 : et.weekday;
  return (day: day, mins: et.hour * 60 + et.minute);
}

UsSession usSession([DateTime? now]) {
  final (:day, :mins) = etClock(now);
  final weekday = day >= 1 && day <= 5;
  if (weekday && mins >= 9 * 60 + 30 && mins < 16 * 60) return UsSession.open;
  if (weekday && mins >= 4 * 60 && mins < 9 * 60 + 30) return UsSession.pre;
  if (weekday && mins >= 16 * 60 && mins < 20 * 60) return UsSession.after;
  // night session: 9 PM–midnight Sunday..Thursday, then midnight–4 AM Monday..Friday
  if ((mins >= 21 * 60 && day >= 0 && day <= 4) || (mins < 4 * 60 && weekday)) {
    return UsSession.overnight;
  }
  if (mins >= 20 * 60 && mins < 21 * 60 && day >= 1 && day <= 4) {
    return UsSession.pause;
  }
  return UsSession.closed;
}

/// Both desks open their pre-market at 04:00 ET. What still separates them is
/// the night: only IBKR routes the 23x5 overnight session, so between 20:00
/// and 04:00 one desk is trading and the other is shut.
///
/// This was 07:00 until it was checked against E*TRADE's current pages — that
/// is their OLD disclosure, superseded when the exchanges moved to 23/5 on
/// 2026-12-06. See the longer note in nova-engine.cjs.
const etradePreOpenMin = 4 * 60;

/// Which session is running AT ONE DESK — not the same question as
/// [usSession], which answers for the market.
///
/// Nine hours of every weekday night the two answers differ, and a ticket that
/// shows a desk the market-wide session tells it that it is open when it
/// cannot take an order. Ask this one whenever a desk is in hand. A port of
/// brokerSession() in quant-forge-os/src/lib/session.ts — the two must agree,
/// because phone and web drifting apart is the bug this came from.
UsSession brokerSession({BrokerId broker = BrokerId.ibkr, DateTime? now}) {
  final s = usSession(now);
  if (broker == BrokerId.ibkr) return s;
  // E*TRADE keeps the classic window: no night session, and pre-market only
  // from 04:00. Anything else is simply shut at this desk.
  if (s == UsSession.open || s == UsSession.after) return s;
  if (s == UsSession.pre && etClock(now).mins >= etradePreOpenMin) {
    return UsSession.pre;
  }
  return UsSession.closed;
}

/// When this desk next opens, as 'HH:MM', or null while it is open.
///
/// One constant each, and that is not a shortcut: every closed stretch of
/// IBKR's week — the 8–9 PM pause, the weekend, a holiday — ends at the next
/// 9 PM, and every one of E*TRADE's ends at the next 7 AM.
String? brokerOpensAt({BrokerId broker = BrokerId.ibkr, DateTime? now}) {
  final s = brokerSession(broker: broker, now: now);
  if (s != UsSession.closed && s != UsSession.pause) return null;
  return broker == BrokerId.ibkr ? '21:00' : '04:00';
}

/// Does an outside-RTH LIMIT order trade at this desk right now? The default
/// for the ticket's checkbox — and it must follow the desk the ticket is
/// pointed at, not a global one. At 05:00 IBKR is in pre-market and E*TRADE
/// has not opened; one answer for both is wrong for one of them.
bool extendedSessionNow({BrokerId broker = BrokerId.ibkr, DateTime? now}) {
  final s = brokerSession(broker: broker, now: now);
  return s == UsSession.pre || s == UsSession.after || s == UsSession.overnight;
}

const extendedHintIbkr =
    '23 kalak: Sun 9 PM – Fri 8 PM ET (roj 8–9 PM break) — pre-market, '
    'after-hours ane raat nu session. LIMIT only; raate liquidity bahu patli '
    'ane spread pahodo, limit price dhyan thi mukvo. Bracket no target raate '
    'pan fill thai shake; stop-loss fakt 9:30–4:00 ma trigger thay.';

const extendedHintEtrade =
    'pre-market 4:00–9:30 / after-hours 16:00–20:00 ET — banne desk 4:00 thi '
    'chalu thay. Raat nu 23x5 session (21:00–4:00) ahiya nathi, e '
    'fakt IBKR ma. LIMIT only; liquidity patlu, limit price barabar mukvo.';

String extendedHint([BrokerId broker = BrokerId.ibkr]) =>
    broker == BrokerId.ibkr ? extendedHintIbkr : extendedHintEtrade;

const sessionLabel = <UsSession, String>{
  UsSession.open: 'Market Open',
  UsSession.pre: 'Pre-market',
  UsSession.after: 'After-hours',
  UsSession.overnight: 'Overnight',
  UsSession.pause: 'Break 8–9 PM',
  UsSession.closed: 'Market Closed',
};

const sessionShort = <UsSession, String>{
  UsSession.open: 'Open',
  UsSession.pre: 'Pre',
  UsSession.after: 'AH',
  UsSession.overnight: 'Night',
  UsSession.pause: 'Break',
  UsSession.closed: 'Closed',
};
