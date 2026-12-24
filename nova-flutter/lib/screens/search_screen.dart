import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/broker.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../util/symbols.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';

/// Symbol search — the mobile home of components/SymbolSelector.tsx.
///
/// The 51-symbol scanner universe is matched locally and instantly; anything
/// else in the US market is resolved live from IBKR, so a stock the engine
/// does not scan can still be opened and traded.
class SearchScreen extends ConsumerStatefulWidget {
  const SearchScreen({super.key});

  @override
  ConsumerState<SearchScreen> createState() => _SearchScreenState();
}

class _SearchScreenState extends ConsumerState<SearchScreen> {
  final _ctl = TextEditingController();
  final _focus = FocusNode();
  Timer? _debounce;

  String _query = '';
  String _debounced = '';
  bool _searching = false;
  List<({int conid, String symbol, String name, String exchange})> _remote = [];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _focus.requestFocus());
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _ctl.dispose();
    _focus.dispose();
    super.dispose();
  }

  void _onChanged(String v) {
    setState(() => _query = v);
    _debounce?.cancel();
    // 400 ms, the same pause the web selector waits before asking the gateway.
    _debounce = Timer(const Duration(milliseconds: 400), () {
      final q = v.trim();
      if (q == _debounced) return;
      _debounced = q;
      if (q.length < 2) {
        setState(() => _remote = []);
        return;
      }
      _runRemote(q);
    });
  }

  Future<void> _runRemote(String q) async {
    setState(() => _searching = true);
    try {
      final hits = await Broker.searchSymbols(q);
      if (!mounted || _debounced != q) return;
      setState(() => _remote = hits);
    } catch (_) {
      if (!mounted) return;
      setState(() => _remote = []); // gateway asleep — the local list still works
    } finally {
      if (mounted) setState(() => _searching = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final q = _query.trim().toLowerCase();
    final prices = ref.watch(priceBookProvider);
    final owned = ref.watch(ownedQtyProvider);

    final local = q.isEmpty
        ? symbolUniverse
        : symbolUniverse
            .where((s) =>
                s.symbol.toLowerCase().contains(q) ||
                s.name.toLowerCase().contains(q) ||
                s.sector.toLowerCase().contains(q))
            .toList(growable: false);

    final localSet = local.map((s) => s.symbol).toSet();
    final extra = _remote
        .where((r) => !localSet.contains(r.symbol))
        .take(10)
        .toList(growable: false);

    // Grouped by sector, exactly as the web selector groups them.
    final groups = <String, List<({String symbol, String name, String sector})>>{};
    for (final s in local) {
      (groups[s.sector] ??= []).add((symbol: s.symbol, name: s.name, sector: s.sector));
    }
    for (final r in extra) {
      final sector =
          'IBKR Search${r.exchange.isNotEmpty ? ' · ${r.exchange}' : ''}';
      (groups[sector] ??= []).add((symbol: r.symbol, name: r.name, sector: sector));
    }

    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 14, 14, 10),
          child: Glass(
            padding: const EdgeInsets.fromLTRB(12, 4, 6, 4),
            radius: R.xl,
            child: Row(
              children: [
                Icon(Icons.search_rounded, size: 17, color: c.mutedFg),
                const SizedBox(width: 10),
                Expanded(
                  child: TextField(
                    controller: _ctl,
                    focusNode: _focus,
                    onChanged: _onChanged,
                    textCapitalization: TextCapitalization.characters,
                    textInputAction: TextInputAction.search,
                    onSubmitted: (v) {
                      final sym = v.trim().toUpperCase();
                      if (sym.isNotEmpty) context.push('/stock/$sym');
                    },
                    style: NovaText.display(
                      size: 14.5,
                      weight: FontWeight.w600,
                      color: c.foreground,
                    ),
                    decoration: InputDecoration(
                      isDense: true,
                      border: InputBorder.none,
                      hintText: 'Search any US stock…',
                      hintStyle: NovaText.display(size: 14, color: c.mutedFg),
                    ),
                  ),
                ),
                if (_searching)
                  Padding(
                    padding: const EdgeInsets.only(right: 8),
                    child: SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(
                        strokeWidth: 1.6,
                        color: c.primary,
                      ),
                    ),
                  )
                else if (_query.isNotEmpty)
                  IconButton(
                    icon: Icon(Icons.close_rounded, size: 17, color: c.mutedFg),
                    onPressed: () {
                      _ctl.clear();
                      _onChanged('');
                    },
                  ),
              ],
            ),
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
          child: Row(
            children: [
              Text(
                'Scanner universe is matched instantly; anything else is '
                'resolved live from IBKR.',
                style: NovaText.display(size: 10.5, color: c.mutedFg),
                maxLines: 2,
              ),
            ],
          ),
        ),
        Expanded(
          child: groups.isEmpty
              ? const EmptyPanel('Nothing matched. Type a full ticker and press '
                  'search to open it anyway.')
              : ListView(
                  padding: const EdgeInsets.fromLTRB(14, 4, 14, 40),
                  children: [
                    for (final g in groups.entries) ...[
                      Padding(
                        padding: const EdgeInsets.fromLTRB(2, 10, 2, 7),
                        child: Text(
                          g.key.toUpperCase(),
                          style: NovaText.display(
                            size: 9.5,
                            weight: FontWeight.w600,
                            color: c.mutedFg,
                            letterSpacing: 0.9,
                          ),
                        ),
                      ),
                      for (final s in g.value)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 6),
                          child: _Hit(
                            symbol: s.symbol,
                            name: s.name,
                            price: prices(s.symbol),
                            owned: owned[s.symbol] ?? 0,
                          ),
                        ),
                    ],
                  ],
                ),
        ),
      ],
    );
  }
}

class _Hit extends StatelessWidget {
  final String symbol;
  final String name;
  final double? price;
  final double owned;

  const _Hit({
    required this.symbol,
    required this.name,
    required this.price,
    required this.owned,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Hairline(
      radius: R.lg,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
      onTap: () => context.push('/stock/$symbol'),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Text(
                      symbol,
                      style: NovaText.display(
                        size: 13.5,
                        weight: FontWeight.w700,
                        color: c.foreground,
                      ),
                    ),
                    if (owned != 0) ...[
                      const SizedBox(width: 6),
                      Chip2(
                        owned < 0
                            ? 'Short ${owned.abs().toStringAsFixed(0)}'
                            : 'Holding ${owned.toStringAsFixed(0)}',
                        color: c.primary,
                        size: 9.5,
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NovaText.display(size: 11, color: c.mutedFg),
                ),
              ],
            ),
          ),
          if (price != null && price! > 0)
            Text(
              '\$${fmtMoney(price!)}',
              style: NovaText.mono(
                size: 13,
                weight: FontWeight.w600,
                color: c.foreground,
              ),
            ),
          const SizedBox(width: 6),
          Icon(Icons.chevron_right_rounded, size: 18, color: c.mutedFg),
        ],
      ),
    );
  }
}
