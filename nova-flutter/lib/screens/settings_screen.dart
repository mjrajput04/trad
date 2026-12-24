import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/config.dart';
import '../api/engine.dart';
import '../api/ibkr.dart';
import '../push/notify_prefs.dart';
import '../push/push.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';

/// Settings — a port of routes/_app.settings.tsx: account, broker connection
/// and trading mode, plus the control account's global switches.
class SettingsScreen extends ConsumerWidget {
  const SettingsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    final user = ref.watch(userProvider);
    final auth = ref.watch(authStatusProvider).data;
    final isControl = ref.watch(isControlProvider);
    final light = ref.watch(themeProvider);

    final session = auth?.authenticated == true
        ? 'Authenticated'
        : auth?.connected == true
            ? 'Connected (not authenticated)'
            : 'Disconnected';

    // The E*TRADE desk's own session. Read by name rather than through the
    // active-desk facade: this row is about E*TRADE whichever desk is picked.
    final et = ref.watch(etradeSessionProvider).data;
    final etradeState = et == null
        ? 'Checking…'
        : et.connected
            ? 'Connected'
            : et.state == 'INACTIVE'
                ? 'Idled — reconnect revives it'
                : '${et.state} — only you can renew it';

    return ListView(
      padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
      children: [
        const PageHeader(
          icon: Icons.settings_outlined,
          title: 'Settings',
          subtitle: 'Account, broker connection and trading mode.',
        ),
        const SizedBox(height: 16),

        _Section(
          title: 'Profile',
          rows: [
            _Row('Email', user?.email ?? '—'),
            _Row('User ID', user?.id != null ? '${user!.id.substring(0, 8)}…' : '—'),
          ],
          footer: Align(
            alignment: Alignment.centerRight,
            child: TextButton(
              onPressed: () async {
                await ref.read(authActionsProvider).signOut();
                if (context.mounted) context.go('/auth');
              },
              child: Text(
                'Sign out',
                style: NovaText.display(size: 11.5, color: c.bear),
              ),
            ),
          ),
        ),
        const SizedBox(height: 14),

        _Section(
          title: 'IBKR Connection',
          rows: [
            _Row('Gateway', ApiConfig.gatewayLogin),
            _Row('Session', session),
            _Row('Active account', Ibkr.account),
          ],
          footer: Align(
            alignment: Alignment.centerRight,
            child: TextButton.icon(
              onPressed: () => context.push('/broker'),
              icon: Icon(Icons.open_in_new_rounded, size: 13, color: c.info),
              label: Text(
                'Open gateway login',
                style: NovaText.display(size: 11.5, color: c.info),
              ),
            ),
          ),
        ),
        const SizedBox(height: 14),

        // The second desk, which keeps a session of its own. It expires at
        // midnight ET and nothing the app does can renew it then — only you
        // can, on the Broker page. Worth stating here rather than leaving the
        // page looking like IBKR is the whole account.
        _Section(
          title: 'E*TRADE Connection',
          rows: [
            _Row('Proxy', '${ApiConfig.site}/api'),
            _Row('Session', etradeState),
            _Row('Selected desk', ref.watch(activeDeskProvider).short),
          ],
          footer: Align(
            alignment: Alignment.centerRight,
            child: TextButton.icon(
              onPressed: () => context.push('/broker'),
              icon: Icon(Icons.open_in_new_rounded, size: 13, color: c.info),
              label: Text(
                'Authorise E*TRADE',
                style: NovaText.display(size: 11.5, color: c.info),
              ),
            ),
          ),
        ),
        const SizedBox(height: 14),

        _Section(
          title: 'Trading Mode',
          rows: [
            _Row('Live account', ApiConfig.ibkrAccountId),
            _Row('Paper account', 'Not configured'),
            _Row('Mode', 'Live'),
          ],
          footer: Text(
            'No paper account is linked to this build, so every order goes to '
            'the live account. The gateway session must be logged into that '
            'same account for its data and orders to work.',
            style: NovaText.display(size: 11, color: c.mutedFg, height: 1.45),
          ),
        ),
        const SizedBox(height: 14),

        const _NotificationSettings(),
        const SizedBox(height: 14),

        /* Appearance — the theme switch that lives in the web header. */
        _Section(
          title: 'Appearance',
          rows: const [],
          footer: _Toggle(
            label: light ? 'Light theme' : 'Dark theme',
            note: 'Dark is the default, exactly as on the site. '
                'Your choice is remembered on this device.',
            on: !light,
            onColor: c.primary,
            onChanged: (_) => ref.read(themeProvider.notifier).toggle(),
          ),
        ),

        if (isControl) ...[
          const SizedBox(height: 14),
          const _TradingControl(),
          const SizedBox(height: 14),
          const _MaintenanceControl(),
        ],

        const SizedBox(height: 18),
        Center(
          child: Text(
            'NOVA Terminal · ${ApiConfig.site.replaceFirst('https://', '')}',
            style: NovaText.display(size: 10.5, color: c.mutedFg),
          ),
        ),
      ],
    );
  }
}

/* ------------------------------------------------------- notifications */

/// Who gets told what.
///
/// The switches live in Supabase, not on the phone: nova-mailer reads them
/// before it sends, so turning one off actually stops the mail or the push
/// rather than hiding it after the fact. A failed save puts the switch back
/// where it was — a toggle that silently didn't take is worse than one that
/// refuses.
class _NotificationSettings extends ConsumerStatefulWidget {
  const _NotificationSettings();

  @override
  ConsumerState<_NotificationSettings> createState() =>
      _NotificationSettingsState();
}

class _NotificationSettingsState extends ConsumerState<_NotificationSettings> {
  NotifyPrefs _p = NotifyPrefs.defaults;
  bool _loading = true;
  bool _saving = false;
  bool _allowed = false;
  bool _testing = false;
  PushTestResult? _test;
  String? _testError;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final p = await NotifyPrefs.load();
    final allowed = await Push.isAllowed();
    if (!mounted) return;
    setState(() {
      _p = p;
      _allowed = allowed;
      _loading = false;
    });
  }

  Future<void> _set(NotifyPrefs next) async {
    final before = _p;
    setState(() {
      _p = next;
      _saving = true;
    });
    final ok = await NotifyPrefs.save(next);
    if (!mounted) return;
    setState(() {
      _saving = false;
      if (!ok) _p = before;
    });
    if (!ok) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Could not save — check your connection')),
      );
    }
  }

  /// Ring this phone from the server, the same way a real alert would.
  ///
  /// Server-side on purpose. A locally drawn banner proves only that the phone
  /// can draw banners; it says nothing about the four things that actually
  /// break — the service account on the box, the token in the database, the
  /// OAuth exchange, and FCM's verdict. This goes the whole way round, so a
  /// green result means a real alert would arrive too.
  Future<void> _sendTest() async {
    setState(() {
      _testing = true;
      _test = null;
      _testError = null;
    });
    try {
      final r = await EngineApi.testPush();
      if (!mounted) return;
      setState(() {
        _test = r;
        _testing = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _testError = e is EngineException ? e.message : e.toString();
        _testing = false;
      });
    }
  }

  Future<void> _ask() async {
    final ok = await Push.requestPermission();
    if (!mounted) return;
    setState(() => _allowed = ok);
    if (!ok) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text(
            'Notifications are blocked. Turn them on in Android Settings → '
            'Apps → NOVA Terminal → Notifications.',
          ),
        ),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final email = ref.watch(userProvider)?.email ?? 'your email';

    if (_loading) {
      return _Section(
        title: 'Notifications',
        rows: const [],
        footer: Row(
          children: [
            SizedBox(
              width: 13,
              height: 13,
              child: CircularProgressIndicator(strokeWidth: 2, color: c.primary),
            ),
            const SizedBox(width: 8),
            Text(
              'Loading your preferences…',
              style: NovaText.display(size: 11.5, color: c.mutedFg),
            ),
          ],
        ),
      );
    }

    // No Firebase project in this build: say so plainly instead of showing
    // push switches that cannot do anything.
    final pushRow = !Push.available
        ? Text(
            'Push is not enabled in this build. Email still works.',
            style: NovaText.display(size: 11, color: c.mutedFg, height: 1.45),
          )
        : !_allowed
            ? Row(
                children: [
                  Expanded(
                    child: Text(
                      'Android has not granted NOVA permission to notify you, '
                      'so no push can arrive.',
                      style:
                          NovaText.display(size: 11, color: c.warn, height: 1.45),
                    ),
                  ),
                  const SizedBox(width: 8),
                  TextButton(
                    onPressed: _ask,
                    child: Text(
                      'Allow',
                      style: NovaText.display(size: 11.5, color: c.primary),
                    ),
                  ),
                ],
              )
            : const SizedBox.shrink();

    return _Section(
      title: 'Notifications',
      rows: [
        _Row('Email', email),
        _Row('Push', !Push.available
            ? 'Not in this build'
            : _allowed
                ? 'Allowed'
                : 'Blocked'),
      ],
      footer: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (pushRow is! SizedBox) ...[pushRow, const SizedBox(height: 12)],
          _Toggle(
            label: 'Stock alerts — push',
            note: 'A buzz the moment a new BUY or SELL setup is issued, with '
                'its entry, target and stop. Tapping it opens the symbol.',
            on: _p.alertsPush && _allowed && Push.available,
            onColor: c.primary,
            busy: _saving,
            onChanged: (v) => _set(_p.copyWith(alertsPush: v)),
          ),
          const SizedBox(height: 12),
          _Toggle(
            label: 'Stock alerts — email',
            note: 'The same setup as a full email, levels laid out in a table.',
            on: _p.alertsEmail,
            onColor: c.info,
            busy: _saving,
            onChanged: (v) => _set(_p.copyWith(alertsEmail: v)),
          ),
          const SizedBox(height: 12),
          _Toggle(
            label: 'Order fills — push',
            note: 'Your IBKR orders filling, and brackets being hit.',
            on: _p.fillsPush && _allowed && Push.available,
            onColor: c.primary,
            busy: _saving,
            onChanged: (v) => _set(_p.copyWith(fillsPush: v)),
          ),
          const SizedBox(height: 12),
          _Toggle(
            label: 'Order fills — email',
            note: 'A contract note for every execution.',
            on: _p.fillsEmail,
            onColor: c.info,
            busy: _saving,
            onChanged: (v) => _set(_p.copyWith(fillsEmail: v)),
          ),
          const SizedBox(height: 12),
          _Toggle(
            label: 'Daily statement — email',
            note: 'The 16:10 ET summary: trades, commission and realised P&L, '
                'plus the month rollup on the last trading day.',
            on: _p.dailyEmail,
            onColor: c.info,
            busy: _saving,
            onChanged: (v) => _set(_p.copyWith(dailyEmail: v)),
          ),
          if (Push.available) ...[
            const SizedBox(height: 16),
            Divider(height: 1, color: c.border),
            const SizedBox(height: 14),
            _PushTest(
              allowed: _allowed,
              busy: _testing,
              result: _test,
              error: _testError,
              onSend: _sendTest,
            ),
          ],
        ],
      ),
    );
  }
}

/* ----------------------------------------------------- control switches */

class _TradingControl extends ConsumerStatefulWidget {
  const _TradingControl();

  @override
  ConsumerState<_TradingControl> createState() => _TradingControlState();
}

class _TradingControlState extends ConsumerState<_TradingControl> {
  bool _busy = false;

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final on = ref.watch(tradingFlagProvider).data == true;

    return _Section(
      title: 'Client trading',
      rows: const [],
      footer: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _Toggle(
            label: 'Buy / Sell for other accounts',
            leading: Icon(
              on ? Icons.lock_open_rounded : Icons.lock_outline_rounded,
              size: 14,
              color: on ? c.bull : c.mutedFg,
            ),
            note: 'OFF = every other signed-in account sees the terminal in '
                'view-only mode, with the trade buttons faded and disabled. '
                'ON = they can place and close orders on their own broker '
                'account. Your own account is never affected.',
            on: on,
            onColor: c.bull,
            busy: _busy,
            onChanged: (next) => _set(next),
          ),
          const SizedBox(height: 10),
          Text(
            on
                ? 'Trading is ENABLED for other accounts.'
                : 'Other accounts are in view-only mode.',
            style: NovaText.display(size: 11, color: on ? c.bull : c.mutedFg),
          ),
        ],
      ),
    );
  }

  Future<void> _set(bool next) async {
    if (_busy) return;
    setState(() => _busy = true);
    final messenger = ScaffoldMessenger.of(context);
    try {
      await setFlag('trading_enabled', next);
      await ref.read(tradingFlagProvider.notifier).refresh();
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
      );
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }
}

class _MaintenanceControl extends ConsumerStatefulWidget {
  const _MaintenanceControl();

  @override
  ConsumerState<_MaintenanceControl> createState() => _MaintenanceControlState();
}

class _MaintenanceControlState extends ConsumerState<_MaintenanceControl> {
  bool _busy = false;

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final on = ref.watch(maintenanceFlagProvider).data == true;

    return _Section(
      title: 'NASSCORD SLM',
      rows: const [],
      footer: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _Toggle(
            label: 'Hold-on mode',
            note: 'ON = every non-admin user sees the "Hold your hands — '
                'NASSCORD SLM is working on it" screen, but only during '
                'regular market hours (9:30–16:00 ET, weekdays). Pre-market, '
                'after-hours and closed days stay normal for everyone.',
            on: on,
            onColor: c.warn,
            busy: _busy,
            onChanged: _set,
          ),
          if (on) ...[
            const SizedBox(height: 10),
            Text(
              'Hold-on mode is armed. It blocks non-admin users only while the '
              'market is open.',
              style: NovaText.display(size: 11, color: c.warn),
            ),
          ],
        ],
      ),
    );
  }

  Future<void> _set(bool next) async {
    if (_busy) return;
    setState(() => _busy = true);
    final messenger = ScaffoldMessenger.of(context);
    try {
      await setFlag('maintenance', next);
      await ref.read(maintenanceFlagProvider.notifier).refresh();
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
      );
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }
}

/* ----------------------------------------------------------- primitives */

class _Row {
  final String label;
  final String value;
  const _Row(this.label, this.value);
}

class _Section extends StatelessWidget {
  final String title;
  final List<_Row> rows;
  final Widget? footer;

  const _Section({required this.title, required this.rows, this.footer});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Glass(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 11),
            decoration: BoxDecoration(
              border: Border(bottom: BorderSide(color: c.line)),
            ),
            child: Text(
              title,
              style: NovaText.display(
                size: 13,
                weight: FontWeight.w600,
                color: c.foreground,
              ),
            ),
          ),
          for (var i = 0; i < rows.length; i++)
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
              decoration: BoxDecoration(
                border: Border(
                  bottom: BorderSide(
                    color: i == rows.length - 1 && footer == null
                        ? Colors.transparent
                        : c.line,
                  ),
                ),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: 104,
                    child: Text(
                      rows[i].label,
                      style: NovaText.display(size: 11.5, color: c.mutedFg),
                    ),
                  ),
                  Expanded(
                    child: SelectableText(
                      rows[i].value,
                      style: NovaText.mono(size: 12.5, color: c.foreground),
                    ),
                  ),
                ],
              ),
            ),
          if (footer != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 14),
              child: footer!,
            ),
        ],
      ),
    );
  }
}

/// The site's pill switch: a 44x24 track with a 20px knob.
class _Toggle extends StatelessWidget {
  final String label;
  final String? note;
  final Widget? leading;
  final bool on;
  final Color onColor;
  final bool busy;
  final ValueChanged<bool> onChanged;

  const _Toggle({
    required this.label,
    required this.on,
    required this.onColor,
    required this.onChanged,
    this.note,
    this.leading,
    this.busy = false,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  if (leading != null) ...[leading!, const SizedBox(width: 6)],
                  Flexible(
                    child: Text(
                      label,
                      style: NovaText.display(
                        size: 13,
                        weight: FontWeight.w500,
                        color: c.foreground,
                      ),
                    ),
                  ),
                ],
              ),
              if (note != null) ...[
                const SizedBox(height: 4),
                Text(
                  note!,
                  style: NovaText.display(
                    size: 11,
                    color: c.mutedFg,
                    height: 1.45,
                  ),
                ),
              ],
            ],
          ),
        ),
        const SizedBox(width: 14),
        GestureDetector(
          onTap: busy ? null : () => onChanged(!on),
          child: AnimatedContainer(
            duration: const Duration(milliseconds: 160),
            curve: Curves.easeOut,
            width: 44,
            height: 24,
            decoration: BoxDecoration(
              color: on ? onColor : c.surface2,
              borderRadius: BorderRadius.circular(999),
              border: on ? null : Border.all(color: c.line),
            ),
            child: Stack(
              children: [
                AnimatedPositioned(
                  duration: const Duration(milliseconds: 160),
                  curve: Curves.easeOut,
                  left: on ? 22 : 2,
                  top: 2,
                  child: Container(
                    width: 20,
                    height: 20,
                    decoration: BoxDecoration(
                      color: c.background,
                      shape: BoxShape.circle,
                    ),
                    child: busy
                        ? Padding(
                            padding: const EdgeInsets.all(5),
                            child: CircularProgressIndicator(
                              strokeWidth: 1.6,
                              color: on ? onColor : c.mutedFg,
                            ),
                          )
                        : null,
                  ),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

/// The test-push row: a button, and an honest verdict.
///
/// Two things here are deliberate and easy to get wrong.
///
/// First, the button is dead while Android has not granted permission. FCM
/// will happily accept a message for a phone whose notifications are switched
/// off and report it as sent, so a test run in that state comes back green
/// while nothing appears on screen — the single most misleading answer this
/// feature could give. Better to refuse and point at the real problem.
///
/// Second, a success still shows whatever the server had to say. A send that
/// reached two phones and dropped a third stale token worked, and you still
/// want to know about the third.
class _PushTest extends StatelessWidget {
  const _PushTest({
    required this.allowed,
    required this.busy,
    required this.result,
    required this.error,
    required this.onSend,
  });

  final bool allowed;
  final bool busy;
  final PushTestResult? result;
  final String? error;
  final VoidCallback onSend;

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final r = result;

    final Color? tone = error != null
        ? c.destructive
        : r == null
            ? null
            : r.ok
                ? c.bull
                : c.destructive;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Test notification',
                    style: NovaText.display(size: 12.5, color: c.foreground),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    allowed
                        ? 'Asks the server to push to this phone now, the same '
                            'route a real alert takes.'
                        : 'Allow notifications first — Android discards a push '
                            'it has no permission to show, so a test would '
                            'report success and show nothing.',
                    style: NovaText.display(
                      size: 11,
                      color: allowed ? c.mutedFg : c.warn,
                      height: 1.45,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 10),
            SizedBox(
              height: 32,
              child: TextButton(
                onPressed: allowed && !busy ? onSend : null,
                style: TextButton.styleFrom(
                  backgroundColor: c.muted,
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(7),
                    side: BorderSide(color: c.border),
                  ),
                ),
                child: busy
                    ? SizedBox(
                        width: 13,
                        height: 13,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: c.primary,
                        ),
                      )
                    : Text(
                        'Send',
                        style: NovaText.display(
                          size: 11.5,
                          color: allowed ? c.primary : c.mutedFg,
                        ),
                      ),
              ),
            ),
          ],
        ),
        if (error != null || r != null) ...[
          const SizedBox(height: 10),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
            decoration: BoxDecoration(
              color: c.muted,
              borderRadius: BorderRadius.circular(7),
              border: Border(left: BorderSide(color: tone ?? c.border, width: 2)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  error ?? r!.summary,
                  style: NovaText.display(size: 11.5, color: tone ?? c.foreground, height: 1.45),
                ),
                if (r != null && r.devices > 0) ...[
                  const SizedBox(height: 4),
                  Text(
                    '${r.devices} phone(s) registered to this account'
                    '${r.dead > 0 ? ' · ${r.dead} stale token(s) removed' : ''}',
                    style: NovaText.mono(size: 10.5, color: c.mutedFg),
                  ),
                ],
                // On success the first line is already the summary, so skip it
                // and show only the extra notes underneath.
                if (r != null && r.why.isNotEmpty)
                  ...r.why.skip(r.ok ? 0 : 1).map(
                        (w) => Padding(
                          padding: const EdgeInsets.only(top: 4),
                          child: Text(
                            w,
                            style: NovaText.display(
                                size: 11, color: c.mutedFg, height: 1.45),
                          ),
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
