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

/// Does an outside-RTH LIMIT order trade at this broker right now? The default
/// for the ticket's checkbox.
///
/// NOVA on mobile trades IBKR only; the broker argument keeps the signature the
/// same as the web's, where E*TRADE is the other option.
bool extendedSessionNow({String broker = 'ibkr', DateTime? now}) {
  final s = usSession(now);
  if (broker == 'ibkr') {
    return s == UsSession.pre || s == UsSession.after || s == UsSession.overnight;
  }
  return s == UsSession.pre || s == UsSession.after;
}

const extendedHintIbkr =
    '23 kalak: Sun 9 PM – Fri 8 PM ET (roj 8–9 PM break) — pre-market, '
    'after-hours ane raat nu session. LIMIT only; raate liquidity bahu patli '
    'ane spread pahodo, limit price dhyan thi mukvo. Bracket no target raate '
    'pan fill thai shake; stop-loss fakt 9:30–4:00 ma trigger thay.';

const extendedHintEtrade =
    'pre-market 4:00–9:30 / after-hours 16:00–20:00 ET. LIMIT only; '
    'liquidity patlu, limit price barabar mukvo.';

String extendedHint([String broker = 'ibkr']) =>
    broker == 'ibkr' ? extendedHintIbkr : extendedHintEtrade;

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
