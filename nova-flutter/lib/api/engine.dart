import 'package:dio/dio.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../models/broker.dart';
import 'config.dart';

/// Client for the server-side NOVA Engine — a port of lib/api/engine.ts.
///
/// nginx exposes it at nassphx.com/engine-api/. Every route but /health needs
/// a Supabase access token belonging to the control account; the engine checks
/// that itself, so hiding the page is not the only lock.
class EngineApi {
  EngineApi._();

  static final _dio = Dio(BaseOptions(
    baseUrl: '${ApiConfig.site}/engine-api',
    connectTimeout: const Duration(seconds: 12),
    receiveTimeout: const Duration(seconds: 20),
    validateStatus: (_) => true,
  ));

  static Future<Map<String, dynamic>> _call(String path, [Object? body]) async {
    final token = Supabase.instance.client.auth.currentSession?.accessToken;
    if (token == null) throw EngineException('Not signed in');
    final res = await _dio.request<dynamic>(
      path,
      data: body,
      options: Options(
        method: body == null ? 'GET' : 'POST',
        headers: {'Authorization': 'Bearer $token'},
      ),
    );
    final data = res.data;
    final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
    if (res.statusCode == null || res.statusCode! >= 400) {
      throw EngineException(
        (map['error'] ?? 'Engine request failed (${res.statusCode})').toString(),
      );
    }
    return map;
  }

  static Future<EngineStatus> status() async =>
      EngineStatus.fromJson(await _call('/status'));

  /// Arm or disarm the no-stop auto-trader. Arming needs confirm: 'AUTO'.
  static Future<EngineStatus> setAuto(bool enabled, {String? confirm}) async =>
      EngineStatus.fromJson(
        await _call('/auto', {'enabled': enabled, if (confirm != null) 'confirm': confirm}),
      );

  /// Switch ONE desk on or off for new trades.
  ///
  /// Each desk is its own switch. This used to be one choice between the two —
  /// "trade here" moved the auto-trader to that broker and silently turned the
  /// other off — so one funded account always sat idle. They are two accounts
  /// at two firms with two balances; both can hold a trade at once.
  static Future<EngineStatus> setAutoDesk(BrokerId broker, bool enabled) async =>
      EngineStatus.fromJson(await _call('/config', {
        broker == BrokerId.etrade ? 'autoDeskEtrade' : 'autoDeskIbkr': enabled,
      }));

  /// Close the auto position at market. With no stop loss this is the only
  /// exit a losing trade has.
  ///
  /// The desk is optional only while a single position is open; with two the
  /// engine refuses to guess which one was meant.
  static Future<EngineStatus> closeAuto({BrokerId? broker}) async =>
      EngineStatus.fromJson(await _call(
        '/auto/close',
        broker == null ? const {} : {'broker': broker.name},
      ));

  static Future<EngineStatus> setMode(String mode, {String? confirm}) async =>
      EngineStatus.fromJson(
        await _call('/mode', {'mode': mode, if (confirm != null) 'confirm': confirm}),
      );

  static Future<EngineStatus> setConfig(Map<String, dynamic> cfg) async =>
      EngineStatus.fromJson(await _call('/config', cfg));

  /// Ask the server to push one notification to this account's phones.
  ///
  /// Deliberately not routed through [_call]: the engine answers 503 with the
  /// reason in the body when nothing was sent, and _call turns any 4xx/5xx
  /// into an exception carrying only `error` — which would throw away the one
  /// thing worth having. A failed test that cannot say why it failed is no
  /// better than no test.
  static Future<PushTestResult> testPush() async {
    final token = Supabase.instance.client.auth.currentSession?.accessToken;
    if (token == null) throw EngineException('Not signed in');
    final res = await _dio.request<dynamic>(
      '/push/test',
      data: const <String, dynamic>{},
      options: Options(
        method: 'POST',
        headers: {'Authorization': 'Bearer $token'},
      ),
    );
    final data = res.data;
    final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
    // 401/403 carry `error`, not `why` — the account is not the control
    // account, or the session expired. Say that rather than "0 devices".
    if (map['why'] == null && map['error'] != null) {
      return PushTestResult(ok: false, sent: 0, devices: 0, dead: 0,
          why: [map['error'].toString()]);
    }
    return PushTestResult.fromJson(map);
  }

  static Future<EngineStatus> kill() async =>
      EngineStatus.fromJson(await _call('/kill', const {}));
}

class EngineException implements Exception {
  final String message;
  EngineException(this.message);
  @override
  String toString() => message;
}

double _num(dynamic v) =>
    v is num ? v.toDouble() : double.tryParse('${v ?? ''}') ?? 0;
int _int(dynamic v) => _num(v).toInt();

/// The auto position: one at a time, no stop, held until the target fills.
class AutoPosition {
  final String id, symbol, kind, why;
  final int conid, qty, dir;
  final double? entry;
  final double? exit;
  final double ref, last, pnl, notional;

  /// No fixed take-profit any more: the winner runs and the trail protects it.
  final double? target;

  /// Best unrealized profit this trade has reached, in dollars.
  final double peakPnl;

  /// True once the protective profit stop is resting at the broker.
  final bool trailArmed;

  /// The price that stop currently sits at, and the profit it locks in.
  final double? trailStop;
  final double trailLevelUsd;
  final String status;
  final int opened, heldDays;
  final double downPct;

  const AutoPosition({
    required this.id,
    required this.symbol,
    required this.kind,
    required this.why,
    required this.conid,
    required this.qty,
    required this.dir,
    required this.entry,
    required this.exit,
    required this.ref,
    this.target,
    required this.last,
    required this.pnl,
    required this.notional,
    this.peakPnl = 0,
    this.trailArmed = false,
    this.trailStop,
    this.trailLevelUsd = 0,
    required this.status,
    required this.opened,
    required this.heldDays,
    required this.downPct,
  });

  factory AutoPosition.fromJson(Map<String, dynamic> j) => AutoPosition(
        id: (j['id'] ?? '').toString(),
        symbol: (j['symbol'] ?? '').toString(),
        kind: (j['kind'] ?? 'paper').toString(),
        why: (j['why'] ?? '').toString(),
        conid: _int(j['conid']),
        qty: _int(j['qty']),
        dir: _int(j['dir']) >= 0 ? 1 : -1,
        entry: j['entry'] == null ? null : _num(j['entry']),
        exit: j['exit'] == null ? null : _num(j['exit']),
        ref: _num(j['ref']),
        target: j['target'] == null ? null : _num(j['target']),
        last: _num(j['last']),
        pnl: _num(j['pnl']),
        notional: _num(j['notional']),
        peakPnl: _num(j['peakPnl']),
        trailArmed: j['trailArmed'] == true,
        trailStop: j['trailStop'] == null ? null : _num(j['trailStop']),
        trailLevelUsd: _num(j['trailLevelUsd']),
        status: (j['status'] ?? '').toString(),
        opened: _int(j['opened']),
        heldDays: _int(j['heldDays']),
        downPct: _num(j['downPct']),
      );

  bool get isLong => dir > 0;
  bool get isOpen => status == 'open' || status == 'pending';

  /// How far the price still has to travel to reach the resting profit stop,
  /// in percent. Zero while nothing rests — the trade is running free.
  double get toTargetPct {
    final from = entry ?? ref;
    final to = trailStop ?? target;
    if (from <= 0 || to == null) return 0;
    return (to / from - 1) * 100 * dir;
  }
}

/// Everything the Engine page shows about the auto-trader.
/// E*TRADE as the ENGINE sees it — not as the phone sees it. The engine needs
/// its own access token on the server; without it the desk can be switched on
/// and still place nothing.
class EngineEtrade {
  final String state;
  final bool connected;

  /// Whether the engine has an E*TRADE token installed on the VPS.
  final bool engineAccess;

  const EngineEtrade({
    required this.state,
    required this.connected,
    required this.engineAccess,
  });

  factory EngineEtrade.fromJson(Map<String, dynamic> j) => EngineEtrade(
        state: (j['state'] ?? 'UNKNOWN').toString(),
        connected: j['connected'] == true,
        engineAccess: j['engineAccess'] == true,
      );
}

/// One desk of the auto-trader: switched on or not, what it holds, and ITS OWN
/// CLOCK.
///
/// The clock matters: IBKR runs the 23x5 night and E*TRADE does not, so from
/// 20:00 to 04:00 ET one desk is trading and the other is shut. A single
/// market-wide session line is wrong for one of them for nine hours a night.
class EngineDesk {
  final BrokerId id;
  final String name;
  final bool enabled;
  final bool flat;

  /// "night" | "pre" | "rth" | "post", or null while this desk is shut.
  final String? session;

  /// "HH:MM" while this desk is shut, else null.
  final String? opens;

  /// This desk's whole week, e.g. "07:00–20:00 ET".
  final String? hours;

  /// Open here AND that session is switched on for the auto-trader.
  final bool tradable;
  final AutoPosition? position;

  /// One line in plain words, and when the engine started saying it.
  final ({String text, int at})? note;

  const EngineDesk({
    required this.id,
    required this.name,
    required this.enabled,
    required this.flat,
    this.session,
    this.opens,
    this.hours,
    this.tradable = false,
    this.position,
    this.note,
  });

  factory EngineDesk.fromJson(Map<String, dynamic> j) {
    final note = j['note'];
    return EngineDesk(
      id: (j['id'] ?? 'ibkr').toString() == 'etrade'
          ? BrokerId.etrade
          : BrokerId.ibkr,
      name: (j['name'] ?? '').toString(),
      enabled: j['enabled'] == true,
      flat: j['flat'] != false,
      session: j['session']?.toString(),
      opens: j['opens']?.toString(),
      hours: j['hours']?.toString(),
      tradable: j['tradable'] == true,
      position: j['position'] is Map
          ? AutoPosition.fromJson(Map<String, dynamic>.from(j['position'] as Map))
          : null,
      note: note is Map && note['text'] != null
          ? (text: note['text'].toString(), at: _int(note['at']))
          : null,
    );
  }

  /// What the session badge should say, in the desk's own words.
  String get sessionLabel => switch (session) {
        'night' => 'overnight',
        'pre' => 'pre-market',
        'rth' => 'regular hours',
        'post' => 'after-hours',
        _ => 'shut',
      };
}

class AutoStatus {
  final bool enabled, flat, longOnly, disarmedOnBoot;

  /// A close order is sent but IBKR has not confirmed the fill. The shares may
  /// still be held, and the take-profit order has already been cancelled.
  final bool closing;
  final double realized;

  /// % of a broker's AVAILABLE CASH committed to one trade. Never buying
  /// power: nothing is borrowed, so a margin call cannot happen.
  final double fundsPct;
  final double maxNotionalUsd;

  /// The trail arms here, and the trade can never exit below it.
  final double minProfitUsd;
  final double giveBackUsd, bigProfitUsd, bigTrailPct;
  final int reentryMinutes, trades, wins, losses;

  /// The desk NEW trades go to on an engine from before the desks became
  /// independent. Null on a current engine, which sends [desks] instead.
  final BrokerId? broker;

  /// E*TRADE as the engine sees it. Null when the engine does not report it.
  final EngineEtrade? etrade;

  /// Every desk, each with its own switch, clock and position. Empty on an
  /// engine build that still trades one desk at a time.
  final List<EngineDesk> desks;

  /// True when AUTO only SIMULATES. Armed means real money unless this is set.
  final bool paper;

  /// Size of a practice trade, in dollars — practice has no balance to size
  /// from. Null on an engine build with no practice mode, where the switch is
  /// shown disabled with the reason rather than hidden.
  final double? paperNotionalUsd;

  /// Widest bid/ask the scan will touch, as % of mid. Null where the engine
  /// does not report it.
  final double? maxSpreadPct;

  /// Which sessions outside regular hours the auto-trader may open in. Null
  /// where the engine does not report the switch, which is not the same as
  /// off — a null one is not shown rather than shown unchecked.
  final bool? premarket, afterHours, overnight;

  /// The engine's single open position — what every caller written before the
  /// desks existed reads. Still sent, and still the IBKR one when both are on.
  final AutoPosition? position;
  final List<AutoPosition> closed;

  const AutoStatus({
    required this.enabled,
    required this.flat,
    this.closing = false,
    required this.longOnly,
    required this.disarmedOnBoot,
    required this.fundsPct,
    required this.maxNotionalUsd,
    required this.minProfitUsd,
    required this.giveBackUsd,
    required this.bigProfitUsd,
    required this.bigTrailPct,
    required this.realized,
    required this.reentryMinutes,
    required this.trades,
    required this.wins,
    required this.losses,
    this.broker,
    this.etrade,
    this.desks = const [],
    this.paper = false,
    this.paperNotionalUsd,
    this.maxSpreadPct,
    this.premarket,
    this.afterHours,
    this.overnight,
    required this.position,
    required this.closed,
  });

  static const empty = AutoStatus(
    enabled: false,
    flat: true,
    closing: false,
    longOnly: true,
    disarmedOnBoot: false,
    fundsPct: 90,
    maxNotionalUsd: 50000,
    minProfitUsd: 75,
    giveBackUsd: 40,
    bigProfitUsd: 200,
    bigTrailPct: 25,
    realized: 0,
    reentryMinutes: 0,
    trades: 0,
    wins: 0,
    losses: 0,
    desks: [],
    position: null,
    closed: [],
  );

  factory AutoStatus.fromJson(Map<String, dynamic> j) => AutoStatus(
        enabled: j['enabled'] == true,
        flat: j['flat'] != false,
        closing: j['closing'] == true,
        longOnly: j['longOnly'] != false,
        disarmedOnBoot: j['disarmedOnBoot'] == true,
        fundsPct: _num(j['fundsPct']),
        maxNotionalUsd: _num(j['maxNotionalUsd']),
        minProfitUsd: _num(j['minProfitUsd']),
        giveBackUsd: _num(j['giveBackUsd']),
        bigProfitUsd: _num(j['bigProfitUsd']),
        bigTrailPct: _num(j['bigTrailPct']),
        realized: _num(j['realized']),
        reentryMinutes: _int(j['reentryMinutes']),
        trades: _int(j['trades']),
        wins: _int(j['wins']),
        losses: _int(j['losses']),
        broker: j['broker'] == null
            ? null
            : (j['broker'].toString() == 'etrade'
                ? BrokerId.etrade
                : BrokerId.ibkr),
        etrade: j['etrade'] is Map
            ? EngineEtrade.fromJson(Map<String, dynamic>.from(j['etrade'] as Map))
            : null,
        paper: j['paper'] == true || j['live'] == false,
        paperNotionalUsd:
            j['paperNotionalUsd'] == null ? null : _num(j['paperNotionalUsd']),
        maxSpreadPct:
            j['maxSpreadPct'] == null ? null : _num(j['maxSpreadPct']),
        premarket: j['premarket'] is bool ? j['premarket'] as bool : null,
        afterHours: j['afterHours'] is bool ? j['afterHours'] as bool : null,
        overnight: j['overnight'] is bool ? j['overnight'] as bool : null,
        desks: ((j['desks'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => EngineDesk.fromJson(Map<String, dynamic>.from(e)))
            .toList(growable: false),
        position: j['position'] is Map
            ? AutoPosition.fromJson(Map<String, dynamic>.from(j['position'] as Map))
            : null,
        closed: ((j['closed'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => AutoPosition.fromJson(Map<String, dynamic>.from(e)))
            .toList(growable: false),
      );

  /// The engine never sets a stop in auto mode. Stated as a value rather than
  /// assumed, so the UI can say it out loud instead of showing a blank.
  bool get hasStopLoss => false;

  double get hitRate => trades == 0 ? 0 : wins / trades * 100;
}

class EngineStatus {
  final String mode;
  final String phase, dayKey;
  final bool gatewayAuthenticated;
  final String? account;
  final int universe;
  final double realized, unrealized;
  final AutoStatus auto;
  final List<({int t, String level, String msg})> log;

  const EngineStatus({
    required this.mode,
    required this.phase,
    required this.dayKey,
    required this.gatewayAuthenticated,
    required this.account,
    required this.universe,
    required this.realized,
    required this.unrealized,
    required this.auto,
    required this.log,
  });

  factory EngineStatus.fromJson(Map<String, dynamic> j) {
    final day = j['day'] is Map ? Map<String, dynamic>.from(j['day'] as Map) : const {};
    final gw = j['gateway'] is Map
        ? Map<String, dynamic>.from(j['gateway'] as Map)
        : const <String, dynamic>{};
    return EngineStatus(
      mode: (j['mode'] ?? 'off').toString(),
      phase: (day['phase'] ?? '—').toString(),
      dayKey: (day['key'] ?? '').toString(),
      gatewayAuthenticated: gw['authenticated'] == true,
      account: gw['account']?.toString(),
      universe: _int(day['universe']),
      realized: _num(day['realized']),
      unrealized: _num(day['unrealized']),
      auto: j['auto'] is Map
          ? AutoStatus.fromJson(Map<String, dynamic>.from(j['auto'] as Map))
          : AutoStatus.empty,
      log: ((j['log'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => (
                t: _int(e['t']),
                level: (e['level'] ?? 'info').toString(),
                msg: (e['msg'] ?? '').toString(),
              ))
          .toList(growable: false),
    );
  }

  bool get isLive => mode == 'live';
}

/// What came back from a test push: whether a phone was reached, and when not,
/// every reason the server could name.
class PushTestResult {
  const PushTestResult({
    required this.ok,
    required this.sent,
    required this.devices,
    required this.dead,
    required this.why,
  });

  /// True only when FCM accepted the message for at least one phone.
  final bool ok;

  /// Phones FCM took the message for.
  final int sent;

  /// Phones registered to this account before the send.
  final int devices;

  /// Registered tokens FCM has disowned; the server deletes these.
  final int dead;

  /// Why it did not work, in plain words. Can be non-empty on success too —
  /// a send that reached two phones and dropped a third stale one is worth
  /// saying out loud.
  final List<String> why;

  factory PushTestResult.fromJson(Map<String, dynamic> j) => PushTestResult(
        ok: j['ok'] == true,
        sent: (j['sent'] as num?)?.toInt() ?? 0,
        devices: (j['devices'] as num?)?.toInt() ?? 0,
        dead: (j['dead'] as num?)?.toInt() ?? 0,
        why: (j['why'] as List?)?.map((e) => e.toString()).toList() ?? const [],
      );

  String get summary {
    if (ok) {
      final s = sent == 1 ? '1 phone' : '$sent phones';
      return 'Sent to $s — it should arrive in a second or two.';
    }
    if (why.isNotEmpty) return why.first;
    return 'Nothing was sent, and the server gave no reason.';
  }
}
