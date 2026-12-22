import '../util/format.dart';

/// Models for the TradeScope alerts engine — a port of lib/api/alerts.ts.
/// Field names and optionality follow the live payload at
/// https://nassphx.com/ts-api/alerts exactly.

typedef AlertSide = String; // "LONG" | "SHORT"

class AlertNews {
  final String sentiment;
  final String engine;
  final String reason;
  final double score;
  final String headline;
  final String source;
  final String url;
  final String when;
  final int count;

  const AlertNews({
    required this.sentiment,
    required this.engine,
    required this.reason,
    required this.score,
    required this.headline,
    required this.source,
    required this.url,
    required this.when,
    required this.count,
  });

  factory AlertNews.fromJson(Map<String, dynamic> j) => AlertNews(
        sentiment: (j['sentiment'] ?? 'Neutral').toString(),
        engine: (j['engine'] ?? '').toString(),
        reason: (j['reason'] ?? '').toString(),
        score: parseNum(j['score']),
        headline: (j['headline'] ?? '').toString(),
        source: (j['source'] ?? '').toString(),
        url: (j['url'] ?? '').toString(),
        when: (j['when'] ?? '').toString(),
        count: (j['count'] is num) ? (j['count'] as num).toInt() : 0,
      );
}

class TsAlert {
  final int id;
  final String symbol;
  final String timeframe;
  final double score;
  final double rsi;
  final double adx;
  final double relVol;
  final double atrPct;
  final List<String> reasons;

  /// Absent on engine builds from before the short side existed, which were
  /// long-only — so absent means LONG.
  final String? side;

  final double entry;
  final double target;
  final double stop;

  /// Original stop at signal time — the right one for a fresh bracket.
  final double? stop0;

  final double targetPct;
  final double stopPct;
  final double riskReward;
  final AlertNews? news;
  final String status;
  final String openedAt;

  // closed alerts only
  final String? closedAt;
  final double? closePrice;

  /// Signed profit %: positive is a win on BOTH sides.
  final double? resultPct;

  const TsAlert({
    required this.id,
    required this.symbol,
    required this.timeframe,
    required this.score,
    required this.rsi,
    required this.adx,
    required this.relVol,
    required this.atrPct,
    required this.reasons,
    this.side,
    required this.entry,
    required this.target,
    required this.stop,
    this.stop0,
    required this.targetPct,
    required this.stopPct,
    required this.riskReward,
    this.news,
    required this.status,
    required this.openedAt,
    this.closedAt,
    this.closePrice,
    this.resultPct,
  });

  factory TsAlert.fromJson(Map<String, dynamic> j) => TsAlert(
        id: (j['id'] is num) ? (j['id'] as num).toInt() : 0,
        symbol: (j['symbol'] ?? '').toString(),
        timeframe: (j['timeframe'] ?? '').toString(),
        score: parseNum(j['score']),
        rsi: parseNum(j['rsi']),
        adx: parseNum(j['adx']),
        relVol: parseNum(j['relVol']),
        atrPct: parseNum(j['atrPct']),
        reasons: ((j['reasons'] as List?) ?? const [])
            .map((e) => e.toString())
            .toList(growable: false),
        side: j['side']?.toString(),
        entry: parseNum(j['entry']),
        target: parseNum(j['target']),
        stop: parseNum(j['stop']),
        stop0: j['stop0'] == null ? null : parseNum(j['stop0']),
        targetPct: parseNum(j['targetPct']),
        stopPct: parseNum(j['stopPct']),
        riskReward: parseNum(j['riskReward']),
        news: j['news'] is Map
            ? AlertNews.fromJson(Map<String, dynamic>.from(j['news'] as Map))
            : null,
        status: (j['status'] ?? '').toString(),
        openedAt: (j['openedAt'] ?? '').toString(),
        closedAt: j['closedAt']?.toString(),
        closePrice: j['closePrice'] == null ? null : parseNum(j['closePrice']),
        resultPct: j['resultPct'] == null ? null : parseNum(j['resultPct']),
      );

  /// `alertSide` — absent side means LONG.
  AlertSide get sideOrLong => side == 'SHORT' ? 'SHORT' : 'LONG';

  bool get isShort => sideOrLong == 'SHORT';

  /// `alertDir` — +1 LONG, -1 SHORT; multiplies a price move into "move in the
  /// trade's favour".
  int get dir => isShort ? -1 : 1;

  /// `valid` — only keep alerts with real levels (the engine occasionally
  /// emits an empty best-trade, which rendered as "Score NaN / $0.00").
  bool get valid => symbol.isNotEmpty && entry > 0 && score.isFinite;

  /// `bracketStop` — the stop to use when opening a fresh bracket. The live
  /// stop may have trailed PAST entry on a winner, which is invalid as an
  /// initial stop-loss, so prefer the original stop0.
  double get bracketStop {
    final s = (stop0 != null && stop0! > 0) ? stop0! : stop;
    if (!(s > 0) || !(entry > 0)) return 0;
    // A long's protective stop sits below entry, a short's above; anything
    // else is bad data and must not become a live order.
    return isShort ? (s > entry ? s : 0) : (s < entry ? s : 0);
  }

  /// `isWorking` — the silent quality gate. A setup is working while the live
  /// price is at or beyond entry in the trade's direction, or has retraced
  /// less than 15% of the entry→stop distance against it. Unknown price counts
  /// as working.
  bool isWorking(double? now) {
    if (now == null || now <= 0) return true;
    if (dir * (now - entry) >= 0) return true;
    final span = dir * (entry - stop); // positive for either side
    if (span <= 0) return true;
    return (dir * (entry - now)) / span < 0.15;
  }

  /// `alertProgress` — signed progress in the trade's favour, as a fraction of
  /// entry. Used to rank cards.
  double progress(double? now) =>
      entry == 0 ? 0 : (dir * ((now ?? entry) - entry)) / entry;
}

class TsStats {
  final int wins, losses, scratches;
  const TsStats({required this.wins, required this.losses, required this.scratches});

  factory TsStats.fromJson(Map<String, dynamic> j) => TsStats(
        wins: parseNum(j['wins']).toInt(),
        losses: parseNum(j['losses']).toInt(),
        scratches: parseNum(j['scratches']).toInt(),
      );
}

/// SPY regime the engine reports for display only — it no longer gates alerts.
class TsRegime {
  final bool ok;
  final bool strong;
  final bool? strongDown;
  final String? checkedAt;
  final double? spy, ema20, ema50;

  const TsRegime({
    required this.ok,
    required this.strong,
    this.strongDown,
    this.checkedAt,
    this.spy,
    this.ema20,
    this.ema50,
  });

  factory TsRegime.fromJson(Map<String, dynamic> j) => TsRegime(
        ok: j['ok'] == true,
        strong: j['strong'] == true,
        strongDown: j['strongDown'] is bool ? j['strongDown'] as bool : null,
        // `checkedAt: null` right after an engine restart means "not measured
        // yet", which the badge hides on — so the key's presence matters.
        checkedAt: j['checkedAt']?.toString(),
        spy: j['spy'] == null ? null : parseNum(j['spy']),
        ema20: j['ema20'] == null ? null : parseNum(j['ema20']),
        ema50: j['ema50'] == null ? null : parseNum(j['ema50']),
      );

  bool get measured => checkedAt != null;
}

class TsAlertsResponse {
  final String updated;
  final double minScore;
  final int scanned;
  final bool marketOpen;
  final TsStats? stats;
  final TsAlert? bestTrade;
  final List<TsAlert> alerts;
  final List<TsAlert> closed;
  final TsRegime? regime;

  /// Whether the engine is issuing NEW alerts right now. Absent on engines
  /// older than 2026-12-03 — treat as unknown, not false.
  final bool? issuing;
  final String? issueWindow;

  /// Most open alerts per side (3 → up to 3 long + 3 short).
  final int? maxPerSide;

  /// "daily-swing" from 2026-12-22: the engine scores completed daily bars and
  /// holds a position up to [holdSessions] sessions. Absent on older engines.
  final String? mode;
  final int? holdSessions;

  /// What the SPY gate allows per side, in the engine's own words
  /// (e.g. long: "SPY strong uptrend", short: "SPY strong downtrend").
  final ({String long, String short})? regimeGate;

  const TsAlertsResponse({
    required this.updated,
    required this.minScore,
    required this.scanned,
    required this.marketOpen,
    this.stats,
    this.bestTrade,
    required this.alerts,
    required this.closed,
    this.regime,
    this.issuing,
    this.issueWindow,
    this.maxPerSide,
    this.mode,
    this.holdSessions,
    this.regimeGate,
  });

  static List<TsAlert> _list(dynamic v) => ((v as List?) ?? const [])
      .whereType<Map>()
      .map((e) => TsAlert.fromJson(Map<String, dynamic>.from(e)))
      .toList(growable: false);

  factory TsAlertsResponse.fromJson(Map<String, dynamic> j) => TsAlertsResponse(
        updated: (j['updated'] ?? '').toString(),
        minScore: parseNum(j['minScore']),
        scanned: parseNum(j['scanned']).toInt(),
        marketOpen: j['marketOpen'] == true,
        stats: j['stats'] is Map
            ? TsStats.fromJson(Map<String, dynamic>.from(j['stats'] as Map))
            : null,
        bestTrade: j['bestTrade'] is Map
            ? TsAlert.fromJson(Map<String, dynamic>.from(j['bestTrade'] as Map))
            : null,
        alerts: _list(j['alerts']),
        closed: _list(j['closed']),
        regime: j['regime'] is Map
            ? TsRegime.fromJson(Map<String, dynamic>.from(j['regime'] as Map))
            : null,
        issuing: j['issuing'] is bool ? j['issuing'] as bool : null,
        issueWindow: j['issueWindow']?.toString(),
        maxPerSide: j['maxPerSide'] == null ? null : parseNum(j['maxPerSide']).toInt(),
        mode: j['mode']?.toString(),
        holdSessions:
            j['holdSessions'] == null ? null : parseNum(j['holdSessions']).toInt(),
        regimeGate: j['regimeGate'] is Map
            ? (
                long: ((j['regimeGate'] as Map)['long'] ?? '').toString(),
                short: ((j['regimeGate'] as Map)['short'] ?? '').toString(),
              )
            : null,
      );

  /// The engine gates both sides on SPY (from 2026-12-22): BUY only in a strong
  /// uptrend, SELL only in the mirror downtrend, nothing while it is mixed.
  bool get isDailySwing => mode == 'daily-swing';
}

class TsQuote {
  final String symbol;
  final String name;
  final double price;
  final double changePct;
  final bool live;

  /// "PRE" | "REGULAR" | "POST" — which session `price` belongs to.
  final String? session;

  const TsQuote({
    required this.symbol,
    required this.name,
    required this.price,
    required this.changePct,
    required this.live,
    this.session,
  });

  factory TsQuote.fromJson(Map<String, dynamic> j) => TsQuote(
        symbol: (j['symbol'] ?? '').toString(),
        name: (j['name'] ?? '').toString(),
        price: parseNum(j['price']),
        changePct: parseNum(j['changePct']),
        live: j['live'] == true,
        session: j['session']?.toString(),
      );
}

/// On-demand quote for a symbol outside the scanner universe.
class TsAdhocQuote {
  final String symbol;
  final double? price;
  final double? changePct;
  final String? session;

  const TsAdhocQuote({
    required this.symbol,
    this.price,
    this.changePct,
    this.session,
  });

  factory TsAdhocQuote.fromJson(Map<String, dynamic> j) => TsAdhocQuote(
        symbol: (j['symbol'] ?? '').toString(),
        price: j['price'] == null ? null : parseNum(j['price']),
        changePct: j['changePct'] == null ? null : parseNum(j['changePct']),
        session: j['session']?.toString(),
      );
}

/// Per-side breakdown the backtest carries for longs and shorts.
class TsSideStats {
  final int trades, wins, losses, scratches;
  final double winRate, profitFactor, expectancyR, avgWinR, avgLossR;

  const TsSideStats({
    required this.trades,
    required this.wins,
    required this.losses,
    required this.scratches,
    required this.winRate,
    required this.profitFactor,
    required this.expectancyR,
    required this.avgWinR,
    required this.avgLossR,
  });

  factory TsSideStats.fromJson(Map<String, dynamic> j) => TsSideStats(
        trades: parseNum(j['trades']).toInt(),
        wins: parseNum(j['wins']).toInt(),
        losses: parseNum(j['losses']).toInt(),
        scratches: parseNum(j['scratches']).toInt(),
        winRate: parseNum(j['winRate']),
        profitFactor: parseNum(j['profitFactor']),
        expectancyR: parseNum(j['expectancyR']),
        avgWinR: parseNum(j['avgWinR']),
        avgLossR: parseNum(j['avgLossR']),
      );
}

class TsBacktest {
  final int trades;
  final double winRate;
  final double profitFactor;
  final double expectancyR;
  final double avgWinR;
  final double avgLossR;
  final double totalReturnPct;
  final double maxDrawdownPct;
  final int maxConsecLosses;
  final double riskPerTrade;
  final int symbols;
  final String updated;
  final TsSideStats? longs, shorts;

  const TsBacktest({
    required this.trades,
    required this.winRate,
    required this.profitFactor,
    required this.expectancyR,
    required this.avgWinR,
    required this.avgLossR,
    required this.totalReturnPct,
    required this.maxDrawdownPct,
    required this.maxConsecLosses,
    required this.riskPerTrade,
    required this.symbols,
    required this.updated,
    this.longs,
    this.shorts,
  });

  factory TsBacktest.fromJson(Map<String, dynamic> j) => TsBacktest(
        trades: parseNum(j['trades']).toInt(),
        winRate: parseNum(j['winRate']),
        profitFactor: parseNum(j['profitFactor']),
        expectancyR: parseNum(j['expectancyR']),
        avgWinR: parseNum(j['avgWinR']),
        avgLossR: parseNum(j['avgLossR']),
        totalReturnPct: parseNum(j['totalReturnPct']),
        maxDrawdownPct: parseNum(j['maxDrawdownPct']),
        maxConsecLosses: parseNum(j['maxConsecLosses']).toInt(),
        riskPerTrade: parseNum(j['riskPerTrade']),
        symbols: parseNum(j['symbols']).toInt(),
        updated: (j['updated'] ?? '').toString(),
        longs: j['longs'] is Map
            ? TsSideStats.fromJson(Map<String, dynamic>.from(j['longs'] as Map))
            : null,
        shorts: j['shorts'] is Map
            ? TsSideStats.fromJson(Map<String, dynamic>.from(j['shorts'] as Map))
            : null,
      );
}

class TsIndexBar {
  /// Seconds since epoch, as the engine sends it.
  final int time;
  final double open, high, low, close;

  const TsIndexBar({
    required this.time,
    required this.open,
    required this.high,
    required this.low,
    required this.close,
  });

  factory TsIndexBar.fromJson(Map<String, dynamic> j) => TsIndexBar(
        time: parseNum(j['time']).toInt(),
        open: parseNum(j['open']),
        high: parseNum(j['high']),
        low: parseNum(j['low']),
        close: parseNum(j['close']),
      );
}

class TsIndex {
  final String symbol;
  final String name;
  final String timeframe;
  final double price;

  /// The engine sends this as a string on /charts and a number on /quotes.
  final double changePct;
  final List<TsIndexBar> series;

  const TsIndex({
    required this.symbol,
    required this.name,
    required this.timeframe,
    required this.price,
    required this.changePct,
    required this.series,
  });

  factory TsIndex.fromJson(Map<String, dynamic> j) => TsIndex(
        symbol: (j['symbol'] ?? '').toString(),
        name: (j['name'] ?? '').toString(),
        timeframe: (j['timeframe'] ?? '').toString(),
        price: parseNum(j['price']),
        changePct: parseNum(j['changePct']),
        series: ((j['series'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => TsIndexBar.fromJson(Map<String, dynamic>.from(e)))
            .toList(growable: false),
      );
}
