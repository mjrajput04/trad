import 'package:dio/dio.dart';
// Supabase exports a Snapshot of its own (storage iceberg); ours is the
// market-data one from models/broker.dart.
import 'package:supabase_flutter/supabase_flutter.dart' hide Snapshot;

import '../models/broker.dart';
import '../models/etrade_ids.dart';
import '../models/options.dart';
import '../util/format.dart';
import '../util/market_clock.dart';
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

  /// Reactivate a token idled past E*TRADE's 2h inactivity limit.
  ///
  /// Cannot revive a token that died at midnight ET — only a person can, by
  /// walking the authorise flow below.
  static Future<bool> renew() async {
    try {
      final m = await _call<Map<String, dynamic>>('POST', '/auth/renew');
      return m?['ok'] == true;
    } catch (_) {
      return false;
    }
  }

  /// Make sure the desk has a usable session. False means a person must
  /// re-authorise.
  static Future<bool> ensureSession() async {
    final st = await status();
    if (st.connected) return true;
    // INACTIVE is idled, not dead: a renew brings it back without a person.
    if (st.state.toUpperCase() == 'INACTIVE') return renew();
    return false;
  }

  /// Step 1 of the daily login: ask E*TRADE for a request token and get the
  /// URL the trader must open. They approve there and E*TRADE shows them a
  /// five-character verification code.
  static Future<String> startAuth() async {
    final m = await _call<Map<String, dynamic>>('POST', '/auth/start');
    final url = m?['authorizeUrl']?.toString();
    if (url == null || url.isEmpty) {
      throw const EtradeException(
          'E*TRADE did not return an authorise link — try again');
    }
    return url;
  }

  /// Step 2: exchange that code for the day's access token.
  static Future<void> completeAuth(String verifier) async {
    final m = await _call<Map<String, dynamic>>(
      'POST',
      '/auth/complete',
      {'verifier': verifier.trim()},
    );
    if (m?['ok'] != true) {
      throw const EtradeException(
          'E*TRADE rejected that code — it expires fast, start again');
    }
    final key = m?['accountIdKey']?.toString();
    if (key != null && key.isNotEmpty) _account = key;
  }

  /// Revoke the token at E*TRADE and forget it here.
  static Future<void> logout() async {
    await _call<Map<String, dynamic>>('POST', '/auth/logout');
    _account = '';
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
  static Future<double?> heldQuantity(String symbol, {int? conid}) async {
    try {
      final want = symbol.trim().toUpperCase();
      for (final p in await positions()) {
        // An option leg is identified by its contract id: the underlying's
        // shares sit under the same ticker and are a different holding.
        if (conid != null ? p.conid == conid : p.symbol == want) {
          return p.quantity;
        }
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
    /// An E*TRADE contract id from [EtradeIds]. Present for an option leg;
    /// null for a stock.
    int? conid,
    double? price,
    double? stopLoss,
    double? trailingStopPct,
    double? takeProfit,
    String tif = 'GTC',
    bool outsideRth = false,
  }) async {
    final ref = conid == null ? null : EtradeIds.refFor(conid);
    final isOption = ref?.isOption ?? false;
    // For an option the ticker is the UNDERLYING: `symbol` arrives as the
    // human description ("NVDA 20 Feb 180 CALL") from the option ticket.
    final sym = isOption ? ref!.symbol : symbol.trim().toUpperCase();
    final acct = await account();

    // Unknown counts as zero: a failed lookup must not block an entry.
    final held = (await heldQuantity(sym, conid: isOption ? conid : null)) ?? 0;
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
      'securityType': isOption ? 'OPTN' : 'EQ',
      'quantity': quantity,
      'priceType': _priceType[orderType] ?? 'MARKET',
      'orderTerm': tif == 'DAY' ? 'GOOD_FOR_DAY' : 'GOOD_UNTIL_CANCEL',
      'marketSession': outsideRth ? 'EXTENDED' : 'REGULAR',
      // E*TRADE will not take a bare BUY/SELL: it wants to know whether the
      // order OPENS or CLOSES, and refuses a closing order for something the
      // account does not hold. IBKR infers all of this from the signed
      // position, which is why the screens above never had to care.
      'action': isOption
          ? (side == 'BUY'
              ? (closing ? 'BUY_CLOSE' : 'BUY_OPEN')
              : (closing ? 'SELL_CLOSE' : 'SELL_OPEN'))
          : (side == 'BUY'
              ? (closing ? 'BUY_TO_COVER' : 'BUY')
              : (closing ? 'SELL' : 'SELL_SHORT')),
      if (isOption) ...{
        'underlying': ref!.symbol,
        'callPut': ref.right == 'P' ? 'PUT' : 'CALL',
        'expiryYear': ref.year,
        'expiryMonth': ref.month,
        'expiryDay': ref.day,
        'strikePrice': ref.strike,
      },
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

  /// How far back the order book is asked for. E*TRADE keeps two years.
  static const _bookDays = 729;
  static const _bookCountMax = 2500;

  /// MMDDYYYY in New York, which is the form and the calendar E*TRADE's dates
  /// use.
  static String _bookDate(DateTime utc) {
    final d = MarketClock.toEt(utc);
    return '${d.month.toString().padLeft(2, '0')}'
        '${d.day.toString().padLeft(2, '0')}'
        '${d.year}';
  }

  /// EVERY order E*TRADE still has, for building history.
  ///
  /// [orders] asks without a date range, and E*TRADE then answers with about
  /// the last THIRTY DAYS and says nothing about the rest. Given `fromDate`
  /// and `toDate` the same account answers with its whole book.
  ///
  /// The difference is not old news. Realized P&L is a walk through every fill
  /// in order, so the oldest are the ones that must not go missing: a cover
  /// with no short in front of it reads as opening a long. On the web the
  /// missing days turned a −2,308 book into −5,520, with every symbol still
  /// closing flat — so even the leftover check had nothing to object to.
  static Future<List<BrokerOrder>> ordersForHistory() async {
    final now = DateTime.now().toUtc();
    final from = _bookDate(now.subtract(const Duration(days: _bookDays)));
    final to = _bookDate(now.add(const Duration(days: 1)));

    List<dynamic>? raw;
    try {
      raw = await _call<List<dynamic>>(
        'GET',
        '/accounts/${await account()}/orders'
        '?count=$_bookCountMax&fromDate=$from&toDate=$to',
      );
    } catch (_) {
      // A dated read that fails falls back to the plain one: a month of
      // history beats none, and the page says which desk came up short.
      return orders();
    }
    final out = <BrokerOrder>[];
    for (final o in raw ?? const []) {
      if (o is! Map) continue;
      out.add(BrokerOrder.fromEtrade(Map<String, dynamic>.from(o)));
    }
    // The dated read can still stop early. Lay the plain read over it so
    // today's orders are never the ones missing.
    if (out.isEmpty) return orders();
    try {
      final recent = await orders();
      final seen = {for (final o in out) o.orderId};
      out.addAll(recent.where((o) => !seen.contains(o.orderId)));
    } catch (_) {
      /* the dated read already answered; a second look is a bonus */
    }
    return out;
  }

  /// Filled orders, as executions. E*TRADE has no separate executions feed —
  /// a fill is an order that reached a final status having filled something.
  /// A partially filled order that was then cancelled still traded those
  /// shares, so it counts.
  static Future<List<Trade>> trades() async {
    final out = <Trade>[];
    for (final o in await ordersForHistory()) {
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

  // ---- options --------------------------------------------------------------
  //
  // E*TRADE has no strike ladder endpoint and no per-leg quote endpoint. It
  // has ONE chain call that returns call/put pairs for an expiry, already
  // carrying bid, ask, last, volume and greeks. So every option read below is
  // built from that single call, and strikes of the same expiry cost one
  // round trip between them.

  static const _months = [
    'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
    'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC',
  ];

  static String _monthKey(int year, int month) =>
      '${_months[(month - 1).clamp(0, 11)]}${year.toString().padLeft(4, '0').substring(2)}';

  static ({int year, int month})? _parseMonthKey(String key) {
    final m = RegExp(r'^([A-Z]{3})(\d{2})$').firstMatch(key.trim().toUpperCase());
    if (m == null) return null;
    final month = _months.indexOf(m.group(1)!) + 1;
    if (month == 0) return null;
    return (year: 2000 + int.parse(m.group(2)!), month: month);
  }

  static final Map<String, List<({int year, int month, int day})>> _expiryCache = {};

  static Future<List<({int year, int month, int day})>> _expirations(String symbol) async {
    final sym = symbol.trim().toUpperCase();
    final hit = _expiryCache[sym];
    if (hit != null) return hit;
    final rows = await _call<List<dynamic>>(
      'GET',
      '/market/optionexpiredates?symbol=${Uri.encodeComponent(sym)}',
    );
    final list = <({int year, int month, int day})>[];
    for (final r in rows ?? const []) {
      if (r is! Map) continue;
      final y = parseNum(r['year']).toInt();
      final mo = parseNum(r['month']).toInt();
      final d = parseNum(r['day']).toInt();
      if (y == 0 || mo == 0 || d == 0) continue;
      list.add((year: y, month: mo, day: d));
    }
    list.sort((a, b) => a.year != b.year
        ? a.year - b.year
        : (a.month != b.month ? a.month - b.month : a.day - b.day));
    _expiryCache[sym] = list;
    return list;
  }

  static String _ymd(({int year, int month, int day}) e) =>
      '${e.year}${e.month.toString().padLeft(2, '0')}${e.day.toString().padLeft(2, '0')}';

  /// Chain pairs for one expiry. Cached for CONTRACT DISCOVERY only — prices
  /// move, so optionQuotes drops its entry before asking.
  static final Map<String, List<dynamic>> _chainCache = {};

  static String _chainKey(String sym, ({int year, int month, int day}) e, double near, int strikes) =>
      '$sym:${_ymd(e)}:${near == 0 ? "" : near.round()}:$strikes';

  static Future<List<dynamic>> _chainFor(
    String symbol,
    ({int year, int month, int day}) e, {
    double near = 0,
    int strikes = 40,
  }) async {
    final key = _chainKey(symbol, e, near, strikes);
    final hit = _chainCache[key];
    if (hit != null) return hit;
    final pairs = await _call<List<dynamic>>(
      'GET',
      '/market/optionchains?symbol=${Uri.encodeComponent(symbol)}'
      '&expiryYear=${e.year}&expiryMonth=${e.month}&expiryDay=${e.day}'
      '&noOfStrikes=$strikes&chainType=CALLPUT'
      '${near > 0 ? '&strikePriceNear=${near.round()}' : ''}',
    );
    final out = pairs ?? const <dynamic>[];
    _chainCache[key] = out;
    return out;
  }

  static double _legStrike(Map pair) {
    final call = pair['call'];
    final put = pair['put'];
    final k = (call is Map ? call['strikePrice'] : null) ??
        (put is Map ? put['strikePrice'] : null);
    return parseNum(k);
  }

  /// The underlying's id plus the option months it lists.
  static Future<OptionMeta?> optionMeta(String symbol) async {
    final sym = symbol.trim().toUpperCase();
    try {
      final list = await _expirations(sym);
      if (list.isEmpty) return null;
      final months = <String>{for (final e in list) _monthKey(e.year, e.month)};
      return OptionMeta(conid: EtradeIds.stockId(sym), months: months.toList());
    } catch (_) {
      return null;
    }
  }

  /// Every listed strike for one option month.
  static Future<List<double>> optionStrikes(int conid, String month) async {
    final symbol = EtradeIds.symbolFor(conid);
    final parsed = _parseMonthKey(month);
    if (symbol == null || parsed == null) return const [];
    final list = (await _expirations(symbol))
        .where((e) => e.year == parsed.year && e.month == parsed.month)
        .toList();
    if (list.isEmpty) return const [];
    // The LAST expiry in the month is the standard monthly; weeklies inside
    // the month list the same ladder, so one call serves all of them.
    final pairs = await _chainFor(symbol, list.last, strikes: 60);
    final strikes = <double>{};
    for (final p in pairs) {
      if (p is! Map) continue;
      final k = _legStrike(p);
      if (k > 0) strikes.add(k);
    }
    final out = strikes.toList()..sort();
    return out;
  }

  /// The `span * 2 + 1` strikes nearest `spot`, or the middle of the ladder
  /// when the spot is unknown.
  static List<double> pickNearestStrikes(List<double> all, double spot, {int span = 6}) {
    if (all.isEmpty) return const [];
    if (spot <= 0) {
      final mid = all.length ~/ 2;
      return all.sublist(
        (mid - span).clamp(0, all.length),
        (mid + span + 1).clamp(0, all.length),
      );
    }
    final sorted = [...all]
      ..sort((a, b) => (a - spot).abs().compareTo((b - spot).abs()));
    final picked = sorted.take(span * 2 + 1).toSet().toList()..sort();
    return picked;
  }

  /// Contract ids for a set of strikes in one month, both rights.
  static Future<List<OptionContract>> resolveOptionContracts(
    int conid,
    String month,
    List<double> strikes,
  ) async {
    final symbol = EtradeIds.symbolFor(conid);
    final parsed = _parseMonthKey(month);
    if (symbol == null || parsed == null || strikes.isEmpty) return const [];

    final list = (await _expirations(symbol))
        .where((e) => e.year == parsed.year && e.month == parsed.month)
        .toList();
    final wanted = strikes.toSet();
    final mid = strikes[strikes.length ~/ 2];
    final out = <OptionContract>[];

    for (final e in list) {
      List<dynamic> pairs;
      try {
        pairs = await _chainFor(symbol, e,
            near: mid, strikes: strikes.length + 6 < 20 ? 20 : strikes.length + 6);
      } catch (_) {
        continue;
      }
      for (final p in pairs) {
        if (p is! Map) continue;
        for (final entry in [('call', 'C'), ('put', 'P')]) {
          final leg = p[entry.$1];
          if (leg is! Map) continue;
          final strike = parseNum(leg['strikePrice']);
          if (!wanted.contains(strike)) continue;
          out.add(OptionContract(
            conid: EtradeIds.idFor(EtradeRef.option(
              symbol: symbol,
              year: e.year,
              month: e.month,
              day: e.day,
              right: entry.$2,
              strike: strike,
              osiKey: leg['osiKey']?.toString(),
            )),
            strike: strike,
            right: entry.$2,
            maturityDate: _ymd(e),
          ));
        }
      }
    }
    return out;
  }

  /// One contract to express a directional signal: the strike just
  /// in-the-money, expiring 7–35 days out — enough time to be right, not so
  /// much that theta eats it.
  static Future<OptionContract?> findOptionPlay(
    String symbol,
    String right,
    double spot,
  ) async {
    final sym = symbol.trim().toUpperCase();
    if (spot <= 0) return null;
    try {
      final now = DateTime.now().millisecondsSinceEpoch;
      final dated = <({({int year, int month, int day}) e, double days})>[];
      for (final e in await _expirations(sym)) {
        final ms = DateTime.utc(e.year, e.month, e.day, 21).millisecondsSinceEpoch;
        dated.add((e: e, days: (ms - now) / 86400000));
      }
      final list = dated.where((x) => x.days >= 7 && x.days <= 35).toList()
        ..sort((a, b) => a.days.compareTo(b.days));
      if (list.isEmpty) return null;

      for (final x in list.take(2)) {
        List<dynamic> pairs;
        try {
          pairs = await _chainFor(sym, x.e, near: spot, strikes: 20);
        } catch (_) {
          continue;
        }
        final strikes = <double>[
          for (final p in pairs)
            if (p is Map && _legStrike(p) > 0) _legStrike(p),
        ];
        if (strikes.isEmpty) continue;

        // Just in the money: the highest strike at or below spot for a call,
        // the lowest at or above it for a put.
        final itm = right == 'C'
            ? (strikes.where((k) => k <= spot).toList()..sort((a, b) => b.compareTo(a)))
            : (strikes.where((k) => k >= spot).toList()..sort());
        final strike = itm.isNotEmpty
            ? itm.first
            : (strikes
              ..sort((a, b) => (a - spot).abs().compareTo((b - spot).abs()))).first;

        Map? pair;
        for (final p in pairs) {
          if (p is Map && _legStrike(p) == strike) {
            pair = p;
            break;
          }
        }
        final leg = pair == null ? null : (right == 'C' ? pair['call'] : pair['put']);
        if (leg is! Map) continue;

        return OptionContract(
          conid: EtradeIds.idFor(EtradeRef.option(
            symbol: sym,
            year: x.e.year,
            month: x.e.month,
            day: x.e.day,
            right: right,
            strike: strike,
            osiKey: leg['osiKey']?.toString(),
          )),
          strike: strike,
          right: right,
          maturityDate: _ymd(x.e),
          underlyingConid: EtradeIds.stockId(sym),
        );
      }
    } catch (_) {
      /* no play available */
    }
    return null;
  }

  /// Live prices and greeks for option legs.
  ///
  /// Grouped by (underlying, expiry) so one chain call serves every strike of
  /// the same expiry.
  static Future<List<OptionQuote>> optionQuotes(List<int> conids) async {
    if (conids.isEmpty) return const [];

    final groups = <String, List<int>>{};
    for (final id in conids) {
      final ref = EtradeIds.refFor(id);
      if (ref == null || !ref.isOption) continue;
      groups.putIfAbsent('${ref.symbol}:${ref.ymd}', () => []).add(id);
    }

    final out = <OptionQuote>[];
    for (final ids in groups.values) {
      final first = EtradeIds.refFor(ids.first)!;
      final e = (year: first.year, month: first.month, day: first.day);
      final strikes = [
        for (final id in ids)
          if ((EtradeIds.refFor(id)?.strike ?? 0) > 0) EtradeIds.refFor(id)!.strike,
      ];
      final near = strikes.isEmpty ? 0.0 : strikes[strikes.length ~/ 2];
      final count = ids.length + 6 < 20 ? 20 : ids.length + 6;

      // A FRESH read every time: the cache above is for finding contracts, not
      // for prices. Serving a cached quote would show a stale option book as
      // if it were live.
      _chainCache.remove(_chainKey(first.symbol, e, near, count));
      List<dynamic> pairs;
      try {
        pairs = await _chainFor(first.symbol, e, near: near, strikes: count);
      } catch (_) {
        continue;
      }

      for (final id in ids) {
        final ref = EtradeIds.refFor(id);
        if (ref == null) continue;
        Map? pair;
        for (final p in pairs) {
          if (p is Map && _legStrike(p) == ref.strike) {
            pair = p;
            break;
          }
        }
        final leg =
            pair == null ? null : (ref.right == 'C' ? pair['call'] : pair['put']);
        if (leg is! Map) continue;
        final greeks = leg['OptionGreeks'] is Map
            ? Map<String, dynamic>.from(leg['OptionGreeks'] as Map)
            : const <String, dynamic>{};
        final last = parseNum(leg['lastPrice']);
        final netChange = parseNum(leg['netChange']);
        final prior = last - netChange;
        final iv = parseNum(greeks['iv']);
        out.add(OptionQuote(
          conid: id,
          last: last,
          bid: parseNum(leg['bid']),
          ask: parseNum(leg['ask']),
          // E*TRADE reports a net change, not a percent.
          changePct: prior > 0 ? (netChange / prior) * 100 : 0,
          volume: parseNum(leg['volume']),
          // Normalise 0.42 against 42 — the feed has been seen using both.
          iv: iv * (iv < 5 ? 100 : 1),
          delta: parseNum(greeks['delta']),
          theta: parseNum(greeks['theta']),
        ));
      }
    }
    return out;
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
