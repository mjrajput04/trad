import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/multi_broker.dart';
import '../api/trade_store.dart';
import '../models/broker.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../util/market_clock.dart';
import '../util/pnl.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';

/// Combined P&L — both desks on one screen, a port of routes/_app.combined.tsx.
///
/// Every other screen shows the desk you have selected, which is right for
/// trading and useless for the one question that spans them: what has this
/// money done in total. Two accounts at two firms, so the only way to answer
/// is to read both and add them up.
///
/// Two rules this screen lives by, the same two the web page keeps.
///
/// A total built from one desk because the other had no session is not a
/// smaller total, it is a WRONG one. So each side reports whether it could be
/// read, and the combined figure refuses to call itself complete when it could
/// not be.
///
/// And "what did I make" has two answers that must not be mistaken for each
/// other: TODAY, and over the whole history held. The web page learned this on
/// 23 Dec 2026, when E*TRADE made +3,762.18 on the day and its card said
/// "Realized −2,377.76" — true of the five weeks behind it, and nonsense to
/// someone who has just had a good morning. Both are shown, each under its
/// own name.
///
/// One honest difference from the web. The browser keeps its own rolling trade
/// history (lib/trade-store.ts) so it can reach back further than a broker
/// will serve. The phone has no such store, so everything here is computed
/// from the window the broker itself returns — and the screen SAYS so rather
/// than letting "all time" mean "the last few sessions".
class CombinedScreen extends ConsumerWidget {
  const CombinedScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    // THE WHOLE HISTORY, not the broker's window. Realized P&L is a walk
    // through every fill in order, so the oldest are the ones that must not go
    // missing: a cover with no short in front of it reads as opening a long.
    // A seven-day window would make "over the whole history held" mean the
    // last week, and the figure would move on days nothing was traded.
    final tradesState = ref.watch(allTimeHistoryProvider);
    final posState = ref.watch(allPositionsProvider);
    final prices = ref.watch(priceBookProvider);

    final sources = tradesState.data?.sources ?? const <DeskHistory>[];
    final rows = tradesState.data?.trades ?? const <Tagged<Trade>>[];
    final down = [for (final s in sources) if (s.error != null) s];
    final loading = tradesState.loading && tradesState.data == null;

    // Open P&L, repriced live, so this screen and Positions agree.
    final positions = [
      for (final p in posState.data?.rows ?? const <Position>[])
        p.atPrice(prices(p.symbol)),
    ];

    final today = MarketClock.dayKeyEt(DateTime.now().millisecondsSinceEpoch);

    final sides = <_Side>[];
    for (final b in [BrokerId.ibkr, BrokerId.etrade]) {
      final res = sources.where((r) => r.broker == b).firstOrNull;
      final mine = [for (final t in rows.where((t) => t.broker == b)) t.row];
      final r = computeRealized(mine);
      sides.add(_Side(
        broker: b,
        // Read at all: either side answering is enough to count the desk.
        ok: res != null && (res.liveOk || res.archiveOk),
        error: res?.error,
        realized: r.total,
        todayPnl: r.byDayKey[today] ?? 0,
        byDay: r.byDayKey,
        fills: mine.length,
        from: mine.isEmpty
            ? null
            : mine.map((t) => t.time).reduce((a, b) => a < b ? a : b),
        open: positions
            .where((p) => p.desk == b)
            .fold<double>(0, (a, p) => a + p.pnl),
      ));
    }

    final anyDown = down.isNotEmpty;
    final realized = sides.where((s) => s.ok).fold<double>(0, (a, s) => a + s.realized);
    final todayTotal = sides.where((s) => s.ok).fold<double>(0, (a, s) => a + s.todayPnl);
    final openTotal = sides.where((s) => s.ok).fold<double>(0, (a, s) => a + s.open);

    // Every day either desk closed something, newest first.
    final dayKeys = <String>{for (final s in sides) ...s.byDay.keys}.toList()
      ..sort((a, b) => b.compareTo(a));

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface1,
      onRefresh: () async {
        await ref.read(allTimeHistoryProvider.notifier).refresh();
        await ref.read(allPositionsProvider.notifier).refresh();
      },
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          PageHeader(
            title: 'Combined P&L',
            subtitle: anyDown
                ? 'A desk could not be read — these totals are incomplete.'
                : 'Every desk added together, from every fill either has — the '
                    'brokers plus the saved history.',
          ),
          const SizedBox(height: 16),

          if (loading)
            const Spinner()
          else ...[
            if (anyDown) ...[
              _Notice(
                tone: c.bear,
                text: down.map((f) => f.error!).join(' · '),
              ),
              const SizedBox(height: 12),
            ],

            // Today first. It is the number a trader came to see, and the one
            // most easily misread off an all-time card.
            Row(
              children: [
                Expanded(
                  child: _Tile(
                    label: 'TODAY, REALIZED',
                    value: _signed(todayTotal),
                    tone: _tone(c, todayTotal),
                    note: MarketClock.dayLabelEt(DateTime.now().millisecondsSinceEpoch),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: _Tile(
                    label: 'OPEN, UNREALIZED',
                    value: _signed(openTotal),
                    tone: _tone(c, openTotal),
                    note: '${positions.where((p) => p.quantity != 0).length} position(s)',
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            _Tile(
              label: anyDown ? 'REALIZED (INCOMPLETE)' : 'REALIZED, HISTORY HELD',
              value: _signed(realized),
              tone: _tone(c, realized),
              note: _window(sides),
              wide: true,
            ),
            const SizedBox(height: 16),

            // Per desk.
            for (final s in sides) ...[
              _DeskCard(side: s),
              const SizedBox(height: 10),
            ],

            if (dayKeys.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(
                'BY DAY',
                style: NovaText.display(
                  size: 10,
                  color: c.mutedFg,
                  letterSpacing: 1.1,
                  weight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 8),
              Glass(
                child: Column(
                  children: [
                    for (var i = 0; i < dayKeys.length; i++)
                      _DayRow(
                        dayKey: dayKeys[i],
                        ibkr: sides[0].byDay[dayKeys[i]] ?? 0,
                        etrade: sides[1].byDay[dayKeys[i]] ?? 0,
                        last: i == dayKeys.length - 1,
                      ),
                  ],
                ),
              ),
            ] else
              const EmptyPanel('No closed round trips in the window the brokers serve'),
          ],
        ],
      ),
    );
  }
}

/// One desk's figures.
class _Side {
  final BrokerId broker;
  final bool ok;
  final String? error;

  /// After costs, over everything the broker served.
  final double realized;

  /// After costs, today in New York.
  final double todayPnl;

  final Map<String, double> byDay;
  final int fills;

  /// The oldest fill this desk returned — the real start of "history held".
  final int? from;

  /// Live, unrealized, on what is still open there.
  final double open;

  const _Side({
    required this.broker,
    required this.ok,
    required this.error,
    required this.realized,
    required this.todayPnl,
    required this.byDay,
    required this.fills,
    required this.from,
    required this.open,
  });
}

String _signed(double n) {
  // To the cent FIRST, so a rounding crumb below zero is not printed "−$0.00".
  final v = (n * 100).round() / 100;
  return '${v >= 0 ? '+' : '−'}\$${fmtMoney(v.abs())}';
}

Color _tone(NovaColors c, double n) =>
    ((n * 100).round() / 100) >= 0 ? c.bull : c.bear;

/// What "history held" actually covers, named rather than implied.
String _window(List<_Side> sides) {
  final starts = sides.where((s) => s.ok && s.from != null).map((s) => s.from!);
  if (starts.isEmpty) return 'no fills in range';
  final first = starts.reduce((a, b) => a < b ? a : b);
  final fills = sides.where((s) => s.ok).fold<int>(0, (a, s) => a + s.fills);
  return 'from ${MarketClock.dayLabelEt(first)} · $fills fills the brokers served';
}

class _Notice extends StatelessWidget {
  final Color tone;
  final String text;
  const _Notice({required this.tone, required this.text});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Glass(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      radius: R.lg,
      child: Row(
        children: [
          Icon(Icons.warning_amber_rounded, size: 16, color: tone),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              text,
              style: NovaText.display(size: 11.5, color: c.mutedFg, height: 1.35),
            ),
          ),
        ],
      ),
    );
  }
}

class _Tile extends StatelessWidget {
  final String label;
  final String value;
  final Color tone;
  final String note;
  final bool wide;

  const _Tile({
    required this.label,
    required this.value,
    required this.tone,
    required this.note,
    this.wide = false,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Glass(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      radius: R.xl,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            label,
            style: NovaText.display(
              size: 9.5,
              color: c.mutedFg,
              letterSpacing: 1.1,
              weight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 4),
          Text(
            value,
            style: NovaText.mono(size: wide ? 20 : 17, weight: FontWeight.w600, color: tone),
          ),
          const SizedBox(height: 2),
          Text(
            note,
            style: NovaText.display(size: 10, color: c.mutedFg),
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
        ],
      ),
    );
  }
}

class _DeskCard extends StatelessWidget {
  final _Side side;
  const _DeskCard({required this.side});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    if (!side.ok) {
      return Glass(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        radius: R.xl,
        child: Row(
          children: [
            Text(
              side.broker.short,
              style: NovaText.display(size: 13, weight: FontWeight.w700, color: c.foreground),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                side.error ?? 'could not be read',
                style: NovaText.display(size: 11, color: c.bear),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ],
        ),
      );
    }
    return Glass(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      radius: R.xl,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Text(
                side.broker.short,
                style: NovaText.display(size: 13, weight: FontWeight.w700, color: c.foreground),
              ),
              const Spacer(),
              Text(
                '${side.fills} fills',
                style: NovaText.display(size: 10, color: c.mutedFg),
              ),
            ],
          ),
          const SizedBox(height: 10),
          Row(
            children: [
              Expanded(child: _Pair(label: 'Today', value: side.todayPnl)),
              Expanded(child: _Pair(label: 'Realized', value: side.realized)),
              Expanded(child: _Pair(label: 'Open', value: side.open)),
            ],
          ),
        ],
      ),
    );
  }
}

class _Pair extends StatelessWidget {
  final String label;
  final double value;
  const _Pair({required this.label, required this.value});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(label, style: NovaText.display(size: 10, color: c.mutedFg)),
        const SizedBox(height: 2),
        Text(
          _signed(value),
          style: NovaText.mono(size: 13, weight: FontWeight.w600, color: _tone(c, value)),
        ),
      ],
    );
  }
}

class _DayRow extends StatelessWidget {
  final String dayKey;
  final double ibkr;
  final double etrade;
  final bool last;

  const _DayRow({
    required this.dayKey,
    required this.ibkr,
    required this.etrade,
    required this.last,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final total = ibkr + etrade;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
      decoration: BoxDecoration(
        border: last
            ? null
            : Border(bottom: BorderSide(color: c.border.withValues(alpha: 0.5))),
      ),
      child: Row(
        children: [
          Expanded(
            flex: 4,
            child: Text(
              dayKey,
              style: NovaText.display(size: 11.5, color: c.foreground),
            ),
          ),
          Expanded(
            flex: 3,
            child: Text(
              ibkr == 0 ? '—' : _signed(ibkr),
              textAlign: TextAlign.right,
              style: NovaText.mono(
                size: 11,
                color: ibkr == 0 ? c.mutedFg : _tone(c, ibkr),
              ),
            ),
          ),
          Expanded(
            flex: 3,
            child: Text(
              etrade == 0 ? '—' : _signed(etrade),
              textAlign: TextAlign.right,
              style: NovaText.mono(
                size: 11,
                color: etrade == 0 ? c.mutedFg : _tone(c, etrade),
              ),
            ),
          ),
          Expanded(
            flex: 3,
            child: Text(
              _signed(total),
              textAlign: TextAlign.right,
              style: NovaText.mono(
                size: 11.5,
                weight: FontWeight.w600,
                color: _tone(c, total),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
