import 'package:supabase_flutter/supabase_flutter.dart';

/// Watchlists — a port of lib/api/watchlist.ts. The rows live in Supabase
/// behind row-level security, so every query here is already scoped to the
/// signed-in user by the database; nothing filters by user id client-side.

class Watchlist {
  final String id;
  final String name;
  final String createdAt;

  const Watchlist({
    required this.id,
    required this.name,
    required this.createdAt,
  });

  factory Watchlist.fromRow(Map<String, dynamic> r) => Watchlist(
        id: '${r['id']}',
        name: '${r['name'] ?? ''}',
        createdAt: '${r['created_at'] ?? ''}',
      );
}

class WatchlistItem {
  final String id;
  final String symbol;
  final String? name;
  final String createdAt;

  const WatchlistItem({
    required this.id,
    required this.symbol,
    required this.name,
    required this.createdAt,
  });

  factory WatchlistItem.fromRow(Map<String, dynamic> r) => WatchlistItem(
        id: '${r['id']}',
        symbol: '${r['symbol'] ?? ''}'.toUpperCase(),
        name: r['name'] == null ? null : '${r['name']}',
        createdAt: '${r['created_at'] ?? ''}',
      );
}

class WatchlistWithItems {
  final Watchlist list;
  final List<WatchlistItem> items;
  const WatchlistWithItems(this.list, this.items);
}

class Watchlists {
  static SupabaseClient get _db => Supabase.instance.client;

  static Future<List<Watchlist>> all() async {
    final rows = await _db
        .from('watchlists')
        .select()
        .order('created_at', ascending: true);
    return rows.map((r) => Watchlist.fromRow(r)).toList(growable: false);
  }

  static Future<WatchlistWithItems?> withItems(String id) async {
    final list = await _db
        .from('watchlists')
        .select()
        .eq('id', id)
        .maybeSingle();
    if (list == null) return null;
    final items = await _db
        .from('watchlist_items')
        .select()
        .eq('watchlist_id', id)
        .order('created_at', ascending: true);
    return WatchlistWithItems(
      Watchlist.fromRow(list),
      items.map((r) => WatchlistItem.fromRow(r)).toList(growable: false),
    );
  }

  static Future<Watchlist> create(String name) async {
    final user = _db.auth.currentUser;
    if (user == null) throw Exception('Not authenticated');
    final row = await _db
        .from('watchlists')
        .insert({'name': name, 'user_id': user.id})
        .select()
        .single();
    return Watchlist.fromRow(row);
  }

  static Future<WatchlistItem> add(
    String watchlistId,
    String symbol, [
    String? name,
  ]) async {
    final user = _db.auth.currentUser;
    if (user == null) throw Exception('Not authenticated');
    final row = await _db
        .from('watchlist_items')
        .insert({
          'watchlist_id': watchlistId,
          'user_id': user.id,
          'symbol': symbol.toUpperCase(),
          'name': name,
        })
        .select()
        .single();
    return WatchlistItem.fromRow(row);
  }

  static Future<void> remove(String itemId) async {
    await _db.from('watchlist_items').delete().eq('id', itemId);
  }

  static Future<void> destroy(String watchlistId) async {
    await _db.from('watchlists').delete().eq('id', watchlistId);
  }
}
