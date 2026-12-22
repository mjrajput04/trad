import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:nova/models/alerts.dart';

/// The model layer against the real thing.
///
/// The fixtures in test/fixtures are verbatim responses captured from
/// https://nassphx.com/ts-api — not hand-written samples. A field the engine
/// renamed, or a null where a number used to be, breaks the app at runtime and
/// nowhere else; this is the cheapest place to catch it. Re-capture them with:
///
///   curl https://nassphx.com/ts-api/alerts -o test/fixtures/alerts.json
///
/// and the same for quotes, backtest, charts and
/// `quote?symbols=AAPL,TSLA,SH` (as quote.json).

Map<String, dynamic> _load(String name) => jsonDecode(
      File('test/fixtures/$name.json').readAsStringSync(),
    ) as Map<String, dynamic>;

void main() {
  test('/alerts parses, including a quiet scan with no open alerts', () {
    final r = TsAlertsResponse.fromJson(_load('alerts'));
    expect(r.minScore, greaterThan(0));
    expect(r.alerts, isA<List<TsAlert>>());
    expect(r.closed, isA<List<TsAlert>>());
    // The engine sends `updated: null` between scans; a model that assumed a
    // string there would throw before a single card rendered.
    expect(r.updated, isA<String>());
    for (final a in [...r.alerts, ...r.closed]) {
      expect(a.symbol, isNotEmpty);
      expect(a.dir, anyOf(1, -1));
    }
    // The daily-swing engine (2026-12-22) sends what the header now claims:
    // the mode, how long a setup is held, and the per-side SPY gate.
    expect(r.mode, 'daily-swing');
    expect(r.isDailySwing, isTrue);
    expect(r.holdSessions, greaterThan(0));
    expect(r.regimeGate, isNotNull);
    expect(r.regimeGate!.long, isNotEmpty);
    expect(r.regimeGate!.short, isNotEmpty);
    // The badge picks its side off strongDown, so it has to survive the parse.
    expect(r.regime, isNotNull);
    expect(r.regime!.strongDown, isA<bool>());
    expect(r.regime!.measured, isTrue);
  });

  test('/quotes parses and carries a session', () {
    final j = _load('quotes');
    final quotes = (j['quotes'] as List)
        .map((q) => TsQuote.fromJson(Map<String, dynamic>.from(q as Map)))
        .toList();
    expect(quotes, isNotEmpty);
    expect(quotes.first.symbol, isNotEmpty);
    expect(quotes.where((q) => q.price > 0), isNotEmpty);
    // PRE / POST is what makes the price resolver prefer the consolidated
    // tape over IBKR's stale after-hours last trade.
    for (final q in quotes) {
      if (q.session != null) {
        expect(
          q.session,
          anyOf('PRE', 'POST', 'REGULAR', 'CLOSED', 'PREPRE'),
          reason: 'unknown session label ${q.session}',
        );
      }
    }
  });

  test('/backtest parses every stat the Reality Check shows', () {
    final b = TsBacktest.fromJson(_load('backtest'));
    expect(b.trades, greaterThan(0));
    expect(b.winRate, inInclusiveRange(0, 100));
    expect(b.profitFactor, greaterThanOrEqualTo(0));
    expect(b.symbols, greaterThan(0));
    expect(b.maxDrawdownPct, greaterThanOrEqualTo(0));
  });

  test('/charts parses four indices of OHLC bars', () {
    final j = _load('charts');
    final indices = (j['indices'] as List)
        .map((i) => TsIndex.fromJson(Map<String, dynamic>.from(i as Map)))
        .toList();
    expect(indices, isNotEmpty);
    for (final i in indices) {
      expect(i.symbol, isNotEmpty);
      expect(i.series, isNotEmpty);
      final bar = i.series.first;
      expect(bar.close, greaterThan(0));
      expect(bar.high, greaterThanOrEqualTo(bar.low));
      // The engine sends SECONDS here, not milliseconds. Anything that reads
      // this as a millisecond stamp dates every bar to 1970.
      expect(bar.time, inInclusiveRange(1600000000, 4000000000));
    }
  });

  test('/quote?symbols= parses the ad-hoc quotes held positions use', () {
    final j = _load('quote');
    final quotes = (j['quotes'] as List)
        .map((q) => TsAdhocQuote.fromJson(Map<String, dynamic>.from(q as Map)))
        .toList();
    expect(quotes.length, 3);
    expect(quotes.map((q) => q.symbol), containsAll(['AAPL', 'TSLA', 'SH']));
    expect(quotes.every((q) => (q.price ?? 0) > 0), isTrue);
  });
}
