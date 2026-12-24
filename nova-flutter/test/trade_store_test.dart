import 'package:flutter_test/flutter_test.dart';
import 'package:nova/api/trade_store.dart';
import 'package:nova/models/broker.dart';

/// The saved archive and the broker's live answer, merged.
///
/// This is the layer where a mistake changes money silently: every symbol
/// still closes flat whichever way it goes, so the leftover check has nothing
/// to object to and the total is simply wrong.
void main() {
  Trade t(
    String id, {
    String symbol = 'NVDA',
    String side = 'BUY',
    double qty = 100,
    double price = 10,
    int time = 1000,
    double commission = 0,
    bool unknown = false,
    String? orderId,
  }) =>
      Trade(
        executionId: id,
        symbol: symbol,
        side: side,
        quantity: qty,
        price: price,
        time: time,
        commission: commission,
        netAmount: price * qty,
        orderRef: '',
        commissionUnknown: unknown,
        orderId: orderId,
      );

  group('merge', () {
    test('the archive supplies what the broker no longer returns', () {
      final merged = mergeHistory(
        [t('old', time: 100), t('new', time: 200)],
        [t('new', time: 200)],
      );
      expect(merged.map((x) => x.executionId), ['new', 'old']);
    });

    test('newest first, across both sides', () {
      final merged = mergeHistory(
        [t('a', time: 100), t('c', time: 300)],
        [t('b', time: 200), t('d', time: 400)],
      );
      expect(merged.map((x) => x.executionId), ['d', 'c', 'b', 'a']);
    });

    test('where both hold a row, the LIVE one stands', () {
      // An E*TRADE "execution" is an order; one caught while still filling is
      // archived at the quantity filled so far. With the archive winning that
      // part-fill would stand for good and the position would never close.
      final merged = mergeHistory(
        [t('o1', qty: 40)],
        [t('o1', qty: 100)],
      );
      expect(merged.single.quantity, 100);
    });

    test('a live row that does not say what it cost takes the saved cost', () {
      // IBKR stops listing a commission on executions of earlier days. The
      // fill is the same fill; what it cost is then only in the archive.
      final merged = mergeHistory(
        [t('e1', commission: 1.42)],
        [t('e1', commission: 0, unknown: true)],
      );
      expect(merged.single.commission, 1.42);
      expect(merged.single.commissionUnknown, isFalse,
          reason: 'the cost is known again');
    });

    test('a commission the broker DOES list stands, a zero included', () {
      final merged = mergeHistory(
        [t('e1', commission: 9.99)],
        [t('e1', commission: 0)],
      );
      expect(merged.single.commission, 0,
          reason: 'the live row said zero, and it is listing');
    });

    test('a saved zero beside a charged execution of the same order is a zero',
        () {
      // IBKR charges an order on one or two of its executions and lists the
      // rest at 0. Saved while listed, that zero is the truth.
      final merged = mergeHistory(
        [t('e1', commission: 1.00), t('e2', commission: 0)],
        [
          t('e1', commission: 0, unknown: true, orderId: 'o1'),
          t('e2', commission: 0, unknown: true, orderId: 'o1'),
        ],
      );
      for (final x in merged) {
        expect(x.commissionUnknown, isFalse,
            reason: 'the order was charged, so a zero on it is a real zero');
      }
    });

    test('a saved zero with no charge anywhere on the order stays unknown', () {
      // A fill first saved after IBKR had dropped the field is saved at zero
      // too, and that zero is nobody's knowledge of anything.
      final merged = mergeHistory(
        [t('e1', commission: 0), t('e2', commission: 0)],
        [
          t('e1', commission: 0, unknown: true, orderId: 'o9'),
          t('e2', commission: 0, unknown: true, orderId: 'o9'),
        ],
      );
      for (final x in merged) {
        expect(x.commissionUnknown, isTrue,
            reason: 'nothing on this order was ever charged');
      }
    });

    test('a live row with no saved twin is left exactly as it came', () {
      final merged = mergeHistory(const [], [t('e1', commission: 0, unknown: true)]);
      expect(merged.single.commissionUnknown, isTrue);
      expect(merged.single.commission, 0);
    });

    test('an empty archive and an empty book give an empty history', () {
      expect(mergeHistory(const [], const []), isEmpty);
    });
  });

  group('fills counted with no commission', () {
    final old = DateTime.now().millisecondsSinceEpoch - 3600000;
    final now = DateTime.now().millisecondsSinceEpoch;

    test('an unknown cost is named once the waiting time has passed', () {
      final got = fillsWithoutCost([
        t('a', commission: 1.0, time: old),
        t('b', commission: 0, unknown: true, time: old),
      ], now);
      expect(got.map((x) => x.executionId), ['b']);
    });

    test('a fill in its first minutes is not named — the cost is on its way',
        () {
      final got = fillsWithoutCost([
        t('a', commission: 1.0, time: old),
        t('b', commission: 0, unknown: true, time: now),
      ], now);
      expect(got, isEmpty);
    });

    test('a desk that charges nothing has no uncosted fills, only fills', () {
      // Where every cost that IS known is zero, a fill without one is just a
      // fill — E*TRADE equities are free.
      final got = fillsWithoutCost([
        t('a', commission: 0, time: old),
        t('b', commission: 0, unknown: true, time: old),
      ], now);
      expect(got, isEmpty);
    });

    test('a desk with no known cost anywhere is not taken for a free one', () {
      // The zero an unknown commission is counted at is not a known zero.
      final got = fillsWithoutCost([
        t('a', commission: 0, unknown: true, time: old),
        t('b', commission: 0, unknown: true, time: old),
      ], now);
      expect(got.length, 2);
    });
  });

  group('whose archived row is this', () {
    Map<String, dynamic> row(String id, {String? broker}) => {
          'execution_id': id,
          if (broker != null) 'broker': broker,
        };

    test("the proxy's own order ids belong to E*TRADE, whatever the table", () {
      expect(keepArchivedRow(row('etord-123'), BrokerId.etrade), isTrue);
      expect(keepArchivedRow(row('etord-123'), BrokerId.ibkr), isFalse);
    });

    test('a namespaced E*TRADE id never counts as an IBKR execution', () {
      expect(keepArchivedRow(row('etrade:4455'), BrokerId.ibkr), isFalse);
    });

    test('a bare number is an E*TRADE order id, not an IBKR execution id', () {
      expect(keepArchivedRow(row('998877'), BrokerId.ibkr), isFalse);
    });

    test('an IBKR execution id is kept for IBKR and refused for E*TRADE', () {
      expect(keepArchivedRow(row('0000e0d5.6929a1bb.01.01'), BrokerId.ibkr),
          isTrue);
      expect(keepArchivedRow(row('0000e0d5.6929a1bb.01.01'), BrokerId.etrade),
          isFalse);
    });

    test('a row that names its own desk is believed over the id shape', () {
      expect(keepArchivedRow(row('abc.def', broker: 'ibkr'), BrokerId.ibkr),
          isTrue);
      expect(keepArchivedRow(row('abc.def', broker: 'etrade'), BrokerId.ibkr),
          isFalse);
    });

    test('a row with no broker column is kept — the archive predates it', () {
      expect(keepArchivedRow(row('abc.def'), BrokerId.ibkr), isTrue);
    });
  });
}
