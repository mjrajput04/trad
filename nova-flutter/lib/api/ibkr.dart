import 'dart:async';
import 'dart:convert';

import 'package:cookie_jar/cookie_jar.dart';
import 'package:dio/dio.dart';
import 'package:dio_cookie_manager/dio_cookie_manager.dart';
import 'package:flutter/foundation.dart';
import 'package:path_provider/path_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../models/broker.dart';
import '../models/options.dart';
import '../util/format.dart';
import 'config.dart';

/// IBKR Client Portal Gateway API layer — a port of lib/api/ibkr.ts.
///
/// On the web the browser carries the gateway's session cookie automatically.
/// Here the cookie jar is ours: the user signs in on the gateway's own HTML
/// page inside an in-app browser, and [adoptCookies] copies what that page set
/// into this jar, after which every call below is authenticated exactly as the
/// site's are.
class Ibkr {
  Ibkr._();

  static late final Dio _dio;
  static late final PersistCookieJar _jar;
  static bool _ready = false;

  /// Must run before any call. The jar is persisted, so a session that is
  /// still alive on the gateway survives an app restart.
  static Future<void> init() async {
    if (_ready) return;
    final dir = await getApplicationSupportDirectory();
    _jar = PersistCookieJar(
      ignoreExpires: false,
      storage: FileStorage('${dir.path}/.nova-cookies/'),
    );
    _dio = Dio(BaseOptions(
      baseUrl: ApiConfig.gatewayApi,
      connectTimeout: const Duration(seconds: 20),
      receiveTimeout: const Duration(seconds: 30),
      // The gateway answers 401 for "no session" and 400 for "brokerage not
      // primed yet". Both are states this layer handles, not transport errors,
      // so let them through as responses.
      validateStatus: (s) => s != null && s < 500,
      responseType: ResponseType.json,
      headers: const {'accept': 'application/json'},
    ));
    _dio.interceptors.add(CookieManager(_jar));
    _ready = true;
  }

  static PersistCookieJar get jar => _jar;

  /// Copy cookies the in-app login page set on the gateway host into our jar.
  static Future<void> adoptCookies(List<Cookie> cookies) async {
    if (cookies.isEmpty) return;
    await _jar.saveFromResponse(Uri.parse(ApiConfig.gateway), cookies);
    _resetSessionState();
  }

  static Future<void> clearCookies() async {
    await _jar.deleteAll();
    _resetSessionState();
  }

  /// Does the jar hold anything at all for the gateway? Used to tell
  /// "never signed in" from "signed in and expired".
  static Future<bool> hasCookies() async {
    final c = await _jar.loadForRequest(Uri.parse(ApiConfig.gateway));
    return c.isNotEmpty;
  }

  // -------------------------------------------------------------- transport

  static Future<Response<dynamic>> _raw(
    String path, {
    String method = 'GET',
    Object? body,
  }) {
    return _dio.request<dynamic>(
      path,
      data: body,
      options: Options(
        method: method,
        contentType: body != null ? Headers.jsonContentType : null,
      ),
    );
  }

  /// A call that must have come back OK, with one re-bootstrap on a 401 — the
  /// same contract the web layer's `ibkr()` helper offers.
  static Future<T> _call<T>(String path, {String method = 'GET', Object? body}) async {
    var res = await _raw(path, method: method, body: body);
    if (res.statusCode == 401) {
      if (await ensureSession(force: true)) {
        res = await _raw(path, method: method, body: body);
      }
    }
    if (res.statusCode == null || res.statusCode! >= 400) {
      throw IbkrException(res.statusCode ?? 0, path, res.data);
    }
    return res.data as T;
  }

  static List<Map<String, dynamic>> _listOf(dynamic v) => ((v as List?) ?? const [])
      .whereType<Map>()
      .map((e) => Map<String, dynamic>.from(e))
      .toList(growable: false);

  // ------------------------------------------------------------- account id

  /// Pinned by config when set (the owner's build); otherwise adopted from
  /// /iserver/accounts, i.e. "whoever logged into THIS gateway".
  static String _account = ApiConfig.ibkrAccountId;

  static String get account => _account;
  static set account(String id) {
    if (id.isNotEmpty) _account = id;
  }

  static void _adoptDetectedAccount(dynamic j) {
    if (ApiConfig.ibkrAccountId.isNotEmpty) return; // pinned
    if (j is Map) {
      final sel = j['selectedAccount'];
      if (sel is String && sel.isNotEmpty) {
        _account = sel;
        return;
      }
      final accounts = j['accounts'];
      if (accounts is List && accounts.isNotEmpty) _account = accounts.first.toString();
    }
  }

  // ---------------------------------------------------------- session

  static bool _brokerageReady = false;
  static Future<void>? _brokeragePromise;
  static bool _reauthTried = false;
  static Future<bool>? _sessionPromise;
  static int _lastForcedBootstrapAt = 0;
  static int _lastAuthOkAt = 0;

  static void _resetSessionState() {
    _brokerageReady = false;
    _brokeragePromise = null;
    _reauthTried = false;
    _sessionPromise = null;
    _lastAuthOkAt = 0;
    _subscribed.clear();
  }

  /// IBKR CP has two subsystems that each need a one-time init call:
  ///   /iserver/accounts   — REQUIRED before any /iserver/* market-data call.
  ///                         Skip it and the gateway returns 400 on snapshot
  ///                         and history even for a fully authenticated
  ///                         session. This must run regardless of what
  ///                         /iserver/auth/status reports, because that flag
  ///                         can lag behind a working SSO session.
  ///   /portfolio/accounts — primes /portfolio/* (summary, positions).
  static Future<void> _initBrokerage() async {
    if (_brokerageReady) return;
    _brokeragePromise ??= () async {
      try {
        var r = await _raw('/iserver/accounts');
        // After an SSO login the /portfolio/* session works, but the iserver
        // (trading + market-data) session is often NOT live yet. ssodh/init
        // with compete:true creates or takes over the brokerage session, then
        // reauthenticate + tickle bring the market-data bridge up. It comes up
        // asynchronously, so poll until /iserver/accounts succeeds.
        if (r.statusCode != 200 && !_reauthTried) {
          _reauthTried = true;
          await _raw('/iserver/auth/ssodh/init',
                  method: 'POST', body: {'publish': true, 'compete': true})
              .catchError((_) => Response(requestOptions: RequestOptions(path: '')));
          await _raw('/iserver/reauthenticate', method: 'POST')
              .catchError((_) => Response(requestOptions: RequestOptions(path: '')));
          for (var i = 0; i < 6 && r.statusCode != 200; i++) {
            await Future<void>.delayed(const Duration(seconds: 2));
            await _raw('/tickle', method: 'POST')
                .catchError((_) => Response(requestOptions: RequestOptions(path: '')));
            r = await _raw('/iserver/accounts');
          }
        }
        // best-effort prime of the portfolio subsystem
        unawaited(_raw('/portfolio/accounts').catchError(
            (_) => Response(requestOptions: RequestOptions(path: ''))));
        if (r.statusCode == 200) {
          _brokerageReady = true;
          _adoptDetectedAccount(r.data);
        }
      } catch (_) {
        /* retried on the next call */
      }
    }();
    await _brokeragePromise;
    _brokeragePromise = null; // allow a retry next call if it didn't take
  }

  static Future<bool> _bootstrapSession() async {
    try {
      final res = await _raw('/iserver/auth/status', method: 'POST');
      if (res.statusCode == 200 && res.data is Map) {
        final st = AuthStatus.fromJson(Map<String, dynamic>.from(res.data as Map));
        if (st.authenticated) {
          await _initBrokerage();
          return true;
        }
        // Session exists but idle → try to re-activate it in place.
        if (st.connected) {
          final init = await _raw('/iserver/auth/ssodh/init',
              method: 'POST', body: {'publish': true, 'compete': true});
          if (init.statusCode == 200 && init.data is Map) {
            if ((init.data as Map)['authenticated'] == true) {
              await _initBrokerage();
              return true;
            }
          }
        }
      }
    } catch (_) {
      /* fall through */
    }
    return false;
  }

  /// Make sure we have an authenticated brokerage session.
  static Future<bool> ensureSession({bool force = false}) async {
    if (force) {
      // FLAP GUARD: with several pollers running, ONE transient 401 used to
      // force an ssodh/init — which itself bounces the session for a moment
      // and 401s every other in-flight call, which then also forced a
      // re-init. Allow at most one forced re-bootstrap a minute.
      final now = DateTime.now().millisecondsSinceEpoch;
      if (now - _lastForcedBootstrapAt < 60000) {
        if (_sessionPromise != null) return _sessionPromise!;
        // no bootstrap in flight — fall through as a NON-forced ensure
      } else {
        _lastForcedBootstrapAt = now;
        _sessionPromise = null;
        _brokerageReady = false;
        _brokeragePromise = null;
        _reauthTried = false;
      }
    }
    _sessionPromise ??= _bootstrapSession();
    final ok = await _sessionPromise!;
    if (!ok) _sessionPromise = null; // allow a retry on the next call
    return ok;
  }

  /// Keepalive ping. The gateway drops idle sessions after a few minutes.
  static Future<void> tickle() async {
    final res = await _raw('/tickle', method: 'POST');
    if (res.statusCode != 200) throw IbkrException(res.statusCode ?? 0, '/tickle', res.data);
  }

  static Timer? _keepalive;
  static int _tickleFails = 0;

  /// Tickle, and if the session went idle anyway, revive it in place so the
  /// user never has to tap reconnect. Two strikes before reviving — a single
  /// dropped tickle is normal noise.
  static Future<void> _pingOrRevive(VoidCallback? onRevived) async {
    try {
      await tickle();
      _tickleFails = 0;
    } catch (_) {
      _tickleFails++;
      if (_tickleFails < 2) return;
      final ok = await ensureSession(force: true).catchError((_) => false);
      if (ok) {
        _tickleFails = 0;
        onRevived?.call();
      }
    }
  }

  /// Start a background tickle every 60s. Safe to call more than once.
  static void startKeepalive({VoidCallback? onRevived}) {
    _keepalive?.cancel();
    _keepalive = Timer.periodic(
      const Duration(seconds: 60),
      (_) => _pingOrRevive(onRevived),
    );
  }

  /// Called when the app returns to the foreground: Android suspends timers
  /// while backgrounded, so ping immediately instead of waiting a minute.
  static Future<void> onResumed({VoidCallback? onRevived}) => _pingOrRevive(onRevived);

  static void stopKeepalive() {
    _keepalive?.cancel();
    _keepalive = null;
  }

  /// STICKY STATUS: during an ssodh/init the gateway reports unauthenticated
  /// for a few seconds even though the session is fine, which flips the whole
  /// UI red. Hold the last-known-good status through short blips; a REAL
  /// logout persists past the window and shows red ~90s later.
  static Future<AuthStatus> authStatus() async {
    final sticky = DateTime.now().millisecondsSinceEpoch - _lastAuthOkAt < 90000;
    AuthStatus? st;
    try {
      final res = await _raw('/iserver/auth/status', method: 'POST');
      if (res.statusCode == 200 && res.data is Map) {
        st = AuthStatus.fromJson(Map<String, dynamic>.from(res.data as Map));
      }
    } catch (_) {
      /* treated as unknown below */
    }
    if (st != null && st.authenticated) {
      _lastAuthOkAt = DateTime.now().millisecondsSinceEpoch;
      unawaited(_initBrokerage());
      return st;
    }
    if (sticky) {
      return AuthStatus(
        authenticated: true,
        connected: st?.connected ?? true,
        competing: st?.competing ?? false,
      );
    }
    return st ?? const AuthStatus();
  }

  // --------------------------------------------------------------- conids

  static final Map<String, int> _conidCache = {};

  /// Bulk-resolve symbols to their US-listing conid via /trsrv/stocks.
  static Future<Map<String, int>> resolveConids(List<String> symbols) async {
    final unique = {...symbols.map((s) => s.toUpperCase())}.toList();
    final missing = unique.where((s) => !_conidCache.containsKey(s)).toList();

    if (missing.isNotEmpty) {
      try {
        final data = await _call<Map<String, dynamic>>(
          '/trsrv/stocks?symbols=${Uri.encodeComponent(missing.join(','))}',
        );
        for (final sym in missing) {
          for (final entry in _listOf(data[sym])) {
            final contracts = _listOf(entry['contracts']);
            final us = contracts.where((c) => c['isUS'] == true).toList();
            if (us.isNotEmpty && parseNum(us.first['conid']) > 0) {
              _conidCache[sym] = parseNum(us.first['conid']).toInt();
              break;
            }
          }
        }
      } catch (e) {
        debugPrint('conid bulk resolve failed: $e');
      }
    }

    return {
      for (final sym in unique)
        if (_conidCache[sym] != null) sym: _conidCache[sym]!,
    };
  }

  /// Resolve one symbol; falls back to /iserver/secdef/search.
  static Future<int?> conidOf(String symbol) async {
    final sym = symbol.toUpperCase();
    if (_conidCache[sym] != null) return _conidCache[sym];
    final bulk = await resolveConids([sym]);
    if (bulk[sym] != null) return bulk[sym];
    try {
      final search = await _call<dynamic>(
        '/iserver/secdef/search?symbol=${Uri.encodeComponent(sym)}&name=false&secType=STK',
      );
      for (final r in _listOf(search)) {
        if ((r['symbol'] ?? '').toString().toUpperCase() == sym && parseNum(r['conid']) > 0) {
          final id = parseNum(r['conid']).toInt();
          _conidCache[sym] = id;
          return id;
        }
      }
    } catch (e) {
      debugPrint('secdef search failed for $sym: $e');
    }
    return null;
  }

  // US primary listing exchanges — keeps search results to instruments the app
  // can actually trade and quote (avoids foreign dupes).
  static final _usExchanges =
      RegExp(r'\b(NASDAQ|NYSE|ARCA|AMEX|BATS|IEX|PINK|NMS|NYSENAT)\b', caseSensitive: false);

  /// Free-text search for US symbols and companies.
  static Future<List<({int conid, String symbol, String name, String exchange})>>
      searchSymbols(String query) async {
    final results = await _call<dynamic>(
      '/iserver/secdef/search?symbol=${Uri.encodeComponent(query)}&name=true&secType=STK',
    );
    return _listOf(results)
        .where((r) => parseNum(r['conid']) > 0)
        .map((r) {
          final header = (r['companyHeader'] ?? '').toString();
          final m = RegExp(r'\(([^)]+)\)\s*$').firstMatch(header);
          return (
            conid: parseNum(r['conid']).toInt(),
            symbol: (r['symbol'] ?? '').toString(),
            name: (r['companyName'] ?? r['companyHeader'] ?? r['symbol'] ?? '').toString(),
            exchange: m?.group(1) ?? '',
          );
        })
        // Keep only US-listed matches (or ones with no exchange tag, e.g.
        // exact ticker hits), so a US ticker never resolves to a foreign one.
        .where((r) => r.exchange.isEmpty || _usExchanges.hasMatch(r.exchange))
        .toList(growable: false);
  }

  // -------------------------------------------------------------- account

  static Future<AccountSummary> accountSummary() async {
    final data = await _call<Map<String, dynamic>>('/portfolio/$_account/summary');
    return AccountSummary.fromIbkr(data);
  }

  static int _lastPosInvalidateAt = 0;

  static Future<List<Position>> positions() async {
    // The gateway CACHES /portfolio positions — a limit order that fills
    // minutes after placement kept showing the stale lot. Refresh at most once
    // a minute so fills propagate quickly.
    final now = DateTime.now().millisecondsSinceEpoch;
    if (now - _lastPosInvalidateAt > 60000) {
      _lastPosInvalidateAt = now;
      await invalidatePositionsCache();
    }
    // The endpoint pages 30 positions at a time; walk until one is short.
    final raw = <Map<String, dynamic>>[];
    for (var page = 0; page < 20; page++) {
      final chunk = _listOf(await _call<dynamic>('/portfolio/$_account/positions/$page'));
      if (chunk.isEmpty) break;
      raw.addAll(chunk);
      if (chunk.length < 30) break;
    }
    return raw
        .where((p) => parseNum(p['position']) != 0)
        .map(Position.fromIbkr)
        .toList(growable: false);
  }

  /// The gateway caches /portfolio positions; call this after trading.
  static Future<void> invalidatePositionsCache() async {
    try {
      await _raw('/portfolio/$_account/positions/invalidate', method: 'POST');
    } catch (_) {
      /* non-fatal — data is just up to ~1 min stale */
    }
  }

  // --------------------------------------------------------------- orders

  static Future<List<BrokerOrder>> orders() async {
    final data = await _call<Map<String, dynamic>>('/iserver/account/orders');
    return _listOf(data['orders']).map(BrokerOrder.fromIbkr).toList(growable: false);
  }

  /// IBKR's executions endpoint only reaches back about a week whatever is
  /// asked of it, so the request is clamped rather than silently truncated.
  static const _tradeDaysMax = 7;

  static Future<List<Trade>> trades({int days = 6}) async {
    final data = await _call<dynamic>(
      '/iserver/account/trades?days=${days > _tradeDaysMax ? _tradeDaysMax : days}',
    );
    return _listOf(data).map(Trade.fromIbkr).toList(growable: false);
  }

  static Future<void> cancelOrder(String orderId) async {
    await _call<dynamic>('/iserver/account/$_account/order/$orderId', method: 'DELETE');
  }

  /// The gateway answers order submissions with one or more confirmation
  /// questions ("You are about to place a market order…", price-cap warnings).
  /// Each must be confirmed via /iserver/reply/{id} or the order is silently
  /// dropped — without this loop NOTHING ever reaches IBKR.
  static Future<({String orderId, String status})> _submit(
    List<Map<String, dynamic>> orders,
  ) async {
    dynamic response =
        await _call<dynamic>('/iserver/account/$_account/orders',
            method: 'POST', body: {'orders': orders});

    for (var i = 0; i < 8; i++) {
      final first = response is List
          ? (response.isEmpty ? null : response.first)
          : response;
      if (first == null) throw Exception('Empty response from IBKR order endpoint');
      final m = Map<String, dynamic>.from(first as Map);

      if (m['order_id'] != null) {
        return (
          orderId: m['order_id'].toString(),
          status: (m['order_status'] ?? 'Submitted').toString(),
        );
      }
      if (m['error'] != null) throw Exception(m['error'].toString());
      if (m['id'] != null) {
        // Confirmation question → answer yes and re-inspect.
        response = await _call<dynamic>('/iserver/reply/${m['id']}',
            method: 'POST', body: {'confirmed': true});
        continue;
      }
      throw Exception('Unexpected IBKR order response: ${m.toString()}');
    }
    throw Exception('Order not confirmed after 8 attempts');
  }

  static Future<List<BrokerOrder>> _ordersOrEmpty() async {
    try {
      return await orders();
    } catch (_) {
      return const <BrokerOrder>[];
    }
  }

  /// Wait for an order to actually show up in the real order book.
  ///
  /// The gateway has ACKed and still dropped an order before (a dead bridge,
  /// with live money on it), so an ACK alone is not proof. Returns the
  /// broker's own status string, or null if it never appeared.
  static Future<String?> verifyOrderLive(String orderId, {int tries = 6}) async {
    for (var i = 0; i < tries; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 1500));
      final list = await _ordersOrEmpty();
      for (final o in list) {
        if (o.orderId == orderId) return o.rawStatus;
      }
    }
    return null;
  }

  /// Cancel every WORKING order matching the symbol and/or conid.
  ///
  /// Crucial before manually closing a position: leftover GTC bracket children
  /// (stop / take-profit) stay live at IBKR after the position is flat and
  /// would execute later — flipping the account into an unintended short.
  static Future<int> cancelWorkingOrders({String? symbol, int? conid}) async {
    final list = await _ordersOrEmpty();
    final targets = list.where((o) =>
        o.status == 'Working' &&
        ((conid != null && o.conid == conid) ||
            (symbol != null && o.symbol.toUpperCase() == symbol.toUpperCase())));
    var cancelled = 0;
    for (final o in targets) {
      try {
        await cancelOrder(o.orderId);
        cancelled++;
      } catch (_) {
        // keep going — closing the position matters more
      }
    }
    return cancelled;
  }

  /// Place an order, with an optional bracket. `orderType` is one of
  /// MKT | LMT | STP | MIT (market-if-touched).
  static Future<({String orderId, String status})> placeOrder({
    required String symbol,
    int? conid,
    required String side,
    required double quantity,
    required String orderType,
    double? price,
    double? stopLoss,
    double? trailingStopPct,
    double? takeProfit,
    String tif = 'DAY',
    bool outsideRth = false,
  }) async {
    final id = conid ?? await conidOf(symbol);
    if (id == null) throw Exception('Could not resolve a contract for $symbol');

    final parentRef = 'nova-${DateTime.now().millisecondsSinceEpoch}';
    final parent = <String, dynamic>{
      'acctId': _account,
      'conid': id,
      'orderType': orderType == 'MIT' ? 'MIT' : orderType,
      'side': side,
      'quantity': quantity,
      'tif': orderType == 'MKT' ? 'DAY' : tif,
      'cOID': parentRef,
      'outsideRTH': outsideRth,
      if (orderType == 'LMT' && price != null) 'price': price,
      if ((orderType == 'STP' || orderType == 'MIT') && price != null) 'auxPrice': price,
    };

    final out = <Map<String, dynamic>>[parent];
    final exit = side == 'BUY' ? 'SELL' : 'BUY';

    if (trailingStopPct != null && trailingStopPct > 0) {
      out.add({
        'acctId': _account,
        'conid': id,
        'orderType': 'TRAILLMT',
        'side': exit,
        'quantity': quantity,
        'tif': 'GTC',
        'trailingAmt': trailingStopPct,
        'trailingType': '%',
        'parentId': parentRef,
      });
    } else if (stopLoss != null && stopLoss > 0) {
      out.add({
        'acctId': _account,
        'conid': id,
        'orderType': 'STP',
        'side': exit,
        'quantity': quantity,
        'tif': 'GTC',
        'auxPrice': stopLoss,
        'parentId': parentRef,
      });
    }

    if (takeProfit != null && takeProfit > 0) {
      out.add({
        'acctId': _account,
        'conid': id,
        'orderType': 'LMT',
        'side': exit,
        'quantity': quantity,
        'tif': 'GTC',
        'price': takeProfit,
        'parentId': parentRef,
        // An entry placed outside RTH lets its take-profit fill outside RTH
        // too (IBKR 23x5: 9 PM – 8 PM ET). The STP / TRAIL leg above keeps
        // IBKR's default of triggering in regular hours only: a stop firing
        // into a thin night book can fill far away.
        if (outsideRth) 'outsideRTH': true,
      });
    }

    final result = await _submit(out);
    await invalidatePositionsCache();
    return result;
  }

  /// Close a position at market: sell a long, buy back a short.
  static Future<({String orderId, String status})> closePosition(
    int conid,
    double quantity,
  ) async {
    if (quantity == 0) throw Exception('Nothing to close');
    // Kill any working orders on this contract first, or a leftover GTC
    // bracket child fires after the position is flat and opens a new one.
    try {
      await cancelWorkingOrders(conid: conid);
    } catch (_) {
      /* closing the position matters more */
    }
    final result = await _submit([
      {
        'acctId': _account,
        'conid': conid,
        'orderType': 'MKT',
        'side': quantity > 0 ? 'SELL' : 'BUY',
        'quantity': quantity.abs(),
        'tif': 'DAY',
      }
    ]);
    await invalidatePositionsCache();
    return result;
  }

  /// Where a trailing stop would first sit, and whether that locks in a
  /// profit.
  ///
  /// A trail is quoted as a percent off the CURRENT price, which says nothing
  /// about the entry — so a 5% trail on a position up 2% puts the first stop
  /// three percent below what was paid, and the thing sold as protecting a
  /// profit would bank a loss. Worth knowing before the order goes in.
  static ({double stop, double locked, bool locksProfit, double maxSafePct})
      trailPreview(double entry, double last, double quantity, double trailPct) {
    final long = quantity > 0;
    final stop = long ? last * (1 - trailPct / 100) : last * (1 + trailPct / 100);
    final locked = (long ? stop - entry : entry - stop) * quantity.abs();
    // The widest trail whose first stop still sits at breakeven. Negative when
    // the position is under water, where no trail can lock anything in.
    final maxSafePct =
        last > 0 ? ((long ? last - entry : entry - last) / last) * 100 : 0.0;
    return (stop: stop, locked: locked, locksProfit: locked > 0, maxSafePct: maxSafePct);
  }

  /// Put a broker-held trailing stop on a position that is already open.
  ///
  /// TRAIL by percent, GTC, on the closing side. Broker-held matters: IBKR
  /// tracks the high-water mark itself, so the stop survives this app, this
  /// phone and the night, which a watcher of ours would not.
  static Future<({String orderId, String status})> protectPosition(
    int conid,
    double quantity,
    double trailPct,
  ) async {
    if (quantity == 0) throw Exception('Nothing to protect');
    if (!(trailPct > 0)) throw Exception('Trail percent must be greater than zero');
    if (_account.isEmpty) {
      throw Exception(
          'IBKR account not detected yet — log in to the gateway, then retry.');
    }
    // One protective order per position: a leftover stop beside this one would
    // be a second live exit for the same holding.
    try {
      await cancelWorkingOrders(conid: conid);
    } catch (_) {
      /* the protective order matters more */
    }
    final result = await _submit([
      {
        'acctId': _account,
        'conid': conid,
        'orderType': 'TRAIL',
        'side': quantity > 0 ? 'SELL' : 'BUY',
        'quantity': quantity.abs(),
        'trailingAmt': trailPct,
        'trailingType': '%',
        'tif': 'GTC',
      }
    ]);
    await invalidatePositionsCache();
    return result;
  }

  // ---------------------------------------------------------- market data

  // 31 last, 55 symbol, 70 high, 71 low, 82 change, 83 change %, 84 bid,
  // 86 ask, 87 volume (formatted), 7295 open, 7741 prior close, 7762 volume.
  static const _snapshotFields = '31,55,70,71,82,83,84,86,87,7295,7741,7762';
  static final Set<int> _subscribed = {};

  static Future<List<Snapshot>> snapshot(List<int> conids) async {
    if (conids.isEmpty) return const [];
    final fresh = conids.where((id) => !_subscribed.contains(id)).toList();

    if (fresh.isNotEmpty) {
      // The first call only opens the subscription; data arrives on the next.
      try {
        await _call<dynamic>(
          '/iserver/marketdata/snapshot?conids=${fresh.join(',')}&fields=$_snapshotFields',
        );
      } catch (_) {
        /* subscription attempt is best-effort */
      }
      _subscribed.addAll(fresh);
      await Future<void>.delayed(const Duration(milliseconds: 600));
    }

    try {
      final data = await _call<dynamic>(
        '/iserver/marketdata/snapshot?conids=${conids.join(',')}&fields=$_snapshotFields',
      );
      return _listOf(data).map(Snapshot.fromIbkr).toList(growable: false);
    } catch (e) {
      debugPrint('Market snapshot failed: $e');
      return const [];
    }
  }

  /// Live quotes for a list of symbols (conids resolved automatically).
  static Future<List<Snapshot>> quotes(List<String> symbols) async {
    final map = await resolveConids(symbols);
    if (map.isEmpty) return const [];
    final bySymbol = {for (final e in map.entries) e.value: e.key};
    final snaps = await snapshot(map.values.toList());
    return snaps
        .map((s) => s.withSymbol(bySymbol[s.conid] ?? s.symbol))
        .toList(growable: false);
  }

  static Future<List<ChartBar>> chart(
    int conid, {
    String period = '1d',
    String bar = '5min',
  }) async {
    try {
      final data = await _call<Map<String, dynamic>>(
        '/iserver/marketdata/history?conid=$conid&period=$period&bar=$bar&outsideRth=false',
      );
      return _listOf(data['data']).map(ChartBar.fromIbkr).toList(growable: false);
    } catch (e) {
      debugPrint('Chart data failed: $e');
      return const [];
    }
  }

  // -------------------------------------------------- options (F&O chain)

  /// Underlying conid + available option months for a stock/ETF symbol.
  static Future<OptionMeta?> optionMeta(String symbol) async {
    final res = await _call<List<dynamic>>(
      '/iserver/secdef/search?symbol=${Uri.encodeComponent(symbol.trim().toUpperCase())}',
    );
    Map<String, dynamic>? row;
    for (final r in _listOf(res)) {
      final conid = (r['conid'] is num)
          ? (r['conid'] as num).toInt()
          : int.tryParse('${r['conid']}') ?? 0;
      final sections = _listOf(r['sections']);
      if (conid > 0 && sections.any((s) => s['secType'] == 'OPT')) {
        row = r;
        break;
      }
    }
    if (row == null) return null;
    final sec = _listOf(row['sections']).firstWhere(
      (s) => s['secType'] == 'OPT',
      orElse: () => const <String, dynamic>{},
    );
    final raw = sec['months'];
    final months = raw is String
        ? raw.split(';').where((m) => m.isNotEmpty).toList()
        : <String>[];
    return OptionMeta(
      conid: (row['conid'] is num)
          ? (row['conid'] as num).toInt()
          : int.tryParse('${row['conid']}') ?? 0,
      months: months,
    );
  }

  static Future<List<OptionContract>> _optionInfo(
    int underlying,
    String month,
    String right,
    double strike,
  ) async {
    final res = await _call<dynamic>(
      '/iserver/secdef/info?conid=$underlying&sectype=OPT&month=$month'
      '&exchange=SMART&strike=$strike&right=$right',
    );
    final arr = res is List ? _listOf(res) : (res == null ? const <Map<String, dynamic>>[] : [Map<String, dynamic>.from(res as Map)]);
    return arr
        .where((o) => ((o['conid'] as num?)?.toInt() ?? 0) > 0)
        .map((o) => OptionContract.fromIbkr(o, right, strike))
        .toList(growable: false);
  }

  // Contract ids for a given (underlying, month, strike, right) are stable for
  // the life of the listing, so the resolved conids are cached per
  // (underlying:month). That is what makes the chain slow on first open — one
  // /secdef/info round-trip per strike x right — but instant on every re-open,
  // the cache surviving a restart.
  static const _optChainKey = 'nova_optchain_v1';
  static const _optChainTtl = Duration(hours: 12);
  static final Map<String, ({int ts, Map<String, List<OptionContract>> byStrike})>
      _optChainMem = {};
  static Map<String, dynamic>? _optChainDisk;

  static Future<Map<String, dynamic>> _optChainFile() async {
    if (_optChainDisk != null) return _optChainDisk!;
    try {
      final prefs = await SharedPreferences.getInstance();
      final raw = prefs.getString(_optChainKey);
      _optChainDisk = raw == null
          ? <String, dynamic>{}
          : Map<String, dynamic>.from(jsonDecode(raw) as Map);
    } catch (_) {
      _optChainDisk = <String, dynamic>{}; // corrupt cache — ignore
    }
    return _optChainDisk!;
  }

  static Future<({int ts, Map<String, List<OptionContract>> byStrike})?>
      _loadOptChain(String key) async {
    final mem = _optChainMem[key];
    bool fresh(int ts) =>
        DateTime.now().millisecondsSinceEpoch - ts < _optChainTtl.inMilliseconds;
    if (mem != null) return fresh(mem.ts) ? mem : null;
    final all = await _optChainFile();
    final e = all[key];
    if (e is! Map) return null;
    final ts = (e['ts'] as num?)?.toInt() ?? 0;
    if (!fresh(ts)) return null;
    final byStrike = <String, List<OptionContract>>{};
    for (final entry in Map<String, dynamic>.from(e['byStrike'] as Map? ?? {}).entries) {
      byStrike[entry.key] = (entry.value as List? ?? const [])
          .whereType<Map>()
          .map((m) => OptionContract.fromJson(Map<String, dynamic>.from(m)))
          .toList();
    }
    final loaded = (ts: ts, byStrike: byStrike);
    _optChainMem[key] = loaded;
    return loaded;
  }

  static Future<void> _saveOptChain(
    String key,
    Map<String, List<OptionContract>> byStrike,
  ) async {
    final ts = DateTime.now().millisecondsSinceEpoch;
    _optChainMem[key] = (ts: ts, byStrike: byStrike);
    try {
      final all = await _optChainFile();
      all[key] = {
        'ts': ts,
        'byStrike': {
          for (final e in byStrike.entries)
            e.key: e.value.map((c) => c.toJson()).toList(),
        },
      };
      // Keep only the 20 most-recent underlyings so the cache cannot grow
      // without bound.
      final keys = all.keys.toList()
        ..sort((a, b) {
          final ta = ((all[b] as Map?)?['ts'] as num?)?.toInt() ?? 0;
          final tb = ((all[a] as Map?)?['ts'] as num?)?.toInt() ?? 0;
          return ta.compareTo(tb);
        });
      final pruned = <String, dynamic>{
        for (final k in keys.take(20)) k: all[k],
      };
      _optChainDisk = pruned;
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_optChainKey, jsonEncode(pruned));
    } catch (_) {
      // out of space — the in-memory copy still serves this session
    }
  }

  /// All listed strikes for one option month (one fast round-trip).
  static Future<List<double>> optionStrikes(int conid, String month) async {
    final st = await _call<Map<String, dynamic>>(
      '/iserver/secdef/strikes?conid=$conid&sectype=OPT&month=$month&exchange=SMART',
    );
    final calls = (st['call'] as List?) ?? const [];
    return calls
        .map((v) => (v as num).toDouble())
        .toList(growable: false)
      ..sort();
  }

  /// The `span * 2 + 1` strikes nearest `spot` (or the middle of the list when
  /// the spot is unknown).
  static List<double> pickNearestStrikes(
    List<double> all,
    double spot, {
    int span = 6,
  }) {
    if (all.isEmpty) return const [];
    if (spot <= 0) {
      final mid = all.length ~/ 2;
      return all.sublist(
        (mid - span).clamp(0, all.length),
        (mid + span + 1).clamp(0, all.length),
      );
    }
    final byDistance = [...all]
      ..sort((a, b) => (a - spot).abs().compareTo((b - spot).abs()));
    final picked = byDistance.take(span * 2 + 1).toSet().toList()..sort();
    return picked;
  }

  /// Resolve call+put contract ids for the requested strikes of one month,
  /// using the per-underlying cache. Only strikes not already cached hit the
  /// gateway, so re-opening the chain costs nothing. Weeklies included.
  static Future<List<OptionContract>> resolveOptionContracts(
    int conid,
    String month,
    List<double> strikes,
  ) async {
    final key = '$conid:$month';
    final cached = await _loadOptChain(key);
    final byStrike = <String, List<OptionContract>>{...?cached?.byStrike};
    final missing = strikes.where((k) => !byStrike.containsKey('$k')).toList();

    if (missing.isNotEmpty) {
      const chunk = 6; // parallel round-trips per batch — fast, not a flood
      for (var i = 0; i < missing.length; i += chunk) {
        final batch = missing.sublist(i, (i + chunk).clamp(0, missing.length));
        final results = await Future.wait([
          for (final k in batch) ...[
            _optionInfo(conid, month, 'C', k).catchError(
              (_) => const <OptionContract>[],
            ),
            _optionInfo(conid, month, 'P', k).catchError(
              (_) => const <OptionContract>[],
            ),
          ],
        ]);
        for (var bi = 0; bi < batch.length; bi++) {
          byStrike['${batch[bi]}'] = [
            ...results[bi * 2],
            ...results[bi * 2 + 1],
          ];
        }
      }
      await _saveOptChain(key, byStrike);
    }
    return [for (final k in strikes) ...?byStrike['$k']];
  }

  /// Pick the single best contract to express a directional signal: the strike
  /// just in-the-money (C below spot, P above) with an expiry 7–35 days out —
  /// enough time to be right, without bleeding theta on a 0DTE.
  static Future<OptionContract?> findOptionPlay(
    String symbol,
    String right,
    double spot,
  ) async {
    final meta = await optionMeta(symbol);
    if (meta == null || spot <= 0) return null;
    for (final month in meta.months.take(2)) {
      try {
        final strikes = await optionStrikes(meta.conid, month);
        if (strikes.isEmpty) continue;
        final itm = right == 'C'
            ? (strikes.where((k) => k <= spot).toList()..sort((a, b) => b.compareTo(a)))
            : (strikes.where((k) => k >= spot).toList()..sort());
        final strike = itm.isNotEmpty
            ? itm.first
            : ([...strikes]..sort(
                (a, b) => (a - spot).abs().compareTo((b - spot).abs()),
              )).first;
        final infos = await _optionInfo(meta.conid, month, right, strike);
        final inWindow = infos
            .map((c) => (c: c, days: daysToExpiry(c.maturityDate)))
            .where((x) => x.days >= 7 && x.days <= 35)
            .toList()
          ..sort((a, b) => a.days.compareTo(b.days));
        if (inWindow.isNotEmpty) {
          return inWindow.first.c.withUnderlying(meta.conid);
        }
      } catch (_) {
        // try the next month
      }
    }
    return null;
  }

  // 7283 implied vol, 7308 delta, 7310 theta (snapshot field ids)
  static const _optionFields = '31,84,86,82,83,87,7283,7308,7310';

  /// Live quotes + greeks for option conids (the same subscribe-then-read
  /// dance as the stock snapshot).
  static Future<List<OptionQuote>> optionQuotes(List<int> conids) async {
    if (conids.isEmpty) return const [];
    final fresh = conids.where((id) => !_subscribed.contains(id)).toList();
    if (fresh.isNotEmpty) {
      try {
        await _call<List<dynamic>>(
          '/iserver/marketdata/snapshot?conids=${fresh.join(',')}&fields=$_optionFields',
        );
      } catch (_) {
        // the subscribe call's own payload is always empty — ignore it
      }
      _subscribed.addAll(fresh);
      await Future<void>.delayed(const Duration(milliseconds: 700));
    }
    try {
      final data = await _call<List<dynamic>>(
        '/iserver/marketdata/snapshot?conids=${conids.join(',')}&fields=$_optionFields',
      );
      return _listOf(data).map(OptionQuote.fromIbkr).toList(growable: false);
    } catch (_) {
      return const [];
    }
  }
}

class IbkrException implements Exception {
  final int status;
  final String path;
  final dynamic body;
  IbkrException(this.status, this.path, this.body);

  bool get unauthorized => status == 401;

  @override
  String toString() {
    if (status == 401) {
      return 'IBKR session expired — sign in at the gateway from the Broker page.';
    }
    if (status == 400) {
      return 'IBKR rejected the request ($path). The brokerage session may still be waking up.';
    }
    return 'IBKR $path failed ($status)';
  }
}
