import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../models/broker.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../util/symbols.dart';
import '../widgets/data_table.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';
import '../widgets/responsive.dart';

/// Market Scanner — a port of routes/_app.scanner.tsx. Each scan is computed
/// from LIVE IBKR snapshot data; no fabricated signals.
class ScannerScreen extends ConsumerStatefulWidget {
  const ScannerScreen({super.key});

  @override
  ConsumerState<ScannerScreen> createState() => _ScannerScreenState();
}

class _ScanDef {
  final String id;
  final String name;
  final IconData icon;
  final String tone;
  final String desc;
  const _ScanDef(this.id, this.name, this.icon, this.tone, this.desc);
}

const _scanners = <_ScanDef>[
  _ScanDef('gainers', 'Top Gainers', Icons.trending_up_rounded, 'bull',
      'Largest % gain today'),
  _ScanDef('losers', 'Top Losers', Icons.trending_down_rounded, 'bear',
      'Largest % loss today'),
  _ScanDef('volume', 'Volume Leaders', Icons.show_chart_rounded, 'violet',
      'Highest share volume today'),
  _ScanDef('gap', 'Gappers', Icons.bolt_rounded, 'warn',
      'Largest open vs prior close gap'),
  _ScanDef('range', 'Range Breakers', Icons.radar_outlined, 'info',
      "Trading near today's high/low"),
];

class _ScannerScreenState extends ConsumerState<ScannerScreen> {
  _ScanDef _active = _scanners.first;

  static const _cols = [
    Col('Symbol', span: 3),
    Col('Trigger', span: 6),
    Col('Price', span: 3, align: TextAlign.right),
    Col('Change', span: 3, align: TextAlign.right),
    Col('Volume', span: 3, align: TextAlign.right),
  ];

  Color _tone(BuildContext context, String tone) {
    final c = context.nova;
    return switch (tone) {
      'bull' => c.bull,
      'bear' => c.bear,
      'violet' => c.violet,
      'warn' => c.warn,
      _ => c.info,
    };
  }

  Map<String, List<Snapshot>> _scans(List<Snapshot> quotes) {
    final live = quotes.where((q) => q.last > 0).toList();
    return {
      'gainers': [...live.where((q) => q.changePct > 0)]
        ..sort((a, b) => b.changePct.compareTo(a.changePct)),
      'losers': [...live.where((q) => q.changePct < 0)]
        ..sort((a, b) => a.changePct.compareTo(b.changePct)),
      'volume': [...live.where((q) => q.volume > 0)]
        ..sort((a, b) => b.volume.compareTo(a.volume)),
      'gap': [...live.where((q) => q.gapPct.abs() >= 0.5)]
        ..sort((a, b) => b.gapPct.abs().compareTo(a.gapPct.abs())),
      'range': [...live.where((q) => q.rangePos >= 95 || q.rangePos <= 5)]
        ..sort((a, b) =>
            (b.rangePos - 50).abs().compareTo((a.rangePos - 50).abs())),
    };
  }

  String _trigger(Snapshot q) {
    switch (_active.id) {
      case 'gap':
        return 'Gap ${q.gapPct >= 0 ? '+' : ''}${q.gapPct.toStringAsFixed(1)}% · '
            '${q.changePct > q.gapPct ? 'Extending' : 'Fading'}';
      case 'volume':
        return '${(q.volume / 1000000).toStringAsFixed(1)}M shares traded';
      case 'range':
        return q.rangePos >= 95 ? 'At day high' : 'At day low';
      default:
        return '${q.changePct >= 0 ? '+' : ''}${q.changePct.toStringAsFixed(2)}% today';
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final state = ref.watch(universeQuotesProvider);
    final quotes = state.data ?? const <Snapshot>[];
    final loading = state.loading && state.data == null;
    final scans = _scans(quotes);
    final hits = (scans[_active.id] ?? const []).take(15).toList();

    final updated = state.updatedAt;
    final lastUpdated = updated == null
        ? null
        : '${(updated.hour % 12 == 0 ? 12 : updated.hour % 12).toString().padLeft(2, '0')}:'
            '${updated.minute.toString().padLeft(2, '0')}:'
            '${updated.second.toString().padLeft(2, '0')} '
            '${updated.hour < 12 ? 'AM' : 'PM'}';

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface1,
      onRefresh: () => ref.read(universeQuotesProvider.notifier).refresh(),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: PageHeader(
                  title: 'Market Scanner',
                  subtitle: 'Live scans over IBKR quotes for the '
                      '${universeSymbols.length}-symbol universe.',
                ),
              ),
              const SizedBox(width: 8),
              Chip2(
                loading ? 'Syncing…' : 'Live from IBKR',
                color: c.mutedFg,
                background: c.surface2,
                leading: PulseDot(
                  color: loading ? c.warn : c.bull,
                  animate: true,
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),

          /* ---- the scan picker ---- */
          for (final s in _scanners)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Glass(
                radius: R.xl,
                onTap: () => setState(() => _active = s),
                borderColor: _active.id == s.id ? c.primary : Colors.transparent,
                padding: const EdgeInsets.all(14),
                child: Row(
                  children: [
                    Container(
                      height: 32,
                      width: 32,
                      decoration: BoxDecoration(
                        color: c.surface2,
                        borderRadius: BorderRadius.circular(R.sm - 2),
                        border: Border.all(color: c.line),
                      ),
                      child: Icon(s.icon, size: 16, color: _tone(context, s.tone)),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            s.name,
                            style: NovaText.display(
                              size: 13,
                              weight: FontWeight.w600,
                              color: c.foreground,
                            ),
                          ),
                          Text(
                            s.desc,
                            style: NovaText.display(size: 11, color: c.mutedFg),
                          ),
                        ],
                      ),
                    ),
                    Text(
                      loading ? '…' : '${(scans[s.id] ?? const []).length} hits',
                      style: NovaText.display(size: 10.5, color: c.mutedFg),
                    ),
                  ],
                ),
              ),
            ),
          const SizedBox(height: 8),

          /* ---- live hits ---- */
          Glass(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(14, 14, 14, 10),
                  child: Row(
                    children: [
                      Icon(Icons.radar_outlined, size: 15, color: c.info),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          'Live Hits — ${_active.name}',
                          style: NovaText.display(
                            size: 13,
                            weight: FontWeight.w600,
                            color: c.foreground,
                          ),
                        ),
                      ),
                      if (loading)
                        SizedBox(
                          width: 12,
                          height: 12,
                          child: CircularProgressIndicator(
                            strokeWidth: 1.8,
                            color: c.mutedFg,
                          ),
                        )
                      else if (lastUpdated != null)
                        Text(
                          'Updated $lastUpdated',
                          style: NovaText.display(size: 10.5, color: c.mutedFg),
                        ),
                    ],
                  ),
                ),
                if (!loading && hits.isEmpty)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 60),
                    child: Text(
                      state.hasError
                          ? 'IBKR is not connected — live scans need the gateway.'
                          : 'No hits for this scan right now.',
                      textAlign: TextAlign.center,
                      style: NovaText.display(size: 12, color: c.mutedFg),
                    ),
                  )
                else if (loading)
                  const Spinner(padding: 60)
                else
                  WideTable(
                    minWidth: 560,
                    header: const TableHead(_cols),
                    rows: [
                      for (var i = 0; i < hits.length; i++)
                        TableRow2(
                          columns: _cols,
                          last: i == hits.length - 1,
                          onTap: () => context.push('/stock/${hits[i].symbol}'),
                          cells: [
                            TextCell(hits[i].symbol, weight: FontWeight.w600),
                            TextCell(_trigger(hits[i]), size: 11, color: c.mutedFg),
                            NumCell(fmtMoney(hits[i].last)),
                            Delta(value: hits[i].changePct),
                            NumCell(volumeM(hits[i].volume), size: 11, color: c.mutedFg),
                          ],
                        ),
                    ],
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
