import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../models/alerts.dart';
import '../models/broker.dart';
import '../state/poller.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../util/symbols.dart';
import '../widgets/alert_cards.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';
import '../widgets/quick_trade.dart';
import '../widgets/responsive.dart';
import '../widgets/trade_buttons.dart';

/// AI Stock Alerts — the page the day starts from, and the app's home.
/// A port of routes/_app.alerts.tsx, including its silent quality gate and
/// every holding override.
class AlertsScreen extends ConsumerStatefulWidget {
  const AlertsScreen({super.key});

  @override
  ConsumerState<AlertsScreen> createState() => _AlertsScreenState();
}

class _AlertsScreenState extends ConsumerState<AlertsScreen> {
  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final alertsState = ref.watch(tsAlertsProvider);
    final data = alertsState.data;
    final backtest = ref.watch(tsBacktestProvider).data;
    final prices = ref.watch(priceBookProvider);
    // "Do I own this" spans BOTH desks: holding NUAI at E*TRADE must mark the
    // card whichever desk is selected. `owned` is therefore the total; the
    // ticket's closable size is re-read per desk inside the sheet.
    final owned = ref.watch(ownedQtyAllProvider);

    final livePos = ref.watch(allLivePositionsProvider);
    final deskFor = ref.watch(deskForSymbolProvider);
    // The IBKR lot alone — what the ticket may close when pointed at IBKR.
    final ibkrQty = ref.watch(ownedQtyProvider);
    final positions =
        ref.watch(allPositionsProvider).data?.rows ?? const <Position>[];
    final etfBySym = {
      for (final s in ref.watch(displayQuotesProvider).data ?? const <Snapshot>[])
        s.symbol: s,
    };

    // Keep the persistent price book in step with each fresh snapshot. See
    // livePricesProvider for why a known price is never dropped.
    ref.listen<Polled<List<Snapshot>>>(displayQuotesProvider, (_, next) {
      final snaps = next.data;
      if (snaps != null) ref.read(livePricesProvider.notifier).merge(snaps);
    });

    double? nowPrice(String s) => prices.feed(s);
    double qty(String s) => owned[s] ?? 0;
    bool holding(String s) => qty(s) != 0;

    /* ---- the alert list, after the gates ---- */

    final validAlerts = (data?.alerts ?? const <TsAlert>[]).where((a) => a.valid);

    // QUALITY GATE (silent): a setup only ever appears while it is WORKING —
    // live price at/beyond entry in the trade's direction, or at most a hair
    // against it. Anything already sliding never shows up at all; no "hidden"
    // notice, no padding to a fixed count.
    //
    // HOLDING override: once you actually own a symbol, its card NEVER hides —
    // not by the sliding gate, not by target/stop — until it is sold.
    final alerts = validAlerts
        .where((a) => a.isWorking(nowPrice(a.symbol)) || holding(a.symbol))
        .toList()
      // Strongest first: in-profit distance toward target (signed by side, so
      // a falling short ranks as a winner), then score.
      ..sort((x, y) {
        final byProgress =
            y.progress(nowPrice(y.symbol)).compareTo(x.progress(nowPrice(x.symbol)));
        return byProgress != 0 ? byProgress : y.score.compareTo(x.score);
      });

    // The engine may have CLOSED an alert (target/stop hit) while the shares
    // are still held — resurrect the latest closed card per held symbol so the
    // levels stay on screen until it is sold.
    final liveSyms = alerts.map((a) => a.symbol).toSet();
    final heldClosedMap = <String, TsAlert>{};
    for (final cl in (data?.closed ?? const <TsAlert>[])) {
      if (!cl.valid || !holding(cl.symbol) || liveSyms.contains(cl.symbol)) continue;
      final prev = heldClosedMap[cl.symbol];
      if (prev == null ||
          (DateTime.tryParse(cl.closedAt ?? '') ?? DateTime(0))
              .isAfter(DateTime.tryParse(prev.closedAt ?? '') ?? DateTime(0))) {
        heldClosedMap[cl.symbol] = cl;
      }
    }
    final heldClosed = heldClosedMap.values.toList();

    // GUARANTEE: any live stock position ALWAYS has a card here, even when the
    // engine has no alert data for it (closed[] only keeps the last few and is
    // wiped on engine restarts — that must never hide a real position).
    final cardSyms = {
      ...alerts.map((a) => a.symbol),
      ...heldClosed.map((a) => a.symbol),
    };
    final bareHoldings = positions.where((p) =>
        p.quantity != 0 &&
        p.assetClass == 'STK' &&
        !cardSyms.contains(p.symbol) &&
        !inverseEtfs.any((e) => e.symbol == p.symbol));

    // Best Trade must pass the same gate; otherwise promote the top working
    // alert.
    final rawBest = data?.bestTrade;
    final bestTrade =
        (rawBest != null && rawBest.valid && rawBest.isWorking(nowPrice(rawBest.symbol)))
            ? rawBest
            : (alerts.isNotEmpty ? alerts.first : null);

    /* ---- inverse ETFs ---- */

    // A short play only appears while it is genuinely WORKING — the ETF is up
    // >= 0.2% AND above today's open (its index is actually falling). Nothing
    // strong -> the whole section hides. EXCEPTION: an ETF actually held stays
    // visible until it is sold.
    final strongEtfs = inverseEtfs
        .map((e) {
          final q = etfBySym[e.symbol];
          final anchor = (q?.open ?? 0) != 0 ? q!.open : (q?.prevClose ?? 0);
          final strong = q != null &&
              q.last > 0 &&
              q.changePct >= 0.2 &&
              anchor > 0 &&
              q.last >= anchor;
          return (info: e, q: q, strong: strong, owned: qty(e.symbol));
        })
        .where((x) => x.strong || x.owned != 0)
        .toList()
      ..sort((a, b) => (b.q?.changePct ?? 0).compareTo(a.q?.changePct ?? 0));

    final tsQuotes = ref.watch(tsQuoteBySymbolProvider);
    final indices =
        indexSymbols.map((s) => tsQuotes[s]).whereType<TsQuote>().toList(growable: false);

    // Market direction from the major indices — used to surface downside plays.
    final indexAvg = indices.isEmpty
        ? 0.0
        : indices.fold<double>(0, (a, q) => a + q.changePct) / indices.length;
    final marketDown = indices.isNotEmpty && indexAvg < -0.05;

    /* ---- keep the live-quote symbol list current ---- */

    final displaySyms = <String>{
      ...positions.where((p) => p.quantity != 0).map((p) => p.symbol),
      ...(data?.alerts ?? const <TsAlert>[])
          .map((a) => a.symbol)
          .where((s) => s.isNotEmpty),
      if (data?.bestTrade?.symbol.isNotEmpty == true) data!.bestTrade!.symbol,
      ...inverseEtfs.map((e) => e.symbol),
    }.toList();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) ref.read(displaySymbolsProvider.notifier).set(displaySyms);
    });

    /* ---- card actions, resolved from the alert's side and what is held ---- */

    // The ticket OPENS on the desk holding the stock, when one does — a sell
    // aimed at the desk that holds nothing would be refused, or worse, opened
    // as a short. `ownedQty` is the IBKR lot alone, because that is the size
    // the sheet may close there; it re-reads E*TRADE's own size itself.
    void openTrade(String symbol, String side,
        {QuickTradeDefaults? defaults, BrokerId? desk}) {
      showQuickTrade(
        context,
        broker: desk ?? deskFor(symbol),
        symbol: symbol,
        side: side,
        // The IBKR lot alone: that is what the sheet may close when it is
        // pointed at IBKR. It reads E*TRADE's own size from E*TRADE.
        ownedQty: ibkrQty[symbol] ?? 0,
        defaults: defaults,
      );
    }

    ({VoidCallback onBuy, VoidCallback onSell}) cardActions(TsAlert a) {
      final o = qty(a.symbol);
      final short = a.isShort;
      return (
        // Already short -> the buy is the cover. A long alert buys with its
        // bracket. A SHORT alert's buy is a plain buy with NO bracket: its
        // stop/target are on the wrong sides for a long and must never be
        // attached to one.
        onBuy: () {
          if (o < 0) {
            openTrade(a.symbol, 'BUY'); // cover: the sheet fills the size
          } else if (short) {
            openTrade(a.symbol, 'BUY');
          } else {
            openTrade(
              a.symbol,
              'BUY',
              defaults: QuickTradeDefaults(
                price: a.entry,
                stop: a.bracketStop > 0 ? a.bracketStop : null,
                takeProfit: a.target,
              ),
            );
          }
        },
        // Holding a long -> the sell CLOSES it (the sheet pre-fills the size);
        // it is not a short. Flat or already short on a SHORT alert ->
        // open/add the short with the alert's levels.
        onSell: () {
          if (short && o <= 0) {
            openTrade(
              a.symbol,
              'SELL',
              defaults: QuickTradeDefaults(
                price: a.entry,
                stop: a.bracketStop > 0 ? a.bracketStop : null,
                takeProfit: a.target,
              ),
            );
          } else {
            openTrade(a.symbol, 'SELL');
          }
        },
      );
    }

    /* ---- render ---- */

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface1,
      onRefresh: () async {
        await ref.read(tsAlertsProvider.notifier).refresh();
        await ref.read(tsQuotesProvider.notifier).refresh();
        await ref.read(positionsProvider.notifier).refresh();
      },
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          /* ---- heading ---- */
          PageHeader(
            icon: Icons.notifications_active_outlined,
            title: 'AI Stock Alerts',
            subtitle:
                'Swing setups, long and short — up to ${data?.maxPerSide ?? 3} of each, '
                'held up to ${data?.holdSessions ?? 12} sessions, with entry, target '
                'and stop. BUY only while SPY is in an uptrend, SELL only in a '
                'downtrend. New setups 9:45 AM – 3:45 PM ET.',
          ),
          if (data != null) ...[
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Chip2(
                  data.marketOpen ? 'Market Open' : 'Market Closed',
                  color: data.marketOpen ? c.bull : c.mutedFg,
                  background:
                      data.marketOpen ? c.bull.withValues(alpha: 0.15) : c.surface2,
                  leading: PulseDot(
                    color: data.marketOpen ? c.bull : c.mutedFg,
                    animate: data.marketOpen,
                  ),
                ),
                // Hidden until the engine has measured SPY (checkedAt is null
                // right after a restart).
                if (data.regime != null && data.regime!.measured)
                  Tooltip(
                    message: 'SPY vs its 20/50-day EMAs on completed daily bars. It '
                        'gates new alerts: BUY setups only in a strong uptrend '
                        '(close and EMA20 above EMA50), SELL setups only in the '
                        'mirror downtrend, none while mixed. Chosen by a 12-year '
                        'walk-forward (Dec 2026).',
                    child: Chip2(
                      data.regime!.strong
                          ? 'SPY uptrend · BUY on'
                          : data.regime!.strongDown == true
                              ? 'SPY downtrend · SELL on'
                              : 'SPY mixed · no new setups',
                      color: data.regime!.strong
                          ? c.bull
                          : data.regime!.strongDown == true
                              ? c.bear
                              : c.warn,
                    ),
                  ),
                if (data.issuing == false)
                  Tooltip(
                    message: 'Open alerts keep being tracked; new ones are only '
                        'issued inside this window.',
                    child: Chip2(
                      'New alerts ${data.issueWindow ?? '9:45 AM – 3:45 PM ET'}',
                      color: c.mutedFg,
                      background: c.surface2,
                    ),
                  ),
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(Icons.schedule_rounded, size: 12, color: c.mutedFg),
                    const SizedBox(width: 4),
                    Text(
                      '${timeAgo(data.updated)} · ${data.scanned} scanned',
                      style: NovaText.display(size: 11, color: c.mutedFg),
                    ),
                  ],
                ),
              ],
            ),
          ],
          const SizedBox(height: 18),

          /* ---- body ---- */
          if (alertsState.loading && data == null)
            const Spinner()
          else if (data == null && alertsState.hasError)
            ErrorPanel(
              title: 'Could not load alerts',
              detail: '${alertsState.error}',
            )
          else ...[
            if (bestTrade != null) ...[
              BestTradeCard(
                a: bestTrade,
                now: prices(bestTrade.symbol),
                owned: qty(bestTrade.symbol),
                pos: livePos(bestTrade.symbol),
                onBuy: cardActions(bestTrade).onBuy,
                onSell: cardActions(bestTrade).onSell,
              ),
              const SizedBox(height: 18),
            ],

            /* ---- inverse-ETF plays — ONLY while genuinely strong ---- */
            if (strongEtfs.isNotEmpty) ...[
              Glass(
                padding: const EdgeInsets.all(16),
                borderColor: c.bear.withValues(alpha: 0.30),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    SectionTitle(
                      icon: Icons.trending_down_rounded,
                      iconColor: c.bear,
                      title: strongEtfs.any((e) => e.strong)
                          ? 'Market falling${marketDown ? ' (${indexAvg.toStringAsFixed(2)}%)' : ''} — '
                              '${strongEtfs.where((e) => e.strong).length} inverse-ETF '
                              'play${strongEtfs.where((e) => e.strong).length > 1 ? 's' : ''} working'
                          : 'Your inverse-ETF holdings',
                    ),
                    const SizedBox(height: 6),
                    Text(
                      'Bearish without shorting: these go UP when the market falls, so '
                      'buying one bets the market DOWN with no borrow (all IBKR-tradable). '
                      'Single-stock shorts come as SHORT alerts below. 3x versions move '
                      'faster and are riskier.',
                      style: NovaText.display(size: 11, color: c.mutedFg, height: 1.45),
                    ),
                    const SizedBox(height: 14),
                    CardGrid(
                      children: [
                        for (final e in strongEtfs)
                          _InverseEtfCard(
                            info: e.info,
                            q: e.q,
                            strong: e.strong,
                            owned: e.owned,
                            now: e.q?.last ?? nowPrice(e.info.symbol) ?? 0,
                            pos: livePos(e.info.symbol),
                            onBuy: () {
                              final now = e.q?.last ?? nowPrice(e.info.symbol) ?? 0;
                              if (e.owned < 0) {
                                openTrade(e.info.symbol, 'BUY');
                              } else {
                                openTrade(
                                  e.info.symbol,
                                  'BUY',
                                  defaults: now > 0
                                      ? QuickTradeDefaults(
                                          price: now,
                                          stop: double.parse(
                                              (now * 0.98).toStringAsFixed(2)),
                                          takeProfit: double.parse(
                                              (now * 1.03).toStringAsFixed(2)),
                                        )
                                      : null,
                                );
                              }
                            },
                            onSell: () => openTrade(e.info.symbol, 'SELL'),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 18),
            ],

            /* ---- Stock Alerts (long and short) ---- */
            SectionTitle(
              title: 'Stock Alerts',
              note: '${alerts.length} working'
                  '${(heldClosed.length + bareHoldings.length) > 0 ? ' · ${heldClosed.length + bareHoldings.length} holding' : ''}',
            ),
            const SizedBox(height: 12),
            if (alerts.isEmpty && heldClosed.isEmpty && bareHoldings.isEmpty)
              EmptyPanel(
                data?.issuing == false
                    ? 'No open setups. New long and short setups are issued '
                        '9:45 AM – 3:45 PM ET, US market days.'
                    : (data != null &&
                            data.regime != null &&
                            data.regime!.measured &&
                            data.isDailySwing &&
                            !data.regime!.strong &&
                            data.regime!.strongDown != true)
                        ? 'SPY is mixed (neither a clear uptrend nor downtrend), so '
                            'no new BUY or SELL setups are issued until it trends. '
                            'This is the rule the 12-year backtest chose — not a fault.'
                        : 'No strong setups right now. Quality over quantity — new long '
                            'and short setups appear as soon as they qualify.',
              )
            else
              CardGrid(
                children: [
                  for (final a in [...alerts, ...heldClosed])
                    AlertCard(
                      a: a,
                      now: prices(a.symbol),
                      owned: qty(a.symbol),
                      pos: livePos(a.symbol),
                      onBuy: cardActions(a).onBuy,
                      onSell: cardActions(a).onSell,
                    ),
                  // One card per LOT, not per symbol: a stock held at both
                  // desks is two holdings with two average costs, and each
                  // card's buttons must reach the desk its lot is at.
                  for (final p in bareHoldings)
                    HoldingCard(
                      p: p.atPrice(prices(p.symbol)),
                      now: prices(p.symbol),
                      desk: p.desk,
                      onBuy: () => openTrade(p.symbol, 'BUY', desk: p.desk),
                      onSell: () => openTrade(p.symbol, 'SELL', desk: p.desk),
                    ),
                ],
              ),
            const SizedBox(height: 18),

            /* ---- Market Mood (indices only — the full quote wall was noise) ---- */
            Glass(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const SectionTitle(icon: Icons.speed_rounded, title: 'Market Mood'),
                  const SizedBox(height: 12),
                  GridView.count(
                    crossAxisCount: 2,
                    shrinkWrap: true,
                    physics: const NeverScrollableScrollPhysics(),
                    mainAxisSpacing: 8,
                    crossAxisSpacing: 8,
                    childAspectRatio: 2.7,
                    children: [
                      for (final q in indices)
                        Hairline(
                          onTap: () => context.push('/stock/${q.symbol}'),
                          padding:
                              const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                          child: Row(
                            children: [
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  mainAxisAlignment: MainAxisAlignment.center,
                                  children: [
                                    Text(
                                      q.symbol,
                                      style: NovaText.display(
                                        size: 12,
                                        weight: FontWeight.w600,
                                        color: c.foreground,
                                      ),
                                    ),
                                    Text(
                                      q.name.replaceAll(RegExp(r' · .*'), ''),
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style:
                                          NovaText.display(size: 10, color: c.mutedFg),
                                    ),
                                  ],
                                ),
                              ),
                              Column(
                                crossAxisAlignment: CrossAxisAlignment.end,
                                mainAxisAlignment: MainAxisAlignment.center,
                                children: [
                                  Text(
                                    money(q.price),
                                    style: NovaText.mono(
                                      size: 13,
                                      weight: FontWeight.w600,
                                      color: c.foreground,
                                    ),
                                  ),
                                  Text(
                                    pct(q.changePct),
                                    style: NovaText.mono(
                                      size: 11,
                                      color: q.changePct >= 0 ? c.bull : c.bear,
                                    ),
                                  ),
                                ],
                              ),
                            ],
                          ),
                        ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(height: 18),

            /* ---- Strategy Reality Check ---- */
            if (backtest != null)
              RealityCheck(
                b: backtest,
                stats: data?.stats,
                closed: data?.closed ?? const [],
              ),
          ],
        ],
      ),
    );
  }
}

/// One inverse-ETF play. Levels are anchored to today's open: target +3%,
/// stop -2% — the same defaults the trade sheet suggests.
class _InverseEtfCard extends StatelessWidget {
  final SymbolInfo info;
  final Snapshot? q;
  final bool strong;
  final double owned;
  final double now;
  final List<Position> pos;
  final VoidCallback onBuy;
  final VoidCallback onSell;

  const _InverseEtfCard({
    required this.info,
    required this.q,
    required this.strong,
    required this.owned,
    required this.now,
    required this.pos,
    required this.onBuy,
    required this.onSell,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final chg = q?.changePct;
    final base =
        (q?.open ?? 0) != 0 ? q!.open : ((q?.prevClose ?? 0) != 0 ? q!.prevClose : now);
    final entry = base > 0 ? double.parse(base.toStringAsFixed(2)) : 0.0;
    final target = entry > 0 ? double.parse((entry * 1.03).toStringAsFixed(2)) : 0.0;
    final stopL = entry > 0 ? double.parse((entry * 0.98).toStringAsFixed(2)) : 0.0;

    return Glass(
      padding: const EdgeInsets.all(14),
      borderColor: strong ? c.bull.withValues(alpha: 0.25) : null,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Expanded(
                child: Row(
                  children: [
                    Flexible(child: SymbolLink(info.symbol)),
                    if (strong) ...[
                      const SizedBox(width: 8),
                      Chip2('ACTIVE', color: c.bull, pill: false, size: 9),
                    ],
                    if (owned != 0) ...[
                      const SizedBox(width: 6),
                      PosBadge(qty: owned),
                    ],
                  ],
                ),
              ),
              if (chg != null)
                Text(
                  pct(chg),
                  style: NovaText.mono(
                    size: 11.5,
                    weight: FontWeight.w600,
                    color: chg >= 0 ? c.bull : c.bear,
                  ),
                ),
            ],
          ),
          const SizedBox(height: 2),
          Text(info.name, style: NovaText.display(size: 10, color: c.mutedFg)),
          const SizedBox(height: 12),
          if (entry > 0) ...[
            Row(
              children: [
                Level(label: 'Entry', value: entry, tone: 'info'),
                const SizedBox(width: 8),
                Level(label: 'Target', value: target, sub: '+3.00%', tone: 'bull'),
                const SizedBox(width: 8),
                Level(label: 'Stop', value: stopL, sub: '-2.00%', tone: 'bear'),
              ],
            ),
            const SizedBox(height: 12),
            LevelBar(
              entry: entry,
              target: target,
              stop: stopL,
              now: now > 0 ? now : null,
            ),
            if (pos.isNotEmpty) ...[const SizedBox(height: 12), YourPosition(lots: pos)],
            const SizedBox(height: 10),
            Row(
              children: [
                Expanded(
                  child: Text(
                    'Bearish play · rises when the market falls',
                    style: NovaText.display(size: 11, color: c.mutedFg),
                  ),
                ),
                if (now > 0)
                  Text('Now ${money(now)}',
                      style: NovaText.mono(size: 11, color: c.mutedFg)),
              ],
            ),
          ] else
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 6),
              child: Text(
                'Log in to IBKR for live levels.',
                style: NovaText.display(size: 11, color: c.mutedFg),
              ),
            ),
          const SizedBox(height: 12),
          TradeButtons(qty: owned, onBuy: onBuy, onSell: onSell),
        ],
      ),
    );
  }
}

/// `<RealityCheck>` — the honest, backtested track record.
class RealityCheck extends StatelessWidget {
  final TsBacktest b;
  final TsStats? stats;
  final List<TsAlert> closed;

  /// The F&O page shows the same panel with one cell swapped for its own
  /// signal count, so the extra cell is passed in rather than duplicated.
  final ({String k, String v, Color c})? extraCell;
  final String title;
  final String blurb;
  final Widget? trailing;
  final String closedLabel;

  const RealityCheck({
    super.key,
    required this.b,
    this.stats,
    required this.closed,
    this.extraCell,
    this.title = 'Strategy Reality Check',
    this.blurb = '',
    this.trailing,
    this.closedLabel = 'RECENTLY CLOSED',
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final cells = <({String k, String v, Color c})>[
      (k: 'Win Rate', v: '${b.winRate.toStringAsFixed(1)}%', c: c.info),
      (
        k: 'Profit Factor',
        v: b.profitFactor.toStringAsFixed(2),
        c: b.profitFactor >= 1 ? c.bull : c.bear
      ),
      (k: 'Avg Win', v: '${b.avgWinR.toStringAsFixed(2)}R', c: c.bull),
      (k: 'Avg Loss', v: '${b.avgLossR.toStringAsFixed(2)}R', c: c.bear),
      if (extraCell == null)
        (
          k: 'Total Return',
          v: pct(b.totalReturnPct),
          c: b.totalReturnPct >= 0 ? c.bull : c.bear
        ),
      (k: 'Max Drawdown', v: '-${b.maxDrawdownPct.toStringAsFixed(1)}%', c: c.bear),
      (k: 'Max Consec Losses', v: '${b.maxConsecLosses}', c: c.warn),
      (k: 'Backtest Trades', v: '${b.trades}', c: c.mutedFg),
      if (extraCell != null) extraCell!,
    ];

    return Glass(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: SectionTitle(
                  icon: Icons.speed_rounded,
                  iconColor: c.warn,
                  title: title,
                ),
              ),
              if (trailing != null) trailing!,
              if (trailing == null && stats != null)
                Text.rich(
                  TextSpan(
                    children: [
                      TextSpan(
                        text: 'Today: ',
                        style: NovaText.display(size: 11, color: c.mutedFg),
                      ),
                      TextSpan(
                        text: '${stats!.wins}W',
                        style: NovaText.display(size: 11, color: c.bull),
                      ),
                      TextSpan(
                        text: ' · ',
                        style: NovaText.display(size: 11, color: c.mutedFg),
                      ),
                      TextSpan(
                        text: '${stats!.losses}L',
                        style: NovaText.display(size: 11, color: c.bear),
                      ),
                      TextSpan(
                        text: ' · ${stats!.scratches} scratch',
                        style: NovaText.display(size: 11, color: c.mutedFg),
                      ),
                    ],
                  ),
                ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            blurb.isNotEmpty
                ? blurb
                : 'Honest, backtested on ${b.symbols} symbols over ${b.trades} trades. '
                    'Risk ${b.riskPerTrade}% per trade. Past performance ≠ future results.',
            style: NovaText.display(size: 11, color: c.mutedFg, height: 1.45),
          ),
          const SizedBox(height: 14),
          GridView.count(
            crossAxisCount: 2,
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            mainAxisSpacing: 8,
            crossAxisSpacing: 8,
            childAspectRatio: 2.5,
            children: [
              for (final cell in cells)
                Hairline(
                  padding: const EdgeInsets.all(10),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      Text(
                        cell.k.toUpperCase(),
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
                          cell.v,
                          style: NovaText.mono(
                            size: 17,
                            weight: FontWeight.w700,
                            color: cell.c,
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
              closedLabel,
              style: NovaText.display(size: 10.5, color: c.mutedFg, letterSpacing: 1.1),
            ),
            const SizedBox(height: 8),
            for (final cl in closed.take(6))
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Hairline(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                  child: Row(
                    children: [
                      Text(
                        cl.symbol,
                        style: NovaText.display(
                          size: 12,
                          weight: FontWeight.w600,
                          color: c.foreground,
                        ),
                      ),
                      const SizedBox(width: 6),
                      Text(cl.status, style: NovaText.display(size: 10, color: c.mutedFg)),
                      if (cl.isShort) ...[
                        const SizedBox(width: 6),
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
                      Flexible(
                        child: FittedBox(
                          fit: BoxFit.scaleDown,
                          alignment: Alignment.centerRight,
                          child: Row(
                            children: [
                              Text(
                                '${money(cl.entry)} → ${money(cl.closePrice ?? 0)}',
                                style: NovaText.mono(size: 11, color: c.mutedFg),
                              ),
                              const SizedBox(width: 10),
                              // resultPct is sign-correct on both sides (the
                              // engine flips it for shorts), so "profit >= 0"
                              // is the win test whichever way it went.
                              Text(
                                pct(cl.resultPct ?? 0),
                                style: NovaText.mono(
                                  size: 11,
                                  weight: FontWeight.w600,
                                  color: (cl.resultPct ?? 0) >= 0 ? c.bull : c.bear,
                                ),
                              ),
                            ],
                          ),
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
