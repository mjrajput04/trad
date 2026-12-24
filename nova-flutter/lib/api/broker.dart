import '../models/broker.dart';
import '../models/options.dart';
import 'etrade.dart';
import 'ibkr.dart';

/// THE broker layer the app talks to — a port of lib/api/broker.ts.
///
/// Everything above this file is broker-agnostic; everything below it is not.
/// Two implementations sit behind it: Ibkr (Client Portal Gateway) and Etrade
/// (OAuth 1.0a through the proxy). The phone had no such layer, so 17 files
/// called `Ibkr.*` by name and the desk picker only ever changed where a new
/// ORDER went. Everything that READ — the order book, the account summary, a
/// chart, a search — answered from IBKR whatever desk was selected.
///
/// The choice is read on EVERY call rather than captured once, so switching
/// desks takes effect immediately and a request already in flight finishes
/// against the desk that started it.
///
/// The two clients do not have identical signatures the way the web's do:
/// IBKR names a contract with a conid, E*TRADE with a ticker. Rather than
/// pretend otherwise, the calls that need a contract take BOTH — every call
/// site has a Position or a row that carries each — and the facade passes on
/// whichever its desk understands.
class Broker {
  Broker._();

  static BrokerId get desk => ActiveDesk.current;
  static bool get _et => ActiveDesk.current == BrokerId.etrade;

  /* ------------------------------------------------------------- session */

  static Future<AuthStatus> authStatus() async {
    if (!_et) return Ibkr.authStatus();
    // E*TRADE's session lives on the server and is renewed from the Broker
    // page, so "connected" is the whole of it.
    final s = await Etrade.status();
    return AuthStatus(
      authenticated: s.connected,
      connected: s.connected,
      competing: false,
    );
  }

  /* ------------------------------------------------------------- account */

  static Future<AccountSummary> accountSummary() =>
      _et ? Etrade.summary() : Ibkr.accountSummary();

  static Future<List<Position>> positions() =>
      _et ? Etrade.positions() : Ibkr.positions();

  static Future<void> invalidatePositionsCache() async {
    // E*TRADE's proxy does not cache the portfolio, so there is nothing to
    // invalidate and saying so is cheaper than a round trip.
    if (!_et) await Ibkr.invalidatePositionsCache();
  }

  /* -------------------------------------------------------------- orders */

  static Future<List<BrokerOrder>> orders() =>
      _et ? Etrade.orders() : Ibkr.orders();

  static Future<List<Trade>> trades({int days = 6}) =>
      _et ? Etrade.trades() : Ibkr.trades(days: days);

  static Future<void> cancelOrder(String orderId) =>
      _et ? Etrade.cancelOrder(orderId) : Ibkr.cancelOrder(orderId);

  static Future<void> cancelWorkingOrders({String? symbol, int? conid}) async {
    if (_et) {
      if (symbol != null) await Etrade.cancelWorkingOrders(symbol);
      return;
    }
    await Ibkr.cancelWorkingOrders(symbol: symbol, conid: conid);
  }

  static Future<String?> verifyOrderLive(String orderId, {int tries = 6}) =>
      _et
          ? Etrade.verifyOrderLive(orderId, tries: tries)
          : Ibkr.verifyOrderLive(orderId, tries: tries);

  /* --------------------------------------------------------- market data */

  static Future<List<Snapshot>> quotes(List<String> symbols) =>
      _et ? Etrade.quotes(symbols) : Ibkr.quotes(symbols);

  static Future<List<ChartBar>> chart({
    required int conid,
    required String symbol,
    String period = '1d',
    String bar = '5min',
  }) =>
      _et
          ? Etrade.chart(symbol, period: period, bar: bar)
          : Ibkr.chart(conid, period: period, bar: bar);

  static Future<List<({int conid, String symbol, String name, String exchange})>>
      searchSymbols(String query) =>
          _et ? Etrade.searchSymbols(query) : Ibkr.searchSymbols(query);

  static Future<Map<String, int>> resolveConids(List<String> symbols) =>
      _et ? Etrade.resolveConids(symbols) : Ibkr.resolveConids(symbols);

  /* ------------------------------------------------------------- trading */

  static Future<OrderResult> placeOrder({
    required String symbol,
    int? conid,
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
    if (_et) {
      return Etrade.placeOrder(
        symbol: symbol,
        // Carries the option leg; ignored for a stock, where E*TRADE names
        // the contract by ticker.
        conid: conid,
        side: side,
        quantity: quantity,
        orderType: orderType,
        price: price,
        stopLoss: stopLoss,
        trailingStopPct: trailingStopPct,
        takeProfit: takeProfit,
        tif: tif,
        outsideRth: outsideRth,
      );
    }
    final r = await Ibkr.placeOrder(
      symbol: symbol,
      conid: conid,
      side: side,
      quantity: quantity,
      orderType: orderType,
      price: price,
      stopLoss: stopLoss,
      trailingStopPct: trailingStopPct,
      takeProfit: takeProfit,
      tif: tif,
      outsideRth: outsideRth,
    );
    return OrderResult(orderId: r.orderId, status: r.status);
  }

  /// Flatten a holding at the desk that holds it.
  ///
  /// `outsideRth` and `refPrice` matter at E*TRADE: outside regular hours it
  /// takes no market order, so the close has to go as a LIMIT at the last
  /// price. Pass what the row shows and it will be used; pass nothing outside
  /// hours and the call says so rather than sending an order that is refused.
  static Future<OrderResult> closePosition({
    required int conid,
    required String symbol,
    required double quantity,
    bool outsideRth = false,
    double? refPrice,
  }) async {
    if (_et) {
      return Etrade.closePosition(
        symbol,
        quantity,
        outsideRth: outsideRth,
        refPrice: refPrice,
      );
    }
    final r = await Ibkr.closePosition(conid, quantity);
    return OrderResult(orderId: r.orderId, status: r.status);
  }

  static Future<OrderResult> protectPosition({
    required int conid,
    required String symbol,
    required double quantity,
    required double trailPct,
  }) async {
    if (_et) return Etrade.protectPosition(symbol, quantity, trailPct);
    final r = await Ibkr.protectPosition(conid, quantity, trailPct);
    return OrderResult(orderId: r.orderId, status: r.status);
  }

  /* ------------------------------------------------- the OTHER desk, named */

  /// The same calls aimed at ONE named desk, for a screen holding both at
  /// once. A merged table must act on the row's own broker: pressing Close on
  /// an E*TRADE row while IBKR is selected would otherwise send the order to
  /// IBKR.
  static Future<List<Position>> positionsAt(BrokerId b) =>
      b == BrokerId.etrade ? Etrade.positions() : Ibkr.positions();

  static Future<List<BrokerOrder>> ordersAt(BrokerId b) =>
      b == BrokerId.etrade ? Etrade.orders() : Ibkr.orders();

  static Future<List<Trade>> tradesAt(BrokerId b, {int days = 6}) =>
      b == BrokerId.etrade ? Etrade.trades() : Ibkr.trades(days: days);

  static Future<AccountSummary> summaryAt(BrokerId b) =>
      b == BrokerId.etrade ? Etrade.summary() : Ibkr.accountSummary();

  static Future<AuthStatus> authStatusAt(BrokerId b) async {
    if (b != BrokerId.etrade) return Ibkr.authStatus();
    final s = await Etrade.status();
    return AuthStatus(authenticated: s.connected, connected: s.connected);
  }

  /// Where a trailing stop would first sit and what it locks in. Pure
  /// arithmetic — it asks no broker anything, and is identical at both desks.
  static ({double stop, double locked, bool locksProfit, double maxSafePct})
      trailPreview(double entry, double last, double quantity, double trailPct) =>
          Ibkr.trailPreview(entry, last, quantity, trailPct);

  static Future<OrderResult> closePositionAt(
    BrokerId b, {
    required int conid,
    required String symbol,
    required double quantity,
    bool outsideRth = false,
    double? refPrice,
  }) async {
    if (b == BrokerId.etrade) {
      return Etrade.closePosition(symbol, quantity,
          outsideRth: outsideRth, refPrice: refPrice);
    }
    final r = await Ibkr.closePosition(conid, quantity);
    return OrderResult(orderId: r.orderId, status: r.status);
  }

  // ---- options --------------------------------------------------------------
  //
  // Contract ids are desk-local: IBKR's are its real conids, E*TRADE's are
  // minted negative by EtradeIds. So a chain read must go to the desk the ids
  // came from, and the callers key their caches on the active desk.

  static Future<OptionMeta?> optionMeta(String symbol) =>
      _et ? Etrade.optionMeta(symbol) : Ibkr.optionMeta(symbol);

  static Future<List<double>> optionStrikes(int conid, String month) =>
      _et ? Etrade.optionStrikes(conid, month) : Ibkr.optionStrikes(conid, month);

  /// Pure: which of the listed strikes to show around the spot. Same at both
  /// desks, so it does not ask anyone.
  static List<double> pickNearestStrikes(List<double> all, double spot,
          {int span = 6}) =>
      Ibkr.pickNearestStrikes(all, spot, span: span);

  static Future<List<OptionContract>> resolveOptionContracts(
    int conid,
    String month,
    List<double> strikes,
  ) =>
      _et
          ? Etrade.resolveOptionContracts(conid, month, strikes)
          : Ibkr.resolveOptionContracts(conid, month, strikes);

  static Future<OptionContract?> findOptionPlay(
          String symbol, String right, double spot) =>
      _et
          ? Etrade.findOptionPlay(symbol, right, spot)
          : Ibkr.findOptionPlay(symbol, right, spot);

  static Future<List<OptionQuote>> optionQuotes(List<int> conids) =>
      _et ? Etrade.optionQuotes(conids) : Ibkr.optionQuotes(conids);

  /// Send an order to a NAMED desk, whatever is selected.
  ///
  /// The Broker page's ticket shows both desks and picks per order, so it
  /// cannot go through the active-desk facade: the picked desk and the
  /// selected one are different things there.
  static Future<OrderResult> placeOrderAt(
    BrokerId b, {
    required String symbol,
    int? conid,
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
    if (b == BrokerId.etrade) {
      return Etrade.placeOrder(
        symbol: symbol,
        conid: conid,
        side: side,
        quantity: quantity,
        orderType: orderType,
        price: price,
        stopLoss: stopLoss,
        trailingStopPct: trailingStopPct,
        takeProfit: takeProfit,
        tif: tif,
        outsideRth: outsideRth,
      );
    }
    final r = await Ibkr.placeOrder(
      symbol: symbol,
      conid: conid,
      side: side,
      quantity: quantity,
      orderType: orderType,
      price: price,
      stopLoss: stopLoss,
      trailingStopPct: trailingStopPct,
      takeProfit: takeProfit,
      tif: tif,
      outsideRth: outsideRth,
    );
    return OrderResult(orderId: r.orderId, status: r.status);
  }

  /// Confirm an order exists in the book of the desk it was sent to. Asking
  /// the wrong desk always reports it missing, which sends someone chasing an
  /// order that is perfectly fine.
  static Future<String?> verifyOrderLiveAt(
    BrokerId b,
    String orderId, {
    int tries = 6,
  }) =>
      b == BrokerId.etrade
          ? Etrade.verifyOrderLive(orderId, tries: tries)
          : Ibkr.verifyOrderLive(orderId, tries: tries);

  static Future<OrderResult> protectPositionAt(
    BrokerId b, {
    required int conid,
    required String symbol,
    required double quantity,
    required double trailPct,
  }) async {
    if (b == BrokerId.etrade) {
      return Etrade.protectPosition(symbol, quantity, trailPct);
    }
    final r = await Ibkr.protectPosition(conid, quantity, trailPct);
    return OrderResult(orderId: r.orderId, status: r.status);
  }
}

/// The selected desk, readable without a Ref.
///
/// Riverpod holds the real state (activeDeskProvider, which also persists it);
/// this is the mirror the API layer reads, because an API call has no
/// BuildContext and no Ref to watch. ActiveDeskCtl writes here whenever the
/// selection loads or changes, so the two cannot drift.
class ActiveDesk {
  ActiveDesk._();
  static BrokerId current = BrokerId.ibkr;
}
