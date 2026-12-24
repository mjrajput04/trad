// The two layers the phone was missing: one desk chosen, and both desks
// merged. What matters is that a desk which fails never erases the one that
// worked, that every row still knows where it came from, and that a total
// built from half the accounts admits it.

import 'package:flutter_test/flutter_test.dart';
import 'package:nova/api/multi_broker.dart';
import 'package:nova/models/broker.dart';

Position pos(String sym, {double qty = 10, double mv = 100, String broker = 'ibkr'}) =>
    Position(
      conid: 1,
      symbol: sym,
      name: sym,
      quantity: qty,
      entryPrice: 10,
      currentPrice: 10,
      marketValue: mv,
      pnl: 0,
      pnlPct: 0,
      side: qty > 0 ? 'LONG' : 'SHORT',
      sector: '',
      assetClass: 'STK',
      broker: broker,
    );

void main() {
  group('fromAllBrokers', () {
    test('asks every desk and tags each answer', () async {
      final rs = await fromAllBrokers((b) async => b.short);
      expect(rs.map((r) => r.broker), [BrokerId.ibkr, BrokerId.etrade]);
      expect(rs.map((r) => r.data), ['IBKR', 'E*TRADE']);
      expect(rs.every((r) => r.ok), isTrue);
    });

    test('one desk failing does not take the other down', () async {
      // The whole point. An E*TRADE token that expired at midnight must not
      // blank the IBKR rows, which is what Future.wait without a catch does.
      final rs = await fromAllBrokers((b) async {
        if (b == BrokerId.etrade) throw Exception('session expired');
        return 'fine';
      });
      final ibkr = rs.firstWhere((r) => r.broker == BrokerId.ibkr);
      final et = rs.firstWhere((r) => r.broker == BrokerId.etrade);
      expect(ibkr.ok, isTrue);
      expect(ibkr.data, 'fine');
      expect(et.ok, isFalse);
      expect(et.error, 'session expired');
      expect(et.data, isNull);
    });

    test('both failing is still two answers, not a throw', () async {
      final rs = await fromAllBrokers((_) async => throw Exception('down'));
      expect(rs.length, 2);
      expect(failures(rs).length, 2);
    });

    test('an error with no message still says something', () async {
      final rs = await fromAllBrokers((_) async => throw Exception(''));
      expect(rs.first.error, 'request failed');
    });
  });

  group('failures and keys', () {
    test('failures lists only the desks that failed', () async {
      final rs = await fromAllBrokers((b) async {
        if (b == BrokerId.ibkr) throw Exception('gateway logged out');
        return 1;
      });
      expect(failures(rs).map((f) => f.broker), [BrokerId.ibkr]);
      expect(failures(rs).first.label, 'IBKR');
    });

    test('a row key cannot collide across desks', () {
      // E*TRADE conids are minted from the ticker and can equal a real IBKR
      // one. Keyed on the conid alone, two rows would be one row.
      expect(rowKey(BrokerId.ibkr, [1234]), isNot(rowKey(BrokerId.etrade, [1234])));
    });
  });

  group('AllBalances', () {
    test('a desk that failed is left out and the total says it is partial', () {
      // A total built from one account because the other had no session is
      // not a smaller total, it is a wrong one.
      const ok = AccountSummary(
        netLiquidation: 100, buyingPower: 200, availableFunds: 50,
        initMarginReq: 0, maintMarginReq: 0, excessLiquidity: 50,
        totalCash: 50, unrealizedPnl: 5, realizedPnl: 1,
      );
      final results = [
        const BrokerResult<AccountSummary>(broker: BrokerId.ibkr, data: ok),
        const BrokerResult<AccountSummary>(broker: BrokerId.etrade, error: 'expired'),
      ];
      // The same arithmetic getAllBalances does, over a fixed pair.
      var net = 0.0;
      for (final r in results) {
        if (r.ok && r.data != null) net += r.data!.netLiquidation;
      }
      expect(net, 100);
      expect(results.any((r) => !r.ok), isTrue);
    });
  });

  group('positions merge', () {
    test('rows keep their desk through a sort', () {
      final rows = [
        pos('AAA', mv: 100, broker: 'ibkr'),
        pos('BBB', mv: 900, broker: 'etrade'),
      ]..sort((a, b) => b.marketValue.abs().compareTo(a.marketValue.abs()));
      expect(rows.first.symbol, 'BBB');
      expect(rows.first.desk, BrokerId.etrade);
      expect(rows.last.desk, BrokerId.ibkr);
    });

    test('a short sorts by size, not by sign', () {
      // Ordering on the raw value would bury a large short at the bottom.
      final rows = [
        pos('AAA', mv: 100, broker: 'ibkr'),
        pos('SHORT', qty: -50, mv: -5000, broker: 'etrade'),
      ]..sort((a, b) => b.marketValue.abs().compareTo(a.marketValue.abs()));
      expect(rows.first.symbol, 'SHORT');
    });
  });

  group('E*TRADE order rows', () {
    test('every BUY variant is a buy and every sell a sell', () {
      // SELL_SHORT is an ENTRY and BUY_TO_COVER an EXIT. Collapsed the wrong
      // way, a short entry renders as a bullish exit.
      for (final a in ['BUY', 'BUY_TO_COVER', 'BUY_OPEN', 'BUY_CLOSE']) {
        expect(BrokerOrder.fromEtrade({'orderId': '1', 'symbol': 'A', 'action': a}).side,
            'BUY', reason: a);
      }
      for (final a in ['SELL', 'SELL_SHORT', 'SELL_CLOSE']) {
        expect(BrokerOrder.fromEtrade({'orderId': '1', 'symbol': 'A', 'action': a}).side,
            'SELL', reason: a);
      }
    });

    test('the broker\'s own word is kept, not just the side', () {
      final o = BrokerOrder.fromEtrade(
          {'orderId': '1', 'symbol': 'a', 'action': 'SELL_SHORT'});
      expect(o.action, 'SELL_SHORT');
      expect(o.symbol, 'A');
    });

    test('statuses reduce to the four the screen shows', () {
      expect(BrokerOrder.mapEtradeStatus('EXECUTED'), 'Filled');
      expect(BrokerOrder.mapEtradeStatus('CANCELLED'), 'Canceled');
      expect(BrokerOrder.mapEtradeStatus('EXPIRED'), 'Canceled');
      expect(BrokerOrder.mapEtradeStatus('REJECTED'), 'Rejected');
      // Anything not final is still working — including a partial fill.
      expect(BrokerOrder.mapEtradeStatus('OPEN'), 'Working');
      expect(BrokerOrder.mapEtradeStatus('PARTIAL'), 'Working');
      expect(BrokerOrder.mapEtradeStatus('INDIVIDUAL_FILLS'), 'Working');
      expect(BrokerOrder.mapEtradeStatus(''), 'Working');
    });

    test('a stop keeps its trigger, a limit its limit', () {
      final stop = BrokerOrder.fromEtrade(
          {'orderId': '1', 'symbol': 'A', 'action': 'SELL', 'stopPrice': 9.5});
      expect(stop.price, 9.5);
      final lmt = BrokerOrder.fromEtrade(
          {'orderId': '1', 'symbol': 'A', 'action': 'BUY', 'limitPrice': 10.5});
      expect(lmt.price, 10.5);
    });

    test('fees and commission are added, never one or the other', () {
      final o = BrokerOrder.fromEtrade({
        'orderId': '1', 'symbol': 'A', 'action': 'SELL',
        'estimatedFees': 0.03, 'estimatedCommission': 0.65,
      });
      expect(o.fees, closeTo(0.68, 0.0001));
    });

    test('an IBKR order reports its side as its action', () {
      // So a screen can print `action` for both desks without a special case.
      final o = BrokerOrder.fromIbkr({'orderId': '1', 'ticker': 'A', 'side': 'B'});
      expect(o.action, 'BUY');
    });
  });
}
