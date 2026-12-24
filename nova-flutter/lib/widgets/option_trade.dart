import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/broker.dart';
import '../models/options.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../widgets/glass.dart';

/// Capital-risk presets: max loss per F&O trade as a percentage of account
/// equity. An option can go to zero, so every BUY attaches a protective stop
/// and the size is capped so a stop-out costs at most this fraction.
const _riskPresets = [0.1, 0.15, 0.2];
const _defaultRisk = 0.2;
const _defaultStopPct = 25.0; // fallback stop when no signal stop is given

/// One-tap option order ticket — a port of components/OptionTradeModal.tsx.
Future<void> showOptionTrade(
  BuildContext context, {
  required String symbol,
  required OptionContract contract,
  OptionQuote? quote,
  double? defaultStop,
  double? defaultTarget,
}) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    backgroundColor: Colors.transparent,
    barrierColor: Colors.black.withValues(alpha: 0.60),
    builder: (_) => OptionTradeSheet(
      symbol: symbol,
      contract: contract,
      quote: quote,
      defaultStop: defaultStop,
      defaultTarget: defaultTarget,
    ),
  );
}

class OptionTradeSheet extends ConsumerStatefulWidget {
  final String symbol;
  final OptionContract contract;
  final OptionQuote? quote;
  final double? defaultStop;
  final double? defaultTarget;

  const OptionTradeSheet({
    super.key,
    required this.symbol,
    required this.contract,
    this.quote,
    this.defaultStop,
    this.defaultTarget,
  });

  @override
  ConsumerState<OptionTradeSheet> createState() => _OptionTradeSheetState();
}

class _OptionTradeSheetState extends ConsumerState<OptionTradeSheet> {
  late final double _mid = widget.quote?.mid ?? 0;

  String _side = 'BUY';
  int _qty = 0;
  String _type = 'LMT';
  late double _price = _round(_mid);
  double _riskPct = _defaultRisk;
  late double _stopPrice = _initialStop();
  late double _tp = (widget.defaultTarget != null &&
          widget.defaultTarget! > _mid)
      ? _round(widget.defaultTarget!)
      : 0;

  bool _placing = false;
  bool _sized = false;

  late final _qtyCtl = TextEditingController();
  late final _priceCtl = TextEditingController(
    text: _price > 0 ? _price.toStringAsFixed(2) : '',
  );
  late final _stopCtl = TextEditingController(
    text: _stopPrice > 0 ? _stopPrice.toStringAsFixed(2) : '',
  );
  late final _tpCtl = TextEditingController(
    text: _tp > 0 ? _tp.toStringAsFixed(2) : '',
  );

  static double _round(double v) => double.parse(v.toStringAsFixed(2));

  double _initialStop() {
    final d = widget.defaultStop;
    if (d != null && d > 0 && d < _mid) return _round(d);
    return _mid > 0 ? _round(_mid * (1 - _defaultStopPct / 100)) : 0;
  }

  @override
  void dispose() {
    _qtyCtl.dispose();
    _priceCtl.dispose();
    _stopCtl.dispose();
    _tpCtl.dispose();
    super.dispose();
  }

  String get _desc =>
      '${widget.symbol} ${fmtExpiry(widget.contract.maturityDate)} '
      '\$${widget.contract.strike.toStringAsFixed(widget.contract.strike % 1 == 0 ? 0 : 2)} '
      '${widget.contract.isCall ? 'CALL' : 'PUT'}';

  /// The premium we would actually pay: the limit price, or the ask on a
  /// market order.
  double get _entryRef => _type == 'LMT'
      ? (_price > 0 ? _price : _mid)
      : ((widget.quote?.ask ?? 0) > 0 ? widget.quote!.ask : _mid);

  /// Contracts that keep a stop-out within `rp`% of the account.
  int _autoQty(double rp, double netLiq, double avail) {
    final entry = _entryRef;
    if (entry > 0 && _stopPrice > 0 && _stopPrice < entry && netLiq > 0) {
      final perLot = (entry - _stopPrice) * 100;
      final byRisk = (netLiq * rp / 100 / perLot).floor();
      final affordable = (avail * 0.95 / (entry * 100)).floor();
      return [byRisk == 0 ? 1 : byRisk, affordable < 1 ? 1 : affordable]
          .reduce((a, b) => a < b ? a : b)
          .clamp(1, 1 << 30);
    }
    return 1;
  }

  Future<void> _place() async {
    final messenger = ScaffoldMessenger.of(context);
    String? err;
    if (_qty <= 0) {
      err = 'Enter contracts quantity';
    } else if (_type == 'LMT' && _price <= 0) {
      err = 'Limit orders need a price';
    } else if (_side == 'BUY') {
      if (_stopPrice <= 0) {
        err = 'A protective stop is required on F&O buys';
      } else if (_stopPrice >= _entryRef) {
        err = 'Stop must be below the entry premium';
      }
    }
    if (err != null) {
      messenger.showSnackBar(SnackBar(content: Text(err)));
      return;
    }

    setState(() => _placing = true);
    try {
      final r = await Broker.placeOrder(
        symbol: _desc,
        conid: widget.contract.conid,
        side: _side,
        quantity: _qty.toDouble(),
        orderType: _type,
        price: _type == 'LMT' ? _price : null,
        stopLoss: _side == 'BUY' ? _stopPrice : null,
        takeProfit: _side == 'BUY' && _tp > 0 ? _tp : null,
      );
      messenger.showSnackBar(
        SnackBar(
          content: Text(
            '$_side ${_qty}x $_desc sent — #${r.orderId} (${r.status})',
          ),
        ),
      );
      await Future.wait([
        ref.read(ordersProvider.notifier).refresh(),
        ref.read(positionsProvider.notifier).refresh(),
        ref.read(summaryProvider.notifier).refresh(),
      ]);
      if (mounted) Navigator.pop(context);
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
      );
    } finally {
      if (mounted) setState(() => _placing = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final summary = ref.watch(summaryProvider).data;
    final netLiq = summary?.netLiquidation ?? 0;
    final avail = (summary?.availableFunds ?? 0) > 0
        ? summary!.availableFunds
        : netLiq;

    // Auto-size once, the first time the numbers are known.
    if (!_sized && _side == 'BUY' && _qty == 0 && _entryRef > 0) {
      _sized = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        final n = _autoQty(_riskPct, netLiq, avail);
        setState(() {
          _qty = n;
          _qtyCtl.text = '$n';
        });
      });
    }

    final entry = _entryRef;
    final perLot = entry > 0 && _stopPrice > 0 && _stopPrice < entry
        ? (entry - _stopPrice) * 100
        : 0.0;
    final stopPctBelow =
        entry > 0 && _stopPrice > 0 ? ((entry - _stopPrice) / entry) * 100 : 0.0;
    final est = _qty * 100 * entry;
    final maxLoss = perLot * _qty;
    final maxLossPct = netLiq > 0 ? (maxLoss / netLiq) * 100 : 0.0;
    final budget = netLiq > 0 ? (netLiq * _riskPct) / 100 : 0.0;
    final overBudget = netLiq > 0 && maxLoss > budget * 1.02;

    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.of(context).viewInsets.bottom),
      child: Container(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.of(context).size.height * 0.92,
        ),
        margin: const EdgeInsets.all(10),
        decoration: BoxDecoration(
          color: c.popover,
          borderRadius: BorderRadius.circular(R.xxl),
          border: Border.all(color: c.line),
          boxShadow: c.shadowCard,
        ),
        child: SafeArea(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(18),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  children: [
                    Icon(Icons.bolt_rounded, size: 16, color: c.info),
                    const SizedBox(width: 7),
                    Expanded(
                      child: Text(
                        _desc,
                        style: NovaText.display(
                          size: 13.5,
                          weight: FontWeight.w600,
                          color: c.foreground,
                        ),
                      ),
                    ),
                    GestureDetector(
                      onTap: () => Navigator.pop(context),
                      child: Icon(
                        Icons.close_rounded,
                        size: 18,
                        color: c.mutedFg,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 5),
                Text(
                  [
                    'Bid \$${fmtMoney(widget.quote?.bid ?? 0)}',
                    'Ask \$${fmtMoney(widget.quote?.ask ?? 0)}',
                    if ((widget.quote?.delta ?? 0) != 0)
                      'Δ ${widget.quote!.delta.toStringAsFixed(2)}',
                    if ((widget.quote?.iv ?? 0) > 0)
                      'IV ${widget.quote!.iv.toStringAsFixed(0)}%',
                    'live ${Broker.desk.short}',
                  ].join(' · '),
                  style: NovaText.display(size: 11, color: c.mutedFg),
                ),
                const SizedBox(height: 14),

                Row(
                  children: [
                    Expanded(
                      child: _Toggle(
                        label: 'BUY',
                        tone: c.bull,
                        active: _side == 'BUY',
                        onTap: () => setState(() => _side = 'BUY'),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: _Toggle(
                        label: 'SELL',
                        tone: c.bear,
                        active: _side == 'SELL',
                        onTap: () => setState(() => _side = 'SELL'),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 14),

                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(
                      child: _Field(
                        label: 'Contracts',
                        controller: _qtyCtl,
                        onChanged: (v) =>
                            setState(() => _qty = (double.tryParse(v) ?? 0).floor()),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          _FieldLabel('Order Type'),
                          Row(
                            children: [
                              Expanded(
                                child: _Pill(
                                  label: 'Limit',
                                  active: _type == 'LMT',
                                  onTap: () => setState(() => _type = 'LMT'),
                                ),
                              ),
                              const SizedBox(width: 6),
                              Expanded(
                                child: _Pill(
                                  label: 'Market',
                                  active: _type == 'MKT',
                                  onTap: () => setState(() => _type = 'MKT'),
                                ),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                if (_type == 'LMT') ...[
                  const SizedBox(height: 12),
                  _Field(
                    label: 'Limit Price (per share)',
                    controller: _priceCtl,
                    onChanged: (v) =>
                        setState(() => _price = double.tryParse(v) ?? 0),
                  ),
                ],

                if (_side == 'BUY') ...[
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(13),
                    decoration: BoxDecoration(
                      color: c.info.withValues(alpha: 0.05),
                      borderRadius: BorderRadius.circular(R.xl),
                      border: Border.all(color: c.info.withValues(alpha: 0.25)),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Row(
                          children: [
                            Icon(
                              Icons.verified_user_outlined,
                              size: 14,
                              color: c.info,
                            ),
                            const SizedBox(width: 6),
                            Text(
                              'Auto stop-loss — caps your loss',
                              style: NovaText.display(
                                size: 11,
                                weight: FontWeight.w600,
                                color: c.info,
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        _FieldLabel('Max loss per trade (of account)'),
                        Row(
                          children: [
                            for (final rp in _riskPresets) ...[
                              Expanded(
                                child: _Pill(
                                  label: '$rp%',
                                  active: _riskPct == rp,
                                  onTap: () => setState(() {
                                    _riskPct = rp;
                                    _qty = _autoQty(rp, netLiq, avail);
                                    _qtyCtl.text = '$_qty';
                                  }),
                                ),
                              ),
                              if (rp != _riskPresets.last)
                                const SizedBox(width: 6),
                            ],
                          ],
                        ),
                        const SizedBox(height: 12),
                        _Field(
                          label: stopPctBelow > 0
                              ? 'Stop price (premium) · '
                                  '${stopPctBelow.toStringAsFixed(0)}% below entry'
                              : 'Stop price (premium)',
                          controller: _stopCtl,
                          tone: c.bear,
                          onChanged: (v) => setState(
                            () => _stopPrice = double.tryParse(v) ?? 0,
                          ),
                        ),
                        const SizedBox(height: 10),
                        _Field(
                          label: 'Take profit (premium, optional)',
                          controller: _tpCtl,
                          tone: c.bull,
                          onChanged: (v) =>
                              setState(() => _tp = double.tryParse(v) ?? 0),
                        ),
                      ],
                    ),
                  ),
                ],

                const SizedBox(height: 14),
                Hairline(
                  radius: R.xl,
                  padding: const EdgeInsets.all(12),
                  child: Column(
                    children: [
                      _Sum(
                        _side == 'BUY' ? 'Estimated cost' : 'Estimated credit',
                        '\$${fmtMoney(est, 0)}',
                      ),
                      if (_side == 'BUY' && maxLoss > 0)
                        _Sum(
                          'Max loss if stopped',
                          netLiq > 0
                              ? '\$${fmtMoney(maxLoss, 0)} · '
                                  '${maxLossPct.toStringAsFixed(2)}%'
                              : '\$${fmtMoney(maxLoss, 0)}',
                          tone: overBudget ? c.bear : c.warn,
                        ),
                      if (_tp > 0 && perLot > 0)
                        _Sum(
                          'Target gain',
                          '\$${fmtMoney((_tp - entry) * 100 * _qty, 0)}',
                          tone: c.bull,
                        ),
                    ],
                  ),
                ),

                if (_side == 'BUY' && overBudget) ...[
                  const SizedBox(height: 10),
                  _Note(
                    tone: c.bear,
                    text: 'Max loss \$${fmtMoney(maxLoss, 0)} is above your '
                        '$_riskPct% cap (\$${fmtMoney(budget, 0)}). Cut size.',
                  ),
                ],
                if (_side == 'SELL') ...[
                  const SizedBox(height: 10),
                  _Note(
                    tone: c.warn,
                    text: "Selling to close is fine; selling options you don't "
                        'own = naked short — losses can exceed the credit.',
                  ),
                ],
                const SizedBox(height: 10),
                _Note(
                  tone: c.bear,
                  text: 'Live account — real-money order. Options can expire '
                      'worthless.',
                ),

                const SizedBox(height: 16),
                Row(
                  children: [
                    Expanded(
                      child: _Toggle(
                        label: 'Cancel',
                        tone: c.mutedFg,
                        active: false,
                        onTap: () => Navigator.pop(context),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: _Toggle(
                        label: _placing ? '…' : 'Confirm $_side',
                        tone: _side == 'BUY' ? c.bull : c.bear,
                        active: true,
                        onTap: _placing ? null : _place,
                      ),
                    ),
                  ],
                ),
                if (_side == 'BUY' && _stopPrice > 0) ...[
                  const SizedBox(height: 8),
                  Text(
                    'A GTC stop-loss at \$${fmtMoney(_stopPrice)} is attached '
                    'automatically when this fills.',
                    textAlign: TextAlign.center,
                    style: NovaText.display(size: 10, color: c.mutedFg),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/* ------------------------------------------------------------- pieces */

class _FieldLabel extends StatelessWidget {
  final String text;
  const _FieldLabel(this.text);

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 5),
        child: Text(
          text.toUpperCase(),
          style: NovaText.display(
            size: 9.5,
            color: context.nova.mutedFg,
            letterSpacing: 0.9,
          ),
        ),
      );
}

class _Field extends StatelessWidget {
  final String label;
  final TextEditingController controller;
  final ValueChanged<String> onChanged;
  final Color? tone;

  const _Field({
    required this.label,
    required this.controller,
    required this.onChanged,
    this.tone,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _FieldLabel(label),
        SizedBox(
          height: 38,
          child: TextField(
            controller: controller,
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
            inputFormatters: [
              FilteringTextInputFormatter.allow(RegExp(r'[0-9.]')),
            ],
            onChanged: onChanged,
            style: NovaText.mono(
              size: 13,
              weight: FontWeight.w600,
              color: tone ?? c.foreground,
            ),
            decoration: InputDecoration(
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(horizontal: 12),
              filled: true,
              fillColor: c.surface1,
              hintText: '0',
              hintStyle: NovaText.mono(size: 13, color: c.mutedFg),
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(R.lg),
                borderSide: BorderSide(color: c.line),
              ),
              enabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(R.lg),
                borderSide: BorderSide(color: c.line),
              ),
              focusedBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(R.lg),
                borderSide: BorderSide(color: c.primary.withValues(alpha: 0.5)),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _Pill extends StatelessWidget {
  final String label;
  final bool active;
  final VoidCallback onTap;
  const _Pill({required this.label, required this.active, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return GestureDetector(
      onTap: onTap,
      child: Container(
        height: 34,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: active ? c.primary.withValues(alpha: 0.20) : c.surface1,
          borderRadius: BorderRadius.circular(R.lg),
          border: Border.all(color: c.line),
        ),
        child: Text(
          label,
          style: NovaText.display(
            size: 11.5,
            weight: FontWeight.w600,
            color: active ? c.primary : c.mutedFg,
          ),
        ),
      ),
    );
  }
}

class _Toggle extends StatelessWidget {
  final String label;
  final Color tone;
  final bool active;
  final VoidCallback? onTap;

  const _Toggle({
    required this.label,
    required this.tone,
    required this.active,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(R.lg),
      child: Container(
        height: 40,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: active ? tone : c.surface1,
          borderRadius: BorderRadius.circular(R.lg),
          border: active ? null : Border.all(color: c.line),
          boxShadow: active ? c.glow(tone, blur: 22, opacity: 0.35) : null,
        ),
        child: Text(
          label,
          style: NovaText.display(
            size: 13,
            weight: FontWeight.w700,
            color: active ? c.background : c.mutedFg,
          ),
        ),
      ),
    );
  }
}

class _Sum extends StatelessWidget {
  final String label;
  final String value;
  final Color? tone;
  const _Sum(this.label, this.value, {this.tone});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Flexible(
            child: Text(
              label,
              style: NovaText.display(size: 11.5, color: c.mutedFg),
            ),
          ),
          Text(
            value,
            style: NovaText.mono(
              size: 12,
              weight: FontWeight.w600,
              color: tone ?? c.foreground,
            ),
          ),
        ],
      ),
    );
  }
}

class _Note extends StatelessWidget {
  final Color tone;
  final String text;
  const _Note({required this.tone, required this.text});

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(R.lg),
        border: Border.all(color: tone.withValues(alpha: 0.22)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(Icons.warning_amber_rounded, size: 14, color: tone),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              text,
              style: NovaText.display(size: 11, color: tone, height: 1.45),
            ),
          ),
        ],
      ),
    );
  }
}
