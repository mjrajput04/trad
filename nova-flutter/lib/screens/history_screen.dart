import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../models/broker.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../util/market_clock.dart';
import '../widgets/data_table.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';
import '../widgets/responsive.dart';

/// Trade History — a port of routes/_app.history.tsx.
///
/// Trading days and times are US/Eastern: grouping by the viewer's own clock
/// split one US session across two days.
class HistoryScreen extends ConsumerWidget {
  const HistoryScreen({super.key});

  static const _cols = [
    Col('Time', span: 4),
    Col('Symbol', span: 4),
    Col('Side', span: 3),
    Col('Qty', span: 2, align: TextAlign.right),
    Col('Price', span: 4, align: TextAlign.right),
    Col('Value', span: 4, align: TextAlign.right),
  ];

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    final state = ref.watch(tradesProvider);
    final trades = state.data ?? const <Trade>[];

    final buys = trades.where((t) => t.side == 'BUY').length;
    final sells = trades.length - buys;
    final grossTraded = trades.fold<double>(0, (a, t) => a + t.value);
    final totalCommission = trades.fold<double>(0, (a, t) => a + t.commission.abs());

    // Group by trading day, most recent first.
    final sorted = [...trades]..sort((a, b) => b.time.compareTo(a.time));
    final groups = <String, List<Trade>>{};
    for (final t in sorted) {
      groups.putIfAbsent(MarketClock.dayKeyEt(t.time), () => []).add(t);
    }

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface1,
      onRefresh: () => ref.read(tradesProvider.notifier).refresh(),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          const PageHeader(
            icon: Icons.history_rounded,
            title: 'Trade History',
            subtitle: 'Your executed IBKR trades. IBKR itself only keeps about 7 days '
                'of executions, whatever is asked of it.',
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
          const SizedBox(height: 16),
          if (state.loading && state.data == null)
            const Spinner()
          else if (state.data == null && state.hasError)
            ErrorPanel(
              title: 'Could not load trade history from IBKR',
              detail: '${state.error}',
              hint: 'Make sure the IBKR gateway is logged in (Broker page).',
            )
          else if (trades.isEmpty)
            const EmptyPanel(
              'No executed trades in the last 7 days. Trades placed from this app or '
              'from IBKR will appear here.',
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
                        padding:
                            const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
                        decoration: BoxDecoration(
                          color: c.surface1.withValues(alpha: 0.5),
                          border: Border(bottom: BorderSide(color: c.line)),
                        ),
                        child: Row(
                          children: [
                            Expanded(
                              child: Text(
                                MarketClock.dayLabelEt(entry.value.first.time),
                                style: NovaText.display(
                                  size: 13,
                                  weight: FontWeight.w600,
                                  color: c.foreground,
                                ),
                              ),
                            ),
                            Text(
                              '${entry.value.length} trades · '
                              '\$${fmtMoney(entry.value.fold<double>(0, (a, t) => a + t.value), 0)}',
                              style: NovaText.mono(size: 11, color: c.mutedFg),
                            ),
                          ],
                        ),
                      ),
                      WideTable(
                        minWidth: 560,
                        header: const TableHead(_cols),
                        rows: [
                          for (var i = 0; i < entry.value.length; i++)
                            Builder(
                              builder: (_) {
                                final t = entry.value[i];
                                return TableRow2(
                                  columns: _cols,
                                  last: i == entry.value.length - 1,
                                  cells: [
                                    TextCell(
                                      MarketClock.timeLabelEt(t.time),
                                      size: 11,
                                      color: c.mutedFg,
                                    ),
                                    TextCell(t.symbol, weight: FontWeight.w600),
                                    SideBadge(t.side, bullish: t.side == 'BUY'),
                                    NumCell(t.quantity.toStringAsFixed(0)),
                                    NumCell('\$${fmtMoney(t.price)}'),
                                    NumCell('\$${fmtMoney(t.value)}', color: c.mutedFg),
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
