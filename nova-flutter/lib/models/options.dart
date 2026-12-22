import '../util/format.dart';

/// Option-chain models — a port of the OptionMeta / OptionContract /
/// OptionQuote interfaces in lib/api/ibkr.ts.

class OptionMeta {
  final int conid;

  /// e.g. ["JUL26","AUG26", …]
  final List<String> months;

  const OptionMeta({required this.conid, required this.months});
}

class OptionContract {
  final int conid;
  final double strike;

  /// "C" | "P"
  final String right;

  /// YYYYMMDD
  final String maturityDate;

  /// Set only by [Ibkr.findOptionPlay], which resolves the underlying too.
  final int? underlyingConid;

  const OptionContract({
    required this.conid,
    required this.strike,
    required this.right,
    required this.maturityDate,
    this.underlyingConid,
  });

  bool get isCall => right == 'C';

  OptionContract withUnderlying(int id) => OptionContract(
        conid: conid,
        strike: strike,
        right: right,
        maturityDate: maturityDate,
        underlyingConid: id,
      );

  Map<String, dynamic> toJson() => {
        'conid': conid,
        'strike': strike,
        'right': right,
        'maturityDate': maturityDate,
      };

  factory OptionContract.fromJson(Map<String, dynamic> j) => OptionContract(
        conid: (j['conid'] as num?)?.toInt() ?? 0,
        strike: (j['strike'] as num?)?.toDouble() ?? 0,
        right: (j['right'] ?? 'C').toString(),
        maturityDate: (j['maturityDate'] ?? '').toString(),
      );

  /// IBKR's /secdef/info rows, which do not always echo the strike back.
  factory OptionContract.fromIbkr(
    Map<String, dynamic> o,
    String right,
    double fallbackStrike,
  ) =>
      OptionContract(
        conid: (o['conid'] as num?)?.toInt() ?? 0,
        strike: (o['strike'] as num?)?.toDouble() ?? fallbackStrike,
        right: right,
        maturityDate: (o['maturityDate'] ?? '').toString(),
      );
}

class OptionQuote {
  final int conid;
  final double last;
  final double bid;
  final double ask;
  final double changePct;
  final double volume;

  /// Implied volatility, in percent.
  final double iv;
  final double delta;
  final double theta;

  const OptionQuote({
    required this.conid,
    required this.last,
    required this.bid,
    required this.ask,
    required this.changePct,
    required this.volume,
    required this.iv,
    required this.delta,
    required this.theta,
  });

  /// Mid when both sides are quoted, otherwise the last print. The price the
  /// option pages actually work from: a wide option book makes `last` a stale
  /// number from whenever someone last crossed the spread.
  double get mid => (bid > 0 && ask > 0) ? (bid + ask) / 2 : last;

  factory OptionQuote.fromIbkr(Map<String, dynamic> d) => OptionQuote(
        conid: (d['conid'] as num?)?.toInt() ?? 0,
        last: parseNum(d['31']),
        bid: parseNum(d['84']),
        ask: parseNum(d['86']),
        changePct: parseNum(d['83']),
        volume: parseVolume(d['87']),
        iv: parseNum((d['7283'] ?? '').toString().replaceAll('%', '')),
        delta: parseNum(d['7308']),
        theta: parseNum(d['7310']),
      );
}

/// Human date from an IBKR YYYYMMDD maturity string — `fmtExpiry` on the web.
String fmtExpiry(String ymd) {
  if (ymd.length != 8) return ymd;
  const months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];
  final m = int.tryParse(ymd.substring(4, 6)) ?? 0;
  final d = int.tryParse(ymd.substring(6, 8)) ?? 0;
  if (m < 1 || m > 12) return ymd;
  return '$d ${months[m - 1]} ${ymd.substring(2, 4)}';
}

/// Days until an option expires (IBKR settles at 21:00 UTC on the date).
double daysToExpiry(String ymd) {
  if (ymd.length != 8) return 0;
  final t = DateTime.tryParse(
    '${ymd.substring(0, 4)}-${ymd.substring(4, 6)}-${ymd.substring(6, 8)}T21:00:00Z',
  );
  if (t == null) return 0;
  return t.difference(DateTime.now().toUtc()).inMinutes / 1440.0;
}
