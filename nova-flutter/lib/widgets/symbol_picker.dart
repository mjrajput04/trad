import 'package:flutter/material.dart';

import '../api/broker.dart';
import '../theme/theme.dart';
import '../util/symbols.dart';
import 'glass.dart';

/// Pick a symbol: the 51-symbol scanner universe matched locally and
/// instantly, anything else in the US market resolved live from IBKR, so a
/// stock the engine does not scan can still be picked, charted and traded.
Future<({String symbol, String name})?> showSymbolPicker(
  BuildContext context, {
  Set<String> already = const {},
  String title = 'Pick a symbol',
}) {
  return showModalBottomSheet<({String symbol, String name})>(
    context: context,
    isScrollControlled: true,
    backgroundColor: Colors.transparent,
    builder: (_) => SymbolSheet(already: already, title: title),
  );
}

/// The add-symbol sheet — components/SymbolSelector.tsx as a bottom sheet:
/// the scanner universe matched locally, anything else resolved from IBKR.
class SymbolSheet extends StatefulWidget {
  final Set<String> already;
  final String title;
  const SymbolSheet({super.key, required this.already, this.title = 'Add Symbols'});

  @override
  State<SymbolSheet> createState() => SymbolSheetState();
}

class SymbolSheetState extends State<SymbolSheet> {
  final _ctl = TextEditingController();
  String _q = '';
  bool _searching = false;
  List<({int conid, String symbol, String name, String exchange})> _remote = [];

  @override
  void dispose() {
    _ctl.dispose();
    super.dispose();
  }

  Future<void> _remoteSearch(String q) async {
    if (q.trim().length < 2) {
      setState(() => _remote = []);
      return;
    }
    setState(() => _searching = true);
    try {
      final hits = await Broker.searchSymbols(q.trim());
      if (mounted) setState(() => _remote = hits);
    } catch (_) {
      if (mounted) setState(() => _remote = []);
    } finally {
      if (mounted) setState(() => _searching = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final q = _q.trim().toLowerCase();

    final local = (q.isEmpty
            ? symbolUniverse
            : symbolUniverse.where((s) =>
                s.symbol.toLowerCase().contains(q) ||
                s.name.toLowerCase().contains(q) ||
                s.sector.toLowerCase().contains(q)))
        .map((s) => (symbol: s.symbol, name: s.name, sector: s.sector))
        .toList();
    final localSet = local.map((s) => s.symbol).toSet();
    final rows = [
      ...local,
      ..._remote.where((r) => !localSet.contains(r.symbol)).take(10).map(
            (r) => (
              symbol: r.symbol,
              name: r.name,
              sector:
                  'IBKR Search${r.exchange.isNotEmpty ? ' · ${r.exchange}' : ''}',
            ),
          ),
    ];

    return Padding(
      padding: EdgeInsets.only(
        bottom: MediaQuery.of(context).viewInsets.bottom,
      ),
      child: Container(
        height: MediaQuery.of(context).size.height * 0.8,
        decoration: BoxDecoration(
          color: c.surface1,
          borderRadius: BorderRadius.vertical(top: Radius.circular(R.xxl)),
          border: Border(top: BorderSide(color: c.line)),
        ),
        child: Column(
          children: [
            const SizedBox(height: 10),
            Container(
              width: 36,
              height: 4,
              decoration: BoxDecoration(
                color: c.lineStrong,
                borderRadius: BorderRadius.circular(2),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    widget.title,
                    style: NovaText.display(
                      size: 16,
                      weight: FontWeight.w600,
                      color: c.foreground,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    'Search any US stock — resolved live from IBKR.',
                    style: NovaText.display(size: 11.5, color: c.mutedFg),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
              child: Hairline(
                radius: R.lg,
                padding: const EdgeInsets.symmetric(horizontal: 12),
                child: Row(
                  children: [
                    Icon(Icons.search_rounded, size: 16, color: c.mutedFg),
                    const SizedBox(width: 8),
                    Expanded(
                      child: TextField(
                        controller: _ctl,
                        autofocus: true,
                        textCapitalization: TextCapitalization.characters,
                        onChanged: (v) {
                          setState(() => _q = v);
                          _remoteSearch(v);
                        },
                        style: NovaText.display(size: 14, color: c.foreground),
                        decoration: InputDecoration(
                          isDense: true,
                          border: InputBorder.none,
                          hintText: 'Symbol or company…',
                          hintStyle:
                              NovaText.display(size: 13.5, color: c.mutedFg),
                        ),
                      ),
                    ),
                    if (_searching)
                      SizedBox(
                        width: 13,
                        height: 13,
                        child: CircularProgressIndicator(
                          strokeWidth: 1.5,
                          color: c.primary,
                        ),
                      ),
                  ],
                ),
              ),
            ),
            Expanded(
              child: ListView.separated(
                padding: const EdgeInsets.fromLTRB(14, 0, 14, 20),
                itemCount: rows.length,
                separatorBuilder: (_, __) => const SizedBox(height: 6),
                itemBuilder: (context, i) {
                  final s = rows[i];
                  final have = widget.already.contains(s.symbol);
                  return Hairline(
                    radius: R.lg,
                    padding:
                        const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                    onTap: have
                        ? null
                        : () => Navigator.pop(
                              context,
                              (symbol: s.symbol, name: s.name),
                            ),
                    child: Row(
                      children: [
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                s.symbol,
                                style: NovaText.display(
                                  size: 13,
                                  weight: FontWeight.w700,
                                  color: have ? c.mutedFg : c.foreground,
                                ),
                              ),
                              Text(
                                '${s.name} · ${s.sector}',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: NovaText.display(
                                  size: 10.5,
                                  color: c.mutedFg,
                                ),
                              ),
                            ],
                          ),
                        ),
                        Icon(
                          have ? Icons.check_rounded : Icons.add_rounded,
                          size: 16,
                          color: have ? c.bull : c.primary,
                        ),
                      ],
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}
