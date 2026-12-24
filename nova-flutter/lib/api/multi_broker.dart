import '../models/broker.dart';
import 'broker.dart';

/// Both desks at once — a port of lib/api/multi-broker.ts.
///
/// broker.dart picks ONE desk and routes every call there. That is right for
/// anything that ACTS — an order goes to one broker or the other, never to
/// "both" — but wrong for anything that REPORTS. Money at IBKR and at E*TRADE
/// wants one Positions screen, one Orders screen, one P&L, with each row
/// saying where it lives.
///
/// Three rules hold everywhere below, the same three the web keeps:
///
///  1. ONE BROKER DOWN IS NOT A BLANK SCREEN. Every fan-out catches per desk,
///     never all-or-nothing. If E*TRADE's token expired at midnight ET, the
///     IBKR rows still render and the failure is reported for its own desk.
///  2. EVERY ROW CARRIES ITS BROKER. Not a screen-level heading — the tag
///     rides on the row, because the rows are interleaved once sorted, and an
///     action has to be aimed at the desk that actually holds the position.
///  3. SYNTHETIC CONIDS ARE NOT UNIQUE ACROSS BROKERS. E*TRADE conids are
///     minted locally from the ticker, so keys must carry the broker too.

/// What one desk answered, or why it could not.
class BrokerResult<T> {
  final BrokerId broker;
  final T? data;
  final String? error;

  const BrokerResult({required this.broker, this.data, this.error});

  bool get ok => error == null;
  String get label => broker.short;
}

/// A row and the desk it came from.
class Tagged<T> {
  final T row;
  final BrokerId broker;
  const Tagged(this.row, this.broker);
}

const _order = [BrokerId.ibkr, BrokerId.etrade];

/// Run one read against every desk. Never throws: a desk that fails comes back
/// as ok:false so the screen can show the rest and say what is missing.
Future<List<BrokerResult<T>>> fromAllBrokers<T>(
  Future<T> Function(BrokerId) read,
) async {
  final futures = _order.map((b) async {
    try {
      return BrokerResult<T>(broker: b, data: await read(b));
    } catch (e) {
      return BrokerResult<T>(broker: b, error: _reason(e));
    }
  });
  return Future.wait(futures);
}

String _reason(Object e) {
  final s = e.toString().replaceFirst('Exception: ', '').trim();
  return s.isEmpty ? 'request failed' : s;
}

/// The desks that failed, for a one-line notice above a merged table.
List<BrokerResult<T>> failures<T>(List<BrokerResult<T>> rs) =>
    rs.where((r) => !r.ok).toList();

/// A key that stays unique with two desks on screen. E*TRADE's conids are
/// synthetic and can equal a real IBKR one, so neither conid nor symbol alone
/// is safe.
String rowKey(BrokerId b, List<Object> parts) =>
    '${b.name}:${parts.join(":")}';

List<Tagged<T>> _merge<T>(List<BrokerResult<List<T>>> rs) => [
      for (final r in rs)
        for (final row in r.data ?? const []) Tagged(row as T, r.broker),
    ];

/* ------------------------------------------------------------- positions */

class AllPositions {
  final List<Position> rows;
  final List<BrokerResult<List<Position>>> results;
  const AllPositions(this.rows, this.results);
}

/// Position already carries `broker`, so these rows need no wrapper.
Future<AllPositions> getAllPositions() async {
  final results = await fromAllBrokers((b) => Broker.positionsAt(b));
  final rows = [for (final r in results) ...?r.data]
    ..sort((a, b) => b.marketValue.abs().compareTo(a.marketValue.abs()));
  return AllPositions(rows, results);
}

/* ---------------------------------------------------------------- orders */

class AllOrders {
  final List<Tagged<BrokerOrder>> rows;
  final List<BrokerResult<List<BrokerOrder>>> results;
  const AllOrders(this.rows, this.results);
}

Future<AllOrders> getAllOrders() async {
  final results = await fromAllBrokers((b) => Broker.ordersAt(b));
  final rows = _merge(results)
    ..sort((a, b) => b.row.timeMs.compareTo(a.row.timeMs));
  return AllOrders(rows, results);
}

/* ---------------------------------------------------------------- trades */

class AllTrades {
  final List<Tagged<Trade>> rows;
  final List<BrokerResult<List<Trade>>> results;
  const AllTrades(this.rows, this.results);
}

Future<AllTrades> getAllTrades({int days = 6}) async {
  final results = await fromAllBrokers((b) => Broker.tradesAt(b, days: days));
  final rows = _merge(results)..sort((a, b) => b.row.time.compareTo(a.row.time));
  return AllTrades(rows, results);
}

/* -------------------------------------------------------------- balances */

class AllBalances {
  final List<BrokerResult<AccountSummary>> results;

  /// Every desk's figures added up — only the desks that answered.
  final AccountSummary combined;

  /// True when at least one desk failed, so the total is UNDERSTATED. A
  /// combined number that quietly omits an account is worse than none.
  final bool partial;

  const AllBalances(this.results, this.combined, this.partial);
}

Future<AllBalances> getAllBalances() async {
  final results = await fromAllBrokers((b) => Broker.summaryAt(b));
  var net = 0.0, bp = 0.0, avail = 0.0, initM = 0.0, maintM = 0.0;
  var excess = 0.0, cash = 0.0, unreal = 0.0, real = 0.0;
  for (final r in results) {
    final d = r.data;
    if (!r.ok || d == null) continue;
    net += d.netLiquidation;
    bp += d.buyingPower;
    avail += d.availableFunds;
    initM += d.initMarginReq;
    maintM += d.maintMarginReq;
    excess += d.excessLiquidity;
    cash += d.totalCash;
    unreal += d.unrealizedPnl;
    real += d.realizedPnl;
  }
  return AllBalances(
    results,
    AccountSummary(
      netLiquidation: net,
      buyingPower: bp,
      availableFunds: avail,
      initMarginReq: initM,
      maintMarginReq: maintM,
      excessLiquidity: excess,
      totalCash: cash,
      unrealizedPnl: unreal,
      realizedPnl: real,
    ),
    results.any((r) => !r.ok),
  );
}

/* -------------------------------------------------------------- sessions */

/// Who is connected right now — drives the header pills and the Broker screen.
Future<List<BrokerResult<AuthStatus>>> getAllAuthStatus() =>
    fromAllBrokers((b) => Broker.authStatusAt(b));

/// Desks that are actually usable this moment.
List<BrokerId> connectedBrokers(List<BrokerResult<AuthStatus>> ss) =>
    ss.where((s) => s.ok && s.data?.authenticated == true).map((s) => s.broker).toList();
