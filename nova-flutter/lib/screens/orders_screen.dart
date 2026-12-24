import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/etrade.dart';
import '../api/ibkr.dart';
import '../api/multi_broker.dart';
import '../models/broker.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../widgets/data_table.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';
import '../widgets/responsive.dart';

/// Orders — a port of routes/_app.orders.tsx, including the honesty rules it
/// carries about what filled versus what was merely asked for.
class OrdersScreen extends ConsumerStatefulWidget {
  const OrdersScreen({super.key});

  @override
  ConsumerState<OrdersScreen> createState() => _OrdersScreenState();
}

const _tabs = ['Working', 'Filled', 'Canceled', 'Rejected'];

class _OrdersScreenState extends ConsumerState<OrdersScreen> {
  String _tab = 'Working';
  bool _cancelling = false;

  static const _cols = [
    Col('Time', span: 3),
    Col('Symbol', span: 3),
    Col('Desk', span: 2),
    Col('Side', span: 2),
    Col('Type', span: 3),
    Col('Qty', span: 3, align: TextAlign.right),
    Col('Price', span: 3, align: TextAlign.right),
    Col('Total', span: 3, align: TextAlign.right),
    Col('Status', span: 3),
    Col('', span: 3, align: TextAlign.right),
  ];

  Future<void> _cancel(BrokerOrder o, BrokerId b) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) {
        final c = ctx.nova;
        return AlertDialog(
          title: Text(
            'Cancel order?',
            style: NovaText.display(size: 16, weight: FontWeight.w600, color: c.foreground),
          ),
          content: Text(
            '${o.side} ${o.quantity.toStringAsFixed(0)} ${o.symbol} at ${b.short} '
            '(order #${o.orderId})',
            style: NovaText.display(size: 13, color: c.mutedFg, height: 1.45),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: Text('Keep it', style: NovaText.display(size: 13, color: c.mutedFg)),
            ),
            FilledButton(
              style: FilledButton.styleFrom(backgroundColor: c.bear),
              onPressed: () => Navigator.pop(ctx, true),
              child: Text(
                'Cancel order',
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

    setState(() => _cancelling = true);
    final messenger = ScaffoldMessenger.of(context);
    try {
      // At the desk that holds it. Cancelling an E*TRADE order through IBKR
      // would report success and leave the real order working.
      await (b == BrokerId.etrade
          ? Etrade.cancelOrder(o.orderId)
          : Ibkr.cancelOrder(o.orderId));
      messenger.showSnackBar(
          SnackBar(content: Text('Order cancelled at ${b.short}')));
      ref.read(allOrdersProvider.notifier).refresh();
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
      );
    } finally {
      if (mounted) setState(() => _cancelling = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    // Both desks, newest first, each row carrying the firm that holds it —
    // the web's Orders page has read both since the second account was
    // funded, and an order book missing half the orders is a trap.
    final state = ref.watch(allOrdersProvider);
    final all = state.data?.rows ?? const <Tagged<BrokerOrder>>[];
    final orders = all.where((t) => t.row.status == _tab).toList(growable: false);
    final down = failures(state.data?.results ?? const []);

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface1,
      onRefresh: () => ref.read(allOrdersProvider.notifier).refresh(),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Expanded(
                child: PageHeader(
                  title: 'Orders',
                  subtitle: 'Live order book synced with the IBKR Gateway.',
                ),
              ),
              Text(
                '${all.length} total',
                style: NovaText.display(size: 11.5, color: c.mutedFg),
              ),
            ],
          ),
          const SizedBox(height: 14),
          SizedBox(
            height: 34,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              itemCount: _tabs.length,
              separatorBuilder: (_, __) => const SizedBox(width: 6),
              itemBuilder: (context, i) {
                final t = _tabs[i];
                final n = all.where((x) => x.row.status == t).length;
                final active = _tab == t;
                return Material(
                  color: active ? c.primary.withValues(alpha: 0.15) : c.surface1,
                  borderRadius: BorderRadius.circular(R.sm),
                  clipBehavior: Clip.antiAlias,
                  child: InkWell(
                    onTap: () => setState(() => _tab = t),
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 12),
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(R.sm),
                        border: Border.all(color: c.line),
                      ),
                      child: Text(
                        n > 0 ? '$t ($n)' : t,
                        style: NovaText.display(
                          size: 12,
                          weight: active ? FontWeight.w600 : FontWeight.w500,
                          color: active ? c.foreground : c.mutedFg,
                        ),
                      ),
                    ),
                  ),
                );
              },
            ),
          ),
          const SizedBox(height: 14),
          if (state.loading && state.data == null)
            const Spinner()
          else if (state.data == null && state.hasError)
            ErrorPanel(
              title: 'Could not load orders',
              detail: '${state.error}',
              hint: 'Both desks failed. Check the Broker page: the IBKR '
                  'gateway must be logged in and E*TRADE authorised.',
            )
          else ...[
            // Name a desk that could not be read: a book that is quietly half
            // a book looks exactly like a quiet day.
            if (down.isNotEmpty) ...[
              Glass(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                radius: R.lg,
                child: Row(
                  children: [
                    Icon(Icons.warning_amber_rounded, size: 16, color: c.bear),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        down.map((f) => '${f.label}: ${f.error}').join(' · '),
                        style: NovaText.display(
                            size: 11.5, color: c.mutedFg, height: 1.35),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
            ],
            if (orders.isEmpty)
              EmptyPanel('No ${_tab.toLowerCase()} orders')
            else
              Glass(
                child: WideTable(
                  minWidth: 780,
                  header: const TableHead(_cols),
                  rows: [
                    for (var i = 0; i < orders.length; i++)
                      _OrderRow(
                        o: orders[i].row,
                        broker: orders[i].broker,
                        tab: _tab,
                        last: i == orders.length - 1,
                        onCancel: _cancelling
                            ? null
                            : () => _cancel(orders[i].row, orders[i].broker),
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

class _OrderRow extends StatelessWidget {
  final BrokerOrder o;
  final BrokerId broker;
  final String tab;
  final bool last;
  final VoidCallback? onCancel;

  const _OrderRow({
    required this.o,
    required this.broker,
    required this.tab,
    required this.last,
    this.onCancel,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final role = o.role;

    // Ordered is not traded. Show what filled against what was asked whenever
    // the two differ, and grey the figure out when nothing filled at all.
    final Widget qtyCell;
    if (o.filled > 0 && o.filled < o.quantity) {
      qtyCell = NumCell(
        '${o.filled.toStringAsFixed(0)} / ${o.quantity.toStringAsFixed(0)}',
        color: c.warn,
      );
    } else if (o.filled > 0) {
      qtyCell = NumCell(o.filled.toStringAsFixed(0));
    } else {
      qtyCell = NumCell(o.quantity.toStringAsFixed(0), color: c.mutedFg);
    }

    // Price: once an order has filled, the only honest number is what it filled
    // AT. Total: money only moved where shares did, so that is the only place
    // a total belongs — a page of cancelled intentions is not turnover.
    final done = o.filled > 0;
    final shown = done && o.avgPrice > 0 ? o.avgPrice : o.price;
    final value = done ? (o.avgPrice > 0 ? o.avgPrice : o.price) * o.filled : 0.0;

    final (IconData icon, Color tone, String label) = switch (tab) {
      'Working' => (Icons.schedule_rounded, c.warn, 'Working'),
      'Filled' => (Icons.check_rounded, c.bull, 'Filled'),
      'Canceled' => (Icons.close_rounded, c.mutedFg, 'Canceled'),
      _ => (Icons.close_rounded, c.bear, 'Rejected'),
    };

    return TableRow2(
      columns: _OrdersScreenState._cols,
      last: last,
      cells: [
        TextCell(o.time, size: 11, color: c.mutedFg),
        TextCell(o.symbol, weight: FontWeight.w600),
        TextCell(broker.short, size: 10, color: c.mutedFg),
        // What the broker ACTUALLY called it, when that says more than the
        // side does: SELL_SHORT is an entry, BUY_TO_COVER is an exit, and
        // both collapse to a plain SELL/BUY that reads the other way round.
        SideBadge(
          o.action.contains('_') ? o.action.replaceAll('_', ' ') : o.side,
          bullish: o.side == 'BUY',
        ),
        Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              children: [
                Flexible(child: TextCell(o.type, size: 11, color: c.mutedFg)),
                // The session is exactly what gets an order refused out of
                // hours, so an extended-hours order says so.
                if (o.session == 'EXTENDED') ...[
                  const SizedBox(width: 3),
                  Text('EXT', style: NovaText.display(size: 9, color: c.warn)),
                ],
                if (o.tif == 'GOOD_UNTIL_CANCEL' || o.tif == 'GTC') ...[
                  const SizedBox(width: 3),
                  Text('GTC', style: NovaText.display(size: 9, color: c.mutedFg)),
                ],
              ],
            ),
            if (role != null)
              Text(
                role.label,
                style: NovaText.display(
                  size: 9,
                  weight: FontWeight.w700,
                  color: role.tone == 'bull' ? c.bull : c.bear,
                  letterSpacing: 0.4,
                ),
              ),
          ],
        ),
        qtyCell,
        Column(
          crossAxisAlignment: CrossAxisAlignment.end,
          mainAxisSize: MainAxisSize.min,
          children: [
            NumCell(shown > 0 ? fmtMoney(shown) : 'MKT'),
            if (!done && shown > 0)
              Text('asking', style: NovaText.display(size: 9, color: c.mutedFg)),
          ],
        ),
        NumCell(value > 0 ? fmtMoney(value) : '—', color: c.mutedFg),
        Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 12, color: tone),
            const SizedBox(width: 3),
            Flexible(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(label, style: NovaText.display(size: 11, color: tone)),
                  // Where the broker's own word differs from the bucket it was
                  // sorted into, show it: an order that EXPIRED holding 300
                  // traded shares read simply "Canceled".
                  if (o.rawStatus.isNotEmpty &&
                      o.rawStatus.toUpperCase() != tab.toUpperCase() &&
                      !(tab == 'Filled' && o.rawStatus.toUpperCase() == 'EXECUTED') &&
                      !(tab == 'Canceled' && o.rawStatus.toUpperCase().startsWith('CANCEL')))
                    Text(
                      o.rawStatus.toUpperCase(),
                      style: NovaText.display(
                        size: 9,
                        color: c.mutedFg,
                        letterSpacing: 0.4,
                      ),
                    ),
                ],
              ),
            ),
          ],
        ),
        if (tab == 'Working' && onCancel != null)
          TextButton(
            style: TextButton.styleFrom(
              padding: EdgeInsets.zero,
              minimumSize: Size.zero,
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
            onPressed: onCancel,
            child: Text('Cancel', style: NovaText.display(size: 11, color: c.bear)),
          )
        else
          const SizedBox.shrink(),
      ],
    );
  }
}
