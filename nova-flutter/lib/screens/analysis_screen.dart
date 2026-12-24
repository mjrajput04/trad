import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../models/broker.dart';
import '../api/multi_broker.dart';
import '../api/trade_store.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../util/market_clock.dart';
import '../util/pnl.dart';
import '../widgets/data_table.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';

/// Analysis — where the profit and loss actually came from. A port of
/// routes/_app.analysis.tsx, including its reliability warning.
class AnalysisScreen extends ConsumerWidget {
  const AnalysisScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    // The whole history at both desks, the same read the Combined page makes,
    // so the two always agree.
    final state = ref.watch(allTimeHistoryProvider);
    final rows = state.data?.trades ?? const <Tagged<Trade>>[];
    final positions =
        ref.watch(allPositionsProvider).data?.rows ?? const <Position>[];

    // EACH DESK IS WALKED ON ITS OWN, and only the results are added up. A buy
    // at one firm and a sell at the other are two open positions, not a round
    // trip — walking them together cross-matches the same ticker held at two
    // firms and invents a profit nobody made.
    final perDesk = <BrokerId, Realized>{};
    final deskTrades = <BrokerId, List<Trade>>{};
    for (final b in BrokerId.values) {
      final mine = <Trade>[for (final t in rows) if (t.broker == b) t.row];
      deskTrades[b] = mine;
      perDesk[b] = computeRealized(mine);
    }
    final trades = <Trade>[for (final t in rows) t.row];
    final r = mergeRealized(perDesk.values.toList());

    // Which desk came up short, in its own words. These figures are the sum of
    // what was read, so a desk missing from them must be named.
    final deskErrors = <String>[
      for (final s in state.data?.sources ?? const <DeskHistory>[])
        if (s.error != null) s.error!,
    ];

    // Does the fill history actually account for the positions held?
    //
    // These figures come from walking the fills in order and carrying the
    // running position. If the history does not reach back far enough the walk
    // starts mid-position — a cover with no short in front of it reads as
    // opening a long — and every number after it is wrong, confidently and
    // silently. The honest check is cheap: where the walk ends up must match
    // what the broker says is open. Per desk, for the same reason the walk is.
    final mismatched = <String>[];
    for (final b in BrokerId.values) {
      final held = {
        for (final p in positions.where((p) => p.desk == b))
          p.symbol: p.quantity,
      };
      final left = perDesk[b]!.leftovers;
      for (final sym in <String>{...left.keys, ...held.keys}) {
        if (((left[sym] ?? 0) - (held[sym] ?? 0)).round() != 0) {
          mismatched.add(sym);
        }
      }
    }

    final commissions = trades.fold<double>(0, (a, t) => a + t.commission.abs());
    final unrealized = positions.fold<double>(0, (a, p) => a + p.pnl);
    final trips = r.wins + r.losses;
    final winRate = trips > 0 ? (r.wins / trips) * 100 : null;
    final best = r.symbols.isNotEmpty ? r.symbols.first : null;
    final worst = r.symbols.length > 1 ? r.symbols.last : null;

    // ---- Today only ----
    final todayKey = MarketClock.dayKeyEt(DateTime.now().toUtc().millisecondsSinceEpoch);
    final todayTrades = trades
        .where((t) => MarketClock.dayKeyEt(t.time) == todayKey)
        .toList()
      ..sort((a, b) => b.time.compareTo(a.time));
    final todayCommission =
        todayTrades.fold<double>(0, (a, t) => a + t.commission.abs());
    final todayGross = todayTrades.fold<double>(0, (a, t) => a + t.value);
    final todayRealized = r.byDayKey[todayKey] ?? 0;

    final maxAbsSym = math.max(
      1.0,
      r.symbols.fold<double>(0, (a, s) => math.max(a, s.realized.abs())),
    );
    final maxAbsPos = math.max(
      1.0,
      positions.fold<double>(0, (a, p) => math.max(a, p.pnl.abs())),
    );

    // The window this history actually covers. With the archive behind it this
    // is usually everything, but a desk whose saved history could not be read
    // falls back to the broker's own window — so the label still says what the
    // figures are standing on rather than calling it "all time".
    final firstTradeMs = trades
        .where((t) => t.time > 0)
        .fold<int?>(null, (a, t) => a == null || t.time < a ? t.time : a);
    final sinceLabel = firstTradeMs != null
        ? 'since ${MarketClock.dayLabelEt(firstTradeMs)}'
        : 'no fills yet';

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
          // A desk that could not be read at all: its fills are not in any
          // figure below. Said first, because it affects every one of them.
          if (deskErrors.isNotEmpty) ...[
            for (final e in deskErrors)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(Icons.error_outline_rounded, size: 15, color: c.bear),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        e,
                        style: NovaText.display(
                            size: 11.5, color: c.bear, height: 1.45),
                      ),
                    ),
                  ],
                ),
              ),
            const SizedBox(height: 6),
          ],
          if (mismatched.isNotEmpty) ...[
            Container(
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(
                color: c.warn.withValues(alpha: 0.10),
                borderRadius: BorderRadius.circular(R.xxl),
                border: Border.all(color: c.warn.withValues(alpha: 0.30)),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(Icons.warning_amber_rounded, size: 16, color: c.warn),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text.rich(
                      TextSpan(
                        children: [
                          TextSpan(
                            text: 'These figures are not reliable right now. ',
                            style: NovaText.display(
                              size: 11.5,
                              weight: FontWeight.w600,
                              color: c.foreground,
                              height: 1.45,
                            ),
                          ),
                          TextSpan(
                            text: 'Walking the fills for ${mismatched.join(', ')} ends on a '
                                'position the broker does not report holding, which means the '
                                'history here does not reach back to where those positions were '
                                'opened. '
                                'Without the opening fills there is no cost basis, so the '
                                'realized numbers for those symbols are wrong rather than merely '
                                'incomplete. Everything else on this page is unaffected.',
                            style: NovaText.display(
                              size: 11.5,
                              color: c.mutedFg,
                              height: 1.45,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 14),
          ],
          PageHeader(
            icon: Icons.bar_chart_rounded,
            title: 'Analysis',
            subtitle: 'Where your profit and loss actually came from — '
                'round trips matched against average cost, the way IBKR reports it.',
          ),
          const SizedBox(height: 16),

          if (state.loading && state.data == null)
            const Spinner()
          else if (state.data == null && state.hasError)
            ErrorPanel(
              title: 'Could not load trade history from IBKR',
              detail: '${state.error}',
              hint: 'Make sure the IBKR gateway is logged in (Broker page).',
            )
          else ...[
            /* ---- today ---- */
            Glass(
              padding: const EdgeInsets.all(16),
              borderColor: c.info.withValues(alpha: 0.20),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  SectionTitle(
                    icon: Icons.today_outlined,
                    iconColor: c.info,
                    title: 'Today',
                    note: '${todayTrades.length} fills',
                  ),
                  const SizedBox(height: 12),
                  GridView.count(
                    crossAxisCount: 2,
                    shrinkWrap: true,
                    physics: const NeverScrollableScrollPhysics(),
                    mainAxisSpacing: 8,
                    crossAxisSpacing: 8,
                    childAspectRatio: 2.4,
                    children: [
                      _Cell(
                        k: 'Realized today',
                        v: signedMoney(todayRealized),
                        tone: todayRealized >= 0 ? c.bull : c.bear,
                      ),
                      _Cell(k: 'Traded today', v: '\$${fmtMoney(todayGross, 0)}'),
                      _Cell(k: 'Fills', v: '${todayTrades.length}'),
                      _Cell(
                        k: 'Commissions',
                        v: '\$${fmtMoney(todayCommission)}',
                        tone: c.bear,
                      ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(height: 14),

            /* ---- the whole window ---- */
            GridView.count(
              crossAxisCount: 2,
              shrinkWrap: true,
              physics: const NeverScrollableScrollPhysics(),
              mainAxisSpacing: 10,
              crossAxisSpacing: 10,
              childAspectRatio: 1.9,
              children: [
                StatTile(
                  label: 'Realized $sinceLabel',
                  value: signedMoney(r.total),
                  valueColor: r.total >= 0 ? c.bull : c.bear,
                ),
                StatTile(
                  label: 'Unrealized now',
                  value: signedMoney(unrealized),
                  valueColor: unrealized >= 0 ? c.bull : c.bear,
                ),
                StatTile(
                  label: 'Win rate',
                  value: winRate == null ? '—' : '${winRate.toStringAsFixed(1)}%',
                  valueColor: c.info,
                  footer: Text(
                    '${r.wins}W · ${r.losses}L over $trips round trips',
                    style: NovaText.display(size: 10, color: c.mutedFg),
                  ),
                ),
                StatTile(
                  label: 'Commissions',
                  value: '\$${fmtMoney(commissions)}',
                  valueColor: c.bear,
                ),
              ],
            ),
            const SizedBox(height: 14),

            /* ---- best / worst ---- */
            if (best != null)
              Glass(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    SectionTitle(
                      icon: Icons.emoji_events_outlined,
                      iconColor: c.warn,
                      title: 'Best and worst',
                    ),
                    const SizedBox(height: 12),
                    _BestWorstRow(
                      label: 'Best',
                      symbol: best.symbol,
                      value: best.realized,
                      trips: best.trips,
                      tone: c.bull,
                    ),
                    if (worst != null) ...[
                      const SizedBox(height: 8),
                      _BestWorstRow(
                        label: 'Worst',
                        symbol: worst.symbol,
                        value: worst.realized,
                        trips: worst.trips,
                        tone: c.bear,
                      ),
                    ],
                  ],
                ),
              ),
            const SizedBox(height: 14),

            /* ---- realized by day ---- */
            if (r.daily.isNotEmpty) ...[
              Glass(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const SectionTitle(title: 'Daily Realized P&L'),
                    const SizedBox(height: 14),
                    for (final d in r.daily.reversed)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 7),
                        child: _Bar(
                          label: d.label,
                          value: d.pnl,
                          maxAbs: math.max(
                            1,
                            r.daily.fold<double>(0, (a, x) => math.max(a, x.pnl.abs())),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 14),
            ],

            /* ---- realized by stock ---- */
            if (r.symbols.isNotEmpty) ...[
              Glass(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const SectionTitle(title: 'Realized P&L by Stock'),
                    const SizedBox(height: 14),
                    for (final s in r.symbols)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 7),
                        child: _Bar(
                          label: s.symbol,
                          value: s.realized,
                          maxAbs: maxAbsSym,
                          onTap: () => context.push('/stock/${s.symbol}'),
                          note: '${s.trips} trip${s.trips == 1 ? '' : 's'}',
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 14),
            ],

            /* ---- open positions ---- */
            if (positions.isNotEmpty)
              Glass(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const SectionTitle(title: 'Open Positions — Unrealized P&L'),
                    const SizedBox(height: 14),
                    for (final p in positions)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 7),
                        child: _Bar(
                          label: p.symbol,
                          value: p.pnl,
                          maxAbs: maxAbsPos,
                          onTap: () => context.push('/stock/${p.symbol}'),
                          note: '${p.quantity.toStringAsFixed(0)} @ '
                              '\$${fmtMoney(p.entryPrice)}',
                        ),
                      ),
                  ],
                ),
              ),
          ],
        ],
      ),
    );
  }
}

class _Cell extends StatelessWidget {
  final String k;
  final String v;
  final Color? tone;
  const _Cell({required this.k, required this.v, this.tone});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Hairline(
      padding: const EdgeInsets.all(10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Text(
            k.toUpperCase(),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NovaText.display(size: 9.5, color: c.mutedFg, letterSpacing: 0.8),
          ),
          const SizedBox(height: 3),
          FittedBox(
            fit: BoxFit.scaleDown,
            alignment: Alignment.centerLeft,
            child: Text(
              v,
              style: NovaText.mono(
                size: 16,
                weight: FontWeight.w700,
                color: tone ?? c.foreground,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _BestWorstRow extends StatelessWidget {
  final String label;
  final String symbol;
  final double value;
  final int trips;
  final Color tone;

  const _BestWorstRow({
    required this.label,
    required this.symbol,
    required this.value,
    required this.trips,
    required this.tone,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Hairline(
      radius: R.lg,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      onTap: () => context.push('/stock/$symbol'),
      child: Row(
        children: [
          SizedBox(
            width: 46,
            child: Text(
              label.toUpperCase(),
              style: NovaText.display(size: 9.5, color: c.mutedFg, letterSpacing: 0.8),
            ),
          ),
          Expanded(
            child: Text(
              symbol,
              style: NovaText.display(
                size: 13,
                weight: FontWeight.w600,
                color: c.foreground,
              ),
            ),
          ),
          Text(
            '$trips trip${trips == 1 ? '' : 's'}',
            style: NovaText.display(size: 10.5, color: c.mutedFg),
          ),
          const SizedBox(width: 10),
          Text(
            signedMoney(value),
            style: NovaText.mono(size: 13, weight: FontWeight.w600, color: tone),
          ),
        ],
      ),
    );
  }
}

/// A signed horizontal bar: green to the right of zero, red to the left.
class _Bar extends StatelessWidget {
  final String label;
  final double value;
  final double maxAbs;
  final String? note;
  final VoidCallback? onTap;

  const _Bar({
    required this.label,
    required this.value,
    required this.maxAbs,
    this.note,
    this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final up = value >= 0;
    final frac = (value.abs() / maxAbs).clamp(0.0, 1.0);

    final row = Row(
      children: [
        SizedBox(
          width: 58,
          child: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NovaText.display(
              size: 12,
              weight: FontWeight.w600,
              color: c.foreground,
            ),
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: LayoutBuilder(
            builder: (context, box) {
              final half = box.maxWidth / 2;
              return SizedBox(
                height: 16,
                child: Stack(
                  children: [
                    // the zero line
                    Positioned(
                      left: half - 0.5,
                      top: 0,
                      bottom: 0,
                      child: Container(width: 1, color: c.line),
                    ),
                    Positioned(
                      left: up ? half : half - half * frac,
                      width: half * frac,
                      top: 4,
                      height: 8,
                      child: Container(
                        decoration: BoxDecoration(
                          color: up ? c.bull : c.bear,
                          borderRadius: BorderRadius.horizontal(
                            left: Radius.circular(up ? 0 : R.pill),
                            right: Radius.circular(up ? R.pill : 0),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              );
            },
          ),
        ),
        const SizedBox(width: 8),
        SizedBox(
          width: 86,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            mainAxisSize: MainAxisSize.min,
            children: [
              FittedBox(
                fit: BoxFit.scaleDown,
                alignment: Alignment.centerRight,
                child: Text(
                  signedMoney(value),
                  style: NovaText.mono(
                    size: 12,
                    weight: FontWeight.w600,
                    color: up ? c.bull : c.bear,
                  ),
                ),
              ),
              if (note != null)
                Text(
                  note!,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NovaText.display(size: 9.5, color: c.mutedFg),
                ),
            ],
          ),
        ),
      ],
    );

    if (onTap == null) return row;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(R.sm),
      child: row,
    );
  }
}
