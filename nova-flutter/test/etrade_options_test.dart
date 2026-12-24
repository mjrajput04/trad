import 'package:flutter_test/flutter_test.dart';
import 'package:nova/api/etrade.dart';
import 'package:nova/models/etrade_ids.dart';

/// E*TRADE options on the phone.
///
/// E*TRADE names an option by (underlying, expiry, right, strike); IBKR names
/// it by a conid. The app is built on conids all the way up, so the desk mints
/// its own and remembers them. Everything here guards that translation: an id
/// that is not stable, or that collides with a real IBKR conid, puts an order
/// on the wrong contract.
void main() {
  setUp(EtradeIds.resetForTest);

  group('contract ids', () {
    test('the same leg always comes back with the same id', () {
      const leg = EtradeRef.option(
        symbol: 'NVDA',
        year: 2027,
        month: 2,
        day: 19,
        right: 'C',
        strike: 180,
      );
      final a = EtradeIds.idFor(leg);
      final b = EtradeIds.idFor(leg);
      expect(a, b);
    });

    test('every id is negative, so it can never be read as an IBKR conid', () {
      final ids = [
        EtradeIds.stockId('NVDA'),
        EtradeIds.stockId('AAPL'),
        EtradeIds.idFor(const EtradeRef.option(
          symbol: 'NVDA',
          year: 2027,
          month: 2,
          day: 19,
          right: 'C',
          strike: 180,
        )),
      ];
      for (final id in ids) {
        expect(id, lessThan(0), reason: 'IBKR conids are positive');
      }
      expect(ids.toSet().length, 3, reason: 'distinct contracts, distinct ids');
    });

    test('call and put at one strike are different contracts', () {
      final call = EtradeIds.idFor(const EtradeRef.option(
        symbol: 'NVDA',
        year: 2027,
        month: 2,
        day: 19,
        right: 'C',
        strike: 180,
      ));
      final put = EtradeIds.idFor(const EtradeRef.option(
        symbol: 'NVDA',
        year: 2027,
        month: 2,
        day: 19,
        right: 'P',
        strike: 180,
      ));
      expect(call, isNot(put));
    });

    test('a stock and an option on it are different contracts', () {
      final stock = EtradeIds.stockId('NVDA');
      final opt = EtradeIds.idFor(const EtradeRef.option(
        symbol: 'NVDA',
        year: 2027,
        month: 2,
        day: 19,
        right: 'C',
        strike: 180,
      ));
      expect(stock, isNot(opt));
      // Both answer NVDA to symbolFor: an option's ticker is its underlying,
      // which is what an order payload needs.
      expect(EtradeIds.symbolFor(stock), 'NVDA');
      expect(EtradeIds.symbolFor(opt), 'NVDA');
    });

    test('an id resolves back to the leg it was minted for', () {
      final id = EtradeIds.idFor(const EtradeRef.option(
        symbol: 'TSLA',
        year: 2027,
        month: 3,
        day: 19,
        right: 'P',
        strike: 412.5,
      ));
      final ref = EtradeIds.refFor(id);
      expect(ref, isNotNull);
      expect(ref!.isOption, isTrue);
      expect(ref.symbol, 'TSLA');
      expect(ref.right, 'P');
      expect(ref.strike, 412.5);
      expect(ref.ymd, '20270319', reason: 'what the order payload sends');
    });

    test('an unknown id resolves to nothing rather than guessing', () {
      expect(EtradeIds.refFor(-999999999), isNull);
      expect(EtradeIds.symbolFor(265598), isNull, reason: "IBKR's AAPL conid");
    });

    test('a later sighting fills in the osiKey without changing the id', () {
      const bare = EtradeRef.option(
        symbol: 'NVDA',
        year: 2027,
        month: 2,
        day: 19,
        right: 'C',
        strike: 180,
      );
      final first = EtradeIds.idFor(bare);
      final second = EtradeIds.idFor(const EtradeRef.option(
        symbol: 'NVDA',
        year: 2027,
        month: 2,
        day: 19,
        right: 'C',
        strike: 180,
        osiKey: 'NVDA--270219C00180000',
      ));
      expect(second, first, reason: 'an id in circulation must not move');
      expect(EtradeIds.refFor(first)!.osiKey, 'NVDA--270219C00180000');
    });

    test('a ref survives the JSON round-trip the registry stores it as', () {
      const leg = EtradeRef.option(
        symbol: 'AMD',
        year: 2027,
        month: 12,
        day: 17,
        right: 'P',
        strike: 97.5,
        osiKey: 'AMD---271217P00097500',
      );
      final back = EtradeRef.fromJson(leg.toJson());
      expect(back, isNotNull);
      expect(back!.key, leg.key, reason: 'same key = same id after a restart');
      expect(back.strike, 97.5);
      expect(back.osiKey, 'AMD---271217P00097500');
    });
  });

  group('strike window', () {
    final ladder = [
      150.0, 155.0, 160.0, 165.0, 170.0, 175.0, 180.0,
      185.0, 190.0, 195.0, 200.0, 205.0, 210.0,
    ];

    test('picks the span*2+1 strikes nearest the spot, in order', () {
      // 181 is nearest 180, then 185, 175, 190, 170 — returned sorted.
      final got = Etrade.pickNearestStrikes(ladder, 181, span: 2);
      expect(got, [170.0, 175.0, 180.0, 185.0, 190.0]);
    });

    test('a spot off the end of the ladder does not run past it', () {
      // Still the full window, taken from the end it is nearest.
      expect(Etrade.pickNearestStrikes(ladder, 9999, span: 3),
          [180.0, 185.0, 190.0, 195.0, 200.0, 205.0, 210.0]);
      expect(Etrade.pickNearestStrikes(ladder, 1, span: 2),
          [150.0, 155.0, 160.0, 165.0, 170.0]);
    });

    test('an unknown spot falls back to the middle of the ladder', () {
      final got = Etrade.pickNearestStrikes(ladder, 0, span: 2);
      expect(got.length, 5);
      expect(got.contains(180.0), isTrue, reason: 'the ladder\'s midpoint');
    });

    test('an empty ladder yields nothing rather than throwing', () {
      expect(Etrade.pickNearestStrikes(const [], 180), isEmpty);
    });
  });
}
