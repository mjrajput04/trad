import '../util/format.dart';
import 'etrade_ids.dart';

/// Broker-side models — a port of the interfaces in lib/api/ibkr.ts. The
/// mapping from IBKR's raw field names happens here so the screens never see
/// them.

/// Which desk something lives at. The app traded one broker for its whole life
/// and said so nowhere, because there was nothing to tell it apart from. With
/// two live accounts every position, order and balance has to name its own.
enum BrokerId {
  ibkr,
  etrade;

  String get label => this == BrokerId.etrade ? 'E*TRADE' : 'Interactive Brokers';
  String get short => this == BrokerId.etrade ? 'E*TRADE' : 'IBKR';
  String get tag => this == BrokerId.etrade ? 'E✻TRADE' : 'IBKR';
}

/// A stand-in conid for an E*TRADE contract.
///
/// IBKR names a contract with a number; E*TRADE names it with a ticker. The
/// screens are built on the number, so one is minted and REMEMBERED — see
/// EtradeIds. It used to be a hash of the symbol, which could not be reversed
/// and could not describe an option at all: every strike of one ticker hashed
/// to the same number.
///
/// Still negative, because IBKR's are always positive, so a synthetic id can
/// never be mistaken for a real contract and an E*TRADE row can never silently
/// pull an IBKR quote for whatever happened to share its id.
int etradeConid(String symbol) => EtradeIds.stockId(symbol);

class Position {
  final int conid;
  final String symbol;
  final String name;

  /// Signed: positive long, negative short.
  final double quantity;
  final double entryPrice;
  final double currentPrice;
  final double marketValue;
  final double pnl;
  final double pnlPct;
  final String side; // "LONG" | "SHORT"
  final String sector;
  final String assetClass;

  /// Which desk holds it: "ibkr" or "etrade". A row that does not know its own
  /// broker is a row whose Close button cannot be aimed, so this travels with
  /// the position rather than with the screen. Defaults to IBKR, which is what
  /// every caller written before both desks existed meant.
  final String broker;

  const Position({
    required this.conid,
    required this.symbol,
    required this.name,
    required this.quantity,
    required this.entryPrice,
    required this.currentPrice,
    required this.marketValue,
    required this.pnl,
    required this.pnlPct,
    required this.side,
    required this.sector,
    required this.assetClass,
    this.broker = 'ibkr',
  });

  bool get isEtrade => broker == 'etrade';

  /// The desk as the enum the rest of the app passes around.
  BrokerId get desk => isEtrade ? BrokerId.etrade : BrokerId.ibkr;

  factory Position.fromIbkr(Map<String, dynamic> p) {
    final avgCost = parseNum(p['avgCost']);
    final mktPrice = parseNum(p['mktPrice']);
    final qty = parseNum(p['position']);
    final isLong = qty > 0;
    // For shorts a falling price is a GAIN — flip the sign so % matches P&L.
    final pnlPct =
        avgCost > 0 ? (isLong ? 1 : -1) * ((mktPrice - avgCost) / avgCost) * 100 : 0.0;
    return Position(
      conid: parseNum(p['conid']).toInt(),
      symbol: (p['ticker'] ?? p['contractDesc'] ?? '').toString(),
      name: (p['contractDesc'] ?? '').toString(),
      quantity: qty,
      entryPrice: avgCost,
      currentPrice: mktPrice,
      marketValue: parseNum(p['mktValue']),
      pnl: parseNum(p['unrealizedPnl']),
      pnlPct: pnlPct,
      side: isLong ? 'LONG' : 'SHORT',
      sector: (p['sector'] ?? '').toString(),
      assetClass: (p['assetClass'] ?? 'STK').toString(),
      broker: 'ibkr',
    );
  }

  /// A row from the E*TRADE proxy's /portfolio. Same shape out, different
  /// field names in — and a synthetic conid, since E*TRADE has none.
  factory Position.fromEtrade(Map<String, dynamic> p) {
    final qty = parseNum(p['quantity']);
    final isLong = qty > 0;
    final avgCost = parseNum(p['avgCost']);
    final mktPrice = parseNum(p['lastPrice']);
    final symbol = (p['symbol'] ?? '').toString().toUpperCase();
    // For shorts a falling price is a GAIN — flip the sign so % matches P&L.
    final pnlPct = p['unrealizedPnlPct'] != null
        ? parseNum(p['unrealizedPnlPct'])
        : (avgCost > 0 ? (isLong ? 1 : -1) * ((mktPrice - avgCost) / avgCost) * 100 : 0.0);
    final isOption = p['securityType'] == 'OPTN';
    // An option holding is a specific leg, so it gets a leg's id. The product
    // block is where E*TRADE puts the expiry, right and strike.
    final prod = p['product'] is Map
        ? Map<String, dynamic>.from(p['product'] as Map)
        : const <String, dynamic>{};
    return Position(
      conid: isOption
          ? EtradeIds.idFor(EtradeRef.option(
              symbol: (prod['symbol'] ?? symbol).toString().toUpperCase(),
              year: parseNum(prod['expiryYear']).toInt(),
              month: parseNum(prod['expiryMonth']).toInt(),
              day: parseNum(prod['expiryDay']).toInt(),
              right: prod['callPut'] == 'PUT' ? 'P' : 'C',
              strike: parseNum(prod['strikePrice']),
            ))
          : EtradeIds.stockId(symbol),
      symbol: symbol,
      name: symbol,
      quantity: qty,
      entryPrice: avgCost,
      currentPrice: mktPrice,
      marketValue: parseNum(p['marketValue']),
      pnl: parseNum(p['unrealizedPnl']),
      pnlPct: pnlPct,
      side: isLong ? 'LONG' : 'SHORT',
      sector: '',
      assetClass: isOption ? 'OPT' : 'STK',
      broker: 'etrade',
    );
  }

  bool get isShort => quantity < 0;
  double get size => quantity.abs();

  /// P&L recomputed from a given live price, so a card's "Now" and its P&L can
  /// never contradict each other.
  Position atPrice(double? live) {
    if (live == null || live <= 0 || !(entryPrice > 0)) return this;
    // Signed quantity makes the cash P&L come out right for a short on its
    // own. The PERCENTAGE does not: a short gains when the price falls, so its
    // sign has to be flipped or a winning short reads as a loss.
    final d = quantity < 0 ? -1 : 1;
    return Position(
      conid: conid,
      symbol: symbol,
      name: name,
      quantity: quantity,
      entryPrice: entryPrice,
      currentPrice: live,
      marketValue: marketValue,
      pnl: (live - entryPrice) * quantity,
      pnlPct: ((live - entryPrice) / entryPrice) * 100 * d,
      side: side,
      sector: sector,
      assetClass: assetClass,
      broker: broker,
    );
  }
}

extension EtradePosition on Position {
  /// True when this row came from E*TRADE (see [etradeConid]).
  bool get isEtrade => conid < 0;
}

class AccountSummary {
  final double netLiquidation;
  final double buyingPower;
  final double availableFunds;
  final double initMarginReq;
  final double maintMarginReq;
  final double excessLiquidity;
  final double totalCash;
  final double unrealizedPnl;
  final double realizedPnl;

  const AccountSummary({
    this.netLiquidation = 0,
    this.buyingPower = 0,
    this.availableFunds = 0,
    this.initMarginReq = 0,
    this.maintMarginReq = 0,
    this.excessLiquidity = 0,
    this.totalCash = 0,
    this.unrealizedPnl = 0,
    this.realizedPnl = 0,
  });

  factory AccountSummary.fromIbkr(Map<String, dynamic> d) {
    double amt(String k) {
      final v = d[k];
      if (v is Map && v['amount'] != null) return parseNum(v['amount']);
      return parseNum(v);
    }

    return AccountSummary(
      netLiquidation: amt('netliquidation'),
      buyingPower: amt('buyingpower'),
      availableFunds: amt('availablefunds'),
      initMarginReq: amt('initmarginreq'),
      maintMarginReq: amt('maintmarginreq'),
      excessLiquidity: amt('excessliquidity'),
      totalCash: amt('totalcashvalue'),
      unrealizedPnl: amt('unrealizedpnl'),
      realizedPnl: amt('realizedpnl'),
    );
  }
}

typedef OrderStatus = String; // Working | Filled | Canceled | Rejected

class BrokerOrder {
  final String orderId;
  final int conid;
  final String symbol;
  final String side; // BUY | SELL
  final String type;
  final double quantity;
  final double filled;
  final double price;
  final OrderStatus status;
  final String rawStatus;
  final String tif;
  final double avgPrice;
  final String session; // REGULAR | EXTENDED
  final int timeMs;
  final String time;

  /// What the broker ACTUALLY called it. BUY/SELL cannot say whether a sale
  /// opened a short or closed a long, and at E*TRADE roughly half the book is
  /// SELL_SHORT or BUY_TO_COVER. Collapsed to SELL, a short ENTRY renders as a
  /// bullish exit. IBKR has no equivalent, so there it is just the side.
  final String action;

  /// Fees plus commission for the order as placed. A stock sale carries fees
  /// and no commission; an "or" between them would lose one.
  final double fees;

  const BrokerOrder({
    required this.orderId,
    required this.conid,
    required this.symbol,
    required this.side,
    required this.type,
    required this.quantity,
    required this.filled,
    required this.price,
    required this.status,
    required this.rawStatus,
    required this.tif,
    required this.avgPrice,
    required this.session,
    required this.timeMs,
    required this.time,
    this.action = '',
    this.fees = 0,
  });

  /// `mapStatus` from ibkr.ts.
  static OrderStatus mapStatus(String s) {
    if (['Submitted', 'PreSubmitted', 'PendingSubmit'].contains(s)) return 'Working';
    if (s == 'Filled') return 'Filled';
    if (['Cancelled', 'PendingCancel'].contains(s)) return 'Canceled';
    return 'Rejected';
  }

  factory BrokerOrder.fromIbkr(Map<String, dynamic> o) {
    final ms = parseNum(o['lastExecutionTime_r']).toInt();
    final t = ms > 0 ? DateTime.fromMillisecondsSinceEpoch(ms) : DateTime.now();
    final h12 = t.hour % 12 == 0 ? 12 : t.hour % 12;
    return BrokerOrder(
      orderId: (o['orderId'] ?? '').toString(),
      conid: parseNum(o['conid']).toInt(),
      symbol: (o['ticker'] ?? o['symbol'] ?? '').toString(),
      side: (o['side'] == 'B' || o['side'] == 'BUY') ? 'BUY' : 'SELL',
      type: (o['orderType'] ?? '').toString(),
      quantity: parseNum(o['totalSize']),
      filled: parseNum(o['filledQuantity']),
      // Stop orders keep their trigger in auxPrice/stop_price, not price.
      price: parseNum(o['price'] ?? o['auxPrice'] ?? o['stop_price'] ?? o['stopPrice'] ?? o['avgPrice']),
      status: mapStatus((o['status'] ?? '').toString()),
      rawStatus: (o['status'] ?? '').toString(),
      tif: (o['timeInForce'] ?? o['tif'] ?? '').toString(),
      avgPrice: parseNum(o['avgPrice']),
      session: o['outsideRth'] == true ? 'EXTENDED' : 'REGULAR',
      timeMs: ms,
      time: '${h12.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')} '
          '${t.hour < 12 ? 'AM' : 'PM'}',
      action: (o['side'] == 'B' || o['side'] == 'BUY') ? 'BUY' : 'SELL',
    );
  }

  /// A row from the E*TRADE proxy's order book.
  factory BrokerOrder.fromEtrade(Map<String, dynamic> o) {
    final sym = (o['symbol'] ?? '').toString().toUpperCase();
    final action = (o['action'] ?? '').toString().toUpperCase();
    final isOption = o['securityType'] == 'OPTN';
    final prod = o['product'] is Map
        ? Map<String, dynamic>.from(o['product'] as Map)
        : const <String, dynamic>{};
    final ms = parseNum(o['executedTime']).toInt() != 0
        ? parseNum(o['executedTime']).toInt()
        : parseNum(o['placedTime']).toInt();
    final t = ms > 0 ? DateTime.fromMillisecondsSinceEpoch(ms) : DateTime.now();
    final h12 = t.hour % 12 == 0 ? 12 : t.hour % 12;
    return BrokerOrder(
      orderId: (o['orderId'] ?? '').toString(),
      conid: isOption
          ? EtradeIds.idFor(EtradeRef.option(
              symbol: (prod['symbol'] ?? sym).toString().toUpperCase(),
              year: parseNum(prod['expiryYear']).toInt(),
              month: parseNum(prod['expiryMonth']).toInt(),
              day: parseNum(prod['expiryDay']).toInt(),
              right: prod['callPut'] == 'PUT' ? 'P' : 'C',
              strike: parseNum(prod['strikePrice']),
            ))
          : EtradeIds.stockId(sym),
      symbol: sym,
      // BUY, BUY_TO_COVER, BUY_OPEN and BUY_CLOSE all buy.
      side: action.startsWith('BUY') ? 'BUY' : 'SELL',
      type: (o['priceType'] ?? '').toString(),
      quantity: parseNum(o['quantity']),
      filled: parseNum(o['filledQuantity']),
      // Stop orders keep their trigger in stopPrice, limits in limitPrice.
      price: parseNum(o['limitPrice']) != 0
          ? parseNum(o['limitPrice'])
          : (parseNum(o['stopPrice']) != 0
              ? parseNum(o['stopPrice'])
              : parseNum(o['avgExecutionPrice'])),
      status: mapEtradeStatus((o['status'] ?? '').toString()),
      rawStatus: (o['status'] ?? '').toString(),
      tif: (o['orderTerm'] ?? '').toString(),
      avgPrice: parseNum(o['avgExecutionPrice']),
      session: (o['marketSession'] ?? '').toString(),
      timeMs: ms,
      time: '${h12.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')} '
          '${t.hour < 12 ? 'AM' : 'PM'}',
      action: action,
      fees: parseNum(o['estimatedFees']) + parseNum(o['estimatedCommission']),
    );
  }

  /// E*TRADE's own statuses, reduced to the four the app shows. Anything not
  /// final — OPEN, PARTIAL, INDIVIDUAL_FILLS, CANCEL_REQUESTED — is Working.
  static OrderStatus mapEtradeStatus(String s) {
    switch (s.toUpperCase()) {
      case 'EXECUTED':
        return 'Filled';
      case 'CANCELLED':
      case 'CANCEL_REQUESTED':
      case 'EXPIRED':
        return 'Canceled';
      case 'REJECTED':
        return 'Rejected';
      default:
        return 'Working';
    }
  }

  /// `orderRole` from routes/_app.orders.tsx — what the order is FOR, which is
  /// not the same as which way it points.
  ({String label, String tone})? get role {
    final t = type.toUpperCase();
    if (t.contains('TRAIL')) return (label: 'TRAILING SL', tone: 'bear');
    if (t.contains('STOP') || t == 'STP') return (label: 'STOP LOSS', tone: 'bear');
    // Only a sale that closes a long can be taking a profit.
    final closingLong = side == 'SELL';
    if ((t.contains('LIMIT') || t == 'LMT') && closingLong) {
      return (label: 'TAKE PROFIT', tone: 'bull');
    }
    return null;
  }
}

class Trade {
  final String executionId;
  final String symbol;
  final String side; // BUY | SELL
  final double quantity;
  final double price;
  final int time;
  final double commission;
  final double netAmount;
  final String orderRef;

  /// A row with no commission on it is NOT a row that cost nothing.
  ///
  /// IBKR lists an execution's commission for a while and then stops — the
  /// field is simply gone from a fill of an earlier day. The fill is the same
  /// fill; what it cost is then only in the saved history. Counted at zero and
  /// said to be unknown, so a page can say so rather than print a profit
  /// nothing was taken off.
  final bool commissionUnknown;

  /// The order this fill belongs to, where the broker says. Used to tell a
  /// real zero commission from an unknown one: IBKR charges an order on one
  /// or two of its executions and lists the rest at 0.
  final String? orderId;

  const Trade({
    required this.executionId,
    required this.symbol,
    required this.side,
    required this.quantity,
    required this.price,
    required this.time,
    required this.commission,
    required this.netAmount,
    required this.orderRef,
    this.commissionUnknown = false,
    this.orderId,
  });

  Trade copyWith({double? commission, bool? commissionUnknown}) => Trade(
        executionId: executionId,
        symbol: symbol,
        side: side,
        quantity: quantity,
        price: price,
        time: time,
        commission: commission ?? this.commission,
        netAmount: netAmount,
        orderRef: orderRef,
        commissionUnknown: commissionUnknown ?? this.commissionUnknown,
        orderId: orderId,
      );

  factory Trade.fromIbkr(Map<String, dynamic> t) {
    int ms;
    if (t['trade_time_r'] is num) {
      ms = (t['trade_time_r'] as num).toInt();
    } else {
      ms = DateTime.tryParse((t['trade_time'] ?? '').toString())?.millisecondsSinceEpoch ?? 0;
    }
    return Trade(
      executionId: (t['execution_id'] ?? t['exec_id'] ?? '').toString(),
      symbol: (t['symbol'] ?? t['ticker'] ?? t['contract_description_1'] ?? '').toString(),
      side: (t['side'] == 'B' || t['side'] == 'BUY') ? 'BUY' : 'SELL',
      quantity: parseNum(t['size']),
      price: parseNum(t['price']),
      time: ms,
      commission: parseNum(t['commission']),
      // A row with no commission on it is not a row that cost nothing.
      commissionUnknown: t['commission'] == null || t['commission'] == '',
      netAmount: parseNum(t['net_amount']),
      orderRef: (t['order_ref'] ?? '').toString(),
      orderId: t['order_id']?.toString(),
    );
  }

  /// A row of the saved archive. Written by the server-side mailer, which
  /// polls both desks and archives every fill; the phone only reads it.
  factory Trade.fromArchive(Map<String, dynamic> r) => Trade(
        executionId: (r['execution_id'] ?? '').toString(),
        symbol: (r['symbol'] ?? '').toString(),
        side: (r['side'] ?? 'BUY').toString().toUpperCase() == 'SELL'
            ? 'SELL'
            : 'BUY',
        quantity: parseNum(r['quantity']),
        price: parseNum(r['price']),
        time: DateTime.tryParse((r['traded_at'] ?? '').toString())
                ?.millisecondsSinceEpoch ??
            0,
        commission: parseNum(r['commission']),
        netAmount: parseNum(r['net_amount']),
        orderRef: (r['order_ref'] ?? '').toString(),
      );

  /// What the row's Value column shows.
  double get value => (netAmount != 0 ? netAmount : price * quantity).abs();
}

/// A market-data snapshot. Field ids are IBKR's: 31 last, 55 symbol, 70 high,
/// 71 low, 82 change, 83 change %, 84 bid, 86 ask, 87 volume (formatted),
/// 7295 open, 7741 prior close, 7762 volume (raw).
class Snapshot {
  final int conid;
  final String symbol;
  final double last;
  final double change;
  final double changePct;
  final double bid;
  final double ask;
  final double high;
  final double low;
  final double open;
  final double prevClose;
  final double volume;

  const Snapshot({
    required this.conid,
    required this.symbol,
    required this.last,
    required this.change,
    required this.changePct,
    required this.bid,
    required this.ask,
    required this.high,
    required this.low,
    required this.open,
    required this.prevClose,
    required this.volume,
  });

  factory Snapshot.fromIbkr(Map<String, dynamic> d) {
    final last = parseNum(d['31']);
    final change = parseNum(d['82']);
    // Prefer field 7741 (prior close); fall back to last - change.
    // NOTE: 7296 is "today's close" (empty during the session), not this.
    final prevClose = parseNum(d['7741']) != 0
        ? parseNum(d['7741'])
        : (last != 0 && change != 0 ? last - change : 0.0);
    return Snapshot(
      conid: parseNum(d['conid']).toInt(),
      symbol: (d['55'] ?? '').toString(),
      last: last,
      change: change,
      changePct: parseNum(d['83']),
      bid: parseNum(d['84']),
      ask: parseNum(d['86']),
      high: parseNum(d['70']),
      low: parseNum(d['71']),
      open: parseNum(d['7295']),
      prevClose: prevClose,
      volume: d['7762'] != null ? parseNum(d['7762']) : parseVolume(d['87']),
    );
  }

  Snapshot withSymbol(String s) => Snapshot(
        conid: conid,
        symbol: s,
        last: last,
        change: change,
        changePct: changePct,
        bid: bid,
        ask: ask,
        high: high,
        low: low,
        open: open,
        prevClose: prevClose,
        volume: volume,
      );

  /// Position of the last price within today's range: 100 = at high, 0 = low.
  double get rangePos => high > low ? ((last - low) / (high - low)) * 100 : 50;

  /// Open vs prior close.
  double get gapPct =>
      open > 0 && prevClose > 0 ? ((open - prevClose) / prevClose) * 100 : 0;
}

class AuthStatus {
  final bool authenticated;
  final bool connected;
  final bool competing;

  const AuthStatus({
    this.authenticated = false,
    this.connected = false,
    this.competing = false,
  });

  factory AuthStatus.fromJson(Map<String, dynamic> j) => AuthStatus(
        authenticated: j['authenticated'] == true,
        connected: j['connected'] == true,
        competing: j['competing'] == true,
      );
}

class ChartBar {
  final int t;
  final double o, h, l, c, v;
  const ChartBar({
    required this.t,
    required this.o,
    required this.h,
    required this.l,
    required this.c,
    required this.v,
  });

  factory ChartBar.fromIbkr(Map<String, dynamic> d) => ChartBar(
        t: parseNum(d['t']).toInt(),
        o: parseNum(d['o']),
        h: parseNum(d['h']),
        l: parseNum(d['l']),
        c: parseNum(d['c']),
        v: parseNum(d['v']),
      );
}
