import 'package:dio/dio.dart';
// Supabase exports a Snapshot of its own (storage iceberg); ours is the
// market-data one from models/broker.dart.
import 'package:supabase_flutter/supabase_flutter.dart' hide Snapshot;

import '../models/broker.dart';
import '../util/format.dart';
import 'config.dart';

/// E*TRADE desk — the second live account, a focused port of
/// quant-forge-os/src/lib/api/etrade.ts.
///
/// The web file is 1,400 lines because it also carries options chains, charts
/// and the bracket watcher. This carries exactly what the app asks of a desk:
/// is it connected, what is in it, what is it worth, and send an order. The
/// rest can follow when a screen needs it.
///
/// Transport: nginx puts the E*TRADE proxy on the site at /api, and the proxy
/// authorises every data and trading call by Supabase JWT — the same token the
/// engine API uses. There is no cookie jar here, unlike IBKR: E*TRADE's session
/// lives on the server, which is why it is renewed from the Broker page and not
/// from the phone.
class Etrade {
  Etrade._();

  static final _dio = Dio(BaseOptions(
    baseUrl: '${ApiConfig.site}/api',
    connectTimeout: const Duration(seconds: 15),
    receiveTimeout: const Duration(seconds: 25),
    // 401 "no token" and 409 "session expired" are states this layer reports,
    // not transport failures, so let them through as responses.
    validateStatus: (s) => s != null && s < 500,
    headers: const {'accept': 'application/json'},
  ));

  static String _account = '';

  /// The account key, cached for the life of the process. The proxy knows it;
  /// the phone only has to ask once.
  static Future<String> account() async {
    if (_account.isNotEmpty) return _account;
    final list = await _call<List<dynamic>>('GET', '/accounts');
    for (final a in list ?? const []) {
      if (a is Map && (a['accountIdKey'] ?? a['id']) != null) {
        _account = (a['accountIdKey'] ?? a['id']).toString();
        break;
      }
    }
    if (_account.isEmpty) {
      throw EtradeException('E*TRADE has not reported an account yet');
    }
    return _account;
  }

  static Future<T?> _call<T>(String method, String path, [Object? body]) async {
    final token = Supabase.instance.client.auth.currentSession?.accessToken;
    if (token == null) throw EtradeException('Not signed in');
    late final Response<dynamic> res;
    try {
      res = await _dio.request<dynamic>(
        path,
        data: body,
        options: Options(method: method, headers: {'Authorization': 'Bearer $token'}),
      );
    } on DioException catch (e) {
      throw EtradeException(e.message ?? 'E*TRADE is not reachable');
    }
    final code = res.statusCode ?? 0;
    final data = res.data;
    if (code >= 400) {
      final msg = data is Map ? (data['error'] ?? data['message']) : null;
      throw EtradeException((msg ?? 'E*TRADE request failed ($code)').toString());
    }
    return data as T?;
  }

  // ---- session -------------------------------------------------------------

  /// Is the desk usable right now? E*TRADE's session expires at midnight ET
  /// and only a person can renew it, on the Broker page.
  static Future<EtradeSession> status() async {
    try {
      final m = await _call<Map<String, dynamic>>('GET', '/status');
      final state = (m?['state'] ?? 'UNKNOWN').toString();
      return EtradeSession(
        state: state,
        connected: m?['connected'] == true || state.toUpperCase() == 'CONNECTED',
      );
    } catch (e) {
      return EtradeSession(state: 'UNREACHABLE', connected: false, error: '$e');
    }
  }

  // ---- what is in it -------------------------------------------------------

  static Future<AccountSummary> summary() async {
    final b = await _call<Map<String, dynamic>>('GET', '/accounts/${await account()}/balance');
    final computed = (b?['raw'] is Map) ? ((b!['raw'] as Map)['Computed']) : null;
    return AccountSummary(
      netLiquidation: parseNum(b?['netAccountValue']),
      buyingPower: parseNum(b?['buyingPower']),
      availableFunds: parseNum(b?['cash']),
      // E*TRADE's balance has no margin-requirement breakdown like IBKR's.
      // Report 0 rather than invent a number.
      initMarginReq: 0,
      maintMarginReq: 0,
      // What can actually leave the account: on a margin account the plain
      // cash figure is the larger, more flattering one.
      excessLiquidity: parseNum(
        (computed is Map ? computed['cashAvailableForWithdrawal'] : null) ?? b?['cash'],
      ),
      totalCash: parseNum(b?['cash']),
      unrealizedPnl: parseNum(b?['totalUnrealizedGain']),
    );
  }

  static Future<List<Position>> positions() async {
    final raw = await _call<List<dynamic>>('GET', '/accounts/${await account()}/portfolio');
    final out = <Position>[];
    for (final p in raw ?? const []) {
      if (p is! Map) continue;
      final m = Map<String, dynamic>.from(p);
      if (parseNum(m['quantity']) == 0) continue;
      out.add(Position.fromEtrade(m));
    }
    return out;
  }

  /// Signed quantity held, or null when the account could not be read. Null is
  /// deliberately not zero: "I could not look" must not become "you hold
  /// nothing", which would turn a closing order into a short.
  static Future<double?> heldQuantity(String symbol) async {
    try {
      final want = symbol.trim().toUpperCase();
      for (final p in await positions()) {
        if (p.symbol == want) return p.quantity;
      }
      return 0;
    } catch (_) {
      return null;
    }
  }

  /// Last price for one symbol, 0 when unknown.
  static Future<double> quote(String symbol) async {
    try {
      final rows = await _call<List<dynamic>>(
        'GET',
        '/market/quote?symbols=${Uri.encodeComponent(symbol.trim().toUpperCase())}',
      );
      for (final r in rows ?? const []) {
        if (r is Map) return parseNum(r['last'] ?? r['lastPrice'] ?? r['price']);
      }
    } catch (_) {
      /* the caller falls back to the IBKR quote — same stock, same market */
    }
    return 0;
  }

  // ---- trading -------------------------------------------------------------

  static const _priceType = {
    'MKT': 'MARKET',
    'LMT': 'LIMIT',
    'STP': 'STOP',
    'MIT': 'STOP',
  };

  /// Send an equity order.
  ///
  /// E*TRADE does not take a bare BUY/SELL: it wants to know whether the order
  /// OPENS or CLOSES, and refuses a closing order for something the account
  /// does not hold. Selling stock you do not own is a short and has to say so.
  /// IBKR infers all of this from the signed position, which is why the rest of
  /// the app never had to care.
  static Future<OrderResult> placeOrder({
    required String symbol,
    required String side,
    required double quantity,
    required String orderType,
    double? price,
    double? stopLoss,
    double? trailingStopPct,
    double? takeProfit,
    String tif = 'GTC',
    bool outsideRth = false,
  }) async {
    final sym = symbol.trim().toUpperCase();
    final acct = await account();

    // Unknown counts as zero: a failed lookup must not block an entry.
    final held = (await heldQuantity(sym)) ?? 0;
    final wantSign = side == 'BUY' ? 1 : -1;
    final closing = held != 0 && held.sign != wantSign;
    if (closing && quantity > held.abs()) {
      throw EtradeException(
        'You hold ${held.abs().toStringAsFixed(0)} $sym; ${quantity.toStringAsFixed(0)} would '
        'close that and open the other way. E*TRADE cannot do both in one order — '
        'close first, then open.',
      );
    }

    final spec = <String, dynamic>{
      'symbol': sym,
      'securityType': 'EQ',
      'quantity': quantity,
      'priceType': _priceType[orderType] ?? 'MARKET',
      'orderTerm': tif == 'DAY' ? 'GOOD_FOR_DAY' : 'GOOD_UNTIL_CANCEL',
      'marketSession': outsideRth ? 'EXTENDED' : 'REGULAR',
      'action': side == 'BUY'
          ? (closing ? 'BUY_TO_COVER' : 'BUY')
          : (closing ? 'SELL' : 'SELL_SHORT'),
      if (orderType == 'LMT') 'limitPrice': price,
      if (orderType == 'STP' || orderType == 'MIT') 'stopPrice': price,
    };

    // Brackets: the stop becomes a real broker order once the entry fills; the
    // take-profit is watched by the proxy (see oco-watcher.cjs on the server).
    if (trailingStopPct != null || stopLoss != null || takeProfit != null) {
      spec['bracket'] = <String, dynamic>{
        if (trailingStopPct != null) 'trailingPercent': trailingStopPct,
        if (trailingStopPct == null && stopLoss != null) 'stopPrice': stopLoss,
        if (takeProfit != null) 'targetPrice': takeProfit,
      };
    }

    final out = await _call<Map<String, dynamic>>('POST', '/accounts/$acct/orders/submit', spec);
    final id = out?['orderId'];
    if (id == null) {
      throw EtradeException(
        (out?['warning'] ?? 'E*TRADE returned no order id — treat as NOT placed').toString(),
      );
    }
    final order = out?['order'];
    return OrderResult(
      orderId: id.toString(),
      status: ((order is Map ? order['status'] : null) ??
              (out?['verified'] == true ? 'Submitted' : 'Unverified'))
          .toString(),
      warning: out?['warning']?.toString(),
    );
  }

  /// A broker acknowledgement is not proof the order exists — poll the real
  /// order book. Returns the broker's own status, or null if it never appeared.
  static Future<String?> verifyOrderLive(String orderId, {int tries = 6}) async {
    for (var i = 0; i < tries; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 1500));
      try {
        final rows = await _call<List<dynamic>>('GET', '/accounts/${await account()}/orders?count=200');
        for (final r in rows ?? const []) {
          if (r is Map && r['orderId'].toString() == orderId) {
            return (r['status'] ?? 'Submitted').toString();
          }
        }
      } catch (_) {
        /* keep trying — a flaky read is not proof of a missing order */
      }
    }
    return null;
  }

  // ---- the order book ------------------------------------------------------

  /// The WHOLE book, not the newest hundred.
  ///
  /// P&L upstream is reconstructed by walking fills in order and carrying the
  /// running position, so the OLDEST fills are the ones that must not go
  /// missing: a cover with no short in front of it reads as opening a long.
  /// The web learned this at 104 orders, where four missing NVDA opens turned
  /// a +$803 day into -$180 of invented loss.
  static Future<List<BrokerOrder>> orders() async {
    final raw = await _call<List<dynamic>>(
      'GET',
      '/accounts/${await account()}/orders?count=1000',
    );
    final out = <BrokerOrder>[];
    for (final o in raw ?? const []) {
      if (o is! Map) continue;
      out.add(BrokerOrder.fromEtrade(Map<String, dynamic>.from(o)));
    }
    return out;
  }

  /// Filled orders, as executions. E*TRADE has no separate executions feed —
  /// a fill is an order that reached a final status having filled something.
  /// A partially filled order that was then cancelled still traded those
  /// shares, so it counts.
  static Future<List<Trade>> trades() async {
    final out = <Trade>[];
    for (final o in await orders()) {
      if (o.filled <= 0) continue;
      if (o.status == 'Working') continue;
      final px = o.avgPrice > 0 ? o.avgPrice : o.price;
      if (px <= 0) continue;
      out.add(Trade(
        executionId: 'etrade:${o.orderId}',
        symbol: o.symbol,
        side: o.side,
        quantity: o.filled,
        price: px,
        time: o.timeMs,
        // E*TRADE's book carries no commission on equities; they are free.
        commission: 0,
        netAmount: px * o.filled,
        orderRef: o.orderId,
      ));
    }
    out.sort((a, b) => b.time.compareTo(a.time));
    return out;
  }

  static Future<void> cancelOrder(String orderId) async {
    await _call<Map<String, dynamic>>(
      'POST',
      '/accounts/${await account()}/orders/cancel',
      {'orderId': orderId},
    );
  }

  // ---- exits ---------------------------------------------------------------

  /// Flatten a holding.
  ///
  /// Size and direction come from what the account holds NOW, not from the row
  /// that was on screen when the button was pressed. E*TRADE refuses a closing
  /// order larger than the position outright, and the protective stop cancelled
  /// just above may already have covered part of it. IBKR never needed this
  /// because it infers the closing side from the signed position itself.
  ///
  /// `outsideRth` is not optional in the way it looks: outside regular hours
  /// E*TRADE takes no market order, so the close goes as a LIMIT at `ref`.
  /// Without a price there is no order to send, and saying so beats sending a
  /// market order that will be rejected.
  static Future<OrderResult> closePosition(
    String symbol,
    double quantity, {
    bool outsideRth = false,
    double? refPrice,
  }) async {
    if (quantity == 0) throw const EtradeException('Nothing to close');
    final sym = symbol.trim().toUpperCase();

    // Kill working orders BEFORE measuring: a stop that fills in between would
    // leave this order larger than what is left to close.
    await cancelWorkingOrders(sym);

    final live = await heldQuantity(sym);
    if (live == 0) {
      throw EtradeException('$sym is already flat — nothing left to close.');
    }
    final signed = live ?? quantity;
    final size = quantity.abs() < signed.abs() ? quantity.abs() : signed.abs();
    if (outsideRth && !(refPrice != null && refPrice > 0)) {
      throw EtradeException(
        'No quote for $sym, and outside regular hours E*TRADE takes no market '
        'order. Nothing was sent.',
      );
    }

    final acct = await account();
    final spec = <String, dynamic>{
      'symbol': sym,
      'securityType': 'EQ',
      'quantity': size,
      'priceType': outsideRth ? 'LIMIT' : 'MARKET',
      if (outsideRth) 'limitPrice': refPrice,
      'orderTerm': outsideRth ? 'GOOD_FOR_DAY' : 'GOOD_UNTIL_CANCEL',
      'marketSession': outsideRth ? 'EXTENDED' : 'REGULAR',
      'action': signed > 0 ? 'SELL' : 'BUY_TO_COVER',
    };
    final out = await _call<Map<String, dynamic>>('POST', '/accounts/$acct/orders/submit', spec);
    final id = out?['orderId'];
    if (id == null) {
      throw EtradeException(
        (out?['warning'] ?? 'E*TRADE returned no order id — treat as NOT placed').toString(),
      );
    }
    return OrderResult(
      orderId: id.toString(),
      status: (out?['verified'] == true ? 'Submitted' : 'Unverified'),
      warning: out?['warning']?.toString(),
    );
  }

  /// A trailing stop on a holding, as a real broker-held order.
  ///
  /// One protective order per position: an older stop left in place would mean
  /// two live exits for one holding, and whichever fired second would open the
  /// opposite position.
  static Future<OrderResult> protectPosition(
    String symbol,
    double quantity,
    double trailPct,
  ) async {
    if (quantity == 0) throw const EtradeException('Nothing to protect');
    if (!(trailPct > 0)) {
      throw const EtradeException('Trail percent must be greater than zero');
    }
    final sym = symbol.trim().toUpperCase();
    await cancelWorkingOrders(sym);

    final live = await heldQuantity(sym);
    if (live == 0) {
      throw EtradeException('$sym is already flat — there is nothing to protect.');
    }
    final signed = live ?? quantity;
    final acct = await account();
    final spec = <String, dynamic>{
      'symbol': sym,
      'securityType': 'EQ',
      'quantity': quantity.abs() < signed.abs() ? quantity.abs() : signed.abs(),
      'priceType': 'TRAILING_STOP_PRCT',
      'trailingAmount': trailPct,
      'orderTerm': 'GOOD_UNTIL_CANCEL',
      // A trailing stop only triggers in regular hours at E*TRADE.
      'marketSession': 'REGULAR',
      'action': signed > 0 ? 'SELL' : 'BUY_TO_COVER',
    };
    final out = await _call<Map<String, dynamic>>('POST', '/accounts/$acct/orders/submit', spec);
    final id = out?['orderId'];
    if (id == null) {
      throw EtradeException(
        (out?['warning'] ?? 'E*TRADE returned no order id — treat as NOT placed').toString(),
      );
    }
    return OrderResult(
      orderId: id.toString(),
      status: (out?['verified'] == true ? 'Submitted' : 'Unverified'),
      warning: out?['warning']?.toString(),
    );
  }

  // ---- market data ---------------------------------------------------------

  /// Quotes for a list of symbols, in IBKR's Snapshot shape so the screens
  /// cannot tell which desk answered.
  static Future<List<Snapshot>> snapshot(List<String> symbols) async {
    final list = symbols
        .map((s) => s.trim().toUpperCase())
        .where((s) => s.isNotEmpty)
        .toSet()
        .toList();
    if (list.isEmpty) return const [];
    final rows = await _call<List<dynamic>>(
      'GET',
      '/market/quote?symbols=${Uri.encodeComponent(list.join(','))}',
    );
    final out = <Snapshot>[];
    for (final r in rows ?? const []) {
      if (r is! Map) continue;
      final m = Map<String, dynamic>.from(r);
      final sym = (m['symbol'] ?? '').toString().toUpperCase();
      final last = parseNum(m['last'] ?? m['lastPrice'] ?? m['price']);
      final prevClose = parseNum(m['previousClose'] ?? m['prevClose']);
      final change = m['change'] != null
          ? parseNum(m['change'])
          : (last > 0 && prevClose > 0 ? last - prevClose : 0.0);
      out.add(Snapshot(
        conid: etradeConid(sym),
        symbol: sym,
        last: last,
        change: change,
        changePct: m['changePct'] != null
            ? parseNum(m['changePct'])
            : (prevClose > 0 ? (change / prevClose) * 100 : 0.0),
        bid: parseNum(m['bid']),
        ask: parseNum(m['ask']),
        high: parseNum(m['high']),
        low: parseNum(m['low']),
        open: parseNum(m['open']),
        prevClose: prevClose,
        volume: parseNum(m['volume']),
      ));
    }
    return out;
  }

  /// Alias matching Ibkr.quotes, so the facade can forward either name.
  static Future<List<Snapshot>> quotes(List<String> symbols) => snapshot(symbols);

  static Future<List<ChartBar>> chart(
    String symbol, {
    String period = '1M',
    String bar = '1d',
  }) async {
    final rows = await _call<List<dynamic>>(
      'GET',
      '/market/chart?symbol=${Uri.encodeComponent(symbol.trim().toUpperCase())}'
      '&period=${Uri.encodeComponent(period)}&bar=${Uri.encodeComponent(bar)}',
    );
    final out = <ChartBar>[];
    for (final r in rows ?? const []) {
      if (r is! Map) continue;
      final m = Map<String, dynamic>.from(r);
      out.add(ChartBar(
        t: parseNum(m['t'] ?? m['time'] ?? m['timestamp']).toInt(),
        o: parseNum(m['o'] ?? m['open']),
        h: parseNum(m['h'] ?? m['high']),
        l: parseNum(m['l'] ?? m['low']),
        c: parseNum(m['c'] ?? m['close']),
        v: parseNum(m['v'] ?? m['volume']),
      ));
    }
    return out;
  }

  /// Free-text symbol search. Returns exactly the record shape
  /// `Ibkr.searchSymbols` returns, synthetic conid and all, so the facade can
  /// forward either without the caller noticing.
  static Future<List<({int conid, String symbol, String name, String exchange})>>
      searchSymbols(String query) async {
    final q = query.trim();
    if (q.isEmpty) return const [];
    final rows = await _call<List<dynamic>>(
      'GET',
      '/market/lookup/${Uri.encodeComponent(q)}',
    );
    final out = <({int conid, String symbol, String name, String exchange})>[];
    for (final r in rows ?? const []) {
      if (r is! Map) continue;
      final m = Map<String, dynamic>.from(r);
      final sym = (m['symbol'] ?? '').toString().toUpperCase();
      if (sym.isEmpty) continue;
      out.add((
        conid: etradeConid(sym),
        symbol: sym,
        name: (m['description'] ?? m['name'] ?? sym).toString(),
        // The proxy's lookup is US-only already, so there is no exchange tag
        // to filter on and none is invented.
        exchange: '',
      ));
    }
    return out;
  }

  /// E*TRADE has no conids. These are minted locally from the symbol so the
  /// rest of the app can keep passing an int around; they are negative, which
  /// is what keeps them from colliding with a real IBKR conid.
  static Future<Map<String, int>> resolveConids(List<String> symbols) async {
    return {
      for (final s in symbols.map((s) => s.trim().toUpperCase()).where((s) => s.isNotEmpty))
        s: etradeConid(s),
    };
  }

  /// Cancel the leftover GTC stop/target orders on a symbol before closing it.
  /// Otherwise they fire later and flip the position the other way.
  static Future<void> cancelWorkingOrders(String symbol) async {
    final want = symbol.trim().toUpperCase();
    final acct = await account();
    final rows = await _call<List<dynamic>>('GET', '/accounts/$acct/orders?count=200');
    for (final r in rows ?? const []) {
      if (r is! Map) continue;
      if ((r['symbol'] ?? '').toString().toUpperCase() != want) continue;
      final st = (r['status'] ?? '').toString().toUpperCase();
      if (st != 'OPEN' && st != 'WORKING' && st != 'SUBMITTED') continue;
      await _call<Map<String, dynamic>>(
        'POST',
        '/accounts/$acct/orders/cancel',
        {'orderId': r['orderId']},
      ).catchError((_) => null);
    }
  }
}

class EtradeSession {
  final String state;
  final bool connected;
  final String? error;
  const EtradeSession({required this.state, required this.connected, this.error});
}

class OrderResult {
  final String orderId;
  final String status;
  final String? warning;
  const OrderResult({required this.orderId, required this.status, this.warning});
}

class EtradeException implements Exception {
  final String message;
  const EtradeException(this.message);
  @override
  String toString() => message;
}
