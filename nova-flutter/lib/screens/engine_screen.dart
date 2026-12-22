import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/engine.dart';
import '../state/poller.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../widgets/data_table.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';

/// Auto-Trader — the control account's switch for the server-side engine.
///
/// Only the control account ever reaches this: the router hides the route and
/// the engine itself rejects a token belonging to anyone else, so losing one
/// lock does not open the door.
///
/// The screen is deliberately blunt about what this configuration does. It
/// takes one position at a time, sized by notional because there is no stop to
/// size from, and holds it until the profit target fills — for months, if that
/// is how long it takes. A UI that showed a tidy "Stop: —" would be hiding the
/// single most important fact about it.
final engineStatusProvider = pollerProvider<EngineStatus>(
  (_) => EngineApi.status(),
  interval: const Duration(seconds: 5),
);

class EngineScreen extends ConsumerStatefulWidget {
  const EngineScreen({super.key});

  @override
  ConsumerState<EngineScreen> createState() => _EngineScreenState();
}

class _EngineScreenState extends ConsumerState<EngineScreen> {
  bool _busy = false;

  Future<void> _run(Future<EngineStatus> Function() op, String ok) async {
    setState(() => _busy = true);
    try {
      await op();
      ref.read(engineStatusProvider.notifier).refresh();
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(ok)));
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(e is EngineException ? e.message : 'Failed: $e')),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// Arming needs the word typed. Not ceremony for its own sake: this opens
  /// real positions that nothing will close at a loss.
  Future<void> _arm(AutoStatus auto, bool live) async {
    final c = context.nova;
    final typed = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: c.popover,
        title: Text('Arm the auto-trader?',
            style: NovaText.display(size: 16, color: c.foreground)),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            _Bullet('${auto.fundsPct.toStringAsFixed(0)}% of free CASH per trade '
                '(never buying power, so nothing is borrowed and a margin call '
                'cannot happen). One at a time.', c.foreground),
            _Bullet('No fixed target — a winner keeps running. At '
                '+${money(auto.minProfitUsd)} a profit stop goes in and climbs '
                'with the high. It never moves down.', c.bull),
            _Bullet('NO STOP LOSS. A losing trade is held until it comes back '
                '— days, weeks or months — and blocks every new trade while it does.', c.bear),
            if (live)
              _Bullet('Mode is LIVE: these are real orders with real money.', c.bear),
            const SizedBox(height: 12),
            TextField(
              controller: typed,
              autofocus: true,
              textCapitalization: TextCapitalization.characters,
              style: NovaText.mono(size: 14, color: c.foreground),
              decoration: InputDecoration(
                hintText: 'Type AUTO to confirm',
                hintStyle: NovaText.display(size: 12, color: c.mutedFg),
              ),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text('Cancel', style: NovaText.display(size: 12.5, color: c.mutedFg)),
          ),
          TextButton(
            onPressed: () => Navigator.pop(ctx, typed.text.trim().toUpperCase() == 'AUTO'),
            child: Text('Arm', style: NovaText.display(size: 12.5, color: c.bear)),
          ),
        ],
      ),
    );
    if (ok != true) return;
    await _run(() => EngineApi.setAuto(true, confirm: 'AUTO'), 'Auto-trader armed');
  }

  Future<void> _closeNow(AutoPosition p) async {
    final c = context.nova;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: c.popover,
        title: Text('Close ${p.symbol} at market?',
            style: NovaText.display(size: 16, color: c.foreground)),
        content: Text(
          p.pnl >= 0
              ? 'Takes ${signedMoney(p.pnl)} now instead of waiting for '
                  '${money(p.target)}.'
              : 'Accepts a loss of ${signedMoney(p.pnl)}. There is no stop '
                  'loss, so this is the only way out other than waiting for '
                  '${money(p.target)}.',
          style: NovaText.display(size: 12.5, color: c.mutedFg, height: 1.45),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text('Keep holding',
                style: NovaText.display(size: 12.5, color: c.mutedFg)),
          ),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text('Close now',
                style: NovaText.display(size: 12.5, color: c.bear)),
          ),
        ],
      ),
    );
    if (ok != true) return;
    await _run(EngineApi.closeAuto, 'Position closed');
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final polled = ref.watch(engineStatusProvider);
    final s = polled.data;

    if (s == null) {
      return polled.hasError
          ? ErrorPanel(
              title: 'Could not reach the engine',
              detail: '${polled.error}',
              hint: 'It runs on the VPS at /engine-api. Pull to retry.',
            )
          : const Spinner();
    }
    final auto = s.auto;
    final pos = auto.position;

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface2,
      onRefresh: () async => ref.read(engineStatusProvider.notifier).refresh(),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          PageHeader(
            icon: Icons.smart_toy_outlined,
            title: 'Auto-Trader',
            subtitle: 'One position at a time, '
                '${auto.fundsPct.toStringAsFixed(0)}% of free cash each. '
                'Profit trails from +${money(auto.minProfitUsd)}. No stop loss.',
          ),
          const SizedBox(height: 12),

          /* ---- the switch ---- */
          Glass(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    PulseDot(
                      color: auto.enabled ? c.bull : c.mutedFg,
                      animate: auto.enabled,
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        auto.enabled ? 'ARMED' : 'OFF',
                        style: NovaText.display(
                          size: 15,
                          weight: FontWeight.w700,
                          color: auto.enabled ? c.bull : c.mutedFg,
                        ),
                      ),
                    ),
                    Chip2(
                      s.mode.toUpperCase(),
                      color: s.isLive ? c.bear : c.warn,
                      background: (s.isLive ? c.bear : c.warn).withValues(alpha: 0.15),
                    ),
                    const SizedBox(width: 8),
                    if (_busy)
                      SizedBox(
                        width: 18,
                        height: 18,
                        child: CircularProgressIndicator(strokeWidth: 2, color: c.primary),
                      )
                    else
                      Switch(
                        value: auto.enabled,
                        activeTrackColor: c.bull,
                        onChanged: (v) => v
                            ? _arm(auto, s.isLive)
                            : _run(() => EngineApi.setAuto(false),
                                'Auto-trader off — any open position is still held'),
                      ),
                  ],
                ),
                if (auto.disarmedOnBoot) ...[
                  const SizedBox(height: 10),
                  _Note(
                    'The engine restarted, so the auto-trader was disarmed. '
                    'Any open position is still being managed. Turn it back on '
                    'when you are ready.',
                    c.warn,
                  ),
                ],
                if (!s.gatewayAuthenticated) ...[
                  const SizedBox(height: 10),
                  _Note(
                    'The IBKR gateway is not signed in. Nothing can be traded '
                    'until it is.',
                    c.bear,
                  ),
                ],
                const SizedBox(height: 10),
                _Note(
                  'Switching this off stops NEW trades. It does not close a '
                  'position that is already open — use Close now for that.',
                  c.mutedFg,
                ),
              ],
            ),
          ),
          const SizedBox(height: 12),

          /* ---- the open position, or the hunt ---- */
          SectionTitle(
            title: 'Position',
            note: auto.flat ? 'flat' : '1 of 1 open',
          ),
          const SizedBox(height: 8),
          if (pos == null)
            EmptyPanel(
              auto.enabled
                  ? 'Flat. The next qualifying setup at 09:45 ET opens a trade '
                      'automatically.'
                  : 'Flat, and the auto-trader is off. Nothing will open on its own.',
            )
          else
            _PositionCard(
              p: pos,
              closing: auto.closing,
              onClose: _busy || auto.closing ? null : () => _closeNow(pos),
            ),
          const SizedBox(height: 14),

          /* ---- the record ---- */
          SectionTitle(
            title: 'Closed trades',
            note: auto.trades == 0
                ? 'none yet'
                : '${auto.wins}W / ${auto.losses}L · ${auto.hitRate.toStringAsFixed(0)}%',
          ),
          const SizedBox(height: 8),
          Glass(
            padding: const EdgeInsets.all(14),
            child: Column(
              children: [
                Row(
                  children: [
                    Expanded(
                      child: StatTile(
                        label: 'Realised',
                        value: signedMoney(auto.realized),
                        valueColor: auto.realized >= 0 ? c.bull : c.bear,
                      ),
                    ),
                    Expanded(child: StatTile(label: 'Trades', value: '${auto.trades}')),
                    Expanded(
                      child: StatTile(
                        label: 'Hit rate',
                        value: auto.trades == 0 ? '—' : '${auto.hitRate.toStringAsFixed(0)}%',
                      ),
                    ),
                  ],
                ),
                if (auto.trades >= 3) ...[
                  const SizedBox(height: 10),
                  Hairline(
                    padding: const EdgeInsets.all(10),
                    child: Text(
                      _breakEvenNote(auto),
                      style: NovaText.display(size: 11, color: c.mutedFg, height: 1.45),
                    ),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 10),
          for (final t in auto.closed.take(20)) _ClosedRow(p: t),

          const SizedBox(height: 16),
          /* ---- what this actually is ---- */
          Glass(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('How this trades',
                    style: NovaText.display(
                        size: 12, weight: FontWeight.w600, color: c.foreground)),
                const SizedBox(height: 8),
                _Kv('Universe', 'Whole US market — 6 IBKR scanners'),
                _Kv('Entry', '09:45 ET, gap + first 15m + SPY all agreeing'),
                _Kv('Size', '${auto.fundsPct.toStringAsFixed(0)}% of free cash, '
                    'cap ${money(auto.maxNotionalUsd)} — no leverage'),
                _Kv('Profit', 'Runs free, then trails from '
                    '+${money(auto.minProfitUsd)}'),
                _Kv('Give back', '${money(auto.giveBackUsd)}, or '
                    '${auto.bigTrailPct.toStringAsFixed(0)}% past '
                    '+${money(auto.bigProfitUsd)}'),
                _Kv('Stop loss', 'NONE', tone: c.bear),
                _Kv('End-of-day', 'Not flattened — held across days'),
                _Kv('Direction', auto.longOnly ? 'Long only' : 'Long and short'),
                _Kv('At once', '1 position'),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// The number that decides whether this configuration makes money.
  ///
  /// Wins are capped at the target, losses are not capped at all, so the hit
  /// rate has to clear the ratio between them. Shown from the engine's own
  /// closed trades rather than a model.
  String _breakEvenNote(AutoStatus auto) {
    final losses = auto.closed.where((p) => p.pnl < 0).toList();
    final wins = auto.closed.where((p) => p.pnl > 0).toList();
    if (losses.isEmpty || wins.isEmpty) {
      return 'Wins run and are protected from +${money(auto.minProfitUsd)} '
          'upward; losses are not capped at all. Once there are wins and '
          'losses on the board, the break-even hit rate appears here.';
    }
    final avgWin = wins.map((p) => p.pnl).reduce((a, b) => a + b) / wins.length;
    final avgLoss =
        losses.map((p) => p.pnl.abs()).reduce((a, b) => a + b) / losses.length;
    final be = avgLoss / (avgLoss + avgWin) * 100;
    return 'Average win ${money(avgWin)}, average loss ${money(avgLoss)}. '
        'This needs a ${be.toStringAsFixed(0)}% hit rate just to break even; '
        'you are running ${auto.hitRate.toStringAsFixed(0)}%.';
  }
}

class _PositionCard extends StatelessWidget {
  final AutoPosition p;
  final VoidCallback? onClose;
  final bool closing;
  const _PositionCard({required this.p, required this.onClose, this.closing = false});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final up = p.pnl >= 0;
    final tone = up ? c.bull : c.bear;
    return Glass(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              SideBadge(p.isLong ? 'LONG' : 'SHORT', bullish: p.isLong),
              const SizedBox(width: 8),
              Text(p.symbol,
                  style: NovaText.display(
                      size: 17, weight: FontWeight.w700, color: c.foreground)),
              const Spacer(),
              Text(signedMoney(p.pnl),
                  style: NovaText.mono(
                      size: 17, weight: FontWeight.w700, color: tone)),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            '${p.qty} shares · ${money(p.notional)} · held ${p.heldDays == 0 ? "today" : "${p.heldDays}d"}'
            '${p.kind == "paper" ? " · PAPER" : ""}',
            style: NovaText.display(size: 11, color: c.mutedFg),
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(child: StatTile(label: 'Entry', value: money(p.entry ?? p.ref))),
              Expanded(child: StatTile(label: 'Last', value: money(p.last))),
              Expanded(
                child: StatTile(label: 'Target', value: money(p.target), valueColor: c.bull),
              ),
              Expanded(
                child: StatTile(label: 'Stop', value: 'NONE', valueColor: c.bear),
              ),
            ],
          ),
          const SizedBox(height: 10),
          _ToTarget(p: p),
          const SizedBox(height: 6),
          Text(
            p.pnl >= 0
                ? '${p.toTargetPct.abs().toStringAsFixed(2)}% more to reach the target.'
                : 'Down ${p.downPct.toStringAsFixed(1)}%. No stop loss — this is '
                    'held until ${money(p.target)}, and no new trade can open '
                    'until it closes.',
            style: NovaText.display(
                size: 11, color: p.pnl >= 0 ? c.mutedFg : c.bear, height: 1.45),
          ),
          if (closing) ...[
            const SizedBox(height: 12),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: c.bear.withValues(alpha: 0.10),
                borderRadius: BorderRadius.circular(8),
                border: Border.all(color: c.bear.withValues(alpha: 0.45)),
              ),
              child: Text(
                'Close order sent — waiting for IBKR to confirm the fill. The '
                'shares are still held and the target order has been cancelled. '
                'Outside regular hours IBKR rejects market orders, so if this '
                'does not clear, close it with a limit order in TWS.',
                style: NovaText.display(size: 11, color: c.bear, height: 1.45),
              ),
            ),
          ] else ...[
            const SizedBox(height: 12),
            SizedBox(
              height: 38,
              child: OutlinedButton.icon(
                onPressed: onClose,
                icon: Icon(Icons.close_rounded, size: 15, color: c.bear),
                label: Text('Close now at market',
                    style: NovaText.display(size: 12.5, color: c.bear)),
                style: OutlinedButton.styleFrom(
                  side: BorderSide(color: c.bear.withValues(alpha: 0.45)),
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _ClosedRow extends StatelessWidget {
  final AutoPosition p;
  const _ClosedRow({required this.p});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final up = p.pnl >= 0;
    return Hairline(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
      child: Row(
        children: [
          SideBadge(p.isLong ? 'LONG' : 'SHORT', bullish: p.isLong),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(p.symbol,
                    style: NovaText.display(
                        size: 13, weight: FontWeight.w600, color: c.foreground)),
                Text('${money(p.entry ?? p.ref)} → ${money(p.exit ?? p.last)} · ${p.why}',
                    style: NovaText.display(size: 10.5, color: c.mutedFg)),
              ],
            ),
          ),
          Text(signedMoney(p.pnl),
              style: NovaText.mono(
                  size: 13, weight: FontWeight.w600, color: up ? c.bull : c.bear)),
        ],
      ),
    );
  }
}

class _Kv extends StatelessWidget {
  final String k, v;
  final Color? tone;
  const _Kv(this.k, this.v, {this.tone});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 92,
            child: Text(k, style: NovaText.display(size: 11, color: c.mutedFg)),
          ),
          Expanded(
            child: Text(v,
                style: NovaText.display(
                    size: 11, color: tone ?? c.foreground, height: 1.4)),
          ),
        ],
      ),
    );
  }
}

class _Note extends StatelessWidget {
  final String text;
  final Color tone;
  const _Note(this.text, this.tone);

  @override
  Widget build(BuildContext context) => Text(
        text,
        style: NovaText.display(size: 11, color: tone, height: 1.45),
      );
}

class _Bullet extends StatelessWidget {
  final String text;
  final Color tone;
  const _Bullet(this.text, this.tone);

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 6),
        child: Text('• $text',
            style: NovaText.display(size: 12, color: tone, height: 1.4)),
      );
}

/// How far the trade is from its one and only exit.
///
/// The app's usual LevelBar draws entry / stop / target. This trade has no
/// stop, so that widget would need a fake third point — the bar is drawn here
/// instead with the two levels that actually exist. Left of entry is simply
/// red, open-ended, because that is exactly what the downside is.
class _ToTarget extends StatelessWidget {
  final AutoPosition p;
  const _ToTarget({required this.p});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final entry = p.entry ?? p.ref;
    final span = ((p.trailStop ?? p.target ?? entry) - entry).abs();
    final moved = p.dir * (p.last - entry);
    final frac = span <= 0 ? 0.0 : (moved / span).clamp(-0.35, 1.0).toDouble();
    final ahead = frac >= 0;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SizedBox(
          height: 6,
          child: Stack(
            children: [
              Container(
                decoration: BoxDecoration(
                  color: c.surface3,
                  borderRadius: BorderRadius.circular(3),
                ),
              ),
              FractionallySizedBox(
                alignment: Alignment.centerLeft,
                widthFactor: ahead ? frac : frac.abs(),
                child: Container(
                  decoration: BoxDecoration(
                    color: ahead ? c.bull : c.bear,
                    borderRadius: BorderRadius.circular(3),
                  ),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 5),
        Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Text('entry ${money(entry)}',
                style: NovaText.mono(size: 10, color: c.mutedFg)),
            Text('no stop below',
                style: NovaText.display(size: 10, color: c.bear)),
            Text('target ${money(p.target)}',
                style: NovaText.mono(size: 10, color: c.bull)),
          ],
        ),
      ],
    );
  }
}
