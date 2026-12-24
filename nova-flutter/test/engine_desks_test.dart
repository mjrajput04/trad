import 'package:flutter_test/flutter_test.dart';
import 'package:nova/api/engine.dart';
import 'package:nova/models/broker.dart';

/// The engine's per-desk status.
///
/// Two things have to survive the parse: WHICH desk a position is at, and
/// THAT DESK'S OWN CLOCK. IBKR runs the 23x5 night and E*TRADE does not, so
/// from 20:00 to 04:00 ET one desk is trading and the other is shut — a single
/// market-wide session line is wrong for one of them for nine hours a night.
void main() {
  Map<String, dynamic> auto(Map<String, dynamic> extra) => {
        'enabled': true,
        'flat': false,
        'longOnly': true,
        'disarmedOnBoot': false,
        'fundsPct': 90,
        'maxNotionalUsd': 50000,
        'minProfitUsd': 75,
        'giveBackUsd': 40,
        'bigProfitUsd': 200,
        'bigTrailPct': 25,
        'realized': 0,
        'reentryMinutes': 0,
        'trades': 0,
        'wins': 0,
        'losses': 0,
        ...extra,
      };

  group('desks', () {
    test('both desks parse, each with its own switch and clock', () {
      final s = AutoStatus.fromJson(auto({
        'desks': [
          {
            'id': 'ibkr',
            'name': 'Interactive Brokers',
            'enabled': true,
            'flat': true,
            'session': 'night',
            'hours': '21:00–20:00 ET',
            'tradable': true,
          },
          {
            'id': 'etrade',
            'name': 'E*TRADE',
            'enabled': true,
            'flat': false,
            'session': null,
            'opens': '04:00',
            'hours': '04:00–20:00 ET',
            'tradable': false,
          },
        ],
      }));

      expect(s.desks.length, 2);
      expect(s.desks[0].id, BrokerId.ibkr);
      expect(s.desks[1].id, BrokerId.etrade);
      // The hour IBKR trades and E*TRADE does not.
      expect(s.desks[0].session, 'night');
      expect(s.desks[0].sessionLabel, 'overnight');
      expect(s.desks[1].session, isNull);
      expect(s.desks[1].sessionLabel, 'shut');
      expect(s.desks[1].opens, '04:00');
      expect(s.desks[0].tradable, isTrue);
      expect(s.desks[1].tradable, isFalse);
    });

    test('a position is tagged with the desk holding it', () {
      final s = AutoStatus.fromJson(auto({
        'desks': [
          {'id': 'ibkr', 'name': 'IBKR', 'enabled': true, 'flat': true},
          {
            'id': 'etrade',
            'name': 'E*TRADE',
            'enabled': true,
            'flat': false,
            'position': {
              'id': 'p1',
              'symbol': 'NUAI',
              'qty': 5679,
              'dir': 1,
              'entry': 5.11,
              'last': 5.35,
              'pnl': 1362.96,
            },
          },
        ],
      }));

      expect(s.desks[0].position, isNull);
      expect(s.desks[1].position?.symbol, 'NUAI');
      expect(s.desks[1].position?.qty, 5679);
    });

    test('an engine from before the desks existed parses to no desks', () {
      // That build names the single desk in `broker` and switching is
      // exclusive; the screen then shows the one switch, which is the truth
      // about what it does.
      final s = AutoStatus.fromJson(auto({'broker': 'etrade'}));
      expect(s.desks, isEmpty);
      expect(s.broker, BrokerId.etrade);
    });

    test('an unknown desk id is read as IBKR rather than dropped', () {
      final s = AutoStatus.fromJson(auto({
        'desks': [
          {'id': 'wat', 'name': 'Mystery', 'enabled': false, 'flat': true},
        ],
      }));
      expect(s.desks.single.id, BrokerId.ibkr);
    });

    test("a desk's note carries its text and when it was said", () {
      final s = AutoStatus.fromJson(auto({
        'desks': [
          {
            'id': 'ibkr',
            'name': 'IBKR',
            'enabled': true,
            'flat': true,
            'note': {'text': 'spread too wide on every name', 'at': 1766000000000},
          },
        ],
      }));
      expect(s.desks.single.note?.text, 'spread too wide on every name');
      expect(s.desks.single.note?.at, 1766000000000);
    });

    test('a note with no text is no note, not an empty one', () {
      final s = AutoStatus.fromJson(auto({
        'desks': [
          {
            'id': 'ibkr',
            'name': 'IBKR',
            'enabled': true,
            'flat': true,
            'note': {'at': 1766000000000},
          },
        ],
      }));
      expect(s.desks.single.note, isNull);
    });
  });

  group("E*TRADE as the engine sees it", () {
    test('a connected desk with no server token still cannot trade', () {
      // The desk can be switched on, read cash and show green, and place
      // nothing: the ENGINE needs its own token on the VPS.
      final s = AutoStatus.fromJson(auto({
        'etrade': {'state': 'CONNECTED', 'connected': true, 'engineAccess': false},
      }));
      expect(s.etrade?.connected, isTrue);
      expect(s.etrade?.engineAccess, isFalse);
    });

    test('a missing etrade block is null, not a connected one', () {
      final s = AutoStatus.fromJson(auto({}));
      expect(s.etrade, isNull);
    });

    test('an unspoken state reads as UNKNOWN, never as connected', () {
      final s = AutoStatus.fromJson(auto({'etrade': <String, dynamic>{}}));
      expect(s.etrade?.state, 'UNKNOWN');
      expect(s.etrade?.connected, isFalse);
      expect(s.etrade?.engineAccess, isFalse);
    });
  });
}
