import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../push/push.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import 'glass.dart';
import 'ticker.dart';
import 'top_nav.dart';

/// The app chrome every signed-in page sits inside — a port of
/// routes/_app.tsx: maintenance gate, nav, ticker, session banner, then the
/// page. A page's own crash must not blank the chrome, so the body is wrapped
/// in an error boundary keyed on the route.
class AppShell extends ConsumerStatefulWidget {
  final Widget child;
  const AppShell({super.key, required this.child});

  @override
  ConsumerState<AppShell> createState() => _AppShellState();
}

class _AppShellState extends ConsumerState<AppShell> {
  static const _askedKey = 'nova_push_asked_v1';

  @override
  void initState() {
    super.initState();
    // The shell only ever builds behind a session, so this is the first moment
    // the app has a user to attach a push token to.
    WidgetsBinding.instance.addPostFrameCallback((_) => _setUpPush());
  }

  /// Ask for notifications once, the first time someone reaches a signed-in
  /// page — not at launch, where the sheet lands before they have seen what
  /// the app even is, and Android only lets you ask twice. Afterwards the
  /// Settings page is the way back in.
  Future<void> _setUpPush() async {
    if (!Push.available) return;
    if (await Push.isAllowed()) {
      await Push.refreshToken(); // keep last_seen fresh and re-attach the token
      Push.flushPendingRoute();
      return;
    }
    final prefs = await SharedPreferences.getInstance();
    if (prefs.getBool(_askedKey) == true) return;
    await prefs.setBool(_askedKey, true);
    await Push.requestPermission();
  }

  @override
  Widget build(BuildContext context) {
    final maintenance = ref.watch(maintenanceFlagProvider).data == true;
    final isControl = ref.watch(isControlProvider);

    // MaintenanceGate: the control account keeps working through it so the
    // switch can be turned back off from inside the app.
    if (maintenance && !isControl) {
      return const _MaintenanceScreen();
    }

    return NovaBackdrop(
      child: Scaffold(
        backgroundColor: Colors.transparent,
        body: Column(
          children: [
            const TopNav(),
            const NovaTicker(),
            const _SessionBanner(),
            Expanded(
              child: RouteErrorBoundary(
                key: ValueKey(GoRouterState.of(context).uri.path),
                child: widget.child,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// `<SessionBanner>` — speaks up only when the broker session needs attention.
class _SessionBanner extends ConsumerWidget {
  const _SessionBanner();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    final notice = ref.watch(sessionNoticeProvider);
    if (notice == SessionNotice.none) return const SizedBox.shrink();

    final waking = notice == SessionNotice.waking;
    final tone = waking ? c.warn : c.bear;
    return Material(
      color: tone.withValues(alpha: 0.10),
      child: InkWell(
        onTap: () => context.push('/broker'),
        child: Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
          decoration: BoxDecoration(
            border: Border(bottom: BorderSide(color: tone.withValues(alpha: 0.25))),
          ),
          child: Row(
            children: [
              Icon(
                waking ? Icons.sync_rounded : Icons.link_off_rounded,
                size: 13,
                color: tone,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  waking
                      ? 'IBKR session is waking up — live prices and trading will come back in a moment.'
                      : 'IBKR is not connected. Alerts still run; sign in at the gateway for live prices and trading.',
                  style: NovaText.display(size: 11.5, color: tone, height: 1.35),
                ),
              ),
              const SizedBox(width: 8),
              Text(
                waking ? '' : 'Connect',
                style: NovaText.display(size: 11.5, weight: FontWeight.w700, color: tone),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Keeps a single page's crash from blanking the whole app. The nav and ticker
/// stay put and the user can navigate away; keying it on the pathname resets
/// it on every navigation.
class RouteErrorBoundary extends StatefulWidget {
  final Widget child;
  const RouteErrorBoundary({super.key, required this.child});

  @override
  State<RouteErrorBoundary> createState() => _RouteErrorBoundaryState();
}

class _RouteErrorBoundaryState extends State<RouteErrorBoundary> {
  FlutterErrorDetails? _error;

  @override
  void initState() {
    super.initState();
    // Replace the red screen with the app's own panel for errors thrown while
    // this subtree builds.
    ErrorWidget.builder = (details) => _ErrorCard(message: details.exceptionAsString());
  }

  @override
  Widget build(BuildContext context) {
    if (_error != null) {
      return _ErrorCard(
        message: _error!.exceptionAsString(),
        onRetry: () => setState(() => _error = null),
      );
    }
    return widget.child;
  }
}

class _ErrorCard extends StatelessWidget {
  final String message;
  final VoidCallback? onRetry;
  const _ErrorCard({required this.message, this.onRetry});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Glass(
          padding: const EdgeInsets.all(28),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.warning_amber_rounded, size: 28, color: c.warn),
              const SizedBox(height: 12),
              Text(
                'This section hit an error',
                style: NovaText.display(size: 15, weight: FontWeight.w600, color: c.foreground),
              ),
              const SizedBox(height: 6),
              Text(
                message,
                textAlign: TextAlign.center,
                maxLines: 4,
                overflow: TextOverflow.ellipsis,
                style: NovaText.display(size: 11.5, color: c.mutedFg, height: 1.4),
              ),
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (onRetry != null)
                    FilledButton(
                      style: FilledButton.styleFrom(
                        backgroundColor: c.primary,
                        foregroundColor: c.background,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(R.sm),
                        ),
                      ),
                      onPressed: onRetry,
                      child: Text(
                        'Try again',
                        style: NovaText.display(
                          size: 12,
                          weight: FontWeight.w600,
                          color: c.background,
                        ),
                      ),
                    ),
                  const SizedBox(width: 8),
                  OutlinedButton(
                    style: OutlinedButton.styleFrom(
                      foregroundColor: c.foreground,
                      side: BorderSide(color: c.line),
                      backgroundColor: c.surface1,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(R.sm),
                      ),
                    ),
                    onPressed: () => context.go('/positions'),
                    child: Text(
                      'Go to Positions',
                      style: NovaText.display(size: 12, weight: FontWeight.w600),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// `<MaintenanceGate>` — the whole app behind one switch.
class _MaintenanceScreen extends StatelessWidget {
  const _MaintenanceScreen();

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return NovaBackdrop(
      child: Scaffold(
        backgroundColor: Colors.transparent,
        body: Center(
          child: Padding(
            padding: const EdgeInsets.all(28),
            child: Glass(
              padding: const EdgeInsets.all(32),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Container(
                    height: 44,
                    width: 44,
                    decoration: BoxDecoration(
                      gradient: c.gradientPrimary,
                      borderRadius: BorderRadius.circular(R.lg),
                    ),
                    child: Icon(Icons.build_outlined, color: c.background, size: 22),
                  ),
                  const SizedBox(height: 16),
                  Text(
                    'NOVA is under maintenance',
                    style: NovaText.display(
                      size: 17,
                      weight: FontWeight.w600,
                      color: c.foreground,
                    ),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    'The desk is making changes. The terminal will be back shortly — '
                    'your positions and orders are untouched at the broker.',
                    textAlign: TextAlign.center,
                    style: NovaText.display(size: 12.5, color: c.mutedFg, height: 1.5),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
