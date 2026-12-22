import '../models/broker.dart';
import 'market_clock.dart';

/// Round-trip P&L from raw executions — a port of lib/pnl.ts.
///
/// Lifted out of the Analysis page there so the per-broker view and the
/// combined view cannot drift apart. Two pages each carrying their own copy of
/// this is two pages that eventually disagree about the same account.

class SymbolPnl {
  final String symbol;
  double realized;
  double qtyClosed;
  int trips;
  int wins;
  int losses;

  /// Signed quantity still open at the end of the walk. It should equal the
  /// position the broker actually reports; where it does not, fills are
  /// missing from the front of the history and every figure for that symbol
  /// is wrong.
  double leftover;

  SymbolPnl(this.symbol)
      : realized = 0,
        qtyClosed = 0,
        trips = 0,
        wins = 0,
        losses = 0,
        leftover = 0;
}

class Realized {
  final List<SymbolPnl> symbols;
  final List<({String label, double pnl})> daily;
  final int wins;
  final int losses;
  final Map<String, double> byDayKey;
  final double total;

  /// Where the walk thinks each symbol ended up, including symbols that closed
  /// flat and so carry no trips. Compare it against the broker's own
  /// positions: a disagreement means the fill history did not reach back far
  /// enough, and the realized figures are not to be trusted.
  final Map<String, double> leftovers;

  const Realized({
    required this.symbols,
    required this.daily,
    required this.wins,
    required this.losses,
    required this.byDayKey,
    required this.total,
    required this.leftovers,
  });
}

/// Round-trip matcher over the raw executions. Only quantity that was BOTH
/// opened and closed inside the data given counts — no guessed cost basis.
/// Each closing fill becomes one "trip" with its realized P&L, attributed to
/// the day it closed.
Realized computeRealized(List<Trade> trades) {
  final bySym = <String, List<Trade>>{};
  for (final t in trades) {
    if (t.symbol.isEmpty || t.quantity == 0 || t.price == 0) continue;
    bySym.putIfAbsent(t.symbol, () => []).add(t);
  }

  final symbols = <SymbolPnl>[];
  final leftovers = <String, double>{};
  final byDay = <String, ({int t, double pnl})>{};
  var wins = 0;
  var losses = 0;

  for (final entry in bySym.entries) {
    final fills = entry.value..sort((a, b) => a.time.compareTo(b.time));

    // Realized against the position's AVERAGE cost — the way IBKR reports it.
    //
    // This used to match fills first-in-first-out. Over a whole round trip
    // FIFO and average cost come to the SAME total, but they split it across
    // days very differently, and this page is read next to the broker. FIFO
    // paired a forced sale with the oldest, dearest lots, booked the loss on
    // the wrong day, and left the page reading +1,339 beside a broker screen
    // saying +780. Same money, wrong day — so follow the broker.
    //
    // qty is signed: + long, - short. avg is the cost of whatever is open.
    var qty = 0.0;
    var avg = 0.0;
    final s = SymbolPnl(entry.key);

    for (final f in fills) {
      final dir = f.side == 'BUY' ? 1 : -1;
      final n = f.quantity;
      var fillPnl = 0.0;
      var closed = 0.0;

      if (qty != 0 && qty.sign != dir) {
        closed = n < qty.abs() ? n : qty.abs();
        // A long closed by a sell earns (sell - avg); a short covered by a buy
        // earns (avg - buy). The sign of the position does both at once.
        fillPnl = (f.price - avg) * closed * qty.sign;
        s.realized += fillPnl;
        s.qtyClosed += closed;
      }

      final held = qty.abs();
      final opening = n - closed; // the part of this fill that closes nothing
      qty += dir * n;

      if (closed == 0) {
        // Adding to the position (or starting one): blend this fill in.
        avg = (held + n) > 0 ? (avg * held + f.price * n) / (held + n) : f.price;
      } else if (opening > 0) {
        // The position flipped; what is left over is a new one at this price.
        avg = f.price;
      } else if (qty == 0) {
        avg = 0;
      }
      // A partial close leaves `avg` alone — that is the whole point.

      if (closed > 0) {
        s.trips += 1;
        if (fillPnl >= 0) {
          s.wins += 1;
          wins += 1;
        } else {
          s.losses += 1;
          losses += 1;
        }
        final k = MarketClock.dayKeyEt(f.time);
        final cur = byDay[k] ?? (t: f.time, pnl: 0.0);
        byDay[k] = (t: cur.t, pnl: cur.pnl + fillPnl);
      }
    }

    // Every symbol, not just the ones with trips: a symbol that only ever
    // opened still has to agree with the broker.
    s.leftover = qty;
    leftovers[entry.key] = qty;
    if (s.trips > 0) symbols.add(s);
  }

  symbols.sort((a, b) => b.realized.compareTo(a.realized));

  final dayKeys = byDay.keys.toList()..sort();
  final daily = [
    for (final k in dayKeys)
      (label: MarketClock.dayLabelEt(byDay[k]!.t), pnl: byDay[k]!.pnl),
  ];

  return Realized(
    symbols: symbols,
    daily: daily,
    wins: wins,
    losses: losses,
    byDayKey: {for (final e in byDay.entries) e.key: e.value.pnl},
    total: symbols.fold<double>(0, (a, s) => a + s.realized),
    leftovers: leftovers,
  );
}
