import 'package:flutter_test/flutter_test.dart';
import 'package:nova/models/broker.dart';
import 'package:nova/util/pnl.dart';

/// Adding two desks' walks together.
///
/// The rule this guards: EACH DESK IS WALKED ON ITS OWN and only the results
/// are added. One walk over both cross-matches the same ticker held at two
/// firms, and invents a profit nobody made — the same bug that was fixed in
/// the mailer's FIFO.
void main() {
  Trade t(String side, double qty, double price, {String symbol = 'NVDA', int time = 1000}) =>
      Trade(
        executionId: '$symbol-$side-$price-$time',
        symbol: symbol,
        side: side,
        quantity: qty,
        price: price,
        time: time,
        commission: 0,
        netAmount: qty * price,
        orderRef: '',
      );

  test('the same symbol open at both desks does not cross-match', () {
    // IBKR bought at 10 and still holds. E*TRADE bought at 20 and sold at 21.
    // Walked apart the sell is matched against ITS OWN buy: +100.
    //
    // Walked together, the two buys average to 15 and the sell comes out at
    // +600 — six times the truth, against a cost basis the account never paid,
    // on a position that is still open. The same shape of bug as the mailer's
    // cross-desk FIFO, with a different wrong number.
    final ibkr = computeRealized([t('BUY', 100, 10, time: 1000)]);
    final etrade = computeRealized([
      t('BUY', 100, 20, time: 2000),
      t('SELL', 100, 21, time: 3000),
    ]);
    final merged = mergeRealized([ibkr, etrade]);
    expect(merged.total, closeTo(100, 0.001));

    final together = computeRealized([
      t('BUY', 100, 10, time: 1000),
      t('BUY', 100, 20, time: 2000),
      t('SELL', 100, 21, time: 3000),
    ]);
    expect(together.total, closeTo(600, 0.001),
        reason: 'this is the wrong answer the split exists to avoid');
  });

  test('a symbol traded at both desks gets one row with both figures', () {
    final a = computeRealized([
      t('BUY', 10, 5),
      t('SELL', 10, 6, time: 2000),
    ]);
    final b = computeRealized([
      t('BUY', 10, 7, time: 3000),
      t('SELL', 10, 9, time: 4000),
    ]);
    final merged = mergeRealized([a, b]);
    expect(merged.symbols.length, 1);
    expect(merged.symbols.single.symbol, 'NVDA');
    expect(merged.symbols.single.realized, closeTo(10 + 20, 0.001));
    expect(merged.symbols.single.trips, 2);
  });

  test('wins and losses add up across desks', () {
    final a = computeRealized([t('BUY', 10, 5), t('SELL', 10, 6, time: 2000)]);
    final b = computeRealized([t('BUY', 10, 9, time: 3000), t('SELL', 10, 7, time: 4000)]);
    final merged = mergeRealized([a, b]);
    expect(merged.wins, 1);
    expect(merged.losses, 1);
  });

  test('a day traded at both desks is one day, summed', () {
    final a = computeRealized([t('BUY', 10, 5), t('SELL', 10, 6, time: 2000)]);
    final b = computeRealized([
      t('BUY', 10, 5, symbol: 'AMD', time: 3000),
      t('SELL', 10, 7, symbol: 'AMD', time: 4000),
    ]);
    final merged = mergeRealized([a, b]);
    expect(merged.byDayKey.length, 1, reason: 'all four fills are the same day');
    expect(merged.byDayKey.values.single, closeTo(10 + 20, 0.001));
    expect(merged.daily.length, 1);
  });

  test('one desk alone is returned untouched, leftovers and all', () {
    // The single-desk case must keep its leftovers: that is what the mismatch
    // check compares against the broker's own positions.
    final one = computeRealized([t('BUY', 100, 10)]);
    final merged = mergeRealized([one]);
    expect(identical(merged, one), isTrue);
    expect(merged.leftovers['NVDA'], 100);
  });

  test('a merged result carries NO leftovers, on purpose', () {
    // A merged leftover would be a two-desk total compared against one desk's
    // holding, and would read as a hole in the history that is not there.
    final a = computeRealized([t('BUY', 100, 10)]);
    final b = computeRealized([t('BUY', 50, 20, time: 2000)]);
    expect(mergeRealized([a, b]).leftovers, isEmpty);
  });
}
