import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../models/broker.dart';
import '../state/poller.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';
import '../widgets/quick_trade.dart';
import '../widgets/tradingview_chart.dart';

/// One stock — a port of routes/_app.stock.$symbol.tsx: the live quote, the
/// full TradingView chart, IBKR's market data and the trade buttons.
class StockScreen extends ConsumerStatefulWidget {
  final String symbol;
  const StockScreen({super.key, required this.symbol});

  @override
  ConsumerState<StockScreen> createState() => _StockScreenState();
}

class _StockScreenState extends ConsumerState<StockScreen> {
  @override
  void initState() {
    super.initState();
    // One symbol on screen → one symbol in the shared quote poller.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) {
        ref.read(displaySymbolsProvider.notifier).set([widget.symbol]);
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final sym = widget.symbol;

    ref.listen<Polled<List<Snapshot>>>(displayQuotesProvider, (_, next) {
      final snaps = next.data;
      if (snaps != null) ref.read(livePricesProvider.notifier).merge(snaps);
    });

    final state = ref.watch(displayQuotesProvider);
    final q = (state.data ?? const <Snapshot>[])
        .where((s) => s.symbol == sym)
        .firstOrNull;
    final price = ref.watch(priceBookProvider)(sym) ?? q?.last ?? 0;
    final change = q?.changePct ?? 0;
    final up = change >= 0;

    final owned = ref.watch(ownedQtyProvider)[sym] ?? 0;
    final tradingOn = ref.watch(tradingAllowedProvider);

    return ListView(
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 40),
      children: [
        /* ---- header ---- */
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Hairline(
              radius: R.lg,
              padding: const EdgeInsets.all(9),
              onTap: () =>
                  context.canPop() ? context.pop() : context.go('/alerts'),
              child: Icon(
                Icons.arrow_back_rounded,
                size: 17,
                color: c.foreground,
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Text(
                        sym,
                        style: NovaText.display(
                          size: 21,
                          weight: FontWeight.w700,
                          color: c.foreground,
                        ),
                      ),
                      if (owned != 0) ...[
                        const SizedBox(width: 8),
                        Chip2(
                          owned < 0
                              ? 'Short ${owned.abs().toStringAsFixed(0)}'
                              : 'Holding ${owned.toStringAsFixed(0)}',
                          color: c.primary,
                          size: 10,
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 2),
                  if (price > 0)
                    Row(
                      children: [
                        Text(
                          '\$${fmtMoney(price)}',
                          style: NovaText.mono(
                            size: 17,
                            weight: FontWeight.w600,
                            color: c.foreground,
                          ),
                        ),
                        const SizedBox(width: 8),
                        Icon(
                          up
                              ? Icons.trending_up_rounded
                              : Icons.trending_down_rounded,
                          size: 15,
                          color: up ? c.bull : c.bear,
                        ),
                        const SizedBox(width: 3),
                        Text(
                          '${up ? '+' : ''}${change.toStringAsFixed(2)}%',
                          style: NovaText.mono(
                            size: 13.5,
                            color: up ? c.bull : c.bear,
                          ),
                        ),
                      ],
                    )
                  else if (state.loading && state.data == null)
                    Row(
                      children: [
                        SizedBox(
                          width: 12,
                          height: 12,
                          child: CircularProgressIndicator(
                            strokeWidth: 1.5,
                            color: c.mutedFg,
                          ),
                        ),
                        const SizedBox(width: 7),
                        Text(
                          'loading quote…',
                          style: NovaText.display(size: 12, color: c.mutedFg),
                        ),
                      ],
                    )
                  else
                    Text(
                      'IBKR quote unavailable — log in to the gateway '
                      '(Broker page)',
                      style: NovaText.display(size: 11, color: c.warn),
                    ),
                ],
              ),
            ),
          ],
        ),
        const SizedBox(height: 14),

        /* ---- the chart ---- */
        Glass(
          padding: EdgeInsets.zero,
          clipBehavior: Clip.antiAlias,
          child: SizedBox(
            height: 420,
            child: TradingViewChart(symbol: sym),
          ),
        ),
        const SizedBox(height: 14),

        /* ---- market data ---- */
        Glass(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SectionTitle(
                title: 'Market Data',
                note: 'live from IBKR',
              ),
              const SizedBox(height: 10),
              _Stat('Open', q?.open, null),
              _Stat('High', q?.high, c.bull),
              _Stat('Low', q?.low, c.bear),
              _Stat('Prev Close', q?.prevClose, null),
              _Stat('Bid', q?.bid, null),
              _Stat('Ask', q?.ask, null),
              _Stat.text(
                'Volume',
                (q?.volume ?? 0) > 0 ? fmtCompact(q!.volume) : '—',
                null,
                last: true,
              ),
            ],
          ),
        ),
        const SizedBox(height: 14),

        /* ---- trade ---- */
        Glass(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                'Trade $sym',
                style: NovaText.display(
                  size: 13,
                  weight: FontWeight.w600,
                  color: c.foreground,
                ),
              ),
              const SizedBox(height: 3),
              Text(
                'Popup ma quantity, Market/Limit, trailing stop-loss ane '
                'take-profit set kari shakaay.',
                style: NovaText.display(
                  size: 11,
                  color: c.mutedFg,
                  height: 1.4,
                ),
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  Expanded(
                    child: _TradeBtn(
                      label: owned < 0
                          ? 'Cover ${owned.abs().toStringAsFixed(0)}'
                          : 'Buy',
                      icon: Icons.north_east_rounded,
                      color: c.bull,
                      enabled: tradingOn,
                      onTap: () => showQuickTrade(
                        context,
                        symbol: sym,
                        side: 'BUY',
                        ownedQty: owned,
                        defaults: price > 0
                            ? QuickTradeDefaults(price: price)
                            : null,
                      ),
                    ),
                  ),
                  if (owned != 0) ...[
                    const SizedBox(width: 8),
                    Expanded(
                      child: _TradeBtn(
                        label: owned > 0
                            ? 'Sell ${owned.toStringAsFixed(0)}'
                            : 'Sell short',
                        icon: Icons.south_east_rounded,
                        color: c.bear,
                        enabled: tradingOn,
                        onTap: () => showQuickTrade(
                          context,
                          symbol: sym,
                          side: 'SELL',
                          ownedQty: owned,
                          defaults: price > 0
                              ? QuickTradeDefaults(price: price)
                              : null,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
              const SizedBox(height: 12),
              Text(
                '⚠ Orders are sent live to your IBKR account. '
                'Trading involves risk.',
                style: NovaText.display(size: 10, color: c.mutedFg),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _Stat extends StatelessWidget {
  final String label;
  final String value;
  final Color? tone;
  final bool last;

  const _Stat.text(this.label, this.value, this.tone, {this.last = false});

  factory _Stat(String label, double? v, Color? tone, {bool last = false}) =>
      _Stat.text(
        label,
        (v ?? 0) > 0 ? '\$${fmtMoney(v!)}' : '—',
        tone,
        last: last,
      );

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Container(
      padding: const EdgeInsets.symmetric(vertical: 7),
      decoration: BoxDecoration(
        border: Border(
          bottom: BorderSide(color: last ? Colors.transparent : c.line),
        ),
      ),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Text(label, style: NovaText.display(size: 11.5, color: c.mutedFg)),
          Text(
            value,
            style: NovaText.mono(
              size: 12.5,
              weight: FontWeight.w600,
              color: tone ?? c.foreground,
            ),
          ),
        ],
      ),
    );
  }
}

class _TradeBtn extends StatelessWidget {
  final String label;
  final IconData icon;
  final Color color;
  final bool enabled;
  final VoidCallback onTap;

  const _TradeBtn({
    required this.label,
    required this.icon,
    required this.color,
    required this.enabled,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Opacity(
      // Faded and inert while trading is switched off, exactly as on the web —
      // the broker layer refuses the order anyway.
      opacity: enabled ? 1 : 0.4,
      child: InkWell(
        onTap: enabled
            ? onTap
            : () => ScaffoldMessenger.of(context).showSnackBar(
                  const SnackBar(content: Text(tradingDisabledMessage)),
                ),
        borderRadius: BorderRadius.circular(R.lg),
        child: Container(
          height: 44,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: enabled ? color : c.surface3,
            borderRadius: BorderRadius.circular(R.lg),
            boxShadow: enabled ? c.glow(color, blur: 24, opacity: 0.40) : null,
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                enabled ? icon : Icons.lock_outline_rounded,
                size: 16,
                color: enabled ? c.background : c.mutedFg,
              ),
              const SizedBox(width: 6),
              Text(
                label,
                style: NovaText.display(
                  size: 13.5,
                  weight: FontWeight.w700,
                  color: enabled ? c.background : c.mutedFg,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
