import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../models/broker.dart';
import '../models/options.dart';
import '../state/option_providers.dart';
import '../state/poller.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../widgets/glass.dart';
import '../widgets/option_trade.dart';
import '../widgets/primitives.dart';
import '../widgets/symbol_picker.dart';

/// Strikes each side of ATM — `SPAN` on the web.
const _span = 6;

/// F&O — the live IBKR option chain, a port of routes/_app.options.tsx.
class OptionsScreen extends ConsumerStatefulWidget {
  const OptionsScreen({super.key});

  @override
  ConsumerState<OptionsScreen> createState() => _OptionsScreenState();
}

class _OptionsScreenState extends ConsumerState<OptionsScreen> {
  String _symbol = 'SPY';
  String _month = '';
  String _expiry = '';

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) ref.read(displaySymbolsProvider.notifier).set([_symbol]);
    });
  }

  Future<void> _pick() async {
    final picked = await showSymbolPicker(context, title: 'Underlying');
    if (picked == null || !mounted) return;
    setState(() {
      _symbol = picked.symbol;
      _month = '';
      _expiry = '';
    });
    ref.read(displaySymbolsProvider.notifier).set([_symbol]);
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;

    ref.listen<Polled<List<Snapshot>>>(displayQuotesProvider, (_, next) {
      final snaps = next.data;
      if (snaps != null) ref.read(livePricesProvider.notifier).merge(snaps);
    });

    final q = (ref.watch(displayQuotesProvider).data ?? const <Snapshot>[])
        .where((s) => s.symbol == _symbol)
        .firstOrNull;
    final spot = ref.watch(priceBookProvider)(_symbol) ?? q?.last ?? 0;
    final spotChg = q?.changePct ?? 0;

    final metaAsync = ref.watch(optionMetaProvider(_symbol));
    final meta = metaAsync.valueOrNull;
    final months = meta?.months ?? const <String>[];
    final activeMonth = _month.isNotEmpty && months.contains(_month)
        ? _month
        : (months.isNotEmpty ? months.first : '');

    // 1) Strikes for the month — one fast round-trip. The ladder renders from
    // this before any contract id resolves, so there is no blank spinner.
    final strikesAsync = (meta != null && activeMonth.isNotEmpty)
        ? ref.watch(
            optionStrikesProvider((conid: meta.conid, month: activeMonth)),
          )
        : const AsyncValue<List<double>>.data(<double>[]);
    final strikes = strikesAsync.valueOrNull ?? const <double>[];

    // ATM anchor — a stable strike that only moves when the spot crosses to a
    // new nearest one, so the picked window does not churn every second.
    double anchor = 0;
    if (strikes.isNotEmpty) {
      if (spot <= 0) {
        anchor = strikes[strikes.length ~/ 2];
      } else {
        anchor = strikes.reduce(
          (best, k) => (k - spot).abs() < (best - spot).abs() ? k : best,
        );
      }
    }

    final picked = strikes.isEmpty
        ? const <double>[]
        : () {
            final i = strikes.indexOf(anchor);
            if (i < 0) return _middle(strikes, _span);
            return strikes.sublist(
              (i - _span).clamp(0, strikes.length),
              (i + _span + 1).clamp(0, strikes.length),
            );
          }();

    // 2) Call+put contract ids for the picked strikes, cached per underlying.
    final contractsAsync = (meta != null &&
            activeMonth.isNotEmpty &&
            picked.isNotEmpty)
        ? ref.watch(optionContractsProvider((
            conid: meta.conid,
            month: activeMonth,
            strikes: picked.join(','),
          )))
        : const AsyncValue<List<OptionContract>>.data(<OptionContract>[]);
    final contracts = contractsAsync.valueOrNull ?? const <OptionContract>[];

    final expiries = contracts
        .map((x) => x.maturityDate)
        .where((x) => x.isNotEmpty)
        .toSet()
        .toList()
      ..sort();
    final activeExpiry = _expiry.isNotEmpty && expiries.contains(_expiry)
        ? _expiry
        : (expiries.isNotEmpty ? expiries.first : '');

    final byStrikeRight = <String, OptionContract>{
      for (final x in contracts.where((x) => x.maturityDate == activeExpiry))
        '${x.strike}:${x.right}': x,
    };

    final rows = [
      for (final k in picked)
        (
          strike: k,
          call: byStrikeRight['$k:C'],
          put: byStrikeRight['$k:P'],
        ),
    ];

    // 3) Live premiums for whatever the ladder shows.
    final visible = <int>[
      for (final r in rows) ...[
        if (r.call != null) r.call!.conid,
        if (r.put != null) r.put!.conid,
      ],
    ];
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) ref.read(optionConidsProvider.notifier).set(visible);
    });
    final quotes = ref.watch(optionQuoteByConidProvider);

    final loadingChain =
        (metaAsync.isLoading || strikesAsync.isLoading) && rows.isEmpty;
    final chainFailed = metaAsync.hasError || (!metaAsync.isLoading && meta == null);

    return ListView(
      padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
      children: [
        PageHeader(
          icon: Icons.toll_outlined,
          iconColor: c.info,
          title: 'F&O — Options Chain',
          subtitle: 'Live IBKR option chain — tap a Call or Put to trade it.',
          trailing: spot > 0
              ? Column(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      '$_symbol \$${fmtMoney(spot)}',
                      style: NovaText.mono(
                        size: 15,
                        weight: FontWeight.w700,
                        color: c.foreground,
                      ),
                    ),
                    Text(
                      '${spotChg >= 0 ? '+' : ''}${spotChg.toStringAsFixed(2)}%',
                      style: NovaText.mono(
                        size: 11.5,
                        color: spotChg >= 0 ? c.bull : c.bear,
                      ),
                    ),
                  ],
                )
              : null,
        ),
        const SizedBox(height: 14),

        /* ---- the AI signals live on their own page ---- */
        Glass(
          padding: const EdgeInsets.all(14),
          borderColor: c.info.withValues(alpha: 0.20),
          onTap: () => context.push('/fno-alerts'),
          child: Row(
            children: [
              Container(
                width: 36,
                height: 36,
                decoration: BoxDecoration(
                  color: c.info.withValues(alpha: 0.15),
                  borderRadius: BorderRadius.circular(R.lg),
                ),
                child: Icon(Icons.auto_awesome_outlined, size: 16, color: c.info),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'AI F&O Alerts',
                      style: NovaText.display(
                        size: 13,
                        weight: FontWeight.w600,
                        color: c.foreground,
                      ),
                    ),
                    Text(
                      'Ready-made call / put signals from the same 5-gate '
                      'engine — premium entry, target & stop.',
                      style: NovaText.display(
                        size: 11,
                        color: c.mutedFg,
                        height: 1.35,
                      ),
                    ),
                  ],
                ),
              ),
              Icon(Icons.arrow_forward_rounded, size: 16, color: c.mutedFg),
            ],
          ),
        ),
        const SizedBox(height: 14),

        /* ---- controls ---- */
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: _Control(
                label: 'Underlying',
                value: _symbol,
                onTap: _pick,
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: _Control(
                label: 'Month',
                value: activeMonth.isEmpty ? '—' : activeMonth,
                onTap: months.isEmpty
                    ? null
                    : () => _choose(
                          'Month',
                          months.take(8).toList(),
                          (m) => m,
                          activeMonth,
                          (m) => setState(() {
                            _month = m;
                            _expiry = '';
                          }),
                        ),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: _Control(
                label: 'Expiry',
                value: activeExpiry.isEmpty ? '—' : fmtExpiry(activeExpiry),
                onTap: expiries.isEmpty
                    ? null
                    : () => _choose(
                          'Expiry',
                          expiries,
                          fmtExpiry,
                          activeExpiry,
                          (x) => setState(() => _expiry = x),
                        ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 14),

        /* ---- the ladder ---- */
        if (loadingChain)
          Glass(
            padding: const EdgeInsets.symmetric(vertical: 44),
            child: Column(
              children: [
                SizedBox(
                  width: 22,
                  height: 22,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: c.primary,
                  ),
                ),
                const SizedBox(height: 12),
                Text(
                  'Loading strikes from IBKR…',
                  style: NovaText.display(size: 12, color: c.mutedFg),
                ),
              ],
            ),
          )
        else if (chainFailed)
          Glass(
            padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 32),
            child: Column(
              children: [
                Icon(Icons.warning_amber_rounded, size: 22, color: c.warn),
                const SizedBox(height: 12),
                Text(
                  'No options found for $_symbol',
                  style: NovaText.display(
                    size: 13.5,
                    weight: FontWeight.w600,
                    color: c.foreground,
                  ),
                ),
                const SizedBox(height: 5),
                Text(
                  'Make sure the IBKR gateway is logged in, or try another '
                  'symbol.',
                  textAlign: TextAlign.center,
                  style: NovaText.display(size: 11.5, color: c.mutedFg),
                ),
              ],
            ),
          )
        else if (rows.isEmpty)
          const EmptyPanel('No strikes for this month.')
        else
          Glass(
            padding: EdgeInsets.zero,
            clipBehavior: Clip.antiAlias,
            child: Column(
              children: [
                /* CALLS | Strike | PUTS */
                Container(
                  padding: const EdgeInsets.symmetric(vertical: 7),
                  decoration: BoxDecoration(
                    color: c.surface1.withValues(alpha: 0.6),
                    border: Border(bottom: BorderSide(color: c.line)),
                  ),
                  child: Row(
                    children: [
                      Expanded(
                        flex: 4,
                        child: Text(
                          'CALLS',
                          textAlign: TextAlign.center,
                          style: NovaText.display(
                            size: 10,
                            weight: FontWeight.w700,
                            color: c.bull,
                            letterSpacing: 0.9,
                          ),
                        ),
                      ),
                      SizedBox(
                        width: 56,
                        child: Text(
                          'STRIKE',
                          textAlign: TextAlign.center,
                          style: NovaText.display(
                            size: 9.5,
                            color: c.mutedFg,
                            letterSpacing: 0.9,
                          ),
                        ),
                      ),
                      Expanded(
                        flex: 4,
                        child: Text(
                          'PUTS',
                          textAlign: TextAlign.center,
                          style: NovaText.display(
                            size: 10,
                            weight: FontWeight.w700,
                            color: c.bear,
                            letterSpacing: 0.9,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(vertical: 5),
                  decoration: BoxDecoration(
                    border: Border(bottom: BorderSide(color: c.line)),
                  ),
                  child: Row(
                    children: [
                      for (final h in ['Δ', 'Last', 'Bid', 'Ask'])
                        Expanded(child: _Head(h)),
                      const SizedBox(width: 56),
                      for (final h in ['Bid', 'Ask', 'Last', 'Δ'])
                        Expanded(child: _Head(h)),
                    ],
                  ),
                ),
                for (var i = 0; i < rows.length; i++)
                  _LadderRow(
                    strike: rows[i].strike,
                    call: rows[i].call,
                    put: rows[i].put,
                    callQuote: rows[i].call == null
                        ? null
                        : quotes[rows[i].call!.conid],
                    putQuote:
                        rows[i].put == null ? null : quotes[rows[i].put!.conid],
                    atm: rows[i].strike == anchor,
                    last: i == rows.length - 1,
                    onTrade: (contract, quote) => showOptionTrade(
                      context,
                      symbol: _symbol,
                      contract: contract,
                      quote: quote,
                    ),
                  ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(14, 8, 14, 10),
                  child: Row(
                    children: [
                      if (contractsAsync.isLoading && expiries.isEmpty) ...[
                        SizedBox(
                          width: 11,
                          height: 11,
                          child: CircularProgressIndicator(
                            strokeWidth: 1.4,
                            color: c.mutedFg,
                          ),
                        ),
                        const SizedBox(width: 7),
                        Text(
                          'resolving contracts…',
                          style: NovaText.display(size: 10, color: c.mutedFg),
                        ),
                      ] else
                        Expanded(
                          child: Text(
                            'Live from IBKR · greeks: Δ delta · quotes tick '
                            'every ~1s · 1 contract = 100 shares',
                            style: NovaText.display(
                              size: 10,
                              color: c.mutedFg,
                              height: 1.35,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }

  void _choose<T>(
    String title,
    List<T> options,
    String Function(T) label,
    T active,
    void Function(T) onPick,
  ) {
    final c = context.nova;
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (_) => SafeArea(
        child: Container(
          margin: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: c.popover,
            borderRadius: BorderRadius.circular(R.xxl),
            border: Border.all(color: c.line),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 14, 16, 8),
                child: Text(
                  title,
                  style: NovaText.display(
                    size: 14,
                    weight: FontWeight.w600,
                    color: c.foreground,
                  ),
                ),
              ),
              Flexible(
                child: ListView(
                  shrinkWrap: true,
                  children: [
                    for (final o in options)
                      ListTile(
                        dense: true,
                        title: Text(
                          label(o),
                          style: NovaText.display(
                            size: 13,
                            weight: o == active
                                ? FontWeight.w700
                                : FontWeight.w400,
                            color: o == active ? c.primary : c.foreground,
                          ),
                        ),
                        trailing: o == active
                            ? Icon(Icons.check_rounded,
                                size: 16, color: c.primary)
                            : null,
                        onTap: () {
                          Navigator.pop(context);
                          onPick(o);
                        },
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 8),
            ],
          ),
        ),
      ),
    );
  }
}

/// The middle window of the list — the fallback `pickNearestStrikes` uses
/// when there is no spot to anchor on.
List<double> _middle(List<double> all, int span) {
  final mid = all.length ~/ 2;
  return all.sublist(
    (mid - span).clamp(0, all.length),
    (mid + span + 1).clamp(0, all.length),
  );
}

class _Head extends StatelessWidget {
  final String text;
  const _Head(this.text);

  @override
  Widget build(BuildContext context) => Text(
        text.toUpperCase(),
        textAlign: TextAlign.center,
        style: NovaText.display(
          size: 9,
          color: context.nova.mutedFg,
          letterSpacing: 0.8,
        ),
      );
}

class _LadderRow extends StatelessWidget {
  final double strike;
  final OptionContract? call;
  final OptionContract? put;
  final OptionQuote? callQuote;
  final OptionQuote? putQuote;
  final bool atm;
  final bool last;
  final void Function(OptionContract, OptionQuote?) onTrade;

  const _LadderRow({
    required this.strike,
    required this.call,
    required this.put,
    required this.callQuote,
    required this.putQuote,
    required this.atm,
    required this.last,
    required this.onTrade,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final strikeLabel =
        strike % 1 == 0 ? strike.toStringAsFixed(0) : strike.toStringAsFixed(2);

    return Container(
      decoration: BoxDecoration(
        color: atm ? c.primary.withValues(alpha: 0.10) : null,
        border: Border(
          bottom: BorderSide(color: last ? Colors.transparent : c.line),
        ),
      ),
      child: Row(
        children: [
          Expanded(
            flex: 4,
            child: Opacity(
              opacity: call == null ? 0.3 : 1,
              child: InkWell(
                onTap: call == null ? null : () => onTrade(call!, callQuote),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Row(
                    children: [
                      Expanded(child: _Num(callQuote?.delta, dp: 2, tone: c.mutedFg)),
                      Expanded(child: _Num(callQuote?.last)),
                      Expanded(child: _Num(callQuote?.bid, tone: c.bull)),
                      Expanded(child: _Num(callQuote?.ask, tone: c.bull)),
                    ],
                  ),
                ),
              ),
            ),
          ),
          SizedBox(
            width: 56,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  strikeLabel,
                  textAlign: TextAlign.center,
                  style: NovaText.mono(
                    size: 11.5,
                    weight: FontWeight.w700,
                    color: atm ? c.primary : c.foreground,
                  ),
                ),
                if (atm)
                  Text(
                    'ATM',
                    style: NovaText.display(size: 8, color: c.mutedFg),
                  ),
              ],
            ),
          ),
          Expanded(
            flex: 4,
            child: Opacity(
              opacity: put == null ? 0.3 : 1,
              child: InkWell(
                onTap: put == null ? null : () => onTrade(put!, putQuote),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Row(
                    children: [
                      Expanded(child: _Num(putQuote?.bid, tone: c.bear)),
                      Expanded(child: _Num(putQuote?.ask, tone: c.bear)),
                      Expanded(child: _Num(putQuote?.last)),
                      Expanded(child: _Num(putQuote?.delta, dp: 2, tone: c.mutedFg)),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _Num extends StatelessWidget {
  final double? value;
  final int dp;
  final Color? tone;
  const _Num(this.value, {this.dp = -1, this.tone});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final v = value ?? 0;
    final text = v == 0
        ? '—'
        : dp >= 0
            ? v.toStringAsFixed(dp)
            : fmtMoney(v);
    return Text(
      text,
      textAlign: TextAlign.center,
      style: NovaText.mono(size: 10.5, color: tone ?? c.foreground),
    );
  }
}

class _Control extends StatelessWidget {
  final String label;
  final String value;
  final VoidCallback? onTap;

  const _Control({required this.label, required this.value, this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.only(bottom: 5, left: 2),
          child: Text(
            label.toUpperCase(),
            style: NovaText.display(
              size: 9.5,
              color: c.mutedFg,
              letterSpacing: 0.9,
            ),
          ),
        ),
        Opacity(
          opacity: onTap == null ? 0.5 : 1,
          child: Hairline(
            radius: R.lg,
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
            onTap: onTap,
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    value,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: NovaText.display(
                      size: 12,
                      weight: FontWeight.w600,
                      color: c.foreground,
                    ),
                  ),
                ),
                Icon(Icons.unfold_more_rounded, size: 14, color: c.mutedFg),
              ],
            ),
          ),
        ),
      ],
    );
  }
}
