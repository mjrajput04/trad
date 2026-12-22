import 'package:intl/intl.dart';

final _money2 = NumberFormat('#,##0.00', 'en_US');
final _money0 = NumberFormat('#,##0', 'en_US');
final _compact = NumberFormat.compact(locale: 'en_US');

/// `fmtMoney` from lib/market-data.ts — grouped, fixed decimals, no symbol.
String fmtMoney(num n, [int digits = 2]) {
  if (!n.isFinite) return digits == 0 ? '0' : '0.00';
  return (digits == 0 ? _money0 : _money2).format(n);
}

/// `const money = (n) => \`$${fmtMoney(n)}\``
String money(num? n) => '\$${fmtMoney((n ?? 0).toDouble())}';

/// `const pct = (n) => \`${v >= 0 ? "+" : ""}${v.toFixed(2)}%\``
String pct(num? n) {
  final v = (n ?? 0).toDouble();
  if (!v.isFinite) return '+0.00%';
  return '${v >= 0 ? '+' : ''}${v.toStringAsFixed(2)}%';
}

/// `const signed = (n) => \`${n >= 0 ? "+" : ""}${n.toFixed(0)}%\``
String signedPct0(num? n) {
  final v = (n ?? 0).toDouble();
  if (!v.isFinite) return '+0%';
  return '${v >= 0 ? '+' : ''}${v.toStringAsFixed(0)}%';
}

/// Signed dollars, as the P&L figures read: `+$1,234.00` / `-$12.00`.
String signedMoney(num? n) {
  final v = (n ?? 0).toDouble();
  return '${v >= 0 ? '+' : '-'}\$${fmtMoney(v.abs())}';
}

String fmtCompact(num n) => _compact.format(n);

/// `timeAgo` — "12s ago" / "4m ago" / "2h ago".
String timeAgo(String? iso) {
  if (iso == null || iso.isEmpty) return '';
  final t = DateTime.tryParse(iso);
  if (t == null) return '';
  final secs = DateTime.now().difference(t).inSeconds;
  final s = secs < 0 ? 0 : secs;
  if (s < 60) return '${s}s ago';
  final mins = s ~/ 60;
  if (mins < 60) return '${mins}m ago';
  return '${mins ~/ 60}h ago';
}

/// Share volume as the scanner prints it: `12.40M`.
String volumeM(num v) => '${(v / 1000000).toStringAsFixed(2)}M';

/// Parse the loosely-typed numbers IBKR returns (`"1,234.5"`, `"C123.4"`, null).
double parseNum(dynamic v) {
  if (v == null) return 0;
  if (v is num) return v.toDouble();
  final s = v.toString().replaceAll(RegExp(r'[^0-9eE.\-+]'), '');
  return double.tryParse(s) ?? 0;
}

/// IBKR's formatted volume field: `"1.2M"`, `"840.5K"`, `"1.1B"`.
double parseVolume(dynamic v) {
  if (v == null) return 0;
  if (v is num) return v.toDouble();
  final s = v.toString().trim().toUpperCase();
  final m = RegExp(r'^([0-9.]+)\s*([KMB])?$').firstMatch(s);
  if (m == null) return parseNum(v);
  final n = double.tryParse(m.group(1)!) ?? 0;
  switch (m.group(2)) {
    case 'K':
      return n * 1000;
    case 'M':
      return n * 1000000;
    case 'B':
      return n * 1000000000;
    default:
      return n;
  }
}
