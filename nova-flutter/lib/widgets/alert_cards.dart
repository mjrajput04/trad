import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../models/alerts.dart';
import '../models/broker.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import 'glass.dart';
import 'primitives.dart';
import 'trade_buttons.dart';

Color sentimentColor(BuildContext context, String? s) {
  final c = context.nova;
  if (s == 'Bullish') return c.bull;
  if (s == 'Bearish') return c.bear;
  return c.mutedFg;
}

Color sentimentBg(BuildContext context, String? s) {
  final c = context.nova;
  if (s == 'Bullish') return c.bull.withValues(alpha: 0.15);
  if (s == 'Bearish') return c.bear.withValues(alpha: 0.15);
  return c.surface2;
}

/// A small desk tag — which firm a lot, an order or a fill sits at.
class DeskBadge extends StatelessWidget {
  final BrokerId desk;
  const DeskBadge(this.desk, {super.key});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final tint = desk == BrokerId.etrade ? c.warn : c.primary;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
      decoration: BoxDecoration(
        color: tint.withValues(alpha: 0.15),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Text(
        desk.short,
        style: NovaText.display(size: 9, weight: FontWeight.w700, color: tint),
      ),
    );
  }
}

/// "Your position" strip shown on any card whose symbol you actually hold:
/// YOUR average cost and live P&L, alongside the engine's levels.
///
/// ONE LINE PER DESK. The same stock can be held at both firms at different
/// average costs; a single merged line would invent an average nobody paid,
/// and hide which desk a close would act on.
class YourPosition extends StatelessWidget {
  final List<Position> lots;
  const YourPosition({super.key, this.lots = const []});

  @override
  Widget build(BuildContext context) {
    final held = lots.where((p) => p.quantity != 0).toList();
    if (held.isEmpty) return const SizedBox.shrink();
    final c = context.nova;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        for (final (i, p) in held.indexed) ...[
          if (i > 0) const SizedBox(height: 4),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
            decoration: BoxDecoration(
              color: c.info.withValues(alpha: 0.10),
              borderRadius: BorderRadius.circular(R.sm),
              border: Border.all(color: c.info.withValues(alpha: 0.20)),
            ),
            child: Row(
              children: [
                // Only worth the width when more than one desk holds it.
                if (held.length > 1) ...[
                  DeskBadge(p.desk),
                  const SizedBox(width: 6),
                ],
                Expanded(
                  child: Text(
                    '${p.quantity < 0 ? 'Short' : 'Long'} '
                    '${p.quantity.abs().toStringAsFixed(0)} · '
                    'avg \$${fmtMoney(p.entryPrice)}',
                    overflow: TextOverflow.ellipsis,
                    style: NovaText.display(
                        size: 11, weight: FontWeight.w600, color: c.info),
                  ),
                ),
                Text(
                  '${signedMoney(p.pnl)} (${pct(p.pnlPct)})',
                  style: NovaText.mono(
                    size: 11,
                    weight: FontWeight.w600,
                    color: p.pnl >= 0 ? c.bull : c.bear,
                  ),
                ),
              ],
            ),
          ),
        ],
      ],
    );
  }
}

/// A tappable ticker that opens the chart — `<Link to="/stock/$symbol">`.
class SymbolLink extends StatelessWidget {
  final String symbol;
  final double size;
  final Color? color;
  const SymbolLink(this.symbol, {super.key, this.size = 18, this.color});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return InkWell(
      onTap: () => context.push('/stock/$symbol'),
      borderRadius: BorderRadius.circular(4),
      child: Text(
        symbol,
        style: NovaText.display(
          size: size,
          weight: FontWeight.w700,
          color: color ?? c.foreground,
          letterSpacing: -0.2,
        ),
      ),
    );
  }
}

/// `<BestTrade>` — the hero panel at the top of the alerts page.
class BestTradeCard extends StatelessWidget {
  final TsAlert a;
  final double? now;
  final double owned;
  final List<Position> pos;
  final VoidCallback onBuy;
  final VoidCallback onSell;

  const BestTradeCard({
    super.key,
    required this.a,
    this.now,
    required this.owned,
    this.pos = const [],
    required this.onBuy,
    required this.onSell,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final side = a.sideOrLong;
    final short = side == 'SHORT';

    return Glass(
      padding: const EdgeInsets.all(18),
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          CornerWash(color: short ? c.bear : c.bull),
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Icon(Icons.emoji_events_outlined, size: 16, color: c.warn),
                  const SizedBox(width: 8),
                  Text(
                    'BEST TRADE OF THE MOMENT',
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
                  SymbolLink(a.symbol, size: 24),
                  // Setup direction. Distinct from PosBadge, which always
                  // carries a size ("SHORT 100" = you hold a short).
                  if (short)
                    Tooltip(
                      message: 'Short setup — sell first, buy back lower',
                      child: Chip2('SHORT', color: c.bear, pill: false, size: 11),
                    ),
                  Chip2('Score ${a.score.round()}', color: c.primary, pill: false, size: 11),
                  PosBadge(qty: owned, big: true),
                  Text(a.timeframe, style: NovaText.display(size: 11, color: c.mutedFg)),
                  if (now != null)
                    Text('Now ${money(now)}', style: NovaText.mono(size: 13, color: c.mutedFg)),
                ],
              ),
              if (a.reasons.isNotEmpty) ...[
                const SizedBox(height: 10),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    for (final r in a.reasons.take(4)) Tag(r, size: 11),
                  ],
                ),
              ],
              if (a.news?.headline.isNotEmpty == true) ...[
                const SizedBox(height: 12),
                _NewsLine(news: a.news!, compact: false),
              ],
              const SizedBox(height: 16),
              // The engine's pcts are signed per side and shown as-is: a
              // short's Target reads "-1.20%" in green (it is the profit) and
              // its Stop "+1.65%" in red. No arithmetic here.
              Row(
                children: [
                  Level(label: 'Entry', value: a.entry, tone: 'info'),
                  const SizedBox(width: 8),
                  Level(label: 'Target', value: a.target, sub: pct(a.targetPct), tone: 'bull'),
                  const SizedBox(width: 8),
                  Level(label: 'Stop', value: a.stop, sub: pct(a.stopPct), tone: 'bear'),
                ],
              ),
              const SizedBox(height: 12),
              LevelBar(entry: a.entry, target: a.target, stop: a.stop, now: now, side: side),
              if (pos.isNotEmpty) ...[const SizedBox(height: 12), YourPosition(lots: pos)],
              const SizedBox(height: 12),
              TradeButtons(
                qty: owned,
                onBuy: onBuy,
                onSell: onSell,
                tall: true,
                side: side,
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// `<AlertCard>` — one working setup in the grid.
class AlertCard extends StatelessWidget {
  final TsAlert a;
  final double? now;
  final double owned;
  final List<Position> pos;
  final VoidCallback onBuy;
  final VoidCallback onSell;

  const AlertCard({
    super.key,
    required this.a,
    this.now,
    required this.owned,
    this.pos = const [],
    required this.onBuy,
    required this.onSell,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final side = a.sideOrLong;
    final short = side == 'SHORT';

    return Glass(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Expanded(
                child: Wrap(
                  crossAxisAlignment: WrapCrossAlignment.center,
                  spacing: 8,
                  runSpacing: 4,
                  children: [
                    SymbolLink(a.symbol),
                    if (short)
                      Tooltip(
                        message: 'Short setup — sell first, buy back lower',
                        child: Chip2('SHORT', color: c.bear, pill: false, size: 9),
                      ),
                    PosBadge(qty: owned),
                    Text(a.timeframe, style: NovaText.display(size: 10, color: c.mutedFg)),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Chip2('Score ${a.score.round()}', color: c.primary, pill: false, size: 10),
            ],
          ),
          const SizedBox(height: 12),
          // Signed pcts straight from the engine (see BestTradeCard).
          Row(
            children: [
              Level(label: 'Entry', value: a.entry, tone: 'info'),
              const SizedBox(width: 8),
              Level(label: 'Target', value: a.target, sub: pct(a.targetPct), tone: 'bull'),
              const SizedBox(width: 8),
              Level(label: 'Stop', value: a.stop, sub: pct(a.stopPct), tone: 'bear'),
            ],
          ),
          const SizedBox(height: 12),
          LevelBar(entry: a.entry, target: a.target, stop: a.stop, now: now, side: side),
          if (pos.isNotEmpty) ...[const SizedBox(height: 12), YourPosition(lots: pos)],
          const SizedBox(height: 10),
          Row(
            children: [
              Expanded(
                child: Text(
                  'R/R ${a.riskReward.toStringAsFixed(1)} · '
                  'RSI ${a.rsi.round()} · Vol ${a.relVol.toStringAsFixed(1)}x',
                  style: NovaText.display(size: 11, color: c.mutedFg),
                ),
              ),
              if (now != null)
                Text('Now ${money(now)}', style: NovaText.mono(size: 11, color: c.mutedFg)),
            ],
          ),
          if (short && owned > 0) ...[
            const SizedBox(height: 8),
            Text(
              'You hold ${owned.toStringAsFixed(0)} long — Sell closes that position; '
              'the short setup needs you flat first.',
              style: NovaText.display(size: 11, color: c.warn, height: 1.35),
            ),
          ],
          if (a.reasons.isNotEmpty) ...[
            const SizedBox(height: 10),
            Wrap(
              spacing: 4,
              runSpacing: 4,
              children: [for (final r in a.reasons.take(3)) Tag(r)],
            ),
          ],
          if (a.news?.headline.isNotEmpty == true) ...[
            const SizedBox(height: 10),
            _NewsLine(news: a.news!, compact: true),
          ],
          const SizedBox(height: 12),
          TradeButtons(qty: owned, onBuy: onBuy, onSell: onSell, side: side),
        ],
      ),
    );
  }
}

class _NewsLine extends StatelessWidget {
  final AlertNews news;
  final bool compact;
  const _NewsLine({required this.news, required this.compact});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (!compact) ...[
          Padding(
            padding: const EdgeInsets.only(top: 1),
            child: Icon(Icons.article_outlined, size: 14, color: c.mutedFg),
          ),
          const SizedBox(width: 8),
        ],
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
          decoration: BoxDecoration(
            color: sentimentBg(context, news.sentiment),
            borderRadius: BorderRadius.circular(4),
          ),
          child: Text(
            news.sentiment,
            style: NovaText.display(
              size: compact ? 9 : 10,
              weight: FontWeight.w700,
              color: sentimentColor(context, news.sentiment),
            ),
          ),
        ),
        const SizedBox(width: 6),
        Expanded(
          child: Text.rich(
            TextSpan(
              children: [
                TextSpan(
                  text: news.headline,
                  style: NovaText.display(size: 11, color: c.mutedFg, height: 1.35),
                ),
                if (!compact)
                  TextSpan(
                    text: ' · ${news.source}',
                    style: NovaText.display(
                      size: 10,
                      color: c.mutedFg.withValues(alpha: 0.7),
                    ),
                  ),
              ],
            ),
            maxLines: compact ? 2 : 3,
            overflow: TextOverflow.ellipsis,
          ),
        ),
      ],
    );
  }
}

/// `<HoldingCard>` — a live position that has NO alert data. The position
/// itself is the source of truth: avg cost, live price, P&L and the buttons.
class HoldingCard extends StatelessWidget {
  final Position p;
  final double? now;

  /// Which firm this lot is at. Shown so two cards for one ticker are not
  /// mistaken for a duplicate, and so it is clear where the buttons reach.
  final BrokerId? desk;
  final VoidCallback onBuy;
  final VoidCallback onSell;

  const HoldingCard({
    super.key,
    required this.p,
    this.now,
    this.desk,
    required this.onBuy,
    required this.onSell,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final live = now ?? p.currentPrice;
    final short = p.quantity < 0;
    final size = p.quantity.abs();
    // Recompute P&L from the SAME live price shown as "Now" so they always
    // agree (never a stale-snapshot P&L beside a differently-stale price).
    final consistent = live > 0 && p.entryPrice > 0;
    final pnl = consistent ? (live - p.entryPrice) * p.quantity : p.pnl;
    // A short gains when the price falls, so the percentage flips with it.
    final pnlPct = consistent
        ? ((live - p.entryPrice) / p.entryPrice) * 100 * (short ? -1 : 1)
        : p.pnlPct;
    final up = pnl >= 0;

    return Glass(
      padding: const EdgeInsets.all(14),
      borderColor: short
          ? c.bear.withValues(alpha: 0.30)
          : c.info.withValues(alpha: 0.25),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Expanded(
                child: Row(
                  children: [
                    Flexible(child: SymbolLink(p.symbol)),
                    const SizedBox(width: 6),
                    if (desk != null) ...[
                      DeskBadge(desk!),
                      const SizedBox(width: 4),
                    ],
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                      decoration: BoxDecoration(
                        color: (short ? c.bear : c.info).withValues(alpha: 0.15),
                        borderRadius: BorderRadius.circular(4),
                      ),
                      child: Text(
                        '${short ? 'SHORT' : 'HOLDING'} ${size.toStringAsFixed(0)}',
                        style: NovaText.display(
                          size: 9,
                          weight: FontWeight.w700,
                          color: short ? c.bear : c.info,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              Text(
                '${signedMoney(pnl)} (${pct(pnlPct)})',
                style: NovaText.mono(
                  size: 11.5,
                  weight: FontWeight.w600,
                  color: up ? c.bull : c.bear,
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Level(
                label: short ? 'Avg Short' : 'Avg Cost',
                value: p.entryPrice,
                tone: 'info',
              ),
              const SizedBox(width: 8),
              Level(label: 'Now', value: live, tone: up ? 'bull' : 'bear'),
            ],
          ),
          const SizedBox(height: 10),
          Text(
            short
                ? 'You are short ${size.toStringAsFixed(0)} — buying ${size.toStringAsFixed(0)} back closes it.'
                : 'Your live IBKR position — no active alert on this symbol right now.',
            style: NovaText.display(size: 11, color: c.mutedFg, height: 1.35),
          ),
          const SizedBox(height: 12),
          TradeButtons(qty: p.quantity, onBuy: onBuy, onSell: onSell),
        ],
      ),
    );
  }
}
