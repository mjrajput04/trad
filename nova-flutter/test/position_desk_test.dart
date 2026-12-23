// A position has to know which desk holds it, and a row has to be priced the
// same way the rest of the app prices it. Both were wrong on the phone: the
// Positions screen read IBKR alone, so an E*TRADE holding — on 23 Dec, 89% of
// the account — did not appear at all, and what did appear carried the
// broker's cached mark instead of a live one.

import 'package:flutter_test/flutter_test.dart';
import 'package:nova/models/broker.dart';

void main() {
  group('Position knows its desk', () {
    test('an IBKR row is tagged ibkr', () {
      final p = Position.fromIbkr({
        'conid': 265598,
        'ticker': 'MP',
        'contractDesc': 'MP MATERIALS',
        'position': 212,
        'avgCost': 43.66,
        'mktPrice': 43.26,
        'mktValue': 9171.12,
        'unrealizedPnl': -84.80,
      });
      expect(p.broker, 'ibkr');
      expect(p.isEtrade, isFalse);
      expect(p.symbol, 'MP');
    });

    test('an E*TRADE row is tagged etrade', () {
      final p = Position.fromEtrade({
        'symbol': 'nuai',
        'quantity': 5679,
        'avgCost': 5.38,
        'lastPrice': 5.11,
        'marketValue': 29019.69,
        'unrealizedPnl': -1533.33,
      });
      expect(p.broker, 'etrade');
      expect(p.isEtrade, isTrue);
      expect(p.symbol, 'NUAI');
    });

    test('a position built without a broker is IBKR', () {
      // Every call site written before both desks existed meant IBKR. A silent
      // default of "" would make isEtrade false but print an empty badge.
      const p = Position(
        conid: 1, symbol: 'AAA', name: 'AAA', quantity: 10,
        entryPrice: 10, currentPrice: 11, marketValue: 110,
        pnl: 10, pnlPct: 10, side: 'LONG', sector: '', assetClass: 'STK',
      );
      expect(p.broker, 'ibkr');
    });

    test('repricing does not lose the desk', () {
      // atPrice rebuilds the object field by field. Forgetting `broker` there
      // would silently turn every E*TRADE row into an IBKR one the moment a
      // live price arrived — and re-arm the Close button that must stay off.
      final p = Position.fromEtrade({
        'symbol': 'NUAI', 'quantity': 5679, 'avgCost': 5.38,
        'lastPrice': 5.11, 'marketValue': 29019.69, 'unrealizedPnl': -1533.33,
      }).atPrice(5.35);
      expect(p.broker, 'etrade');
      expect(p.isEtrade, isTrue);
    });
  });

  group('repricing a holding', () {
    // The real NUAI position from 23 Dec, pre-market. The broker marked it at
    // $5.11 (prior close); the consolidated tape had $5.35.
    final nuai = Position.fromEtrade({
      'symbol': 'NUAI',
      'quantity': 5679,
      'avgCost': 5.38,
      'lastPrice': 5.11,
      'marketValue': 29019.69,
      'unrealizedPnl': -1533.33,
    });

    test('the live price and its P&L come from one number', () {
      final p = nuai.atPrice(5.35);
      expect(p.currentPrice, 5.35);
      // 5679 x (5.35 - 5.38) = -170.37, not the -1,533 of the stale mark.
      expect(p.pnl, closeTo(-170.37, 0.01));
      expect(p.pnlPct, closeTo(-0.5576, 0.001));
    });

    test('no live price leaves the broker figures alone', () {
      // Better the broker's own number than a fabricated one.
      final p = nuai.atPrice(null);
      expect(p.currentPrice, 5.11);
      expect(p.pnl, -1533.33);
    });

    test('a zero or negative price is not a price', () {
      expect(nuai.atPrice(0).currentPrice, 5.11);
      expect(nuai.atPrice(-1).currentPrice, 5.11);
    });

    test('a winning short does not read as a loss', () {
      // Signed quantity gets the cash right on its own; the PERCENTAGE needs
      // its sign flipped or a short that gained prints red.
      final short = Position.fromEtrade({
        'symbol': 'AAA', 'quantity': -100, 'avgCost': 10,
        'lastPrice': 10, 'marketValue': -1000, 'unrealizedPnl': 0,
      });
      final p = short.atPrice(8);
      expect(p.pnl, closeTo(200, 0.001));    // bought back 2 lower, 100 shares
      expect(p.pnlPct, closeTo(20, 0.001));  // and that is a GAIN
    });

    test('no entry price means nothing to measure against', () {
      final p = Position.fromEtrade({
        'symbol': 'AAA', 'quantity': 100, 'avgCost': 0,
        'lastPrice': 5, 'marketValue': 500, 'unrealizedPnl': 0,
      }).atPrice(6);
      expect(p.currentPrice, 5);  // untouched rather than dividing by zero
    });
  });
}
