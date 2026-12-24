import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/broker.dart';
import '../models/broker.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';

/// Put a trailing stop on a position that is already open — a port of
/// components/TrailStopModal.tsx.
///
/// The number this screen exists to show is where the stop FIRST sits. A trail
/// is quoted as a percent off the current price, which says nothing about the
/// entry — so a 5% trail on a position up 2% puts the first stop three percent
/// BELOW what was paid, and the thing sold as protecting a profit would bank a
/// loss. The widest trail that still clears breakeven is one subtraction away,
/// so this works it out and offers it rather than leaving it as homework.
Future<void> showTrailStop(BuildContext context, {required Position position}) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    backgroundColor: Colors.transparent,
    barrierColor: Colors.black.withValues(alpha: 0.60),
    builder: (_) => TrailStopSheet(position: position),
  );
}

const _presets = [1.0, 2.0, 3.0, 5.0];

class TrailStopSheet extends ConsumerStatefulWidget {
  final Position position;
  const TrailStopSheet({super.key, required this.position});

  @override
  ConsumerState<TrailStopSheet> createState() => _TrailStopSheetState();
}

class _TrailStopSheetState extends ConsumerState<TrailStopSheet> {
  late final TextEditingController _ctl;
  late double _pct;
  bool _busy = false;
  String? _error;

  double get _maxSafe => Broker.trailPreview(
        widget.position.entryPrice,
        widget.position.currentPrice,
        widget.position.quantity,
        1,
      ).maxSafePct;

  bool get _inProfit => _maxSafe > 0;

  @override
  void initState() {
    super.initState();
    // Open on the widest trail that still clears breakeven, rounded down so
    // rounding can never push the stop under the entry. Nothing to clear when
    // the position is under water, so fall back to a plain 2%.
    final safe = _maxSafe;
    _pct = safe > 0 ? math.max(0.1, (safe * 10).floorToDouble() / 10) : 2;
    _ctl = TextEditingController(text: _pct.toString());
  }

  @override
  void dispose() {
    _ctl.dispose();
    super.dispose();
  }

  void _setPct(double v) {
    setState(() {
      _pct = math.max(0.1, v);
      _ctl.text = _pct.toString();
      _ctl.selection = TextSelection.collapsed(offset: _ctl.text.length);
    });
  }

  Future<void> _confirm() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    final messenger = ScaffoldMessenger.of(context);
    try {
      // The position's OWN desk, not the selected one: this sheet opens from
      // a row that may belong to either, and a stop aimed at the wrong firm
      // would protect nothing while looking placed.
      final result = await Broker.protectPositionAt(
        widget.position.desk,
        conid: widget.position.conid,
        symbol: widget.position.symbol,
        quantity: widget.position.quantity,
        trailPct: _pct,
      );
      if (!mounted) return;
      messenger.showSnackBar(
        SnackBar(
          content: Text('Trailing stop placed at ${widget.position.desk.short} '
              '— #${result.orderId}'),
        ),
      );
      ref.read(positionsProvider.notifier).refresh();
      ref.read(ordersProvider.notifier).refresh();
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = e.toString().replaceFirst('Exception: ', '');
          _busy = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final p = widget.position;
    final long = p.quantity > 0;
    final preview = Broker.trailPreview(p.entryPrice, p.currentPrice, p.quantity, _pct);
    final tooWide = _inProfit && _pct > _maxSafe;

    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.of(context).viewInsets.bottom),
      child: Container(
        decoration: BoxDecoration(
          color: c.popover,
          borderRadius: const BorderRadius.vertical(top: Radius.circular(R.xxl)),
          border: Border(top: BorderSide(color: c.lineStrong)),
        ),
        child: SafeArea(
          top: false,
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(18, 10, 18, 18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 36,
                    height: 4,
                    margin: const EdgeInsets.only(bottom: 14),
                    decoration: BoxDecoration(
                      color: c.surface3,
                      borderRadius: BorderRadius.circular(R.pill),
                    ),
                  ),
                ),
                Row(
                  children: [
                    Icon(Icons.shield_outlined, size: 16, color: c.primary),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'Trailing stop · ${p.symbol}',
                        style: NovaText.display(
                          size: 15,
                          weight: FontWeight.w600,
                          color: c.foreground,
                        ),
                      ),
                    ),
                    IconButton(
                      visualDensity: VisualDensity.compact,
                      onPressed: () => Navigator.of(context).pop(),
                      icon: Icon(Icons.close_rounded, size: 18, color: c.mutedFg),
                    ),
                  ],
                ),
                Text(
                  '${long ? 'Long' : 'Short'} ${p.quantity.abs().toStringAsFixed(0)} · '
                  'entry \$${fmtMoney(p.entryPrice)} · now \$${fmtMoney(p.currentPrice)}',
                  style: NovaText.display(size: 11, color: c.mutedFg),
                ),
                const SizedBox(height: 18),

                Text(
                  'TRAIL BY',
                  style: NovaText.display(size: 10, color: c.mutedFg, letterSpacing: 1.1),
                ),
                const SizedBox(height: 8),
                Row(
                  children: [
                    for (var i = 0; i < _presets.length; i++) ...[
                      if (i > 0) const SizedBox(width: 6),
                      Expanded(
                        child: _Preset(
                          label: '${_presets[i].toStringAsFixed(0)}%',
                          active: _pct == _presets[i],
                          onTap: () => _setPct(_presets[i]),
                        ),
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: _ctl,
                  keyboardType: const TextInputType.numberWithOptions(decimal: true),
                  inputFormatters: [FilteringTextInputFormatter.allow(RegExp(r'[0-9.]'))],
                  onChanged: (v) => setState(() => _pct = math.max(0.1, double.tryParse(v) ?? 0.1)),
                  style: NovaText.mono(size: 14, color: c.foreground),
                  decoration: InputDecoration(
                    isDense: true,
                    filled: true,
                    fillColor: c.surface2,
                    suffixText: '%',
                    suffixStyle: NovaText.mono(size: 13, color: c.mutedFg),
                    contentPadding:
                        const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(R.sm),
                      borderSide: BorderSide(color: c.line),
                    ),
                    enabledBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(R.sm),
                      borderSide: BorderSide(color: c.line),
                    ),
                    focusedBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(R.sm),
                      borderSide: BorderSide(color: c.primary, width: 1.6),
                    ),
                  ),
                ),
                if (_inProfit)
                  Align(
                    alignment: Alignment.centerLeft,
                    child: TextButton(
                      style: TextButton.styleFrom(
                        padding: const EdgeInsets.symmetric(vertical: 4),
                        minimumSize: Size.zero,
                        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      ),
                      onPressed: () =>
                          _setPct(math.max(0.1, (_maxSafe * 10).floorToDouble() / 10)),
                      child: Text(
                        'Widest trail that still locks a profit: '
                        '${_maxSafe.toStringAsFixed(1)}%',
                        style: NovaText.display(size: 10.5, color: c.primary),
                      ),
                    ),
                  ),
                const SizedBox(height: 10),

                /* ---- where the stop first sits ---- */
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                  decoration: BoxDecoration(
                    color: (preview.locksProfit ? c.bull : c.warn).withValues(alpha: 0.10),
                    borderRadius: BorderRadius.circular(R.sm),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'Stop starts at \$${fmtMoney(preview.stop)}'
                        '${preview.locksProfit ? ' — locks in +\$${fmtMoney(preview.locked)}' : ' — \$${fmtMoney(preview.locked.abs())} worse than your entry'}',
                        style: NovaText.display(
                          size: 11.5,
                          weight: FontWeight.w600,
                          color: preview.locksProfit ? c.bull : c.warn,
                          height: 1.45,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        preview.locksProfit
                            ? 'It follows the price ${long ? 'up' : 'down'} and never moves back, '
                                'so that floor can only rise.'
                            : _inProfit
                                ? 'This trail is wider than the ${_maxSafe.toStringAsFixed(1)}% you '
                                    'are up, so it would close at a loss. Narrow it to keep the gain.'
                                : 'This position is not in profit, so no trail can lock one in — '
                                    'this caps the loss instead.',
                        style: NovaText.display(
                          size: 11.5,
                          color: (preview.locksProfit ? c.bull : c.warn)
                              .withValues(alpha: 0.80),
                          height: 1.45,
                        ),
                      ),
                    ],
                  ),
                ),

                if (tooWide) ...[
                  const SizedBox(height: 8),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(Icons.trending_down_rounded, size: 14, color: c.warn),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          'Sent as-is this protects nothing you have gained.',
                          style: NovaText.display(size: 10.5, color: c.warn, height: 1.4),
                        ),
                      ),
                    ],
                  ),
                ],

                const SizedBox(height: 14),
                Text(
                  'Held by IBKR, good until cancelled — it survives this app and the night. '
                  'Any other working order on ${p.symbol} is cancelled first, so one position '
                  'never ends up with two live exits.',
                  style: NovaText.display(size: 10.5, color: c.mutedFg, height: 1.5),
                ),

                if (_error != null) ...[
                  const SizedBox(height: 10),
                  Container(
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: c.bear.withValues(alpha: 0.10),
                      borderRadius: BorderRadius.circular(R.sm),
                      border: Border.all(color: c.bear.withValues(alpha: 0.30)),
                    ),
                    child: Text(
                      _error!,
                      style: NovaText.display(size: 11.5, color: c.bear, height: 1.35),
                    ),
                  ),
                ],

                const SizedBox(height: 14),
                FilledButton(
                  style: FilledButton.styleFrom(
                    minimumSize: const Size.fromHeight(44),
                    backgroundColor: c.primary,
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(R.sm),
                    ),
                  ),
                  onPressed: _busy ? null : _confirm,
                  child: _busy
                      ? SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: c.background,
                          ),
                        )
                      : Row(
                          mainAxisAlignment: MainAxisAlignment.center,
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(Icons.shield_outlined, size: 15, color: c.background),
                            const SizedBox(width: 7),
                            Flexible(
                              child: Text(
                                '${long ? 'Sell' : 'Buy to cover'} '
                                '${p.quantity.abs().toStringAsFixed(0)} ${p.symbol} '
                                'on a $_pct% trail',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: NovaText.display(
                                  size: 12.5,
                                  weight: FontWeight.w600,
                                  color: c.background,
                                ),
                              ),
                            ),
                          ],
                        ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _Preset extends StatelessWidget {
  final String label;
  final bool active;
  final VoidCallback onTap;
  const _Preset({required this.label, required this.active, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Material(
      color: active ? c.primary.withValues(alpha: 0.20) : c.surface2,
      borderRadius: BorderRadius.circular(R.sm),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onTap,
        child: Container(
          height: 34,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(R.sm),
            border: active ? null : Border.all(color: c.line),
          ),
          child: Text(
            label,
            style: NovaText.display(
              size: 12,
              weight: FontWeight.w600,
              color: active ? c.primary : c.mutedFg,
            ),
          ),
        ),
      ),
    );
  }
}
