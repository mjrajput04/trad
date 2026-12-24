import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../models/broker.dart';
import '../api/multi_broker.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../widgets/data_table.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';

/// Portfolio — a port of routes/_app.portfolio.tsx: the four KPIs, the open
/// positions summary, the sector allocation donut and the account overview.
class PortfolioScreen extends ConsumerWidget {
  const PortfolioScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    // Both desks added up, like the web's Portfolio page. A net liquidation
    // that silently reports one account of two is not a portfolio.
    final sumState = ref.watch(allBalancesProvider);
    final posState = ref.watch(allPositionsProvider);
    final prices = ref.watch(priceBookProvider);
    final summary = sumState.data?.combined;
    final positions = [
      for (final p in posState.data?.rows ?? const <Position>[])
        p.atPrice(prices(p.symbol)),
    ];
    // True when a desk failed, so every total below is UNDERSTATED.
    final partial = sumState.data?.partial == true ||
        failures(posState.data?.results ?? const []).isNotEmpty;
    final loading = (sumState.loading && summary == null) ||
        (posState.loading && posState.data == null);

    final chartColors = [c.chart1, c.chart3, c.chart2, c.chart4, c.chart5, c.mutedFg];

    // Sector allocation built from real positions.
    final sectorMap = <String, double>{};
    for (final p in positions) {
      final s = p.sector.isNotEmpty ? p.sector : (p.assetClass.isNotEmpty ? p.assetClass : 'Other');
      sectorMap[s] = (sectorMap[s] ?? 0) + p.marketValue.abs();
    }
    final totalMv = sectorMap.values.fold<double>(0, (a, b) => a + b);
    final allocation = sectorMap.entries.toList().asMap().entries.map((e) {
      final pctOf = totalMv > 0 ? (e.value.value / totalMv) * 100 : 0.0;
      return (
        name: e.value.key,
        value: double.parse(pctOf.toStringAsFixed(1)),
        color: chartColors[e.key % chartColors.length],
      );
    }).toList();

    final totalPnl = positions.fold<double>(0, (a, p) => a + p.pnl);
    final unrealizedPct = (summary?.netLiquidation ?? 0) > 0
        ? (totalPnl / summary!.netLiquidation) * 100
        : 0.0;

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface1,
      onRefresh: () async {
        await ref.read(allBalancesProvider.notifier).refresh();
        await ref.read(allPositionsProvider.notifier).refresh();
      },
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          PageHeader(
            title: 'Portfolio',
            subtitle: partial
                // Say it where the numbers are, not in a log. A total that
                // leaves an account out looks exactly like a smaller account.
                ? 'One desk could not be read — every figure below is understated.'
                : 'Net liquidation, exposure and allocation across both desks.',
          ),
          const SizedBox(height: 16),
          if (loading)
            const Spinner()
          else if (summary == null && sumState.hasError)
            ErrorPanel(
              title: 'Could not load the account from IBKR',
              detail: '${sumState.error}',
              hint: 'Make sure the IBKR gateway is logged in (Broker page).',
            )
          else ...[
            /* ---- KPIs ---- */
            GridView.count(
              crossAxisCount: 2,
              shrinkWrap: true,
              physics: const NeverScrollableScrollPhysics(),
              mainAxisSpacing: 10,
              crossAxisSpacing: 10,
              childAspectRatio: 1.75,
              children: [
                StatTile(
                  label: 'Net Liquidation',
                  value: money(summary?.netLiquidation ?? 0),
                  icon: Icons.account_balance_wallet_outlined,
                ),
                StatTile(
                  label: 'Unrealized P&L',
                  value: signedMoney(totalPnl),
                  valueColor: totalPnl >= 0 ? c.bull : c.bear,
                  icon: Icons.trending_up_rounded,
                  footer: Delta(value: unrealizedPct),
                ),
                StatTile(
                  label: 'Buying Power',
                  value: money(summary?.buyingPower ?? 0),
                  icon: Icons.trending_up_rounded,
                ),
                StatTile(
                  label: 'Excess Liquidity',
                  value: money(summary?.excessLiquidity ?? 0),
                  icon: Icons.shield_outlined,
                ),
              ],
            ),
            const SizedBox(height: 16),

            /* ---- open positions summary ---- */
            Glass(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const SectionTitle(title: 'Open Positions Summary'),
                  const SizedBox(height: 12),
                  if (positions.isEmpty)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 28),
                      child: Text(
                        'No open positions',
                        textAlign: TextAlign.center,
                        style: NovaText.display(size: 13, color: c.mutedFg),
                      ),
                    )
                  else
                    for (final p in positions)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 8),
                        child: Hairline(
                          radius: R.lg,
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                          child: Row(
                            children: [
                              Container(
                                height: 32,
                                width: 32,
                                alignment: Alignment.center,
                                decoration: BoxDecoration(
                                  color: c.surface2,
                                  borderRadius: BorderRadius.circular(R.sm - 2),
                                ),
                                child: Text(
                                  p.symbol.length >= 2
                                      ? p.symbol.substring(0, 2)
                                      : p.symbol,
                                  style: NovaText.display(
                                    size: 10,
                                    weight: FontWeight.w700,
                                    color: c.foreground,
                                  ),
                                ),
                              ),
                              const SizedBox(width: 10),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Text(
                                      p.symbol,
                                      style: NovaText.display(
                                        size: 13,
                                        weight: FontWeight.w600,
                                        color: c.foreground,
                                      ),
                                    ),
                                    Text(
                                      '${p.quantity.toStringAsFixed(0)} '
                                      '${p.assetClass == 'OPT' ? 'contracts' : 'shares'} '
                                      '@ \$${fmtMoney(p.entryPrice)}',
                                      style:
                                          NovaText.display(size: 11, color: c.mutedFg),
                                    ),
                                  ],
                                ),
                              ),
                              Column(
                                crossAxisAlignment: CrossAxisAlignment.end,
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Text(
                                    signedMoney(p.pnl),
                                    style: NovaText.mono(
                                      size: 13,
                                      weight: FontWeight.w600,
                                      color: p.pnl >= 0 ? c.bull : c.bear,
                                    ),
                                  ),
                                  Delta(value: p.pnlPct),
                                ],
                              ),
                            ],
                          ),
                        ),
                      ),
                ],
              ),
            ),
            const SizedBox(height: 16),

            /* ---- allocation ---- */
            Glass(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const SectionTitle(title: 'Allocation'),
                  const SizedBox(height: 12),
                  if (allocation.isEmpty)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 28),
                      child: Text(
                        'No positions',
                        textAlign: TextAlign.center,
                        style: NovaText.display(size: 13, color: c.mutedFg),
                      ),
                    )
                  else ...[
                    SizedBox(
                      height: 180,
                      child: PieChart(
                        PieChartData(
                          sectionsSpace: 0,
                          centerSpaceRadius: 45,
                          sections: [
                            for (final a in allocation)
                              PieChartSectionData(
                                value: a.value,
                                color: a.color,
                                radius: 25,
                                showTitle: false,
                              ),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(height: 12),
                    for (final a in allocation)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 6),
                        child: Row(
                          children: [
                            Container(
                              width: 8,
                              height: 8,
                              decoration:
                                  BoxDecoration(color: a.color, shape: BoxShape.circle),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                a.name,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: NovaText.display(size: 12, color: c.mutedFg),
                              ),
                            ),
                            Text(
                              '${a.value}%',
                              style: NovaText.mono(size: 12, color: c.foreground),
                            ),
                          ],
                        ),
                      ),
                  ],
                ],
              ),
            ),
            const SizedBox(height: 16),

            /* ---- account overview ---- */
            Glass(
              padding: const EdgeInsets.all(16),
              child: Stack(
                clipBehavior: Clip.none,
                children: [
                  CornerWash(color: c.violet, size: 160),
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Row(
                        children: [
                          Container(
                            height: 28,
                            width: 28,
                            decoration: BoxDecoration(
                              gradient: c.gradientPrimary,
                              borderRadius: BorderRadius.circular(R.sm - 2),
                            ),
                            child: Icon(
                              Icons.psychology_outlined,
                              size: 16,
                              color: c.background,
                            ),
                          ),
                          const SizedBox(width: 8),
                          Text(
                            'Account Overview',
                            style: NovaText.display(
                              size: 13.5,
                              weight: FontWeight.w600,
                              color: c.foreground,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      for (final item in [
                        (label: 'Total Cash', value: money(summary?.totalCash ?? 0)),
                        (
                          label: 'Available Funds',
                          value: money(summary?.availableFunds ?? 0)
                        ),
                        (
                          label: 'Init Margin Req',
                          value: money(summary?.initMarginReq ?? 0)
                        ),
                        (
                          label: 'Maint Margin Req',
                          value: money(summary?.maintMarginReq ?? 0)
                        ),
                      ])
                        Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: Hairline(
                            radius: R.lg,
                            padding: const EdgeInsets.all(12),
                            child: Row(
                              children: [
                                Expanded(
                                  child: Text(
                                    item.label.toUpperCase(),
                                    style: NovaText.display(
                                      size: 10,
                                      color: c.mutedFg,
                                      letterSpacing: 1.1,
                                    ),
                                  ),
                                ),
                                Text(
                                  item.value,
                                  style: NovaText.mono(
                                    size: 15,
                                    weight: FontWeight.w600,
                                    color: c.foreground,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                    ],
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
