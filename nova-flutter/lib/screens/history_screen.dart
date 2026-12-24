import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/multi_broker.dart';
import '../api/trade_store.dart';
import '../models/broker.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../util/market_clock.dart';
import '../widgets/alert_cards.dart';
import '../widgets/data_table.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';
import '../widgets/responsive.dart';

/// Trade History — a port of routes/_app.history.tsx.
///
/// EVERY FILL EVER, AT BOTH DESKS. A broker only answers for so long: IBKR
/// stops at about a week, E*TRADE's order book at two years. Everything older
/// comes from the saved archive, which the server-side mailer writes. See
/// api/trade_store.dart for how the two are merged.
///
/// Trading days and times are US/Eastern: grouping by the viewer's own clock
/// split one US session across two days.
class HistoryScreen extends ConsumerWidget {
  const HistoryScreen({super.key});

  static const _cols = [
    Col('Time', span: 4),
    Col('Desk', span: 3),
    Col('Symbol', span: 4),
    Col('Side', span: 3),
    Col('Qty', span: 2, align: TextAlign.right),
    Col('Price', span: 4, align: TextAlign.right),
    Col('Value', span: 4, align: TextAlign.right),
  ];

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    final state = ref.watch(allTimeHistoryProvider);
    final history = state.data;
    final rows = history?.trades ?? const <Tagged<Trade>>[];
    final trades = <Trade>[for (final t in rows) t.row];

    final buys = trades.where((t) => t.side == 'BUY').length;
    final sells = trades.length - buys;
    final grossTraded = trades.fold<double>(0, (a, t) => a + t.value);
    final totalCommission =
        trades.fold<double>(0, (a, t) => a + t.commission.abs());
    // Fills counted with no commission because nobody knows what they cost.
    // Named rather than silently added at zero: a total with these in it is
    // short by whatever they cost.
    final uncosted =
        fillsWithoutCost(trades, DateTime.now().millisecondsSinceEpoch);

    // Group by trading day, most recent first. Already sorted by the store.
    final groups = <String, List<Tagged<Trade>>>{};
    for (final t in rows) {
      groups.putIfAbsent(MarketClock.dayKeyEt(t.row.time), () => []).add(t);
    }

    // Which desk came up short, in its own words.
    final broken = [
      for (final s in history?.sources ?? const <DeskHistory>[])
        if (s.error != null) s,
    ];

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface1,
      onRefresh: () => ref.read(allTimeHistoryProvider.notifier).refresh(),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          const PageHeader(
            icon: Icons.history_rounded,
            title: 'Trade History',
            subtitle: 'Every fill at both desks. A broker only answers for so '
                'long — IBKR for about a week — so anything older comes from '
                'the saved history.',
          ),
          const SizedBox(height: 16),
          GridView.count(
            crossAxisCount: 2,
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            mainAxisSpacing: 10,
            crossAxisSpacing: 10,
            childAspectRatio: 2.1,
            children: [
              StatTile(
                label: 'Executions',
                value: '${trades.length}',
                valueColor: c.info,
              ),
              StatTile(
                label: 'Buys / Sells',
                value: '$buys / $sells',
                valueColor: c.violet,
              ),
              StatTile(
                label: 'Gross Traded',
                value: '\$${fmtMoney(grossTraded, 0)}',
                valueColor: c.bull,
              ),
              StatTile(
                label: 'Commissions',
                value: '\$${fmtMoney(totalCommission)}',
                valueColor: c.bear,
              ),
            ],
          ),

          // A page that is not whole must say so rather than let a total pass
          // for the truth.
          if (broken.isNotEmpty) ...[
            const SizedBox(height: 12),
            for (final s in broken)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(Icons.warning_amber_rounded, size: 14, color: c.warn),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        s.error!,
                        style: NovaText.display(
                            size: 11, color: c.warn, height: 1.4),
                      ),
                    ),
                  ],
                ),
              ),
          ],
          if (uncosted.isNotEmpty) ...[
            const SizedBox(height: 6),
            Text(
              '${uncosted.length} ${uncosted.length == 1 ? 'fill is' : 'fills are'} '
              'counted with no commission — the broker no longer lists what '
              'they cost and no saved copy has it. The total above is short by '
              'whatever that was.',
              style: NovaText.display(size: 11, color: c.mutedFg, height: 1.4),
            ),
          ],

          const SizedBox(height: 16),
          if (state.loading && state.data == null)
            const Spinner()
          else if (state.data == null && state.hasError)
            ErrorPanel(
              title: 'Could not load trade history',
              detail: '${state.error}',
              hint: 'Neither desk answered and the saved history could not be '
                  'read. Check the Broker page, then pull to retry.',
            )
          else if (trades.isEmpty)
            const EmptyPanel(
              'No executed trades. Anything traded from this app, from the '
              'web, or by the auto-trader will appear here.',
            )
          else
            for (final entry in groups.entries)
              Padding(
                padding: const EdgeInsets.only(bottom: 14),
                child: Glass(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 14, vertical: 9),
                        decoration: BoxDecoration(
                          color: c.surface1.withValues(alpha: 0.5),
                          border: Border(bottom: BorderSide(color: c.line)),
                        ),
                        child: Row(
                          children: [
                            Expanded(
                              child: Text(
                                MarketClock.dayLabelEt(
                                    entry.value.first.row.time),
                                style: NovaText.display(
                                  size: 13,
                                  weight: FontWeight.w600,
                                  color: c.foreground,
                                ),
                              ),
                            ),
                            Text(
                              '${entry.value.length} trades · '
                              '\$${fmtMoney(entry.value.fold<double>(0, (a, t) => a + t.row.value), 0)}',
                              style: NovaText.mono(size: 11, color: c.mutedFg),
                            ),
                          ],
                        ),
                      ),
                      WideTable(
                        minWidth: 620,
                        header: const TableHead(_cols),
                        rows: [
                          for (var i = 0; i < entry.value.length; i++)
                            Builder(
                              builder: (_) {
                                final t = entry.value[i].row;
                                return TableRow2(
                                  columns: _cols,
                                  last: i == entry.value.length - 1,
                                  cells: [
                                    TextCell(
                                      MarketClock.timeLabelEt(t.time),
                                      size: 11,
                                      color: c.mutedFg,
                                    ),
                                    DeskBadge(entry.value[i].broker),
                                    TextCell(t.symbol,
                                        weight: FontWeight.w600),
                                    SideBadge(t.side,
                                        bullish: t.side == 'BUY'),
                                    NumCell(t.quantity.toStringAsFixed(0)),
                                    NumCell('\$${fmtMoney(t.price)}'),
                                    NumCell('\$${fmtMoney(t.value)}',
                                        color: c.mutedFg),
                                  ],
                                );
                              },
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
        ],
      ),
    );
  }
}
