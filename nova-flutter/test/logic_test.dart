import 'package:flutter_test/flutter_test.dart';
import 'package:nova/api/ibkr.dart';
import 'package:nova/models/alerts.dart';
import 'package:nova/models/broker.dart';
import 'package:nova/util/pnl.dart';

/// The rules that decide what a user sees and what they risk. A screen that
/// looks right but computes a stop on the wrong side of entry is worse than a
/// screen that looks wrong, so these are the parts worth asserting.

TsAlert _alert({
  required double entry,
  required double target,
  required double stop,
  String? side,
}) =>
    TsAlert.fromJson({
      'id': 1,
      'symbol': 'TEST',
      'score': 80,
      'entry': entry,
      'target': target,
      'stop': stop,
      if (side != null) 'side': side,
    });

Trade _fill(String side, double qty, double price, int day) => Trade(
      executionId: '$side-$qty-$price-$day',
      symbol: 'TEST',
      side: side,
      quantity: qty,
      price: price,
      // Noon UTC on consecutive days, which is morning in New York.
      time: DateTime.utc(2026, 3, 10 + day, 17).millisecondsSinceEpoch,
      commission: 1,
      netAmount: qty * price,
      orderRef: '',
    );

void main() {
  group('the WORKING gate', () {
    final long = _alert(entry: 100, target: 110, stop: 95);

    test('an unknown price counts as working', () {
      expect(long.isWorking(null), isTrue);
    });

    test('at or beyond entry in the trade direction is working', () {
      expect(long.isWorking(100), isTrue);
      expect(long.isWorking(104), isTrue);
    });

    test('a retrace under 15% of entry-to-stop is still working', () {
      // 15% of the 5-point span is 0.75, so 99.30 is a 14% retrace.
      expect(long.isWorking(99.30), isTrue);
      expect(long.isWorking(99.0), isFalse); // 20% — slid too far
    });

    test('a short is the exact mirror', () {
      final short = _alert(entry: 100, target: 90, stop: 105, side: 'SHORT');
      expect(short.dir, -1);
      expect(short.isWorking(98), isTrue); // moved in its favour
      expect(short.isWorking(100.7), isTrue); // 14% against
      expect(short.isWorking(101), isFalse); // 20% against
    });
  });

  group('bracketStop', () {
    test("prefers the original stop over a stop that trailed past entry", () {
      final a = TsAlert.fromJson({
        'id': 2,
        'symbol': 'TEST',
        'score': 80,
        'entry': 100.0,
        'target': 110.0,
        'stop': 103.0, // trailed above entry on a winner
        'stop0': 96.0,
      });
      expect(a.bracketStop, 96.0);
    });

    test('refuses a long stop that is not below entry', () {
      final a = _alert(entry: 100, target: 110, stop: 101);
      expect(a.bracketStop, 0);
    });
  });

  group('trailPreview', () {
    test('a long locks a profit once the trail sits above entry', () {
      final p = Ibkr.trailPreview(100, 120, 10, 5);
      expect(p.stop, closeTo(114, 0.001)); // 5% below 120
      expect(p.locksProfit, isTrue);
      expect(p.locked, closeTo(140, 0.001)); // (114 - 100) * 10
    });

    test('a trail wider than the gain locks nothing', () {
      final p = Ibkr.trailPreview(100, 102, 10, 5);
      expect(p.locksProfit, isFalse);
      expect(p.locked, lessThan(0));
    });

    test('a short mirrors: the stop sits above the price', () {
      final p = Ibkr.trailPreview(100, 80, -10, 5);
      expect(p.stop, closeTo(84, 0.001)); // 5% above 80
      expect(p.locksProfit, isTrue);
      expect(p.locked, closeTo(160, 0.001)); // (100 - 84) * 10
    });
  });

  group('computeRealized', () {
    test('matches a long round trip at average cost', () {
      final r = computeRealized([
        _fill('BUY', 10, 100, 0),
        _fill('BUY', 10, 110, 0), // average cost 105
        _fill('SELL', 20, 115, 1),
      ]);
      expect(r.total, closeTo(200, 0.001)); // (115 - 105) * 20
      expect(r.wins, 1);
      expect(r.losses, 0);
      expect(r.leftovers['TEST'], 0);
    });

    test('a short round trip earns when the cover is cheaper', () {
      final r = computeRealized([
        _fill('SELL', 10, 100, 0),
        _fill('BUY', 10, 90, 1),
      ]);
      expect(r.total, closeTo(100, 0.001));
      expect(r.wins, 1);
    });

    test('leftovers expose a history that does not reach the open', () {
      // A cover with no short in front of it: the walk ends long, which is the
      // signal the Analysis page warns on.
      final r = computeRealized([_fill('BUY', 5, 100, 0)]);
      expect(r.leftovers['TEST'], 5);
      expect(r.total, 0);
    });

    test('only quantity opened AND closed inside the data counts', () {
      final r = computeRealized([
        _fill('BUY', 10, 100, 0),
        _fill('SELL', 4, 110, 1),
      ]);
      expect(r.total, closeTo(40, 0.001)); // the 4 closed, not the 6 still open
      expect(r.leftovers['TEST'], 6);
    });
  });
}
