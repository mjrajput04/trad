import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'api/config.dart';

import 'screens/combined_screen.dart';
import 'screens/alerts_screen.dart';
import 'screens/analysis_screen.dart';
import 'screens/auth_screen.dart';
import 'screens/broker_screen.dart';
import 'screens/engine_screen.dart';
import 'screens/fno_screen.dart';
import 'screens/history_screen.dart';
import 'screens/options_screen.dart';
import 'screens/orders_screen.dart';
import 'screens/portfolio_screen.dart';
import 'screens/positions_screen.dart';
import 'screens/scanner_screen.dart';
import 'screens/search_screen.dart';
import 'screens/settings_screen.dart';
import 'screens/stock_screen.dart';
import 'screens/watchlist_screen.dart';
import 'widgets/app_shell.dart';

/// The root navigator, so code outside the widget tree can navigate — a push
/// being tapped is the one case the app has (lib/push/push.dart).
final rootNavigatorKey = GlobalKey<NavigatorState>();

/// Re-emits whenever Supabase's auth state changes, so the router re-runs its
/// redirect the moment a session appears or goes away.
class _AuthRefresh extends ChangeNotifier {
  _AuthRefresh() {
    _sub = Supabase.instance.client.auth.onAuthStateChange.listen((_) {
      notifyListeners();
    });
  }

  late final dynamic _sub;

  @override
  void dispose() {
    _sub.cancel();
    super.dispose();
  }
}

final routerProvider = Provider<GoRouter>((ref) {
  final refresh = _AuthRefresh();
  ref.onDispose(refresh.dispose);

  return GoRouter(
    navigatorKey: rootNavigatorKey,
    initialLocation: '/alerts',
    refreshListenable: refresh,
    // Every page but /auth lives behind a session, as routes/_app.tsx does.
    redirect: (context, state) {
      final signedIn = Supabase.instance.client.auth.currentSession != null;
      final atAuth = state.matchedLocation == '/auth';
      if (!signedIn) return atAuth ? null : '/auth';
      if (atAuth) return '/alerts';
      return null;
    },
    routes: [
      GoRoute(path: '/auth', builder: (_, __) => const AuthScreen()),

      // The app shell (nav + ticker + session banner) wraps every section.
      ShellRoute(
        builder: (context, state, child) => AppShell(child: child),
        routes: [
          // Land on AI Stock Alerts — the page the day starts from.
          GoRoute(path: '/', redirect: (_, __) => '/alerts'),
          GoRoute(
            path: '/alerts',
            pageBuilder: (_, s) => _fade(s, const AlertsScreen()),
          ),
          GoRoute(
            path: '/fno-alerts',
            pageBuilder: (_, s) => _fade(s, const FnoScreen()),
          ),
          GoRoute(
            path: '/positions',
            pageBuilder: (_, s) => _fade(s, const PositionsScreen()),
          ),
          GoRoute(
            path: '/orders',
            pageBuilder: (_, s) => _fade(s, const OrdersScreen()),
          ),
          GoRoute(
            path: '/portfolio',
            pageBuilder: (_, s) => _fade(s, const PortfolioScreen()),
          ),
          GoRoute(
            path: '/combined',
            pageBuilder: (_, s) => _fade(s, const CombinedScreen()),
          ),
          GoRoute(
            path: '/watchlist',
            pageBuilder: (_, s) => _fade(s, const WatchlistScreen()),
          ),
          GoRoute(
            path: '/options',
            pageBuilder: (_, s) => _fade(s, const OptionsScreen()),
          ),
          GoRoute(
            path: '/analysis',
            pageBuilder: (_, s) => _fade(s, const AnalysisScreen()),
          ),
          GoRoute(
            path: '/history',
            pageBuilder: (_, s) => _fade(s, const HistoryScreen()),
          ),
          GoRoute(
            path: '/scanner',
            pageBuilder: (_, s) => _fade(s, const ScannerScreen()),
          ),
          GoRoute(
            path: '/broker',
            pageBuilder: (_, s) => _fade(s, const BrokerScreen()),
          ),
          GoRoute(
            path: '/settings',
            pageBuilder: (_, s) => _fade(s, const SettingsScreen()),
          ),
          // The auto-trader arms real, unstopped positions. Only the control
          // account reaches it: this redirect, the nav entry that is not drawn
          // for anyone else, and the engine rejecting a token that is not that
          // account — three locks, because losing one should not open it.
          GoRoute(
            path: '/engine',
            redirect: (_, __) {
              final email =
                  Supabase.instance.client.auth.currentUser?.email?.toLowerCase();
              return email == ApiConfig.controlEmail.toLowerCase() ? null : '/alerts';
            },
            pageBuilder: (_, s) => _fade(s, const EngineScreen()),
          ),
          GoRoute(
            path: '/search',
            pageBuilder: (_, s) => _fade(s, const SearchScreen()),
          ),
          GoRoute(
            path: '/stock/:symbol',
            pageBuilder: (_, s) => _fade(
              s,
              StockScreen(symbol: (s.pathParameters['symbol'] ?? '').toUpperCase()),
            ),
          ),
        ],
      ),
    ],
  );
});

/// Sections cross-fade rather than slide: the chrome stays put, so a slide
/// would animate the page against a bar that never moves.
CustomTransitionPage<void> _fade(GoRouterState state, Widget child) {
  return CustomTransitionPage<void>(
    key: state.pageKey,
    child: child,
    transitionDuration: const Duration(milliseconds: 180),
    reverseTransitionDuration: const Duration(milliseconds: 120),
    transitionsBuilder: (context, animation, _, child) => FadeTransition(
      opacity: CurvedAnimation(parent: animation, curve: Curves.easeOut),
      child: child,
    ),
  );
}
