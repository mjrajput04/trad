import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/config.dart';
import '../api/ibkr.dart';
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
