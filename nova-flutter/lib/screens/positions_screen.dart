import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/ibkr.dart';
import '../models/broker.dart';
import '../state/poller.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../widgets/data_table.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';
import '../widgets/responsive.dart';
import '../widgets/trail_stop_sheet.dart';

/// Open Positions — a port of routes/_app.positions.tsx.
class PositionsScreen extends ConsumerStatefulWidget {
  const PositionsScreen({super.key});

  @override
  ConsumerState<PositionsScreen> createState() => _PositionsScreenState();
}

class _PositionsScreenState extends ConsumerState<PositionsScreen> {
  bool _closing = false;

  static const _cols = [
    Col('Symbol', span: 3),
    Col('Desk', span: 2),
    Col('Qty', span: 2, align: TextAlign.right),
    Col('Entry', span: 3, align: TextAlign.right),
    Col('Mark', span: 3, align: TextAlign.right),
    Col('Unrealized P&L', span: 4, align: TextAlign.right),
    Col('%', span: 3, align: TextAlign.right),
    Col('', span: 3, align: TextAlign.right),
  ];

  Future<void> _confirmClose(Position p) async {
    // The phone can only close at IBKR. Etrade here has placeOrder but no
    // closePosition, and a sell outside regular hours has to go as a LIMIT or
    // E*TRADE rejects it — that rule lives in the engine, not in this client.
    // Wiring a half-built exit to real money is worse than sending the user to
    // the web, so the button says so instead of trying.
    if (p.isEtrade) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text(
            'E*TRADE positions close from the web terminal — '
            'the phone cannot place that exit yet.',
          ),
        ),
      );
      return;
    }
    final side = p.quantity > 0 ? 'SELL' : 'BUY';
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) {
        final c = ctx.nova;
        return AlertDialog(
          title: Text(
            'Close ${p.symbol}?',
            style: NovaText.display(size: 16, weight: FontWeight.w600, color: c.foreground),
          ),
          content: Text(
            '$side ${p.quantity.abs().toStringAsFixed(0)} @ market — send to IBKR?',
            style: NovaText.display(size: 13, color: c.mutedFg, height: 1.45),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: Text('Cancel', style: NovaText.display(size: 13, color: c.mutedFg)),
            ),
            FilledButton(
              style: FilledButton.styleFrom(backgroundColor: c.bear),
              onPressed: () => Navigator.pop(ctx, true),
              child: Text(
                'Close position',
                style: NovaText.display(
                  size: 13,
                  weight: FontWeight.w600,
                  color: c.background,
                ),
              ),
            ),
          ],
        );
      },
    );
    if (ok != true || !mounted) return;

    setState(() => _closing = true);
    final messenger = ScaffoldMessenger.of(context);
    try {
      final result = await Ibkr.closePosition(p.conid, p.quantity);
      messenger.showSnackBar(
        SnackBar(
          content: Text('Close order sent to IBKR — #${result.orderId} (${result.status})'),
        ),
      );
      ref.read(allPositionsProvider.notifier).refresh();
      ref.read(ordersProvider.notifier).refresh();
      ref.read(summaryProvider.notifier).refresh();
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
      );
    } finally {
      if (mounted) setState(() => _closing = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final state = ref.watch(allPositionsProvider);
    // Repriced through the same PriceBook the Alerts screen uses, so the two
    // can never disagree. The brokers' own marks are cached, and in pre/post
    // hours a thin book leaves an old print standing as "last": that is how
    // the web showed NUAI at $5.11 / -$1,547 while Alerts had $5.35 / -$184.
    final prices = ref.watch(priceBookProvider);
    final positions = [
      for (final p in state.data ?? const <Position>[]) p.atPrice(prices(p.symbol)),
    ];
    final tradingOff = !ref.watch(tradingAllowedProvider);
    final total = positions.fold<double>(0, (a, r) => a + r.pnl);

    // Ask for a live quote on everything held, at either desk, and keep the
    // persistent price book in step with each snapshot. Without this the
    // PriceBook has nothing for these symbols and every row silently falls
    // back to the broker's cached mark — the bug this screen is here to fix.
    final displaySyms = <String>{
      for (final p in positions)
        if (p.quantity != 0) p.symbol,
    }.toList();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) ref.read(displaySymbolsProvider.notifier).set(displaySyms);
    });
    ref.listen<Polled<List<Snapshot>>>(displayQuotesProvider, (_, next) {
      final snaps = next.data;
      if (snaps != null) ref.read(livePricesProvider.notifier).merge(snaps);
    });

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface1,
      onRefresh: () => ref.read(allPositionsProvider.notifier).refresh(),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Expanded(
                child: PageHeader(
                  title: 'Open Positions',
                  subtitle: 'Live mark-to-market P&L across every connected broker.',
                ),
              ),
              const SizedBox(width: 10),
              Glass(
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
                radius: R.xl,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      'TOTAL UNREALIZED',
                      style: NovaText.display(
                        size: 9.5,
                        color: c.mutedFg,
                        letterSpacing: 1.1,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      signedMoney(total),
                      style: NovaText.mono(
                        size: 17,
                        weight: FontWeight.w600,
                        color: total >= 0 ? c.bull : c.bear,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 18),
          if (state.loading && state.data == null)
            const Spinner()
          else if (state.data == null && state.hasError)
            ErrorPanel(
              title: 'Could not load positions',
              detail: '${state.error}',
              hint: 'Both desks failed. Check the Broker page: the IBKR gateway\n'
                  'must be logged in and E*TRADE authorised.',
            )
          else if (positions.isEmpty)
            const EmptyPanel('No open positions')
          else
            Glass(
              child: WideTable(
                minWidth: 700,
                header: const TableHead(_cols),
                rows: [
                  for (var i = 0; i < positions.length; i++)
                    Builder(
                      builder: (_) {
                        final r = positions[i];
                        final up = r.pnl >= 0;
                        return TableRow2(
                          columns: _cols,
                          last: i == positions.length - 1,
                          cells: [
                            Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                TextCell(r.symbol, weight: FontWeight.w600),
                                Text(
                                  r.assetClass,
                                  style: NovaText.display(size: 10, color: c.mutedFg),
                                ),
                              ],
                            ),
                            // The desk rides on the ROW, not a page heading:
                            // once both are listed together the rows are
                            // interleaved, and a Close has to be aimed.
                            Align(
                              alignment: Alignment.centerLeft,
                              child: Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 7,
                                  vertical: 3,
                                ),
                                decoration: BoxDecoration(
                                  color: (r.isEtrade ? c.primary : c.bull)
                                      .withValues(alpha: 0.14),
                                  borderRadius: BorderRadius.circular(R.sm),
                                ),
                                child: Text(
                                  r.isEtrade ? 'E*TRADE' : 'IBKR',
                                  style: NovaText.display(
                                    size: 9.5,
                                    weight: FontWeight.w600,
                                    color: r.isEtrade ? c.primary : c.bull,
                                  ),
                                ),
                              ),
                            ),
                            NumCell(r.quantity.toStringAsFixed(0)),
                            NumCell('\$${fmtMoney(r.entryPrice)}', color: c.mutedFg),
                            NumCell('\$${fmtMoney(r.currentPrice)}'),
                            NumCell(
                              signedMoney(r.pnl),
                              color: up ? c.bull : c.bear,
                              weight: FontWeight.w600,
                            ),
                            Delta(value: r.pnlPct),
                            Row(
                              mainAxisAlignment: MainAxisAlignment.end,
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                // Both exits speak IBKR only. Leaving them live
                                // on an E*TRADE row would aim a real order at
                                // the wrong desk, so they are shut off there
                                // and say why rather than failing on tap.
                                _RowBtn(
                                  icon: Icons.shield_outlined,
                                  tone: c.primary,
                                  tooltip: r.isEtrade
                                      ? 'Trailing stops for E*TRADE are set from the web terminal'
                                      : tradingOff
                                          ? tradingDisabledMessage
                                          : 'Protect with a trailing stop',
                                  enabled: !tradingOff && !r.isEtrade,
                                  onTap: () => showTrailStop(context, position: r),
                                ),
                                const SizedBox(width: 5),
                                _RowBtn(
                                  icon: tradingOff
                                      ? Icons.lock_outline_rounded
                                      : Icons.close_rounded,
                                  tone: tradingOff || r.isEtrade ? c.mutedFg : c.bear,
                                  tooltip: r.isEtrade
                                      ? 'E*TRADE positions close from the web terminal'
                                      : tradingOff
                                          ? tradingDisabledMessage
                                          : 'Close position '
                                              '(${r.quantity > 0 ? 'SELL' : 'BUY'} '
                                              '${r.quantity.abs().toStringAsFixed(0)} @ MKT)',
                                  enabled: !tradingOff && !_closing && !r.isEtrade,
                                  onTap: () => _confirmClose(r),
                                ),
                              ],
                            ),
                          ],
                        );
                      },
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _RowBtn extends StatelessWidget {
  final IconData icon;
  final Color tone;
  final String tooltip;
  final bool enabled;
  final VoidCallback onTap;

  const _RowBtn({
    required this.icon,
    required this.tone,
    required this.tooltip,
    required this.enabled,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Tooltip(
      message: tooltip,
      child: Opacity(
        opacity: enabled ? 1 : 0.4,
        child: Material(
          color: c.surface2,
          borderRadius: BorderRadius.circular(R.sm - 2),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onTap: enabled ? onTap : null,
            child: Container(
              height: 28,
              width: 28,
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(R.sm - 2),
                border: Border.all(color: c.line),
              ),
              child: Icon(icon, size: 14, color: tone),
            ),
          ),
        ),
      ),
    );
  }
}
