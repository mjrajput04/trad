import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/broker.dart';
import '../api/watchlist.dart';
import '../models/broker.dart';
import '../state/poller.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';
import '../widgets/sparkline.dart';
import '../widgets/symbol_picker.dart';

/* ------------------------------------------------------------ providers */

/// Every watchlist this account owns. Supabase row-level security already
/// scopes the query, so there is no user filter here.
final watchlistsProvider = FutureProvider<List<Watchlist>>(
  (ref) => Watchlists.all(),
);

/// Which tab is open. Null means "the first one", resolved at render time so a
/// freshly created list can be selected before the query has refreshed.
final activeWatchlistProvider = StateProvider<String?>((ref) => null);

final watchlistItemsProvider =
    FutureProvider.family<WatchlistWithItems?, String>(
  (ref, id) => Watchlists.withItems(id),
);

/// 20-point sparklines for the symbols on screen, from IBKR's 1-day 5-minute
/// history. Capped at ten symbols, exactly as the web page caps it: each one
/// is its own round-trip and the row only needs a shape, not a chart.
class Sparklines extends StateNotifier<Map<String, List<double>>> {
  Sparklines() : super(const {});

  List<String> _symbols = const [];
  bool _busy = false;

  Future<void> load(List<String> symbols) async {
    final next = symbols.take(10).toList();
    if (_busy) return;
    final same = next.length == _symbols.length &&
        List.generate(next.length, (i) => next[i] == _symbols[i])
            .every((x) => x);
    if (same && state.isNotEmpty) return;
    _symbols = next;
    if (next.isEmpty) {
      state = const {};
      return;
    }
    _busy = true;
    try {
      final conids = await Broker.resolveConids(next);
      final out = <String, List<double>>{...state};
      for (final e in conids.entries) {
        try {
          final bars = await Broker.chart(
              conid: e.value, symbol: e.key, period: '1d', bar: '5min');
          final closes = bars.map((b) => b.c).toList();
          final tail = closes.length > 20
              ? closes.sublist(closes.length - 20)
              : closes;
          // Fewer than ten points is a shape nobody can read — leave it blank
          // rather than drawing a line that implies a trend.
          if (tail.length >= 10) out[e.key] = tail;
        } catch (_) {
          // one symbol's history missing is not the row's problem
        }
      }
      if (mounted) state = out;
    } catch (_) {
      // gateway asleep — the rows still show live quotes, just no shape
    } finally {
      _busy = false;
    }
  }
}

final sparklinesProvider =
    StateNotifierProvider<Sparklines, Map<String, List<double>>>(
  (ref) => Sparklines(),
);

/* --------------------------------------------------------------- screen */

/// Watchlists — a port of routes/_app.watchlist.tsx.
class WatchlistScreen extends ConsumerStatefulWidget {
  const WatchlistScreen({super.key});

  @override
  ConsumerState<WatchlistScreen> createState() => _WatchlistScreenState();
}

class _WatchlistScreenState extends ConsumerState<WatchlistScreen> {
  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final lists = ref.watch(watchlistsProvider);

    // Live quotes for whatever this list holds, merged into the shared price
    // book so the rest of the app sees them too.
    ref.listen<Polled<List<Snapshot>>>(displayQuotesProvider, (_, next) {
      final snaps = next.data;
      if (snaps != null) ref.read(livePricesProvider.notifier).merge(snaps);
    });

    return lists.when(
      loading: () => const Spinner(),
      error: (e, _) => ListView(
        padding: const EdgeInsets.all(14),
        children: [
          ErrorPanel(
            title: 'Could not load your watchlists',
            detail: '$e',
            hint: 'They live in your NOVA account, not on the broker — '
                'check the connection and pull to retry.',
          ),
        ],
      ),
      data: (all) {
        final activeId = ref.watch(activeWatchlistProvider) ??
            (all.isNotEmpty ? all.first.id : null);

        return RefreshIndicator(
          color: c.primary,
          backgroundColor: c.surface1,
          onRefresh: () async {
            ref.invalidate(watchlistsProvider);
            if (activeId != null) ref.invalidate(watchlistItemsProvider(activeId));
          },
          child: ListView(
            padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
            children: [
              PageHeader(
                icon: Icons.visibility_outlined,
                title: 'Watchlists',
                subtitle: 'Realtime quotes with sparklines and quick trade.',
                trailing: _IconAction(
                  icon: Icons.add_rounded,
                  label: 'New',
                  onTap: _newList,
                ),
              ),
              const SizedBox(height: 14),

              if (all.isNotEmpty) ...[
                SizedBox(
                  height: 34,
                  child: ListView.separated(
                    scrollDirection: Axis.horizontal,
                    itemCount: all.length,
                    separatorBuilder: (_, __) => const SizedBox(width: 8),
                    itemBuilder: (context, i) {
                      final w = all[i];
                      final active = w.id == activeId;
                      return _Tab(
                        name: w.name,
                        active: active,
                        onTap: () => ref
                            .read(activeWatchlistProvider.notifier)
                            .state = w.id,
                        onDelete: () => _deleteList(w),
                      );
                    },
                  ),
                ),
                const SizedBox(height: 14),
              ],

              if (activeId == null)
                _EmptyState(
                  icon: Icons.star_outline_rounded,
                  title: 'No Watchlists',
                  message: 'Create your first watchlist to start tracking symbols.',
                  action: 'Create Watchlist',
                  onAction: _newList,
                )
              else
                _ListBody(watchlistId: activeId),
            ],
          ),
        );
      },
    );
  }

  /* ----------------------------------------------------------- actions */

  Future<void> _newList() async {
    final name = await showDialog<String>(
      context: context,
      builder: (_) => const _NameDialog(),
    );
    if (name == null || name.trim().isEmpty || !mounted) return;
    final messenger = ScaffoldMessenger.of(context);
    try {
      final created = await Watchlists.create(name.trim());
      ref.read(activeWatchlistProvider.notifier).state = created.id;
      ref.invalidate(watchlistsProvider);
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
      );
    }
  }

  Future<void> _deleteList(Watchlist w) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => _Confirm(
        title: 'Delete "${w.name}"?',
        body: 'The list and everything on it goes. Your positions and orders '
            'are untouched.',
        confirm: 'Delete',
      ),
    );
    if (ok != true || !mounted) return;
    final messenger = ScaffoldMessenger.of(context);
    try {
      await Watchlists.destroy(w.id);
      ref.read(activeWatchlistProvider.notifier).state = null;
      ref.invalidate(watchlistsProvider);
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
      );
    }
  }
}

/* ------------------------------------------------------------ list body */

class _ListBody extends ConsumerWidget {
  final String watchlistId;
  const _ListBody({required this.watchlistId});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    final data = ref.watch(watchlistItemsProvider(watchlistId));

    return data.when(
      loading: () => const Spinner(padding: 48),
      error: (e, _) => ErrorPanel(title: 'Could not load this list', detail: '$e'),
      data: (wl) {
        final items = wl?.items ?? const <WatchlistItem>[];
        final symbols = items.map((i) => i.symbol).toList();

        // Hand the symbols to the shared poller and ask for their shapes.
        WidgetsBinding.instance.addPostFrameCallback((_) {
          ref.read(displaySymbolsProvider.notifier).set(symbols);
          ref.read(sparklinesProvider.notifier).load(symbols);
        });

        if (items.isEmpty) {
          return _EmptyState(
            icon: Icons.add_rounded,
            title: 'Empty Watchlist',
            message: 'Add symbols to start tracking their performance.',
            action: 'Add Symbols',
            onAction: () => _addSymbol(context, ref),
          );
        }

        final quotes = {
          for (final q in ref.watch(displayQuotesProvider).data ??
              const <Snapshot>[])
            q.symbol: q,
        };
        final sparks = ref.watch(sparklinesProvider);
        final prices = ref.watch(priceBookProvider);

        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Glass(
              padding: EdgeInsets.zero,
              clipBehavior: Clip.antiAlias,
              child: Column(
                children: [
                  // Column head — the web's 12-col grid, trimmed to what a
                  // phone can show without a horizontal scroll.
                  Container(
                    padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
                    decoration: BoxDecoration(
                      border: Border(bottom: BorderSide(color: c.line)),
                    ),
                    child: Row(
                      children: [
                        Expanded(
                          flex: 4,
                          child: Text('SYMBOL', style: _head(context)),
                        ),
                        Expanded(
                          flex: 3,
                          child: Text(
                            'LAST',
                            textAlign: TextAlign.right,
                            style: _head(context),
                          ),
                        ),
                        Expanded(
                          flex: 3,
                          child: Text(
                            'CHANGE',
                            textAlign: TextAlign.right,
                            style: _head(context),
                          ),
                        ),
                        SizedBox(
                          width: 64,
                          child: Text(
                            'TREND',
                            textAlign: TextAlign.right,
                            style: _head(context),
                          ),
                        ),
                      ],
                    ),
                  ),
                  for (var i = 0; i < items.length; i++)
                    _Row2(
                      item: items[i],
                      quote: quotes[items[i].symbol],
                      price: prices(items[i].symbol),
                      spark: sparks[items[i].symbol] ?? const [],
                      last: i == items.length - 1,
                      onRemove: () async {
                        final messenger = ScaffoldMessenger.of(context);
                        try {
                          await Watchlists.remove(items[i].id);
                          ref.invalidate(watchlistItemsProvider(watchlistId));
                        } catch (e) {
                          messenger.showSnackBar(
                            SnackBar(
                              content: Text(
                                e.toString().replaceFirst('Exception: ', ''),
                              ),
                            ),
                          );
                        }
                      },
                    ),
                ],
              ),
            ),
            const SizedBox(height: 12),
            _IconAction(
              icon: Icons.add_rounded,
              label: 'Add Symbol',
              wide: true,
              onTap: () => _addSymbol(context, ref),
            ),
          ],
        );
      },
    );
  }

  TextStyle _head(BuildContext context) => NovaText.display(
        size: 9.5,
        weight: FontWeight.w600,
        color: context.nova.mutedFg,
        letterSpacing: 0.9,
      );

  Future<void> _addSymbol(BuildContext context, WidgetRef ref) async {
    final data = ref.read(watchlistItemsProvider(watchlistId)).value;
    final already = (data?.items ?? const <WatchlistItem>[])
        .map((i) => i.symbol)
        .toSet();
    final picked = await showSymbolPicker(
      context,
      already: already,
      title: 'Add Symbols',
    );
    if (picked == null) return;
    if (!context.mounted) return;
    final messenger = ScaffoldMessenger.of(context);
    try {
      await Watchlists.add(watchlistId, picked.symbol, picked.name);
      ref.invalidate(watchlistItemsProvider(watchlistId));
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
      );
    }
  }
}

class _Row2 extends StatelessWidget {
  final WatchlistItem item;
  final Snapshot? quote;
  final double? price;
  final List<double> spark;
  final bool last;
  final VoidCallback onRemove;

  const _Row2({
    required this.item,
    required this.quote,
    required this.price,
    required this.spark,
    required this.last,
    required this.onRemove,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final change = quote?.changePct ?? 0;
    final up = change >= 0;
    final shown = price ?? quote?.last ?? 0;

    return Dismissible(
      key: ValueKey(item.id),
      direction: DismissDirection.endToStart,
      onDismissed: (_) => onRemove(),
      background: Container(
        color: c.bear.withValues(alpha: 0.18),
        alignment: Alignment.centerRight,
        padding: const EdgeInsets.only(right: 18),
        child: Icon(Icons.delete_outline_rounded, size: 18, color: c.bear),
      ),
      child: InkWell(
        onTap: () => context.push('/stock/${item.symbol}'),
        child: Container(
          padding: const EdgeInsets.fromLTRB(14, 11, 14, 11),
          decoration: BoxDecoration(
            border: Border(
              bottom: BorderSide(color: last ? Colors.transparent : c.line),
            ),
          ),
          child: Row(
            children: [
              Expanded(
                flex: 4,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      item.symbol,
                      style: NovaText.display(
                        size: 13,
                        weight: FontWeight.w600,
                        color: c.foreground,
                      ),
                    ),
                    if ((item.name ?? '').isNotEmpty)
                      Text(
                        item.name!,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: NovaText.display(size: 10.5, color: c.mutedFg),
                      ),
                  ],
                ),
              ),
              Expanded(
                flex: 3,
                child: Text(
                  shown > 0 ? '\$${fmtMoney(shown)}' : '--',
                  textAlign: TextAlign.right,
                  style: NovaText.mono(size: 12.5, color: c.foreground),
                ),
              ),
              Expanded(
                flex: 3,
                child: Align(
                  alignment: Alignment.centerRight,
                  child: shown > 0
                      ? Delta(value: change)
                      : Text(
                          '--',
                          style: NovaText.mono(size: 12, color: c.mutedFg),
                        ),
                ),
              ),
              SizedBox(
                width: 64,
                child: Align(
                  alignment: Alignment.centerRight,
                  child: spark.length >= 2
                      ? Sparkline(
                          data: spark,
                          positive: up,
                          width: 60,
                          height: 24,
                        )
                      : Container(
                          width: 60,
                          height: 24,
                          decoration: BoxDecoration(
                            color: c.surface2.withValues(alpha: 0.5),
                            borderRadius: BorderRadius.circular(R.sm),
                          ),
                        ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/* ------------------------------------------------------------- pieces */

class _Tab extends StatelessWidget {
  final String name;
  final bool active;
  final VoidCallback onTap;
  final VoidCallback onDelete;

  const _Tab({
    required this.name,
    required this.active,
    required this.onTap,
    required this.onDelete,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Container(
      decoration: BoxDecoration(
        color: active ? c.primary.withValues(alpha: 0.15) : c.surface1,
        borderRadius: BorderRadius.circular(R.lg),
        border: Border.all(color: c.line),
      ),
      child: Row(
        children: [
          InkWell(
            onTap: onTap,
            borderRadius: BorderRadius.horizontal(left: Radius.circular(R.lg)),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Text(
                name,
                style: NovaText.display(
                  size: 11.5,
                  weight: active ? FontWeight.w600 : FontWeight.w400,
                  color: active ? c.foreground : c.mutedFg,
                ),
              ),
            ),
          ),
          InkWell(
            onTap: onDelete,
            borderRadius: BorderRadius.horizontal(right: Radius.circular(R.lg)),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
              child: Icon(
                Icons.delete_outline_rounded,
                size: 13,
                color: c.mutedFg,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _IconAction extends StatelessWidget {
  final IconData icon;
  final String label;
  final bool wide;
  final VoidCallback onTap;

  const _IconAction({
    required this.icon,
    required this.label,
    required this.onTap,
    this.wide = false,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(R.lg),
      child: Container(
        height: wide ? 42 : 32,
        alignment: Alignment.center,
        padding: const EdgeInsets.symmetric(horizontal: 12),
        decoration: BoxDecoration(
          gradient: c.gradientPrimary,
          borderRadius: BorderRadius.circular(R.lg),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 15, color: c.background),
            const SizedBox(width: 6),
            Text(
              label,
              style: NovaText.display(
                size: 12,
                weight: FontWeight.w700,
                color: c.background,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _EmptyState extends StatelessWidget {
  final IconData icon;
  final String title;
  final String message;
  final String action;
  final VoidCallback onAction;

  const _EmptyState({
    required this.icon,
    required this.title,
    required this.message,
    required this.action,
    required this.onAction,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Glass(
      padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 40),
      child: Column(
        children: [
          Icon(icon, size: 40, color: c.mutedFg.withValues(alpha: 0.5)),
          const SizedBox(height: 14),
          Text(
            title,
            style: NovaText.display(
              size: 15,
              weight: FontWeight.w600,
              color: c.foreground,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            message,
            textAlign: TextAlign.center,
            style: NovaText.display(size: 12, color: c.mutedFg, height: 1.45),
          ),
          const SizedBox(height: 16),
          _IconAction(icon: Icons.add_rounded, label: action, onTap: onAction),
        ],
      ),
    );
  }
}

class _NameDialog extends StatefulWidget {
  const _NameDialog();

  @override
  State<_NameDialog> createState() => _NameDialogState();
}

class _NameDialogState extends State<_NameDialog> {
  final _ctl = TextEditingController();

  @override
  void dispose() {
    _ctl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return AlertDialog(
      backgroundColor: c.popover,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(R.xl),
        side: BorderSide(color: c.line),
      ),
      title: Text(
        'New watchlist',
        style: NovaText.display(
          size: 15,
          weight: FontWeight.w600,
          color: c.foreground,
        ),
      ),
      content: TextField(
        controller: _ctl,
        autofocus: true,
        textInputAction: TextInputAction.done,
        onSubmitted: (v) => Navigator.pop(context, v),
        style: NovaText.display(size: 14, color: c.foreground),
        decoration: InputDecoration(
          hintText: 'Watchlist name…',
          hintStyle: NovaText.display(size: 13.5, color: c.mutedFg),
          filled: true,
          fillColor: c.surface2,
          border: OutlineInputBorder(
            borderRadius: BorderRadius.circular(R.lg),
            borderSide: BorderSide(color: c.line),
          ),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(R.lg),
            borderSide: BorderSide(color: c.line),
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text('Cancel', style: NovaText.display(size: 12.5, color: c.mutedFg)),
        ),
        TextButton(
          onPressed: () => Navigator.pop(context, _ctl.text),
          child: Text(
            'Create',
            style: NovaText.display(
              size: 12.5,
              weight: FontWeight.w600,
              color: c.primary,
            ),
          ),
        ),
      ],
    );
  }
}

class _Confirm extends StatelessWidget {
  final String title;
  final String body;
  final String confirm;

  const _Confirm({
    required this.title,
    required this.body,
    required this.confirm,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return AlertDialog(
      backgroundColor: c.popover,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(R.xl),
        side: BorderSide(color: c.line),
      ),
      title: Text(
        title,
        style: NovaText.display(
          size: 15,
          weight: FontWeight.w600,
          color: c.foreground,
        ),
      ),
      content: Text(
        body,
        style: NovaText.display(size: 12.5, color: c.mutedFg, height: 1.45),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context, false),
          child: Text('Cancel', style: NovaText.display(size: 12.5, color: c.mutedFg)),
        ),
        TextButton(
          onPressed: () => Navigator.pop(context, true),
          child: Text(
            confirm,
            style: NovaText.display(
              size: 12.5,
              weight: FontWeight.w600,
              color: c.bear,
            ),
          ),
        ),
      ],
    );
  }
}
