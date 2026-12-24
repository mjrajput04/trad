import 'dart:async';
import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

/// Contract ids for a broker that has none — a port of the `idFor`/`refFor`
/// registry in lib/api/etrade.ts.
///
/// Every screen in here passes `conid: int` around, for stocks AND for option
/// legs, because that is how IBKR names a contract. E*TRADE names one with a
/// ticker, or for an option with (underlying, expiry, right, strike). So an id
/// is minted per contract and the mapping is remembered.
///
/// The phone used to hash the symbol instead. A hash is one-way: given a
/// conid back from a screen there was no way to recover WHICH contract it
/// meant, which is exactly what an option chain needs on every tap. It also
/// could not describe an option at all — two different strikes of one ticker
/// hashed to the same number.
///
/// Ids are NEGATIVE and counted down from -10,000,000. The sign is the
/// invariant the rest of the app already relies on: a negative conid is an
/// E*TRADE contract and can never be mistaken for a real IBKR one.
class EtradeRef {
  /// 'STK' or 'OPT'.
  final String kind;
  final String symbol; // stock ticker, or the option's underlying
  final int year;
  final int month;
  final int day;
  final String right; // 'C' | 'P'
  final double strike;

  /// E*TRADE's own contract key, when the chain gave us one. Carried so an
  /// order can name the exact leg rather than re-deriving it.
  final String? osiKey;

  const EtradeRef.stock(this.symbol)
      : kind = 'STK',
        year = 0,
        month = 0,
        day = 0,
        right = '',
        strike = 0,
        osiKey = null;

  const EtradeRef.option({
    required this.symbol,
    required this.year,
    required this.month,
    required this.day,
    required this.right,
    required this.strike,
    this.osiKey,
  }) : kind = 'OPT';

  EtradeRef._raw(this.kind, this.symbol, this.year, this.month, this.day,
      this.right, this.strike, this.osiKey);

  bool get isOption => kind == 'OPT';

  /// YYYYMMDD, the maturity format the option screens already use.
  String get ymd =>
      '$year${month.toString().padLeft(2, '0')}${day.toString().padLeft(2, '0')}';

  /// The identity of the contract. Deliberately EXCLUDES osiKey: the same leg
  /// discovered twice, once with a key and once without, must come back as one
  /// id rather than two.
  String get key => kind == 'STK'
      ? 'S:$symbol'
      : 'O:$symbol:$ymd:$right:$strike';

  Map<String, dynamic> toJson() => {
        'k': kind,
        's': symbol,
        if (kind == 'OPT') ...{
          'y': year,
          'm': month,
          'd': day,
          'r': right,
          'x': strike,
          if (osiKey != null) 'o': osiKey,
        },
      };

  static EtradeRef? fromJson(Object? j) {
    if (j is! Map) return null;
    final kind = (j['k'] ?? '').toString();
    final sym = (j['s'] ?? '').toString();
    if (sym.isEmpty) return null;
    if (kind == 'STK') return EtradeRef.stock(sym);
    if (kind != 'OPT') return null;
    return EtradeRef._raw(
      'OPT',
      sym,
      (j['y'] as num?)?.toInt() ?? 0,
      (j['m'] as num?)?.toInt() ?? 0,
      (j['d'] as num?)?.toInt() ?? 0,
      (j['r'] ?? '').toString(),
      (j['x'] as num?)?.toDouble() ?? 0,
      j['o']?.toString(),
    );
  }
}

class EtradeIds {
  EtradeIds._();

  static const _prefsKey = 'nova_etrade_ids_v1';
  static const _base = -10000000;

  static final Map<String, int> _byKey = {};
  static final Map<int, EtradeRef> _byId = {};
  static int _next = _base;
  static bool _loaded = false;
  static bool _savePending = false;

  /// Read the remembered mapping. Safe to call more than once; call it at
  /// startup so a conid from a previous run still means something.
  static Future<void> load() async {
    if (_loaded) return;
    _loaded = true;
    try {
      final p = await SharedPreferences.getInstance();
      final raw = p.getString(_prefsKey);
      if (raw == null) return;
      final decoded = jsonDecode(raw);
      final refs = decoded is Map ? decoded['refs'] : null;
      if (refs is! Map) return;
      for (final e in refs.entries) {
        final id = int.tryParse(e.key.toString());
        final ref = EtradeRef.fromJson(e.value);
        if (id == null || ref == null) continue;
        _byId[id] = ref;
        _byKey[ref.key] = id;
        // Counting DOWN, so the low-water mark is the next free id.
        if (id <= _next) _next = id - 1;
      }
    } catch (_) {
      // A corrupt cache is not worth failing a launch over: the registry
      // still works in memory, it just forgets what it knew.
    }
  }

  static void _save() {
    if (_savePending) return;
    _savePending = true;
    // Debounced: resolving one chain mints dozens of ids in a burst.
    Timer(const Duration(milliseconds: 250), () async {
      _savePending = false;
      try {
        final p = await SharedPreferences.getInstance();
        await p.setString(
          _prefsKey,
          jsonEncode({
            'refs': {
              for (final e in _byId.entries) e.key.toString(): e.value.toJson(),
            }
          }),
        );
      } catch (_) {
        /* out of space — the registry still works for this session */
      }
    });
  }

  /// The id for a contract, minting one the first time it is seen. Stable: the
  /// same contract always comes back with the same id.
  static int idFor(EtradeRef ref) {
    final existing = _byKey[ref.key];
    if (existing != null) {
      // A later sighting may carry the osiKey the first one lacked. Keep the
      // richer record under the id that is already in circulation.
      if (ref.osiKey != null && _byId[existing]?.osiKey == null) {
        _byId[existing] = ref;
        _save();
      }
      return existing;
    }
    final id = _next--;
    _byKey[ref.key] = id;
    _byId[id] = ref;
    _save();
    return id;
  }

  static EtradeRef? refFor(int id) => _byId[id];

  static int stockId(String symbol) =>
      idFor(EtradeRef.stock(symbol.trim().toUpperCase()));

  /// A conid back to a plain ticker: the symbol for a stock, the underlying
  /// for an option leg.
  static String? symbolFor(int id) => _byId[id]?.symbol;

  /// Tests only — the registry is process-wide by design.
  static void resetForTest() {
    _byKey.clear();
    _byId.clear();
    _next = _base;
    _loaded = false;
  }
}
