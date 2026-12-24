import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/engine.dart';
import '../models/broker.dart';
import '../state/poller.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../widgets/alert_cards.dart';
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

  /// Switch one desk on or off. Turning a desk OFF stops new trades there;
  /// anything already open stays open and is still managed — said out loud,
  /// because "off" reads like "closed" and it is not.
  Future<void> _toggleDesk(EngineDesk d) async {
    if (d.enabled) {
      final c = context.nova;
      final ok = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          backgroundColor: c.popover,
          title: Text('Stop new trades at ${d.name}?',
              style: NovaText.display(size: 16, color: c.foreground)),
          content: Text(
            'Anything already open there stays open and is still managed.',
            style: NovaText.display(size: 12.5, color: c.mutedFg, height: 1.45),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: Text('Keep trading',
                  style: NovaText.display(size: 12.5, color: c.mutedFg)),
            ),
            TextButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: Text('Stop new trades',
                  style: NovaText.display(size: 12.5, color: c.warn)),
            ),
          ],
        ),
      );
      if (ok != true) return;
    }
    await _run(
      () => EngineApi.setAutoDesk(d.id, !d.enabled),
      '${d.name}: ${d.enabled ? 'no new trades' : 'will take new trades'}',
    );
  }

  Future<void> _closeNow(AutoPosition p, {BrokerId? desk}) async {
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
    await _run(() => EngineApi.closeAuto(broker: desk), 'Position closed');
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

          /* ---- the desks ---- */
          //
          // Each desk has its own switch, its own clock and its own position.
          // An engine from before the desks became independent sends no list;
          // this section then hides and the single switch above is the whole
          // of it, which is exactly what that engine does.
          if (auto.desks.isNotEmpty) ...[
            SectionTitle(
              title: 'Desks',
              note: '${auto.desks.where((d) => d.enabled).length} of '
                  '${auto.desks.length} taking trades',
            ),
            const SizedBox(height: 8),
            for (final d in auto.desks) ...[
              _DeskCard(
                d: d,
                etrade: auto.etrade,
                busy: _busy,
                onToggle: _busy ? null : () => _toggleDesk(d),
              ),
              const SizedBox(height: 8),
            ],
            const SizedBox(height: 6),
          ],

          /* ---- the open position, or the hunt ---- */
          //
          // Both desks can hold a trade at once, so the positions are listed
          // per desk when the engine reports them that way. `auto.position` is
          // the single one an older engine sends.
          Builder(builder: (_) {
            final open = auto.desks.isNotEmpty
                ? [
                    for (final d in auto.desks)
                      if (d.position != null) (desk: d, p: d.position!),
                  ]
                : <({EngineDesk desk, AutoPosition p})>[];
            final usingDesks = auto.desks.isNotEmpty;
            final count = usingDesks ? open.length : (pos == null ? 0 : 1);
            final slots = usingDesks ? auto.desks.length : 1;

            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                SectionTitle(
                  title: count == 1 ? 'Position' : 'Positions',
                  note: count == 0 ? 'flat' : '$count of $slots open',
                ),
                const SizedBox(height: 8),
                if (count == 0)
                  EmptyPanel(
                    auto.enabled
                        ? 'Flat. The next qualifying setup at 09:45 ET opens a '
                            'trade automatically.'
                        : 'Flat, and the auto-trader is off. Nothing will open '
                            'on its own.',
                  )
                else if (usingDesks)
                  for (final x in open) ...[
                    _PositionCard(
                      p: x.p,
                      desk: x.desk.id,
                      closing: auto.closing,
                      onClose: _busy || auto.closing
                          ? null
                          : () => _closeNow(x.p, desk: x.desk.id),
                    ),
                    if (x != open.last) const SizedBox(height: 8),
                  ]
                else
                  _PositionCard(
                    p: pos!,
                    closing: auto.closing,
                    onClose:
                        _busy || auto.closing ? null : () => _closeNow(pos),
                  ),
              ],
            );
          }),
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

          /* ---- settings ---- */
          _EngineSettings(auto: auto),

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

/// The auto-trader's own numbers — a port of components/EngineSettings.tsx.
///
/// Four figures and the sessions it may open in, plus the practice/real money
/// switch. A field the engine does not report comes back null and is shown
/// disabled rather than hidden: an older engine on the server is a thing to
/// say, not a thing to pretend away.
class _EngineSettings extends ConsumerStatefulWidget {
  final AutoStatus auto;
  const _EngineSettings({required this.auto});

  @override
  ConsumerState<_EngineSettings> createState() => _EngineSettingsState();
}

/// One editable number, with the range the engine itself enforces.
class _Field {
  final String key;
  final String label;
  final double min;
  final double max;
  final String Function(AutoStatus) hint;
  final double? Function(AutoStatus) read;
  const _Field(this.key, this.label,
      {required this.min,
      required this.max,
      required this.hint,
      required this.read});
}

final _engineFields = <_Field>[
  _Field(
    'autoMaxNotionalUsd',
    'Most per trade (\$)',
    min: 500,
    max: 200000,
    hint: (a) => 'A real trade is ${a.fundsPct.toStringAsFixed(0)}% of the '
        "desk's free cash, never more than this.",
    read: (a) => a.maxNotionalUsd,
  ),
  _Field(
    'autoPaperNotionalUsd',
    'Practice trade size (\$)',
    min: 500,
    max: 200000,
    hint: (_) => 'Practice has no balance to size from, so it uses this '
        '(under the cap above).',
    read: (a) => a.paperNotionalUsd,
  ),
  _Field(
    'autoMinProfitUsd',
    'Take profit from (\$)',
    min: 10,
    max: 5000,
    hint: (_) => 'Once a trade is this far ahead its profit stop goes in, '
        'right under the price.',
    read: (a) => a.minProfitUsd,
  ),
  _Field(
    'autoMaxSpreadPct',
    'Widest bid/ask allowed (%)',
    min: 0.05,
    max: 5,
    hint: (_) => 'Buying costs half the spread at once: 0.2% of \$30,000 is '
        '\$30 before the trade starts.',
    read: (a) => a.maxSpreadPct,
  ),
];

class _EngineSettingsState extends ConsumerState<_EngineSettings> {
  final _ctl = <String, TextEditingController>{};
  String _sig = '';
  bool _saving = false;

  AutoStatus get _auto => widget.auto;

  /// The engine's own values, as one string. When it changes, the fields are
  /// refilled from the engine — so a value changed elsewhere shows up here
  /// instead of being masked by a stale draft.
  String get _engineSig =>
      _engineFields.map((f) => '${f.read(_auto)}').join('|');

  @override
  void initState() {
    super.initState();
    _fill();
  }

  @override
  void didUpdateWidget(_EngineSettings old) {
    super.didUpdateWidget(old);
    if (_engineSig != _sig) _fill();
  }

  void _fill() {
    _sig = _engineSig;
    for (final f in _engineFields) {
      final v = f.read(_auto);
      final text = v == null ? '' : _plain(v);
      _ctl.putIfAbsent(f.key, () => TextEditingController()).text = text;
    }
  }

  /// 50000 rather than 50000.0, 0.25 rather than 0.25000000000000001.
  static String _plain(double v) =>
      v == v.roundToDouble() ? v.toStringAsFixed(0) : '$v';

  @override
  void dispose() {
    for (final c in _ctl.values) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _save(Map<String, dynamic> cfg, String ok) async {
    setState(() => _saving = true);
    try {
      await EngineApi.setConfig(cfg);
      ref.read(engineStatusProvider.notifier).refresh();
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(ok)));
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content:
              Text(e is EngineException ? e.message : 'Could not save: $e'),
        ));
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  /// Fields the owner has changed to a value the engine does not already hold.
  List<_Field> get _dirty => [
        for (final f in _engineFields)
          if (f.read(_auto) != null &&
              (double.tryParse(_ctl[f.key]!.text.trim()) ?? f.read(_auto)) !=
                  f.read(_auto))
            f,
      ];

  bool _bad(_Field f) {
    final text = _ctl[f.key]!.text.trim();
    if (text.isEmpty) return false;
    final v = double.tryParse(text);
    return v == null || v < f.min || v > f.max;
  }

  Future<void> _setMoney(bool toPaper) async {
    if (toPaper == _auto.paper) return;
    if (!toPaper) {
      final c = context.nova;
      final ok = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          backgroundColor: c.popover,
          title: Text('Switch to REAL money?',
              style: NovaText.display(size: 16, color: c.foreground)),
          content: Text(
            'The auto-trader will be turned OFF. Nothing is sent until you arm '
            'it again.',
            style: NovaText.display(size: 12.5, color: c.mutedFg, height: 1.45),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: Text('Stay on practice',
                  style: NovaText.display(size: 12.5, color: c.mutedFg)),
            ),
            TextButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: Text('Real money',
                  style: NovaText.display(size: 12.5, color: c.bear)),
            ),
          ],
        ),
      );
      if (ok != true) return;
    }
    await _save({'autoPaper': toPaper},
        toPaper ? 'Practice mode — nothing is sent' : 'Real money');
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final auto = _auto;
    // An engine from before practice mode sends no paperNotionalUsd; the
    // switch would be refused there, so it is shown disabled with the reason.
    final supported = auto.paperNotionalUsd != null;
    final holding = auto.desks.isNotEmpty
        ? auto.desks.any((d) => d.position != null && d.position!.status != 'closed')
        : auto.position != null && auto.position!.status != 'closed';
    final dirty = _dirty;
    final anyBad = _engineFields.any(_bad);

    final sessions = <({String key, String label, bool? on})>[
      (key: 'autoPremarket', label: 'Pre-market', on: auto.premarket),
      (key: 'autoAfterHours', label: 'After-hours', on: auto.afterHours),
      (key: 'autoOvernight', label: 'Overnight (IBKR)', on: auto.overnight),
    ].where((s) => s.on != null).toList();

    return Glass(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(Icons.tune_rounded, size: 15, color: c.primary),
              const SizedBox(width: 7),
              Expanded(
                child: Text('Settings',
                    style: NovaText.display(
                        size: 13.5,
                        weight: FontWeight.w600,
                        color: c.foreground)),
              ),
            ],
          ),
          const SizedBox(height: 10),

          // Practice / real. Two buttons rather than a toggle: the state has
          // to be readable at a glance, because one of them spends money.
          Row(
            children: [
              for (final m in [(paper: true, label: 'Practice'), (paper: false, label: 'Real money')]) ...[
                if (!m.paper) const SizedBox(width: 8),
                Expanded(
                  child: _MoneyBtn(
                    label: m.label,
                    active: auto.paper == m.paper,
                    tone: m.paper ? c.info : c.bear,
                    enabled: supported && !holding && !_saving,
                    disabledHint: !supported
                        ? 'The engine on the server is older than this switch'
                        : holding
                            ? 'Close the open trade first'
                            : null,
                    onTap: () => _setMoney(m.paper),
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(height: 8),
          if (auto.paper)
            _Note(
              'PRACTICE MODE. Nothing is sent to IBKR or E*TRADE. The scans, '
              'the picks, the profit stop and the notifications (marked '
              '[PAPER]) all run on the live market with '
              '${money(auto.paperNotionalUsd ?? 0)} of pretend money per trade.',
              c.info,
            )
          else
            _Note(
              supported
                  ? holding
                      ? 'A trade is open, so the money cannot be switched '
                          'until it closes.'
                      : 'Practice runs the same auto-trader on the live market '
                          'without sending an order — a way to watch a rule '
                          'for a week before paying for it.'
                  : 'Practice mode needs the newer engine on the server.',
              c.mutedFg,
            ),

          const SizedBox(height: 12),
          for (final f in _engineFields) ...[
            _SettingField(
              field: f,
              auto: auto,
              controller: _ctl[f.key]!,
              bad: _bad(f),
              onChanged: () => setState(() {}),
            ),
            const SizedBox(height: 10),
          ],

          if (sessions.isNotEmpty) ...[
            const SizedBox(height: 2),
            for (final s in sessions)
              _Check(
                label: s.label,
                value: s.on!,
                onChanged: _saving
                    ? null
                    : (v) => _save({s.key: v},
                        '${s.label} ${v ? 'on' : 'off'}'),
              ),
            const SizedBox(height: 6),
            Text(
              'Regular hours are always on. Outside them quotes are wide, and '
              'at E*TRADE the profit stop cannot trigger until 09:30 ET.',
              style: NovaText.display(size: 10.5, color: c.mutedFg, height: 1.4),
            ),
          ],

          const SizedBox(height: 12),
          _ActionBtn(
            label: dirty.isEmpty ? 'Saved' : 'Save ${dirty.length} change'
                '${dirty.length == 1 ? '' : 's'}',
            busy: _saving,
            enabled: dirty.isNotEmpty && !anyBad,
            tone: c.primary,
            onTap: () => _save(
              {
                for (final f in dirty)
                  f.key: double.parse(_ctl[f.key]!.text.trim()),
              },
              'Saved',
            ),
          ),
        ],
      ),
    );
  }
}

/// One number of the engine's settings, with its range and what it means.
class _SettingField extends StatelessWidget {
  final _Field field;
  final AutoStatus auto;
  final TextEditingController controller;
  final bool bad;
  final VoidCallback onChanged;

  const _SettingField({
    required this.field,
    required this.auto,
    required this.controller,
    required this.bad,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    // Null means this engine does not report it: the field is shown, disabled,
    // rather than hidden — an older server is worth saying.
    final reported = field.read(auto) != null;
    return Opacity(
      opacity: reported ? 1 : 0.5,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            field.label.toUpperCase(),
            style: NovaText.display(
                size: 9.5, weight: FontWeight.w600, color: c.mutedFg),
          ),
          const SizedBox(height: 4),
          TextField(
            controller: controller,
            enabled: reported,
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
            style: NovaText.mono(size: 14, color: c.foreground),
            onChanged: (_) => onChanged(),
            decoration: InputDecoration(
              isDense: true,
              contentPadding:
                  const EdgeInsets.symmetric(horizontal: 11, vertical: 11),
              filled: true,
              fillColor: c.surface1,
              enabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(R.lg),
                borderSide: BorderSide(color: bad ? c.bear : c.border),
              ),
              focusedBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(R.lg),
                borderSide: BorderSide(color: bad ? c.bear : c.primary),
              ),
              disabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(R.lg),
                borderSide: BorderSide(color: c.border),
              ),
            ),
          ),
          const SizedBox(height: 4),
          Text(
            bad
                ? 'Between ${field.min} and ${field.max}'
                : reported
                    ? field.hint(auto)
                    : 'This engine does not report it.',
            style: NovaText.display(
                size: 10, color: bad ? c.bear : c.mutedFg, height: 1.35),
          ),
        ],
      ),
    );
  }
}

class _MoneyBtn extends StatelessWidget {
  final String label;
  final bool active;
  final Color tone;
  final bool enabled;
  final String? disabledHint;
  final VoidCallback onTap;

  const _MoneyBtn({
    required this.label,
    required this.active,
    required this.tone,
    required this.enabled,
    required this.disabledHint,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Opacity(
      opacity: enabled ? 1 : 0.5,
      child: InkWell(
        onTap: enabled
            ? onTap
            : disabledHint == null
                ? null
                : () => ScaffoldMessenger.of(context)
                    .showSnackBar(SnackBar(content: Text(disabledHint!))),
        borderRadius: BorderRadius.circular(R.lg),
        child: Container(
          height: 36,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: active ? tone.withValues(alpha: 0.20) : c.surface1,
            borderRadius: BorderRadius.circular(R.lg),
            border: Border.all(color: active ? tone.withValues(alpha: 0.5) : c.border),
          ),
          child: Text(
            label,
            style: NovaText.display(
              size: 12,
              weight: FontWeight.w600,
              color: active ? tone : c.mutedFg,
            ),
          ),
        ),
      ),
    );
  }
}

class _Check extends StatelessWidget {
  final String label;
  final bool value;
  final ValueChanged<bool>? onChanged;
  const _Check({required this.label, required this.value, this.onChanged});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return InkWell(
      onTap: onChanged == null ? null : () => onChanged!(!value),
      borderRadius: BorderRadius.circular(R.sm),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: Row(
          children: [
            SizedBox(
              width: 22,
              height: 22,
              child: Checkbox(
                value: value,
                onChanged: onChanged == null ? null : (v) => onChanged!(v == true),
                activeColor: c.primary,
                visualDensity: VisualDensity.compact,
                materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
            ),
            const SizedBox(width: 8),
            Text(label,
                style: NovaText.display(size: 12, color: c.foreground)),
          ],
        ),
      ),
    );
  }
}

class _ActionBtn extends StatelessWidget {
  final String label;
  final bool busy;
  final bool enabled;
  final Color tone;
  final VoidCallback onTap;

  const _ActionBtn({
    required this.label,
    required this.busy,
    required this.enabled,
    required this.tone,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Opacity(
      opacity: enabled && !busy ? 1 : 0.45,
      child: InkWell(
        onTap: enabled && !busy ? onTap : null,
        borderRadius: BorderRadius.circular(R.lg),
        child: Container(
          height: 38,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: tone.withValues(alpha: 0.15),
            borderRadius: BorderRadius.circular(R.lg),
          ),
          child: busy
              ? SizedBox(
                  width: 16,
                  height: 16,
                  child:
                      CircularProgressIndicator(strokeWidth: 2, color: tone),
                )
              : Text(
                  label,
                  style: NovaText.display(
                      size: 12.5, weight: FontWeight.w600, color: tone),
                ),
        ),
      ),
    );
  }
}

/// One desk of the auto-trader: its switch, its own clock, its free cash and
/// what the next trade there would be sized at.
///
/// The free cash comes from the PHONE'S broker layer, not the engine: the
/// auto-trader sizes from free cash, so that is the number deciding whether it
/// can trade at all — and the money sits at two firms. The engine reads the
/// cash of the one desk it is acting on itself.
class _DeskCard extends ConsumerWidget {
  final EngineDesk d;
  final EngineEtrade? etrade;
  final bool busy;
  final VoidCallback? onToggle;

  const _DeskCard({
    required this.d,
    required this.etrade,
    required this.busy,
    required this.onToggle,
  });

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    final auto = ref.watch(engineStatusProvider).data?.auto;
    final balances = ref.watch(allBalancesProvider).data;
    final mine = balances?.results.where((r) => r.broker == d.id).firstOrNull;
    final cash = mine?.ok == true ? mine!.data?.availableFunds : null;
    final et = d.id == BrokerId.etrade;

    // What the engine would commit to the next trade here: a share of free
    // cash, capped. Shown so an empty desk explains itself.
    final next = cash == null || auto == null
        ? null
        : [
            (cash > 0 ? cash : 0) * (auto.fundsPct / 100),
            auto.maxNotionalUsd,
          ].reduce((a, b) => a < b ? a : b);

    return Opacity(
      opacity: d.enabled ? 1 : 0.80,
      child: Glass(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                DeskBadge(d.id),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    d.name.isEmpty ? d.id.short : d.name,
                    overflow: TextOverflow.ellipsis,
                    style: NovaText.display(
                        size: 13.5,
                        weight: FontWeight.w600,
                        color: c.foreground),
                  ),
                ),
                if (busy)
                  SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(
                        strokeWidth: 2, color: c.primary),
                  )
                else
                  InkWell(
                    onTap: onToggle,
                    borderRadius: BorderRadius.circular(999),
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 9, vertical: 4.5),
                      decoration: BoxDecoration(
                        color: d.enabled
                            ? c.bull.withValues(alpha: 0.15)
                            : c.surface2,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Container(
                            width: 6,
                            height: 6,
                            decoration: BoxDecoration(
                              color: d.enabled ? c.bull : c.mutedFg,
                              shape: BoxShape.circle,
                            ),
                          ),
                          const SizedBox(width: 5),
                          Text(
                            d.enabled ? 'trades here' : 'off',
                            style: NovaText.display(
                              size: 10,
                              weight: FontWeight.w600,
                              color: d.enabled ? c.bull : c.mutedFg,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
              ],
            ),

            // THIS DESK'S OWN CLOCK, not the market's. From 20:00 to 04:00
            // IBKR is trading and E*TRADE is shut, and one shared session row
            // said otherwise on whichever card it was wrong for.
            if (d.hours != null || d.session != null) ...[
              const SizedBox(height: 8),
              Row(
                children: [
                  Container(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                    decoration: BoxDecoration(
                      color: d.session != null
                          ? c.bull.withValues(alpha: 0.15)
                          : c.surface2,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      d.session != null
                          ? 'open · ${d.sessionLabel}'
                          : 'shut · opens ${d.opens ?? '04:00'} ET',
                      style: NovaText.display(
                        size: 10,
                        weight: FontWeight.w600,
                        color: d.session != null ? c.bull : c.mutedFg,
                      ),
                    ),
                  ),
                  const SizedBox(width: 6),
                  if (d.hours != null)
                    Flexible(
                      child: Text(
                        d.hours!,
                        overflow: TextOverflow.ellipsis,
                        style: NovaText.mono(size: 10, color: c.mutedFg),
                      ),
                    ),
                ],
              ),
            ],

            if (d.note != null) ...[
              const SizedBox(height: 8),
              _Note(d.note!.text, c.mutedFg),
            ],

            const SizedBox(height: 10),
            if (mine != null && mine.ok != true)
              Text('Did not answer — ${mine.error ?? 'no reason given'}',
                  style: NovaText.display(size: 11, color: c.bear))
            else
              Row(
                children: [
                  Expanded(
                    child: _DeskStat(
                      'Free cash',
                      cash == null ? '—' : '\$${fmtMoney(cash)}',
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: _DeskStat(
                      'Next trade size',
                      next == null ? '—' : '\$${fmtMoney(next)}',
                    ),
                  ),
                ],
              ),

            // What stands between this desk and an order, in its own words.
            if (et && d.enabled && etrade != null && !etrade!.engineAccess) ...[
              const SizedBox(height: 8),
              _Note(
                'The engine has no E*TRADE access token on the server — it '
                'cannot place orders here yet.',
                c.bear,
              ),
            ] else if (et &&
                d.enabled &&
                etrade != null &&
                !etrade!.connected) ...[
              const SizedBox(height: 8),
              _Note(
                'E*TRADE session is ${etrade!.state.toLowerCase()} — authorise '
                'it on the Broker page. No trade opens until it is connected.',
                c.warn,
              ),
            ] else if (et && d.enabled && etrade?.connected == true) ...[
              const SizedBox(height: 8),
              _Note(
                'Orders and cash here; the scanner and quotes still come from '
                'IBKR. E*TRADE takes limit orders only outside regular hours '
                '(pre-market from 04:00 ET), and its profit stop triggers in '
                'regular hours only.',
                c.mutedFg,
              ),
            ],
            if (!d.enabled) ...[
              const SizedBox(height: 8),
              _Note(
                et
                    ? 'No new orders go here. Anything already open stays open '
                        'and is still managed.'
                    : 'No new orders go here. IBKR still supplies the '
                        "auto-trader's scanner and quotes, so its gateway has "
                        'to stay logged in either way.',
                c.mutedFg,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _DeskStat extends StatelessWidget {
  final String label, value;
  const _DeskStat(this.label, this.value);

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Container(
      padding: const EdgeInsets.all(9),
      decoration: BoxDecoration(
        color: c.surface1,
        borderRadius: BorderRadius.circular(R.sm),
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label.toUpperCase(),
              style: NovaText.display(
                  size: 9, weight: FontWeight.w600, color: c.mutedFg)),
          const SizedBox(height: 3),
          Text(value,
              style: NovaText.mono(
                  size: 13, weight: FontWeight.w600, color: c.foreground)),
        ],
      ),
    );
  }
}

class _PositionCard extends StatelessWidget {
  final AutoPosition p;

  /// Which desk holds it. Null on an engine that reports one position with no
  /// desk, where saying "IBKR" would be a guess.
  final BrokerId? desk;
  final VoidCallback? onClose;
  final bool closing;
  const _PositionCard({
    required this.p,
    required this.onClose,
    this.desk,
    this.closing = false,
  });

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
              if (desk != null) ...[
                const SizedBox(width: 6),
                DeskBadge(desk!),
              ],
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
