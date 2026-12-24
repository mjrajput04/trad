import 'package:supabase_flutter/supabase_flutter.dart' hide Snapshot;

import '../models/broker.dart';
import 'broker.dart';
import 'multi_broker.dart';

/// The saved trade archive — a focused port of lib/trade-store.ts and the
/// parts of lib/trade-merge.ts the phone needs.
///
/// A broker only answers for so long: IBKR stops at a week, E*TRADE's order
/// book goes back two years. Everything older lives in Postgres, one table per
/// desk, and that is what makes an all-time history possible.
///
/// READ ONLY, unlike the web. The server-side mailer polls both desks every
/// cycle and archives what it finds, so the phone has nothing to add — and a
/// second writer racing the mailer over the same execution ids would be a
/// liability, not a feature. Where the archive is behind, the fix is on the
/// server, not here.

/// One table per broker. These are different accounts at different firms, so
/// a shared archive would mix two sets of executions into one P&L and one
/// history — and IBKR's execution ids would collide on nothing and merge on
/// nothing.
String _tableFor(BrokerId b) =>
    b == BrokerId.etrade ? 'etrade_trades' : 'ibkr_trades';

/// Rows the database hands back in one request, however many are asked for.
const _pageSize = 1000;

/// Does this archived row belong to THIS desk?
///
/// A table can hold rows that are not its desk's: the archive predates the
/// second desk, and the mailer wrote E*TRADE fills into the IBKR table before
/// it learned to tell them apart. Decided from the execution id's shape and
/// the row's own `broker` column where it has one.
bool keepArchivedRow(Map<String, dynamic> row, BrokerId desk) {
  final id = (row['execution_id'] ?? '').toString();
  // The proxy's own order ids: E*TRADE's, whatever table they sit in.
  if (RegExp(r'^etord-', caseSensitive: false).hasMatch(id)) {
    return desk == BrokerId.etrade;
  }
  if (desk == BrokerId.etrade) return false;
  if (RegExp(r'^etrade:', caseSensitive: false).hasMatch(id)) return false;
  // A bare number is an E*TRADE order id, not an IBKR execution id.
  if (RegExp(r'^\d+$').hasMatch(id)) return false;
  final said = row['broker'] is String
      ? (row['broker'] as String).trim().toLowerCase()
      : '';
  return said.isEmpty ? true : said == desk.name;
}

/// The archive and the broker's live answer as one list, newest first.
///
/// WHERE BOTH HOLD A ROW, THE LIVE ONE STANDS. The archive is written once and
/// never updated, and a row is not always final when first seen: an E*TRADE
/// "execution" is an order, and an order caught while still filling is
/// archived with the quantity filled so far. With the archive winning, that
/// part-fill would stand for good — the rest of the order never counted, the
/// position never closed.
///
/// One thing on a live row does come from the archive: its COMMISSION. IBKR
/// stops listing it on executions of earlier days, and a live row with no
/// commission standing over a saved row that has one made every such fill
/// free. So where the live row does not say what it cost, the saved row does.
/// A commission the broker DOES list stands, a zero included.
///
/// A saved zero has two meanings, and they are told apart by the order. IBKR
/// charges an order on one or two of its executions and lists the rest at 0:
/// saved while listed, that zero is the truth. A fill first saved after IBKR
/// had dropped the field is saved at zero as well, and that zero is nobody's
/// knowledge of anything. Beside an execution of the same order that WAS
/// charged, a zero is a zero; with no charge anywhere on the order, the row
/// goes on saying its commission is unknown.
List<Trade> mergeHistory(List<Trade> archived, List<Trade> live) {
  final saved = {for (final t in archived) t.executionId: t};
  final fresh = {for (final t in live) t.executionId};

  Trade? twinOf(Trade t) =>
      t.commissionUnknown ? saved[t.executionId] : null;

  // Orders with an execution that is known to have been charged.
  final charged = <String>{};
  for (final t in live) {
    final cost = t.commissionUnknown ? twinOf(t)?.commission : t.commission;
    if (t.orderId != null && (cost ?? 0).abs() > 0) charged.add(t.orderId!);
  }

  final stand = <Trade>[];
  for (final t in live) {
    final twin = twinOf(t);
    if (twin == null) {
      stand.add(t);
      continue;
    }
    final known = twin.commission.abs() > 0 ||
        (t.orderId != null && charged.contains(t.orderId));
    stand.add(t.copyWith(
      commission: twin.commission,
      commissionUnknown: !known,
    ));
  }

  final out = [
    ...stand,
    ...archived.where((t) => !fresh.contains(t.executionId)),
  ]..sort((a, b) => b.time.compareTo(a.time));
  return out;
}

/// How long a fill is given for the broker to put a commission on it.
const commissionWait = Duration(minutes: 10);

/// Fills counted with no commission because nobody knows what they cost.
///
/// Not a fill still in its first minutes, whose commission is on its way. And
/// only on a desk charged commissions at all: where the fills whose cost IS
/// known all cost nothing, a fill without one is just a fill.
List<Trade> fillsWithoutCost(List<Trade> trades, int now) {
  final known = trades
      .where((t) => !t.commissionUnknown && t.orderRef != 'provisional')
      .toList();
  if (known.isNotEmpty && !known.any((t) => t.commission.abs() > 0)) {
    return const [];
  }
  return trades
      .where((t) =>
          t.commissionUnknown && now - t.time >= commissionWait.inMilliseconds)
      .toList();
}

bool _isNoTable(Object e) {
  final s = e.toString().toLowerCase();
  return s.contains('does not exist') ||
      s.contains('not find the table') ||
      s.contains('schema cache') ||
      (e is PostgrestException && (e.code == '42P01' || e.code == 'PGRST205'));
}

/// One desk's saved archive, newest first — and only that desk's.
///
/// WHOLE, which means paged: the database hands back a thousand rows a
/// request however many are asked for, so a single read would stop at the
/// newest thousand and a P&L walk would start mid-position with nothing on the
/// page saying so.
Future<List<Trade>> archivedFor(BrokerId desk) async {
  final table = _tableFor(desk);
  final db = Supabase.instance.client;
  final rows = <Map<String, dynamic>>[];

  for (var from = 0;; from += _pageSize) {
    final page = await db
        .from(table)
        .select()
        .order('traded_at', ascending: false)
        .order('execution_id', ascending: true)
        .range(from, from + _pageSize - 1);
    final got = [for (final r in page) Map<String, dynamic>.from(r as Map)];
    rows.addAll(got);
    if (got.length < _pageSize) break;
    // A runaway guard: 100k fills is far past anything this account will see,
    // and an endless loop here would hang the page rather than show it short.
    if (from > 100000) break;
  }

  return [
    for (final r in rows)
      if (keepArchivedRow(r, desk)) Trade.fromArchive(r),
  ];
}

/// What one desk's whole history stands on, and what is missing from it.
class DeskHistory {
  final BrokerId broker;

  /// Archive ∪ the desk's live window, deduped by execution id, newest first.
  final List<Trade> trades;

  /// The broker answered. False means no session — what is here is archive
  /// only.
  final bool liveOk;

  /// The saved history answered. False means fills older than the broker
  /// itself returns are missing.
  final bool archiveOk;

  /// Whichever side failed, in words, for a page that must not imply a total
  /// is whole.
  final String? error;

  const DeskHistory({
    required this.broker,
    required this.trades,
    required this.liveOk,
    required this.archiveOk,
    this.error,
  });
}

/// How far back to ask each broker for. The broker layer clamps to what its
/// own source can reach.
///
/// This used to ask for 7 days flat, on the assumption that the archive held
/// the rest. Where the archive does not exist, that assumption quietly deletes
/// history — on the web it once cost 38 fills and $3,211.87 of realized
/// profit, with every symbol still closing flat so even the leftover check had
/// nothing to object to.
const fullHistoryDays = 730;

/// One desk's whole history: its archive and its live window, merged.
///
/// Neither side failing is fatal. The archive alone still gives everything up
/// to the last save; the live window alone still gives the recent days. The
/// page is told which it is standing on.
Future<DeskHistory> getDeskHistory(BrokerId desk) async {
  List<Trade> archived = const [];
  var archiveOk = true;
  String? archiveErr;
  try {
    archived = await archivedFor(desk);
  } catch (e) {
    archiveOk = false;
    // A table that was never created is not an error worth alarming about:
    // this desk simply has no archive, and its live window is the whole of
    // what there is.
    archiveErr = _isNoTable(e) ? null : 'saved history: $e';
    if (_isNoTable(e)) archiveOk = true;
  }

  List<Trade> live = const [];
  var liveOk = true;
  String? liveErr;
  try {
    live = await Broker.tradesAt(desk, days: fullHistoryDays);
  } catch (e) {
    liveOk = false;
    liveErr = '${desk.short} did not answer: $e';
  }

  return DeskHistory(
    broker: desk,
    trades: mergeHistory(archived, live),
    liveOk: liveOk,
    archiveOk: archiveOk,
    error: liveErr ?? archiveErr,
  );
}

/// Every fill from every desk, newest first, each tagged with its desk.
///
/// Execution ids are only unique WITHIN a broker, so nothing here dedupes
/// across them: two firms can legitimately issue the same id for different
/// trades.
class AllTimeHistory {
  final List<Tagged<Trade>> trades;

  /// Per desk, so a page can name which one came up short.
  final List<DeskHistory> sources;

  /// True when any desk failed: the list is not the whole story.
  final bool partial;

  const AllTimeHistory({
    required this.trades,
    required this.sources,
    required this.partial,
  });
}

Future<AllTimeHistory> getAllTimeHistory() async {
  final sources = await Future.wait([
    for (final b in BrokerId.values)
      getDeskHistory(b).catchError((Object e) => DeskHistory(
            broker: b,
            trades: const [],
            liveOk: false,
            archiveOk: false,
            error: '$e',
          )),
  ]);
  final trades = <Tagged<Trade>>[
    for (final s in sources)
      for (final t in s.trades) Tagged(t, s.broker),
  ]..sort((a, b) => b.row.time.compareTo(a.row.time));
  return AllTimeHistory(
    trades: trades,
    sources: sources,
    partial: sources.any((s) => s.error != null),
  );
}
