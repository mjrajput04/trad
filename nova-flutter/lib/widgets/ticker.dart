import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';

/// `<Ticker>` — the scrolling quote marquee under the nav.
///
/// The web app animates `translateX(0 -> -50%)` over 60s on a list duplicated
/// once, which is what makes the loop seamless. This does the same with an
/// infinite scroll controller, so the strip never jumps at the wrap.
class NovaTicker extends ConsumerStatefulWidget {
  const NovaTicker({super.key});

  @override
  ConsumerState<NovaTicker> createState() => _NovaTickerState();
}

class _NovaTickerState extends ConsumerState<NovaTicker>
    with SingleTickerProviderStateMixin {
  final _ctl = ScrollController();
  Ticker? _ticker;
  double _offset = 0;

  // 60s for one full pass of the list, as the CSS animation does.
  static const _pxPerSecond = 34.0;

  @override
  void initState() {
    super.initState();
    _ticker = createTicker(_tick)..start();
  }

  Duration _last = Duration.zero;

  void _tick(Duration elapsed) {
    final dt = (elapsed - _last).inMicroseconds / 1e6;
    _last = elapsed;
    if (!_ctl.hasClients || dt <= 0) return;
    final max = _ctl.position.maxScrollExtent;
    if (max <= 0) return;
    _offset += _pxPerSecond * dt;
    // The list is duplicated, so wrapping at the halfway mark is invisible.
    if (_offset >= max / 2) _offset -= max / 2;
    _ctl.jumpTo(_offset);
  }

  @override
  void dispose() {
    _ticker?.dispose();
    _ctl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;

    // The ticker reads the universe snapshot when the broker is connected and
    // falls back to the public scanner feed when it is not, so the strip is
    // never empty just because the gateway is asleep.
    final snaps = ref.watch(universeQuotesProvider).data ?? const [];
    final feed = ref.watch(tsQuotesProvider).data?.quotes ?? const [];

    final items = <({String symbol, double price, double changePct})>[
      if (snaps.any((q) => q.last > 0))
        for (final q in snaps.where((q) => q.last > 0))
          (symbol: q.symbol, price: q.last, changePct: q.changePct)
      else
        for (final q in feed.where((q) => q.price > 0))
          (symbol: q.symbol, price: q.price, changePct: q.changePct),
    ];

    if (items.isEmpty) {
      return Container(
        height: 37,
        decoration: BoxDecoration(
          color: c.topbarBg,
          border: Border(bottom: BorderSide(color: c.line)),
        ),
      );
    }

    final doubled = [...items, ...items]; // duplicate for a seamless loop

    return Container(
      height: 37,
      decoration: BoxDecoration(
        color: c.topbarBg,
        border: Border(bottom: BorderSide(color: c.line)),
      ),
      child: Stack(
        children: [
          ListView.separated(
            controller: _ctl,
            scrollDirection: Axis.horizontal,
            physics: const NeverScrollableScrollPhysics(),
            padding: const EdgeInsets.symmetric(vertical: 8),
            itemCount: doubled.length,
            separatorBuilder: (_, __) => const SizedBox(width: 32),
            itemBuilder: (context, i) {
              final q = doubled[i];
              final up = q.changePct >= 0;
              return Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    q.symbol,
                    style: NovaText.display(
                      size: 11.5,
                      weight: FontWeight.w600,
                      color: c.foreground,
                      letterSpacing: 0.3,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Text(fmtMoney(q.price), style: NovaText.mono(size: 11.5, color: c.mutedFg)),
                  const SizedBox(width: 8),
                  Text(
                    '${up ? '+' : ''}${q.changePct.toStringAsFixed(2)}%',
                    style: NovaText.mono(size: 11.5, color: up ? c.bull : c.bear),
                  ),
                ],
              );
            },
          ),
          // The soft fades at both ends of the strip.
          _Fade(alignment: Alignment.centerLeft, color: c.background),
          _Fade(alignment: Alignment.centerRight, color: c.background),
        ],
      ),
    );
  }
}

class _Fade extends StatelessWidget {
  final Alignment alignment;
  final Color color;
  const _Fade({required this.alignment, required this.color});

  @override
  Widget build(BuildContext context) => Align(
        alignment: alignment,
        child: IgnorePointer(
          child: Container(
            width: 56,
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: alignment == Alignment.centerLeft
                    ? Alignment.centerLeft
                    : Alignment.centerRight,
                end: alignment == Alignment.centerLeft
                    ? Alignment.centerRight
                    : Alignment.centerLeft,
                colors: [color, color.withValues(alpha: 0)],
              ),
            ),
          ),
        ),
      );
}
