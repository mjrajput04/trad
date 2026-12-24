import 'dart:async';
import 'dart:ui';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/ibkr.dart';
import '../state/poller.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/market_clock.dart';
import '../util/session.dart';
import 'primitives.dart';

/// The app's one navigation bar — a port of components/TopNav.tsx. Brand,
/// every section, and the account controls share one row, so the page below
/// gets the full width. The sections strip scrolls when space is tight, which
/// is exactly what the web bar does on a narrow viewport.
class NavDest {
  final String path;
  final String label;
  final IconData icon;
  const NavDest(this.path, this.label, this.icon);
}

const navDestinations = <NavDest>[
  NavDest('/alerts', 'Alerts', Icons.notifications_active_outlined),
  NavDest('/fno-alerts', 'F&O', Icons.auto_awesome_outlined),
  NavDest('/positions', 'Positions', Icons.layers_outlined),
  NavDest('/orders', 'Orders', Icons.format_list_numbered_rounded),
  NavDest('/portfolio', 'Portfolio', Icons.account_balance_wallet_outlined),
  NavDest('/combined', 'Combined P&L', Icons.balance_rounded),
  NavDest('/watchlist', 'Watchlist', Icons.visibility_outlined),
  NavDest('/options', 'Options', Icons.toll_outlined),
  NavDest('/analysis', 'Analysis', Icons.bar_chart_rounded),
  NavDest('/history', 'History', Icons.history_rounded),
  NavDest('/scanner', 'Scanner', Icons.radar_outlined),
];

/// The auto-trader tab, shown only to the control account. Kept out of
/// [navDestinations] so no other session can even see that it exists.
const _autoDest = NavDest('/engine', 'Auto', Icons.smart_toy_outlined);

class TopNav extends ConsumerStatefulWidget {
  const TopNav({super.key});

  @override
  ConsumerState<TopNav> createState() => _TopNavState();
}

class _TopNavState extends ConsumerState<TopNav> {
  final _stripCtl = ScrollController();
  bool _reviving = false;

  @override
  void dispose() {
    _stripCtl.dispose();
    super.dispose();
  }

  /// Keep the active section in view when the route changes from elsewhere.
  void _scrollActiveIntoView(int index) {
    if (!_stripCtl.hasClients) return;
    const itemGuess = 96.0;
    final target = (index * itemGuess) - 60;
    final max = _stripCtl.position.maxScrollExtent;
    _stripCtl.animateTo(
      target.clamp(0, max < 0 ? 0 : max),
      duration: const Duration(milliseconds: 250),
      curve: Curves.easeOutCubic,
    );
  }

  Future<void> _reviveOrLogin() async {
    if (_reviving) return;
    setState(() => _reviving = true);
    final messenger = ScaffoldMessenger.of(context);
    try {
      try {
        await Ibkr.tickle();
      } catch (_) {
        /* a dropped tickle is normal noise */
      }
      await Ibkr.ensureSession(force: true);
      final st = await Ibkr.authStatus();
      if (!mounted) return;
      if (st.authenticated) {
        messenger.showSnackBar(
          const SnackBar(content: Text('IBKR session reconnected')),
        );
        PollerRegistry.refreshAll();
        return;
      }
      messenger.showSnackBar(
        const SnackBar(content: Text('Session expired — opening the IBKR login page')),
      );
      if (mounted) context.push('/broker');
    } finally {
      if (mounted) setState(() => _reviving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final path = GoRouterState.of(context).uri.path;
    final ibkrOk = ref.watch(brokerConnectedProvider);
    final allowed = ref.watch(tradingAllowedProvider);
    final email = ref.watch(userProvider)?.email ?? '';
    // Pulse whenever an order can actually trade: IBKR runs 23x5, so the
    // night session counts, the 8–9 PM pause and the weekend do not.
    final live = switch (usSession()) {
      UsSession.pause || UsSession.closed => false,
      _ => true,
    };

    final dests = ref.watch(isControlProvider)
        ? const [...navDestinations, _autoDest]
        : navDestinations;
    final activeIndex = dests.indexWhere(
      (d) => path == d.path || (d.path == '/alerts' && path == '/'),
    );
    if (activeIndex >= 0) {
      WidgetsBinding.instance
          .addPostFrameCallback((_) => _scrollActiveIntoView(activeIndex));
    }

    return ClipRect(
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 14, sigmaY: 14),
        child: Container(
          decoration: BoxDecoration(
            color: c.topbarBg,
            border: Border(bottom: BorderSide(color: c.line)),
          ),
          child: SafeArea(
            bottom: false,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                // ---- row 1: brand + account controls
                SizedBox(
                  height: 52,
                  child: Row(
                    children: [
                      const SizedBox(width: 12),
                      _Brand(onTap: () => context.go('/alerts')),
                      const SizedBox(width: 8),
                      const _MarketPill(),
                      const Spacer(),
                      if (!allowed) ...[
                        Tooltip(
                          message: 'Trading is switched off for this account',
                          child: Container(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                            decoration: BoxDecoration(
                              color: c.surface2,
                              borderRadius: BorderRadius.circular(R.sm - 2),
                              border: Border.all(color: c.line),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(Icons.lock_outline_rounded, size: 11, color: c.mutedFg),
                                const SizedBox(width: 4),
                                Text(
                                  'View only',
                                  style: NovaText.display(size: 10.5, color: c.mutedFg),
                                ),
                              ],
                            ),
                          ),
                        ),
                        const SizedBox(width: 6),
                      ],
                      _IconBtn(
                        icon: Icons.search_rounded,
                        tooltip: 'Search symbols',
                        onTap: () => context.push('/search'),
                      ),
                      const SizedBox(width: 6),
                      // Session pill — green when the brokerage session is
                      // live, red when it has expired; tapping a red one
                      // revives it in place before sending anyone to a login.
                      _SessionPill(
                        ok: ibkrOk,
                        open: live,
                        busy: _reviving,
                        onTap: () => ibkrOk ? context.push('/broker') : _reviveOrLogin(),
                      ),
                      const SizedBox(width: 6),
                      _IconBtn(
                        icon: ref.watch(themeProvider)
                            ? Icons.dark_mode_outlined
                            : Icons.light_mode_outlined,
                        tooltip: ref.watch(themeProvider) ? 'Dark mode' : 'Light mode',
                        onTap: () => ref.read(themeProvider.notifier).toggle(),
                      ),
                      const SizedBox(width: 6),
                      _AccountMenu(email: email),
                      const SizedBox(width: 10),
                    ],
                  ),
                ),
                // ---- row 2: the sections strip
                SizedBox(
                  height: 44,
                  child: ListView.separated(
                    controller: _stripCtl,
                    scrollDirection: Axis.horizontal,
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    itemCount: dests.length,
                    separatorBuilder: (_, __) => const SizedBox(width: 2),
                    itemBuilder: (context, i) {
                      final d = dests[i];
                      final active =
                          path == d.path || (d.path == '/alerts' && path == '/');
                      return _NavItem(dest: d, active: active, onTap: () => context.go(d.path));
                    },
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _Brand extends StatelessWidget {
  final VoidCallback onTap;
  const _Brand({required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(R.sm),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 4),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              height: 28,
              width: 28,
              decoration: BoxDecoration(
                gradient: c.gradientPrimary,
                borderRadius: BorderRadius.circular(R.sm),
                boxShadow: c.glow(c.primary, blur: 18, opacity: 0.35),
              ),
              child: Icon(Icons.trending_up_rounded, size: 17, color: c.background),
            ),
            const SizedBox(width: 8),
            Text(
              'NOVA',
              style: NovaText.display(
                size: 14,
                weight: FontWeight.w700,
                color: c.foreground,
                letterSpacing: -0.3,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _NavItem extends StatelessWidget {
  final NavDest dest;
  final bool active;
  final VoidCallback onTap;
  const _NavItem({required this.dest, required this.active, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Material(
      color: active ? c.surface2 : Colors.transparent,
      borderRadius: BorderRadius.circular(R.sm),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onTap,
        child: Container(
          height: 36,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          alignment: Alignment.center,
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(dest.icon, size: 14, color: active ? c.primary : c.mutedFg),
              const SizedBox(width: 6),
              Text(
                dest.label,
                style: NovaText.display(
                  size: 13,
                  weight: active ? FontWeight.w600 : FontWeight.w500,
                  color: active ? c.foreground : c.mutedFg,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _IconBtn extends StatelessWidget {
  final IconData icon;
  final String tooltip;
  final VoidCallback onTap;
  const _IconBtn({required this.icon, required this.tooltip, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Tooltip(
      message: tooltip,
      child: Material(
        color: c.surface1,
        borderRadius: BorderRadius.circular(R.sm),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: Container(
            height: 34,
            width: 34,
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(R.sm),
              border: Border.all(color: c.line),
            ),
            child: Icon(icon, size: 16, color: c.mutedFg),
          ),
        ),
      ),
    );
  }
}

class _SessionPill extends StatelessWidget {
  final bool ok;
  final bool open;
  final bool busy;
  final VoidCallback onTap;
  const _SessionPill({
    required this.ok,
    required this.open,
    required this.busy,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final tone = ok ? c.bull : c.bear;
    return Tooltip(
      message: ok ? 'IBKR session active' : 'Session expired — tap to reconnect',
      child: Material(
        color: tone.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(R.sm - 2),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: busy ? null : onTap,
          child: Container(
            height: 34,
            padding: const EdgeInsets.symmetric(horizontal: 9),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (busy)
                  SizedBox(
                    width: 13,
                    height: 13,
                    child: CircularProgressIndicator(strokeWidth: 2, color: tone),
                  )
                else
                  PulseDot(color: tone, animate: ok && open),
                const SizedBox(width: 6),
                Text(
                  ok ? (open ? 'Live' : 'Connected') : 'Expired',
                  style: NovaText.display(size: 11, weight: FontWeight.w600, color: tone),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _AccountMenu extends ConsumerWidget {
  final String email;
  const _AccountMenu({required this.email});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    final initials = (email.split('@').first.isEmpty ? 'U' : email.split('@').first)
        .substring(0, email.split('@').first.length >= 2 ? 2 : 1)
        .toUpperCase();

    return PopupMenuButton<String>(
      tooltip: 'Account',
      color: c.popover,
      position: PopupMenuPosition.under,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(R.lg),
        side: BorderSide(color: c.line),
      ),
      onSelected: (v) async {
        switch (v) {
          case 'broker':
            context.push('/broker');
          case 'settings':
            context.push('/settings');
          case 'signout':
            await ref.read(authActionsProvider).signOut();
        }
      },
      itemBuilder: (context) => [
        PopupMenuItem<String>(
          enabled: false,
          height: 46,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Text('Signed in as', style: NovaText.display(size: 11, color: c.mutedFg)),
              Text(
                email,
                overflow: TextOverflow.ellipsis,
                style: NovaText.display(size: 13, color: c.foreground),
              ),
            ],
          ),
        ),
        const PopupMenuDivider(),
        PopupMenuItem<String>(
          value: 'broker',
          child: Row(children: [
            Icon(Icons.power_outlined, size: 16, color: c.mutedFg),
            const SizedBox(width: 8),
            Text('Broker / IBKR', style: NovaText.display(size: 13, color: c.foreground)),
          ]),
        ),
        PopupMenuItem<String>(
          value: 'settings',
          child: Row(children: [
            Icon(Icons.settings_outlined, size: 16, color: c.mutedFg),
            const SizedBox(width: 8),
            Text('Settings', style: NovaText.display(size: 13, color: c.foreground)),
          ]),
        ),
        const PopupMenuDivider(),
        PopupMenuItem<String>(
          value: 'signout',
          child: Row(children: [
            Icon(Icons.logout_rounded, size: 16, color: c.bear),
            const SizedBox(width: 8),
            Text('Sign out', style: NovaText.display(size: 13, color: c.bear)),
          ]),
        ),
      ],
      child: Container(
        height: 34,
        padding: const EdgeInsets.symmetric(horizontal: 6),
        decoration: BoxDecoration(
          color: c.surface1,
          borderRadius: BorderRadius.circular(R.sm),
          border: Border.all(color: c.line),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              height: 24,
              width: 24,
              decoration: BoxDecoration(
                gradient: c.gradientPrimary,
                shape: BoxShape.circle,
              ),
              alignment: Alignment.center,
              child: Text(
                initials,
                style: NovaText.display(
                  size: 10,
                  weight: FontWeight.w700,
                  color: c.background,
                ),
              ),
            ),
            const SizedBox(width: 2),
            Icon(Icons.keyboard_arrow_down_rounded, size: 15, color: c.mutedFg),
          ],
        ),
      ),
    );
  }
}

/// The US market-session pill — a port of the one in Topbar.tsx. On a phone the
/// web shows the short label, so this does too; the full label and the ET clock
/// are in the tooltip, where there is room for them.
///
/// It redraws only when the session actually changes, not once a second: the
/// label turns over on minute boundaries, and repainting a blurred bar every
/// second for nothing is exactly the kind of jank this app avoids.
class _MarketPill extends StatefulWidget {
  const _MarketPill();

  @override
  State<_MarketPill> createState() => _MarketPillState();
}

class _MarketPillState extends State<_MarketPill> {
  Timer? _t;
  UsSession _s = usSession();

  @override
  void initState() {
    super.initState();
    _t = Timer.periodic(const Duration(seconds: 15), (_) {
      final now = usSession();
      if (now != _s && mounted) setState(() => _s = now);
    });
  }

  @override
  void dispose() {
    _t?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final tone = switch (_s) {
      UsSession.open => c.bull,
      UsSession.pre => c.warn,
      UsSession.after => c.violet,
      UsSession.overnight => c.info,
      UsSession.pause => c.mutedFg,
      UsSession.closed => c.bear,
    };
    return Tooltip(
      message: '${sessionLabel[_s]} · ${MarketClock.clockEt()} ET',
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
        decoration: BoxDecoration(
          color: tone.withValues(alpha: _s == UsSession.pause ? 0.08 : 0.10),
          borderRadius: BorderRadius.circular(999),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            PulseDot(color: tone, animate: _s == UsSession.open),
            const SizedBox(width: 6),
            Text(
              sessionShort[_s]!,
              style: NovaText.display(size: 11, weight: FontWeight.w600, color: tone),
            ),
          ],
        ),
      ),
    );
  }
}
