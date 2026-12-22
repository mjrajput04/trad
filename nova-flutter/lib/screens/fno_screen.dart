import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../models/alerts.dart';
import '../models/broker.dart';
import '../models/options.dart';
import '../state/option_providers.dart';
import '../state/poller.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../util/symbols.dart';
import '../widgets/glass.dart';
import '../widgets/option_trade.dart';
import '../widgets/primitives.dart';
import '../widgets/responsive.dart';

/// A stock setup expressed as one option contract.
class FnoSignal {
  final String key;
  final String label; // "NVDA CALL"
  final String underlying;
  final String right; // "C" | "P"
  final double? score;
  final OptionContract contract;
  final TsAlert? alert;
  final OptionQuote? quote;
  final double? underlyingPrice;
  final double premium; // live mid (or last)
  final double target; // delta-mapped estimate
  final double stop; // delta-mapped estimate
  final double delta;
  final double? iv;
  final List<String> reasons;
  final bool ready; // premium known → the levels are live
  final bool held; // you hold this exact contract → the card never hides

  const FnoSignal({
    required this.key,
    required this.label,
    required this.underlying,
    required this.right,
    required this.score,
    required this.contract,
    required this.alert,
    required this.quote,
    required this.underlyingPrice,
    required this.premium,
    required this.target,
    required this.stop,
    required this.delta,
    required this.iv,
    required this.reasons,
    required this.ready,
    required this.held,
  });

  bool get isCall => right == 'C';
}

/// AI F&O Alerts — a port of routes/_app.fno-alerts.tsx and lib/fno-signals.ts.
///
/// Each signal is the options expression of a working stock alert from the same
/// TradeScope engine that drives the stock alerts page: a working LONG becomes
/// a slightly-ITM CALL, a working SHORT a PUT, and a genuinely falling market
/// a SPY PUT. It reuses the exact same silent quality gate as the stock alerts,
/// plus an option-level gate, so a card VANISHES the moment its premium reaches
/// target or stop. Premium levels are honest delta-mapped ESTIMATES.
class FnoScreen extends ConsumerStatefulWidget {
  const FnoScreen({super.key});

  @override
  ConsumerState<FnoScreen> createState() => _FnoScreenState();
}

class _FnoScreenState extends ConsumerState<FnoScreen> {
  @override
  Widget build(BuildContext context) {
    final c = context.nova;

    ref.listen<Polled<List<Snapshot>>>(displayQuotesProvider, (_, next) {
      final snaps = next.data;
      if (snaps != null) ref.read(livePricesProvider.notifier).merge(snaps);
    });

    final ts = ref.watch(tsAlertsProvider).data;
    final backtest = ref.watch(tsBacktestProvider).data;
    final heldConids = ref.watch(heldOptionConidsProvider);
    final heldUnderlyings = ref.watch(heldOptionUnderlyingsProvider);

    final valid = (ts?.alerts ?? const <TsAlert>[])
        .where((a) => a.valid)
        .toList(growable: false);

    // Live quotes for the candidate underlyings and the index basket.
    final candidates = valid.take(8).map((a) => a.symbol).toList();
    final wanted = {...candidates, ...indexSymbols}.toList();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) ref.read(displaySymbolsProvider.notifier).set(wanted);
    });

    final snaps = {
      for (final s in ref.watch(displayQuotesProvider).data ?? const <Snapshot>[])
        s.symbol: s,
    };
    final prices = ref.watch(priceBookProvider);
    double? now(String s) => prices(s) ?? snaps[s]?.last;

    // Market direction. The index PUT uses a stricter bar (avg ≤ −0.3%) than
    // the stock page, because a put is a real short: only when it is genuinely
    // falling.
    final idx = indexSymbols
        .map((s) => snaps[s])
        .whereType<Snapshot>()
        .toList(growable: false);
    final indexAvg = idx.isEmpty
        ? 0.0
        : idx.fold<double>(0, (a, q) => a + q.changePct) / idx.length;
    final marketFalling = idx.isNotEmpty && indexAvg <= -0.3;

    // The same silent WORKING gate as the stock alerts page, mirrored for
    // shorts, so the two pages can never disagree.
    final working = valid
        .where((a) =>
            a.isWorking(prices.feed(a.symbol)) ||
            heldUnderlyings.contains(a.symbol))
        .take(6)
        .toList(growable: false);

    // Resolve one contract per working alert (+ the SPY put when falling).
    final spec = [
      for (final a in working)
        '${a.symbol}:${a.isShort ? 'P' : 'C'}:${a.score}:'
            '${now(a.symbol) ?? a.entry}',
      if (marketFalling && (now('SPY') ?? 0) > 0) 'SPY:P::${now('SPY')}:idx',
    ].join('|');

    final resolvedAsync = ref.watch(fnoContractsProvider(spec));
    final resolved = resolvedAsync.valueOrNull ?? const <FnoSeed>[];

    // Live premiums for the resolved contracts.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) {
        ref
            .read(optionConidsProvider.notifier)
            .set(resolved.map((s) => s.contract.conid).toList());
      }
    });
    final premiums = ref.watch(optionQuoteByConidProvider);

    final alertBySymbol = {for (final a in valid) a.symbol: a};

    final signals = <FnoSignal>[];
    for (final s in resolved) {
      final q = premiums[s.contract.conid];
      final u = now(s.underlying);
      final mid = q?.mid ?? 0;
      var delta = (q?.delta ?? (s.right == 'C' ? 0.6 : -0.6)).abs();
      if (delta == 0) delta = 0.6;

      final alert = s.alertSymbol == null ? null : alertBySymbol[s.alertSymbol];

      var target = 0.0;
      var stop = 0.0;
      if (alert != null && u != null && u > 0 && mid > 0) {
        // The underlying's move in the trade's favour, mapped through |delta|.
        // For a put the premium rises as the stock falls to the short's target.
        final dir = alert.dir;
        target = [0.01, mid + delta * dir * (alert.target - u)]
            .reduce((a, b) => a > b ? a : b);
        stop = [0.01, mid - delta * dir * (u - alert.stop)]
            .reduce((a, b) => a > b ? a : b);
      } else if (mid > 0 && u != null && u > 0) {
        // Index PUT: ±1.5% / ±1% underlying move mapped through delta.
        target = mid + delta * (u * 0.015);
        stop = [0.01, mid - delta * (u * 0.01)].reduce((a, b) => a > b ? a : b);
      }

      final ready = mid > 0 && target > 0 && stop > 0 && target > stop;
      final held = heldConids.contains(s.contract.conid);

      // OPTION-LEVEL GATE: while a premium is not in yet the card stays as
      // "resolving". Once live, drop it the instant it reaches target or stop
      // — unless you hold the contract, in which case it stays until you sell.
      if (ready && !held) {
        final live = (q?.last ?? 0) > 0 ? q!.last : mid;
        if (live >= target || live <= stop) continue; // played out → hide
      }

      signals.add(FnoSignal(
        key: s.key,
        label: s.label,
        underlying: s.underlying,
        right: s.right,
        score: s.score,
        contract: s.contract,
        alert: alert,
        quote: q,
        underlyingPrice: u,
        premium: mid,
        target: target,
        stop: stop,
        delta: delta,
        iv: (q?.iv ?? 0) > 0 ? q!.iv : null,
        reasons: alert?.reasons ??
            (s.right == 'P'
                ? const ['Market falling — bearish index play']
                : const <String>[]),
        ready: ready,
        held: held,
      ));
    }

    // Strongest first: score, then how far the premium has travelled.
    signals.sort((a, b) {
      final pa = a.ready && a.target > a.stop
          ? (a.premium - a.stop) / (a.target - a.stop)
          : 0.0;
      final pb = b.ready && b.target > b.stop
          ? (b.premium - b.stop) / (b.target - b.stop)
          : 0.0;
      final byScore = (b.score ?? 0).compareTo(a.score ?? 0);
      return byScore != 0 ? byScore : pb.compareTo(pa);
    });

    final best = signals.isNotEmpty ? signals.first : null;
    final resolving = resolvedAsync.isLoading;
    final marketOpen = ts?.marketOpen ?? false;

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface1,
      onRefresh: () async {
        await ref.read(tsAlertsProvider.notifier).refresh();
        ref.invalidate(fnoContractsProvider(spec));
      },
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          PageHeader(
            icon: Icons.auto_awesome_outlined,
            iconColor: c.info,
            title: 'AI F&O Alerts',
            subtitle: 'Options signals — each a working stock setup expressed '
                'as a call/put with premium entry, target & stop.',
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Chip2(
                marketOpen ? 'Market Open' : 'Market Closed',
                color: marketOpen ? c.bull : c.mutedFg,
                background: marketOpen
                    ? c.bull.withValues(alpha: 0.15)
                    : c.surface2,
                leading: PulseDot(
                  color: marketOpen ? c.bull : c.mutedFg,
                  animate: marketOpen,
                ),
                size: 10.5,
              ),
              const SizedBox(width: 8),
              if ((ts?.updated ?? '').isNotEmpty)
                Row(
                  children: [
                    Icon(Icons.schedule_rounded, size: 12, color: c.mutedFg),
                    const SizedBox(width: 4),
                    Text(
                      timeAgo(ts!.updated),
                      style: NovaText.display(size: 11, color: c.mutedFg),
                    ),
                  ],
                ),
            ],
          ),
          const SizedBox(height: 14),

          if (best != null) ...[
            _BestCard(signal: best),
            const SizedBox(height: 16),
          ],

          Row(
            children: [
              Text(
                'F&O Signals',
                style: NovaText.display(
                  size: 13,
                  weight: FontWeight.w600,
                  color: c.foreground,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  resolving && signals.isEmpty
                      ? 'resolving contracts…'
                      : '${signals.length} working · from the same 5-gate engine',
                  style: NovaText.display(size: 11, color: c.mutedFg),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),

          if (signals.isEmpty)
            resolving
                ? const Spinner(padding: 48)
                : Glass(
                    padding: const EdgeInsets.all(22),
                    child: Text(
                      'No strong F&O setups right now. Quality over quantity — '
                      'a call appears for a working long setup, a put for a '
                      'working short setup, and a SPY put only when the market '
                      'is genuinely falling.',
                      textAlign: TextAlign.center,
                      style: NovaText.display(
                        size: 12.5,
                        color: c.mutedFg,
                        height: 1.5,
                      ),
                    ),
                  )
          else
            CardGrid(
              children: [for (final s in signals) _SignalCard(signal: s)],
            ),

          if (backtest != null) ...[
            const SizedBox(height: 16),
            _RealityCheck(
              b: backtest,
              active: signals.length,
              closed: ts?.closed ?? const [],
              marketFalling: marketFalling,
              indexAvg: indexAvg,
            ),
          ],
        ],
      ),
    );
  }
}

/* -------------------------------------------------------------- pieces */

String _signed(double n) => '${n >= 0 ? '+' : ''}${n.toStringAsFixed(0)}%';
double _pctOf(double from, double to) => from > 0 ? ((to - from) / from) * 100 : 0;

class _Meta extends StatelessWidget {
  final FnoSignal s;
  const _Meta({required this.s});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final strike = s.contract.strike;
    final parts = <String>[
      '\$${strike % 1 == 0 ? strike.toStringAsFixed(0) : strike.toStringAsFixed(2)} strike',
      'exp ${fmtExpiry(s.contract.maturityDate)}',
      'Δ ${(s.quote?.delta ?? 0) != 0 ? s.quote!.delta.toStringAsFixed(2) : '—'}',
      if ((s.underlyingPrice ?? 0) > 0)
        '${s.underlying} \$${fmtMoney(s.underlyingPrice!)}',
      if (s.iv != null) 'IV ${s.iv!.toStringAsFixed(0)}%',
    ];
    return Text(
      parts.join(' · '),
      style: NovaText.display(size: 11, color: c.mutedFg, height: 1.4),
    );
  }
}

class _Levels extends StatelessWidget {
  final FnoSignal s;
  const _Levels({required this.s});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    if (!s.ready) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 6),
        child: Text(
          'Waiting for live premium…',
          style: NovaText.display(size: 11, color: c.mutedFg),
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Level(label: 'Premium', value: s.premium, tone: 'info'),
            ),
            const SizedBox(width: 6),
            Expanded(
              child: Level(
                label: 'Target ≈',
                value: s.target,
                sub: _signed(_pctOf(s.premium, s.target)),
                tone: 'bull',
              ),
            ),
            const SizedBox(width: 6),
            Expanded(
              child: Level(
                label: 'Stop ≈',
                value: s.stop,
                sub: _signed(_pctOf(s.premium, s.stop)),
                tone: 'bear',
              ),
            ),
          ],
        ),
        const SizedBox(height: 8),
        LevelBar(
          entry: s.premium,
          target: s.target,
          stop: s.stop,
          now: (s.quote?.last ?? 0) > 0 ? s.quote!.last : s.premium,
          side: 'LONG',
        ),
      ],
    );
  }
}

class _TradeButton extends ConsumerWidget {
  final FnoSignal s;
  final double height;
  const _TradeButton({required this.s, this.height = 38});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    final on = ref.watch(tradingAllowedProvider);
    final tone = s.isCall ? c.bull : c.bear;

    return Opacity(
      opacity: on ? 1 : 0.4,
      child: InkWell(
        onTap: on
            ? () => showOptionTrade(
                  context,
                  symbol: s.underlying,
                  contract: s.contract,
                  quote: s.quote,
                  defaultStop: s.ready ? s.stop : null,
                  defaultTarget: s.ready ? s.target : null,
                )
            : () => ScaffoldMessenger.of(context).showSnackBar(
                  const SnackBar(content: Text(tradingDisabledMessage)),
                ),
        borderRadius: BorderRadius.circular(R.lg),
        child: Container(
          height: height,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: tone,
            borderRadius: BorderRadius.circular(R.lg),
            boxShadow: on ? c.glow(tone, blur: 22, opacity: 0.38) : null,
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                on ? Icons.bolt_rounded : Icons.lock_outline_rounded,
                size: 15,
                color: c.background,
              ),
              const SizedBox(width: 6),
              Text(
                'Trade ${s.label}',
                style: NovaText.display(
                  size: 13,
                  weight: FontWeight.w700,
                  color: c.background,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _BestCard extends StatelessWidget {
  final FnoSignal signal;
  const _BestCard({required this.signal});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final s = signal;
    final tone = s.isCall ? c.bull : c.bear;

    return Glass(
      padding: const EdgeInsets.all(18),
      clipBehavior: Clip.antiAlias,
      child: Stack(
        children: [
          Positioned(
            top: -64,
            right: -40,
            child: CornerWash(color: tone, size: 190),
          ),
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Icon(Icons.emoji_events_outlined, size: 15, color: c.warn),
                  const SizedBox(width: 7),
                  Text(
                    'BEST F&O PLAY',
                    style: NovaText.display(
                      size: 10.5,
                      weight: FontWeight.w700,
                      color: c.warn,
                      letterSpacing: 1.6,
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 14),
              Wrap(
                crossAxisAlignment: WrapCrossAlignment.center,
                spacing: 10,
                runSpacing: 6,
                children: [
                  GestureDetector(
                    onTap: () => context.push('/stock/${s.underlying}'),
                    child: Text(
                      s.label,
                      style: NovaText.display(
                        size: 22,
                        weight: FontWeight.w700,
                        color: tone,
                      ),
                    ),
                  ),
                  if (s.score != null)
                    Chip2(
                      'Score ${s.score!.round()}',
                      color: c.primary,
                      size: 11,
                    ),
                  if (s.held) Chip2('HOLDING', color: c.info, size: 11),
                ],
              ),
              const SizedBox(height: 8),
              _Meta(s: s),
              if (s.reasons.isNotEmpty) ...[
                const SizedBox(height: 8),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    for (final r in s.reasons.take(4)) Tag(r, size: 11),
                  ],
                ),
              ],
              const SizedBox(height: 14),
              _Levels(s: s),
              const SizedBox(height: 12),
              _TradeButton(s: s, height: 42),
            ],
          ),
        ],
      ),
    );
  }
}

class _SignalCard extends StatelessWidget {
  final FnoSignal signal;
  const _SignalCard({required this.signal});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final s = signal;
    final tone = s.isCall ? c.bull : c.bear;

    return Glass(
      padding: const EdgeInsets.all(14),
      borderColor: c.surface2,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Row(
                  children: [
                    Flexible(
                      child: GestureDetector(
                        onTap: () => context.push('/stock/${s.underlying}'),
                        child: Text(
                          s.label,
                          style: NovaText.display(
                            size: 16,
                            weight: FontWeight.w700,
                            color: tone,
                          ),
                        ),
                      ),
                    ),
                    if (s.score != null) ...[
                      const SizedBox(width: 6),
                      Chip2('Score ${s.score!.round()}',
                          color: c.primary, size: 10),
                    ],
                    if (s.held) ...[
                      const SizedBox(width: 5),
                      Chip2('HOLDING', color: c.info, size: 9),
                    ],
                  ],
                ),
              ),
              if (s.iv != null)
                Text(
                  'IV ${s.iv!.toStringAsFixed(0)}%',
                  style: NovaText.mono(size: 10, color: c.mutedFg),
                ),
            ],
          ),
          const SizedBox(height: 6),
          _Meta(s: s),
          const SizedBox(height: 10),
          _Levels(s: s),
          if (s.reasons.isNotEmpty) ...[
            const SizedBox(height: 10),
            Wrap(
              spacing: 5,
              runSpacing: 5,
              children: [for (final r in s.reasons.take(3)) Tag(r)],
            ),
          ],
          const SizedBox(height: 12),
          _TradeButton(s: s),
        ],
      ),
    );
  }
}

class _RealityCheck extends StatelessWidget {
  final TsBacktest b;
  final int active;
  final List<TsAlert> closed;
  final bool marketFalling;
  final double indexAvg;

  const _RealityCheck({
    required this.b,
    required this.active,
    required this.closed,
    required this.marketFalling,
    required this.indexAvg,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final cells = <({String k, String v, Color tone})>[
      (k: 'Win Rate', v: '${b.winRate.toStringAsFixed(1)}%', tone: c.info),
      (
        k: 'Profit Factor',
        v: b.profitFactor.toStringAsFixed(2),
        tone: b.profitFactor >= 1 ? c.bull : c.bear
      ),
      (k: 'Avg Win', v: '${b.avgWinR.toStringAsFixed(2)}R', tone: c.bull),
      (k: 'Avg Loss', v: '${b.avgLossR.toStringAsFixed(2)}R', tone: c.bear),
      (
        k: 'Max Drawdown',
        v: '-${b.maxDrawdownPct.toStringAsFixed(1)}%',
        tone: c.bear
      ),
      (k: 'Max Consec Losses', v: '${b.maxConsecLosses}', tone: c.warn),
      (k: 'Backtest Trades', v: '${b.trades}', tone: c.mutedFg),
      (k: 'Active F&O Signals', v: '$active', tone: c.info),
    ];

    return Glass(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(Icons.speed_rounded, size: 15, color: c.warn),
              const SizedBox(width: 7),
              Expanded(
                child: Text(
                  'F&O Strategy Reality Check',
                  style: NovaText.display(
                    size: 13,
                    weight: FontWeight.w600,
                    color: c.foreground,
                  ),
                ),
              ),
              if (marketFalling)
                Row(
                  children: [
                    Icon(Icons.trending_down_rounded, size: 12, color: c.bear),
                    const SizedBox(width: 3),
                    Text(
                      'market ${indexAvg.toStringAsFixed(2)}%',
                      style: NovaText.mono(size: 11, color: c.bear),
                    ),
                  ],
                ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            'These options express our backtested STOCK strategy '
            '(${b.symbols} symbols, ${b.trades} trades, '
            '${fmtMoney(b.riskPerTrade, 1)}% risk each). The stats below are '
            'that underlying edge — options add leverage AND lose value to '
            'time decay (theta), so treat them as a higher-risk expression of '
            'the same signals. Premium levels are delta-mapped estimates. '
            'Past performance ≠ future results.',
            style: NovaText.display(size: 11, color: c.mutedFg, height: 1.5),
          ),
          const SizedBox(height: 12),
          GridView.count(
            crossAxisCount: 2,
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            mainAxisSpacing: 8,
            crossAxisSpacing: 8,
            childAspectRatio: 2.3,
            children: [
              for (final x in cells)
                Hairline(
                  radius: R.lg,
                  padding: const EdgeInsets.all(10),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      Text(
                        x.k.toUpperCase(),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: NovaText.display(
                          size: 9.5,
                          color: c.mutedFg,
                          letterSpacing: 0.8,
                        ),
                      ),
                      const SizedBox(height: 3),
                      FittedBox(
                        fit: BoxFit.scaleDown,
                        alignment: Alignment.centerLeft,
                        child: Text(
                          x.v,
                          style: NovaText.mono(
                            size: 16,
                            weight: FontWeight.w700,
                            color: x.tone,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
            ],
          ),
          if (closed.isNotEmpty) ...[
            const SizedBox(height: 16),
            Text(
              'RECENTLY CLOSED UNDERLYING SIGNALS',
              style: NovaText.display(
                size: 9.5,
                color: c.mutedFg,
                letterSpacing: 0.9,
              ),
            ),
            const SizedBox(height: 8),
            for (final x in closed.take(6))
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Hairline(
                  radius: R.lg,
                  padding:
                      const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                  child: Row(
                    children: [
                      Text(
                        x.symbol,
                        style: NovaText.display(
                          size: 12,
                          weight: FontWeight.w600,
                          color: c.foreground,
                        ),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        x.status,
                        style: NovaText.display(size: 10, color: c.mutedFg),
                      ),
                      if (x.isShort) ...[
                        const SizedBox(width: 5),
                        Text(
                          'SHORT',
                          style: NovaText.display(
                            size: 9,
                            weight: FontWeight.w700,
                            color: c.bear,
                          ),
                        ),
                      ],
                      const Spacer(),
                      Text(
                        '\$${fmtMoney(x.entry)} → '
                        '\$${fmtMoney(x.closePrice ?? 0)}',
                        style: NovaText.mono(size: 10.5, color: c.mutedFg),
                      ),
                      const SizedBox(width: 8),
                      Text(
                        '${(x.resultPct ?? 0) >= 0 ? '+' : ''}'
                        '${(x.resultPct ?? 0).toStringAsFixed(2)}%',
                        style: NovaText.mono(
                          size: 11,
                          weight: FontWeight.w600,
                          color: (x.resultPct ?? 0) >= 0 ? c.bull : c.bear,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
          ],
        ],
      ),
    );
  }
}
