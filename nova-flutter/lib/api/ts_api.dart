import 'dart:convert';

import 'package:http/http.dart' as http;

import '../models/alerts.dart';
import 'config.dart';

/// Client for the TradeScope alerts engine (Express on the VPS, port 3100).
/// nginx exposes it at nassphx.com/ts-api. Data source: Yahoo Finance +
/// Finnhub; news sentiment via Claude. The engine re-scans the whole market
/// every ~10 min.
///
/// These endpoints need no cookie and no token, so this is the part of the app
/// that works the moment it opens.
class TsApi {
  TsApi._();

  static final _client = http.Client();

  static Future<Map<String, dynamic>> _get(String path) async {
    final res = await _client
        .get(Uri.parse('${ApiConfig.tsBase}$path'), headers: const {'accept': 'application/json'})
        .timeout(const Duration(seconds: 25));
    if (res.statusCode != 200) {
      throw Exception('TradeScope $path failed (${res.statusCode})');
    }
    return json.decode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
  }

  static Future<TsAlertsResponse> alerts() async =>
      TsAlertsResponse.fromJson(await _get('/alerts'));

  static Future<({String updated, String? session, List<TsQuote> quotes})> quotes() async {
    final j = await _get('/quotes');
    return (
      updated: (j['updated'] ?? '').toString(),
      session: j['session']?.toString(),
      quotes: ((j['quotes'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => TsQuote.fromJson(Map<String, dynamic>.from(e)))
          .toList(growable: false),
    );
  }

  static Future<TsBacktest> backtest() async => TsBacktest.fromJson(await _get('/backtest'));

  static Future<({String updated, List<TsIndex> indices})> charts() async {
    final j = await _get('/charts');
    return (
      updated: (j['updated'] ?? '').toString(),
      indices: ((j['indices'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => TsIndex.fromJson(Map<String, dynamic>.from(e)))
          .toList(growable: false),
    );
  }

  /// On-demand quotes for symbols outside the scanner universe (held ETFs
  /// etc). This endpoint tracks the consolidated tape, so it is the right
  /// source for a pre/post price.
  static Future<List<TsAdhocQuote>> symbolQuotes(List<String> symbols) async {
    if (symbols.isEmpty) return const [];
    final j = await _get('/quote?symbols=${Uri.encodeComponent(symbols.join(','))}');
    return ((j['quotes'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => TsAdhocQuote.fromJson(Map<String, dynamic>.from(e)))
        .toList(growable: false);
  }
}
