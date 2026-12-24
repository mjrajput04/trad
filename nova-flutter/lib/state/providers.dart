import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart' hide Snapshot;

import '../api/broker.dart';
import '../api/etrade.dart';
import '../api/multi_broker.dart';
import '../api/config.dart';
import '../api/ibkr.dart';
import '../api/trade_store.dart';
import '../api/ts_api.dart';
import '../models/alerts.dart';
import '../models/broker.dart';
import '../theme/tokens.dart';
import '../util/symbols.dart';
import 'poller.dart';

/// Poll intervals copied from the web app's React Query options, so the app
/// asks the same endpoints at the same cadence the site does.
class Poll {
  static const alerts = Duration(seconds: 20);
  static const tsQuotes = Duration(seconds: 2);
  static const backtest = Duration(minutes: 5);
  static const ibkrQuotes = Duration(seconds: 3);
  static const positions = Duration(seconds: 5);
  static const positionsLight = Duration(seconds: 15);
  static const orders = Duration(seconds: 3);
  static const summary = Duration(seconds: 10);
  static const auth = Duration(seconds: 30);
  static const flags = Duration(seconds: 10);
  static const trades = Duration(seconds: 10);
  static const adhoc = Duration(seconds: 5);
  static const charts = Duration(seconds: 30);
}

/* ----------------------------------------------------------------- theme */

/// Dark is the default, exactly as on the site; the choice is remembered.
class ThemeCtl extends StateNotifier<bool> {
  static const _key = 'nova_theme_light';
  ThemeCtl() : super(false) {
    _load();
  }

  Future<void> _load() async {
    final p = await SharedPreferences.getInstance();
    state = p.getBool(_key) ?? false;
  }

  Future<void> toggle() async {
    state = !state;
    final p = await SharedPreferences.getInstance();
    await p.setBool(_key, state);
  }
}

final themeProvider = StateNotifierProvider<ThemeCtl, bool>(
  (ref) => ThemeCtl(),
);

final novaColorsProvider = Provider<NovaColors>(
  (ref) => ref.watch(themeProvider) ? NovaColors.light : NovaColors.dark,
);

/* ----------------------------------------------------------- active desk */

/// WHICH DESK the app is pointed at, remembered between launches.
///
/// There are two funded accounts at two firms. The web keeps this choice in
/// localStorage (lib/broker.ts, activeBroker) and every ticket opens on it.
/// The phone had no equivalent: `showQuickTrade` defaulted to BrokerId.ibkr
/// and not one call site passed anything else, so every ticket opened at IBKR
/// whatever row it came from — including a position held at E*TRADE, and
/// including the hours when IBKR is the desk that cannot trade.
class ActiveDeskCtl extends StateNotifier<BrokerId> {
  static const _key = 'nova_active_desk';

  ActiveDeskCtl() : super(BrokerId.ibkr) {
    _load();
  }

  Future<void> _load() async {
    final p = await SharedPreferences.getInstance();
    // The read is async, so the notifier can be gone by the time it lands —
    // and StateNotifier THROWS on a write after dispose rather than ignoring
    // it. Without this guard a provider torn down during launch takes the
    // app with it.
    if (!mounted) return;
    final saved = p.getString(_key);
    state = BrokerId.values.firstWhere(
      (b) => b.name == saved,
      orElse: () => BrokerId.ibkr,
    );
    // The API layer has no Ref to watch, so it reads this mirror instead.
    // Written here as well as in select() so a desk restored at launch is the
    // one the first call goes to.
    ActiveDesk.current = state;
  }

  /// Remember a desk. Called when the ticket's picker is used, so the next
  /// ticket opens where the last order went.
  Future<void> select(BrokerId desk) async {
    if (state == desk) return;
    state = desk;
    ActiveDesk.current = desk;
    final p = await SharedPreferences.getInstance();
    await p.setString(_key, desk.name);
  }
}

final activeDeskProvider = StateNotifierProvider<ActiveDeskCtl, BrokerId>(
  (ref) => ActiveDeskCtl(),
);

/* ------------------------------------------------------------------ auth */

/// The Supabase session, as auth-context.tsx exposes it.
final authProvider = StreamProvider<AuthState?>((ref) {
  return Supabase.instance.client.auth.onAuthStateChange;
});

final userProvider = Provider<User?>((ref) {
  // Watch the stream so a sign-in/out rebuilds everything that reads the user.
  ref.watch(authProvider);
  return Supabase.instance.client.auth.currentUser;
});

/// `isControlAccount` — the one account that owns the controls.
final isControlProvider = Provider<bool>((ref) {
  final email = ref.watch(userProvider)?.email?.toLowerCase();
  return email != null && email == ApiConfig.controlEmail.toLowerCase();
});

/* ------------------------------------------------- global trading switch */

/// `app_flags` in Supabase: any signed-in user may READ, only the control
/// account may WRITE — so a client can never flip their own switches.
Future<bool> _getFlag(String id) async {
  try {
    final row = await Supabase.instance.client
        .from('app_flags')
        .select('value')
        .eq('id', id)
        .maybeSingle();
    return row?['value'] == true;
  } catch (_) {
    return false; // fail closed for trading
  }
}

/// Flip a global switch. Only the control account's row-level policy lets this
/// through; for anyone else Supabase rejects it, which is the point.
Future<void> setFlag(String id, bool value) async {
  await Supabase.instance.client.from('app_flags').upsert({
    'id': id,
    'value': value,
    'updated_at': DateTime.now().toUtc().toIso8601String(),
  });
}

final tradingFlagProvider = pollerProvider<bool>(
  (ref) => _getFlag('trading_enabled'),
  interval: Poll.flags,
);

final maintenanceFlagProvider = pollerProvider<bool>(
  (ref) => _getFlag('maintenance'),
  interval: Poll.flags,
);

/// `useTradingAllowed` — the control account always trades; every other
/// account trades only while `trading_enabled` is ON.
final tradingAllowedProvider = Provider<bool>((ref) {
  if (ref.watch(isControlProvider)) return true;
  return ref.watch(tradingFlagProvider).data == true;
});

const tradingDisabledMessage =
    'Trading is switched off for this account. Contact the desk to enable it.';

/* ------------------------------------------------- TradeScope (public API) */

final tsAlertsProvider = pollerProvider<TsAlertsResponse>(
  (ref) => TsApi.alerts(),
  interval: Poll.alerts,
);

final tsQuotesProvider =
    pollerProvider<({String updated, String? session, List<TsQuote> quotes})>(
      (ref) => TsApi.quotes(),
      interval: Poll.tsQuotes,
    );

final tsBacktestProvider = pollerProvider<TsBacktest>(
  (ref) => TsApi.backtest(),
  interval: Poll.backtest,
);

final tsChartsProvider =
    pollerProvider<({String updated, List<TsIndex> indices})>(
      (ref) => TsApi.charts(),
      interval: Poll.charts,
    );

/// Quotes by symbol, from the scanner feed.
final tsQuoteBySymbolProvider = Provider<Map<String, TsQuote>>((ref) {
  final q = ref.watch(tsQuotesProvider).data?.quotes ?? const [];
  return {for (final x in q) x.symbol: x};
});

/// Which session the feed's prices belong to.
final feedSessionProvider = Provider<String?>((ref) {
  final q = ref.watch(tsQuotesProvider).data?.quotes ?? const [];
  for (final x in q) {
    if (x.session != null && x.session!.isNotEmpty) return x.session;
  }
  return null;
});

final extendedHoursProvider = Provider<bool>((ref) {
  final s = ref.watch(feedSessionProvider);
  return s == 'PRE' || s == 'POST';
});

/* ------------------------------------------------- broker (active desk) */
// These read THE SELECTED DESK, through the facade. They used to name Ibkr
// directly, so the desk picker changed only where a new ORDER went while
// every read — the order book, the balance, a chart, a search — still came
// from IBKR. The `all*` providers below report BOTH desks at once.

final authStatusProvider = pollerProvider<AuthStatus>(
  (ref) => Broker.authStatus(),
  interval: Poll.auth,
);

final brokerConnectedProvider = Provider<bool>(
  (ref) => ref.watch(authStatusProvider).data?.authenticated == true,
);

final positionsProvider = pollerProvider<List<Position>>(
  (ref) => Broker.positions(),
  interval: Poll.positions,
  retries: 0,
);

/* --------------------------------------------------- both desks at once */
// A screen that REPORTS shows every account; a screen that ACTS picks one.
// These mirror the web's multi-broker page set: positions, orders, portfolio
// and the alerts strip all read both desks, and one desk failing never blanks
// the other.

final allPositionsProvider = pollerProvider<AllPositions>(
  (ref) => getAllPositions(),
  interval: Poll.positions,
  retries: 0,
);

final allOrdersProvider = pollerProvider<AllOrders>(
  (ref) => getAllOrders(),
  interval: Poll.orders,
  retries: 0,
);

/// Both desks' recent fills, straight from the brokers.
///
/// Nothing reads this now — the pages that count money read
/// [allTimeHistoryProvider] instead, because a seven-day window makes a
/// realized total move on days when nothing was traded. Kept for a screen that
/// wants only what the brokers themselves are serving, with no archive behind
/// it.
final allTradesProvider = pollerProvider<AllTrades>(
  (ref) => getAllTrades(days: 7),
  interval: Poll.trades,
  retries: 0,
);

final allBalancesProvider = pollerProvider<AllBalances>(
  (ref) => getAllBalances(),
  interval: Poll.summary,
  retries: 0,
);

/// Every fill ever, at both desks: the saved archive merged with each
/// broker's live window. What the History page stands on.
///
/// Polled slowly on purpose. It reads the whole archive, which is paged, and
/// asks each broker for two years — a read worth doing when the page is open,
/// not every few seconds. Pull-to-refresh is the fast path.
final allTimeHistoryProvider = pollerProvider<AllTimeHistory>(
  (ref) => getAllTimeHistory(),
  interval: const Duration(minutes: 2),
  retries: 0,
);

/* --------------------------------------------- the E*TRADE desk, by name */

// Named rather than active-desk, because the Broker page shows a card per desk
// and each polls only itself: E*TRADE's token expiring overnight must not
// blank out IBKR beside it.

final etradeSessionProvider = pollerProvider<EtradeSession>(
  (ref) => Etrade.status(),
  interval: const Duration(seconds: 30),
  retries: 0,
);

final etradeSummaryProvider = pollerProvider<AccountSummary>(
  (ref) => Etrade.summary(),
  interval: Poll.summary,
  retries: 0,
);

final ordersProvider = pollerProvider<List<BrokerOrder>>(
  (ref) => Broker.orders(),
  interval: Poll.orders,
  retries: 0,
);

final summaryProvider = pollerProvider<AccountSummary>(
  (ref) => Broker.accountSummary(),
  interval: Poll.summary,
  retries: 0,
);

final tradesProvider = pollerProvider<List<Trade>>(
  (ref) => Broker.trades(days: 7),
  interval: Poll.trades,
  retries: 0,
);

/// Positions keyed by symbol, with zero-quantity lots dropped. A short is a
/// live position with real money at risk, so it is kept — filtering on `> 0`
/// used to hide it completely.
final positionBySymbolProvider = Provider<Map<String, Position>>((ref) {
  final list = ref.watch(positionsProvider).data ?? const <Position>[];
  return {for (final p in list.where((p) => p.quantity != 0)) p.symbol: p};
});

final ownedQtyProvider = Provider<Map<String, double>>((ref) {
  final byS = ref.watch(positionBySymbolProvider);
  return {for (final e in byS.entries) e.key: e.value.quantity};
});

/* ------------------------------------- the same symbol, at both desks ---- */

/// Every lot of a symbol, from BOTH desks, keyed by symbol.
///
/// One symbol can be held at IBKR and at E*TRADE at the same time, so this is
/// a LIST per symbol rather than one position. The total is what you own; the
/// lots are kept apart because a close order reaches one firm and may only
/// sell what that firm holds.
final allPositionBySymbolProvider =
    Provider<Map<String, List<Position>>>((ref) {
  final rows = ref.watch(allPositionsProvider).data?.rows ?? const <Position>[];
  final out = <String, List<Position>>{};
  for (final p in rows.where((p) => p.quantity != 0)) {
    out.putIfAbsent(p.symbol, () => []).add(p);
  }
  return out;
});

/// Signed quantity across every desk — "do I own this, and which way".
final ownedQtyAllProvider = Provider<Map<String, double>>((ref) {
  final byS = ref.watch(allPositionBySymbolProvider);
  return {
    for (final e in byS.entries)
      e.key: e.value.fold<double>(0, (n, p) => n + p.quantity),
  };
});

/// The desk holding the most of a symbol — where a one-tap close should land.
/// Null when nobody holds it, which leaves the ticket on the selected desk.
final deskForSymbolProvider = Provider<BrokerId? Function(String)>((ref) {
  final byS = ref.watch(allPositionBySymbolProvider);
  return (String symbol) {
    final lots = byS[symbol];
    if (lots == null || lots.isEmpty) return null;
    final sorted = [...lots]
      ..sort((a, b) => b.quantity.abs().compareTo(a.quantity.abs()));
    return sorted.first.desk;
  };
});

/// Held lots with P&L recomputed from the live price, so a card's "Now" and
/// its P&L can never contradict each other — both come from one number.
final allLivePositionsProvider =
    Provider<List<Position> Function(String)>((ref) {
  final byS = ref.watch(allPositionBySymbolProvider);
  final prices = ref.watch(priceBookProvider);
  return (String symbol) {
    final lots = byS[symbol];
    if (lots == null || lots.isEmpty) return const <Position>[];
    final live = prices(symbol);
    return [for (final p in lots) p.atPrice(live)];
  };
});

/// Live quotes for the whole universe — what the ticker and the scanner read.
final universeQuotesProvider = pollerProvider<List<Snapshot>>(
  (ref) => Broker.quotes(universeSymbols),
  interval: Poll.ibkrQuotes,
  retries: 1,
);

/// Live quotes for whatever set of symbols a screen is showing.
///
/// The symbol list travels in a notifier rather than in the provider key: on
/// the web it used to be part of the React Query key, which made every 20s
/// rescan a BRAND-NEW query — no data while it loaded and the timer restarting
/// from zero. Holding it here keeps the poll's cadence and its last result
/// while the list churns.
class DisplaySymbols extends StateNotifier<List<String>> {
  DisplaySymbols() : super(const []);

  void set(List<String> syms) {
    final next = syms.toSet().toList()..sort();
    if (!listEquals(next, state)) state = next;
  }
}

final displaySymbolsProvider =
    StateNotifierProvider<DisplaySymbols, List<String>>(
      (ref) => DisplaySymbols(),
    );

final displayQuotesProvider =
    StateNotifierProvider<Poller<List<Snapshot>>, Polled<List<Snapshot>>>((
      ref,
    ) {
      final p = Poller<List<Snapshot>>(
        fetch: () async {
          final syms = ref.read(displaySymbolsProvider);
          if (syms.isEmpty) return const <Snapshot>[];
          return Broker.quotes(syms);
        },
        interval: Poll.ibkrQuotes,
        retries: 1,
      );
      PollerRegistry.add(p);
      ref.onDispose(() => PollerRegistry.remove(p));
      return p;
    });

/// Persistent last-known IBKR price per symbol.
///
/// The brokerage session flaps (a snapshot 500s for a beat) and the displayed
/// symbol list changes as alerts rescan — either one blanks the quote list
/// momentarily, and WITHOUT persistence the cards snapped back to the stale
/// Yahoo price. Merge each fresh price in and never drop a known one, so a
/// card holds its last real price through the gap instead of reverting.
class LivePrices extends StateNotifier<Map<String, double>> {
  LivePrices() : super(const {});

  void merge(Iterable<Snapshot> snaps) {
    final next = {...state};
    var changed = false;
    for (final s in snaps) {
      if (s.last > 0 && next[s.symbol] != s.last) {
        next[s.symbol] = s.last;
        changed = true;
      }
    }
    if (changed) state = next;
  }
}

final livePricesProvider =
    StateNotifierProvider<LivePrices, Map<String, double>>(
      (ref) => LivePrices(),
    );

/// Consolidated-tape quotes for HELD symbols outside the scanner universe.
/// Only polled while the market is actually in pre/post: during regular hours
/// IBKR's last trade IS the truth and every held symbol is already in the
/// snapshot call, so this would be a third poll fetching a price nothing uses.
final adhocQuotesProvider =
    StateNotifierProvider<
      Poller<List<TsAdhocQuote>>,
      Polled<List<TsAdhocQuote>>
    >((ref) {
      final p = Poller<List<TsAdhocQuote>>(
        fetch: () async {
          // Held at EITHER desk. Reading the IBKR-only list meant an E*TRADE
          // holding never got a pre/post quote, so it kept the broker's stale
          // mark exactly when that mark is least trustworthy.
          final held = <String>{
            ...ref.read(positionBySymbolProvider).keys,
            ...?ref
                .read(allPositionsProvider)
                .data
                ?.rows
                .where((p) => p.quantity != 0)
                .map((p) => p.symbol),
          }.toList()..sort();
          if (held.isEmpty) return const <TsAdhocQuote>[];
          final extended = ref.read(extendedHoursProvider);
          final session = ref.read(feedSessionProvider);
          // If the feed is down we cannot tell the session, so keep it on as a
          // fallback rather than going blind.
          if (!extended && session != null) return const <TsAdhocQuote>[];
          return TsApi.symbolQuotes(held);
        },
        interval: Poll.adhoc,
        retries: 0,
      );
      PollerRegistry.add(p);
      ref.onDispose(() => PollerRegistry.remove(p));
      return p;
    });

/* --------------------------------------------------------- price resolver */

/// Best "current price" for a symbol, session-aware — the single function the
/// whole app prices off, ported from `livePrice` in routes/_app.alerts.tsx.
///
///  - REGULAR hours: IBKR's real-time last is the fresh, tradeable truth.
///  - PRE/POST: IBKR's LAST-TRADE goes stale in the thin after-hours book (few
///    trades, so an old print stays "last") and reads lower than the price
///    everyone sees elsewhere. The TradeScope pre/post price tracks the
///    consolidated tape, so prefer it there.
///
/// Falls back across sources so a card always has a number.
class PriceBook {
  final Map<String, TsQuote> _ts;
  final Map<String, TsAdhocQuote> _adhoc;
  final Map<String, double> _ibkr;

  const PriceBook(this._ts, this._adhoc, this._ibkr);

  double? call(String symbol) {
    final tsq = _ts[symbol];
    final adhoc = _adhoc[symbol];
    final session = tsq?.session ?? adhoc?.session;
    final extended = session == 'PRE' || session == 'POST';
    final consolidated = tsq?.price ?? adhoc?.price;
    final ibkr = _ibkr[symbol];
    final picked = extended ? (consolidated ?? ibkr) : (ibkr ?? consolidated);
    return (picked != null && picked > 0) ? picked : null;
  }

  /// The scanner feed's price alone — the one the WORKING gate is judged on,
  /// matching `nowPrice` on the web.
  double? feed(String symbol) {
    final p = _ts[symbol]?.price;
    return (p != null && p > 0) ? p : null;
  }
}

final priceBookProvider = Provider<PriceBook>((ref) {
  final ts = ref.watch(tsQuoteBySymbolProvider);
  final adhocList =
      ref.watch(adhocQuotesProvider).data ?? const <TsAdhocQuote>[];
  final adhoc = {
    for (final q in adhocList.where((q) => (q.price ?? 0) > 0)) q.symbol: q,
  };
  final ibkr = ref.watch(livePricesProvider);
  return PriceBook(ts, adhoc, ibkr);
});

/// A held position with its P&L recomputed from the live price, so a card's
/// "Now" and its P&L can never contradict each other.
final livePositionProvider = Provider<Position? Function(String)>((ref) {
  final byS = ref.watch(positionBySymbolProvider);
  final prices = ref.watch(priceBookProvider);
  return (String symbol) {
    final pos = byS[symbol];
    if (pos == null) return null;
    return pos.atPrice(prices(symbol));
  };
});

/* ---------------------------------------------------------- auth actions */

class AuthActions {
  const AuthActions();

  Future<void> signIn(String email, String password) async {
    await Supabase.instance.client.auth.signInWithPassword(
      email: email.trim(),
      password: password,
    );
  }

  Future<void> signOut() async {
    await Supabase.instance.client.auth.signOut();
    // The brokerage session belongs to the gateway, not to us, but the cookie
    // in this jar is this device's half of it — drop it so the next person to
    // sign in here does not inherit a live trading session.
    await Ibkr.clearCookies();
    Ibkr.stopKeepalive();
  }
}

final authActionsProvider = Provider<AuthActions>((ref) => const AuthActions());

/* ------------------------------------------------------- session banner */

/// What the session strip under the nav should say, if anything.
/// Mirrors components/SessionBanner.tsx: it speaks up only when the broker
/// session needs attention, and says nothing at all when everything is fine.
enum SessionNotice { none, expired, waking }

final sessionNoticeProvider = Provider<SessionNotice>((ref) {
  final st = ref.watch(authStatusProvider);
  if (st.data == null) return SessionNotice.none; // not asked yet
  if (st.data!.authenticated) return SessionNotice.none;
  if (st.data!.connected) return SessionNotice.waking;
  return SessionNotice.expired;
});
