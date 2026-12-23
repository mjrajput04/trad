// The US session clock, checked against known New York timestamps in both EST
// and EDT — the same bar the web's src/lib/session.ts was held to.
//
// Each case is a UTC instant with the New York wall clock it maps to in the
// comment, so a wrong DST offset shows up as a wrong session, not a silent pass.

import 'package:flutter_test/flutter_test.dart';
import 'package:nova/models/broker.dart';
import 'package:nova/util/session.dart';

UsSession at(String iso) => usSession(DateTime.parse(iso));

void main() {
  group('usSession — EST (UTC-5), week of Sun 10 Jan 2027', () {
    test('regular hours', () {
      expect(at('2027-01-11T14:30:00Z'), UsSession.open); // Mon 09:30
      expect(at('2027-01-11T17:00:00Z'), UsSession.open); // Mon 12:00
      expect(at('2027-01-11T20:59:00Z'), UsSession.open); // Mon 15:59
    });

    test('after-hours runs 16:00–20:00', () {
      expect(at('2027-01-11T21:00:00Z'), UsSession.after); // Mon 16:00
      expect(at('2027-01-12T00:59:00Z'), UsSession.after); // Mon 19:59
    });

    test('the daily 8–9 PM pause', () {
      expect(at('2027-01-12T01:00:00Z'), UsSession.pause); // Mon 20:00
      expect(at('2027-01-12T01:59:00Z'), UsSession.pause); // Mon 20:59
    });

    test('the night session opens at 9 PM and runs to 4 AM', () {
      expect(at('2027-01-12T02:00:00Z'), UsSession.overnight); // Mon 21:00
      expect(at('2027-01-12T05:00:00Z'), UsSession.overnight); // Tue 00:00
      expect(at('2027-01-12T08:59:00Z'), UsSession.overnight); // Tue 03:59
    });

    test('pre-market runs 4:00–9:30', () {
      expect(at('2027-01-12T09:00:00Z'), UsSession.pre); // Tue 04:00
      expect(at('2027-01-12T14:29:00Z'), UsSession.pre); // Tue 09:29
    });

    test('the week ends Friday 8 PM and does not reopen until Sunday 9 PM', () {
      expect(at('2027-01-16T00:59:00Z'), UsSession.after); // Fri 19:59
      expect(at('2027-01-16T01:00:00Z'), UsSession.closed); // Fri 20:00
      expect(at('2027-01-16T02:00:00Z'), UsSession.closed); // Fri 21:00 — no Fri night
      expect(at('2027-01-16T07:00:00Z'), UsSession.closed); // Sat 02:00
      expect(at('2027-01-16T17:00:00Z'), UsSession.closed); // Sat 12:00
      expect(at('2027-01-17T15:00:00Z'), UsSession.closed); // Sun 10:00
      expect(at('2027-01-18T01:00:00Z'), UsSession.closed); // Sun 20:00
      expect(at('2027-01-18T02:00:00Z'), UsSession.overnight); // Sun 21:00
    });
  });

  group('usSession — EDT (UTC-4), week of Mon 14 Jun 2027', () {
    test('the same windows, one hour further from UTC', () {
      expect(at('2027-06-14T13:30:00Z'), UsSession.open); // Mon 09:30
      expect(at('2027-06-14T20:00:00Z'), UsSession.after); // Mon 16:00
      expect(at('2027-06-15T00:00:00Z'), UsSession.pause); // Mon 20:00
      expect(at('2027-06-15T01:00:00Z'), UsSession.overnight); // Mon 21:00
      expect(at('2027-06-15T08:00:00Z'), UsSession.pre); // Tue 04:00
    });
  });

  group('usSession — the clocks change', () {
    test('09:30 is the open on both sides of the DST switch', () {
      // DST starts Sun 14 Mar 2027, ends Sun 7 Nov 2027.
      expect(at('2027-03-15T13:30:00Z'), UsSession.open); // Mon 09:30 EDT
      expect(at('2027-11-08T14:30:00Z'), UsSession.open); // Mon 09:30 EST
      // An hour earlier each day is still pre-market, not the open.
      expect(at('2027-03-15T12:30:00Z'), UsSession.pre);
      expect(at('2027-11-08T13:30:00Z'), UsSession.pre);
    });
  });

  group('extendedSessionNow', () {
    test('IBKR trades the night session, E*TRADE does not', () {
      final night = DateTime.parse('2027-01-12T02:00:00Z'); // Mon 21:00 ET
      expect(extendedSessionNow(now: night), isTrue);
      expect(extendedSessionNow(broker: BrokerId.etrade, now: night), isFalse);
    });

    test('E*TRADE pre-market opens at 07:00, IBKR at 04:00', () {
      // The three hours that were wrong: this said both desks were trading
      // from 04:00, so an E*TRADE ticket at 05:00 defaulted to an extended
      // LIMIT at a desk that was shut. January is EST, so ET = UTC-5.
      final four = DateTime.parse('2027-01-12T09:00:00Z');   // Tue 04:00 ET
      final sixFiftyNine = DateTime.parse('2027-01-12T11:59:00Z'); // 06:59 ET
      final seven = DateTime.parse('2027-01-12T12:00:00Z');  // Tue 07:00 ET
      for (final t in [four, sixFiftyNine]) {
        expect(extendedSessionNow(now: t), isTrue, reason: 'IBKR $t');
        expect(extendedSessionNow(broker: BrokerId.etrade, now: t), isFalse,
            reason: 'E*TRADE is shut until 07:00 — $t');
      }
      expect(extendedSessionNow(broker: BrokerId.etrade, now: seven), isTrue);
      expect(brokerSession(broker: BrokerId.etrade, now: four), UsSession.closed);
      expect(brokerSession(broker: BrokerId.ibkr, now: four), UsSession.pre);
      expect(brokerSession(broker: BrokerId.etrade, now: seven), UsSession.pre);
    });

    test('both trade after-hours', () {
      final t = DateTime.parse('2027-01-11T21:00:00Z'); // Mon 16:00 ET
      expect(extendedSessionNow(now: t), isTrue);
      expect(extendedSessionNow(broker: BrokerId.etrade, now: t), isTrue);
    });

    test('neither in regular hours, the pause or the weekend', () {
      for (final iso in [
        '2027-01-11T17:00:00Z', // Mon 12:00 — RTH, a plain order works
        '2027-01-12T01:30:00Z', // Mon 20:30 — the pause
        '2027-01-16T17:00:00Z', // Sat 12:00
      ]) {
        final t = DateTime.parse(iso);
        expect(extendedSessionNow(now: t), isFalse, reason: iso);
        expect(extendedSessionNow(broker: BrokerId.etrade, now: t), isFalse,
            reason: iso);
      }
    });

    test('each desk says when it next opens, and they differ', () {
      final night = DateTime.parse('2027-01-12T02:00:00Z'); // Mon 21:00 ET
      final pause = DateTime.parse('2027-01-12T01:30:00Z'); // Mon 20:30 ET
      final rth = DateTime.parse('2027-01-11T17:00:00Z');   // Mon 12:00 ET
      // IBKR is trading the night; E*TRADE will not open until 07:00.
      expect(brokerOpensAt(now: night), isNull);
      expect(brokerOpensAt(broker: BrokerId.etrade, now: night), '07:00');
      // In the pause both are shut, and each names its own hour.
      expect(brokerOpensAt(now: pause), '21:00');
      expect(brokerOpensAt(broker: BrokerId.etrade, now: pause), '07:00');
      // Regular hours: both open, nothing to wait for.
      expect(brokerOpensAt(now: rth), isNull);
      expect(brokerOpensAt(broker: BrokerId.etrade, now: rth), isNull);
    });
  });

  test('every session has a label and a short label', () {
    for (final s in UsSession.values) {
      expect(sessionLabel[s], isNotNull, reason: '$s');
      expect(sessionShort[s], isNotNull, reason: '$s');
    }
  });
}
