import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/broker.dart';
import '../models/broker.dart';
import '../models/options.dart';
import 'poller.dart';
import 'providers.dart';

/// Option-chain state. Contract ids never move, so the three resolve steps are
/// plain futures that cache; only the premiums are polled, once a second, the
/// way the web page polls them.

// Contract ids are desk-local, so each of these resolve steps watches the
// active desk: switching it rebuilds the chain from the new desk instead of
// serving the old desk's ids out of the cache. (The web gets this for free —
// its query keys carry activeBroker().)

final optionMetaProvider = FutureProvider.family<OptionMeta?, String>(
  (ref, symbol) {
    ref.watch(activeDeskProvider);
    return Broker.optionMeta(symbol);
  },
);

final optionStrikesProvider =
    FutureProvider.family<List<double>, ({int conid, String month})>(
  (ref, k) {
    ref.watch(activeDeskProvider);
    return Broker.optionStrikes(k.conid, k.month);
  },
);

/// `strikes` travels as a comma-joined string so the key stays comparable.
final optionContractsProvider = FutureProvider.family<List<OptionContract>,
    ({int conid, String month, String strikes})>(
  (ref, k) {
    ref.watch(activeDeskProvider);
    return Broker.resolveOptionContracts(
      k.conid,
      k.month,
      k.strikes.isEmpty
          ? const []
          : k.strikes.split(',').map(double.parse).toList(),
    );
  },
);

/// Which contracts are on screen. Held in a notifier rather than a provider
/// key for the same reason the stock symbols are: the ladder re-picks its
/// window as the spot moves, and a new key would restart the poll each time.
class OptionConids extends StateNotifier<List<int>> {
  OptionConids() : super(const []);

  void set(List<int> ids) {
    final next = ids.toSet().toList()..sort();
    if (!listEquals(next, state)) state = next;
  }
}

final optionConidsProvider =
    StateNotifierProvider<OptionConids, List<int>>((ref) => OptionConids());

final optionQuotesProvider = StateNotifierProvider<Poller<List<OptionQuote>>,
    Polled<List<OptionQuote>>>((ref) {
  final p = Poller<List<OptionQuote>>(
    fetch: () async {
      final ids = ref.read(optionConidsProvider);
      if (ids.isEmpty) return const <OptionQuote>[];
      return Broker.optionQuotes(ids);
    },
    interval: const Duration(seconds: 1),
    retries: 0,
  );
  PollerRegistry.add(p);
  ref.onDispose(() => PollerRegistry.remove(p));
  return p;
});

/// Premiums by contract id — what the ladder and the signal cards read.
final optionQuoteByConidProvider = Provider<Map<int, OptionQuote>>((ref) {
  final list = ref.watch(optionQuotesProvider).data ?? const <OptionQuote>[];
  return {for (final q in list) q.conid: q};
});

/* --------------------------------------------------------- F&O signals */

/// One resolved signal before its premium is known.
typedef FnoSeed = ({
  String key,
  String label,
  String underlying,
  String right,
  double? score,
  OptionContract contract,
  String? alertSymbol,
});

/// Which underlyings to express as options, and how. Handed to the resolver
/// below as a comma-joined key so the query is stable while premiums tick.
final fnoContractsProvider =
    FutureProvider.family<List<FnoSeed>, String>((ref, spec) async {
  ref.watch(activeDeskProvider);
  // spec: "SYM:RIGHT:SCORE|SYM:RIGHT:SCORE" — built by the F&O page from the
  // working alerts, with the index put appended when the market is falling.
  if (spec.isEmpty) return const [];
  final out = <FnoSeed>[];
  for (final part in spec.split('|')) {
    final bits = part.split(':');
    if (bits.length < 3) continue;
    final symbol = bits[0];
    final right = bits[1];
    final score = double.tryParse(bits[2]);
    final spot = double.tryParse(bits.length > 3 ? bits[3] : '') ?? 0;
    if (spot <= 0) continue;
    try {
      final c = await Broker.findOptionPlay(symbol, right, spot);
      if (c == null) continue;
      out.add((
        key: '$symbol-$right',
        label: '$symbol ${right == 'C' ? 'CALL' : 'PUT'}',
        underlying: symbol,
        right: right,
        score: score,
        contract: c,
        alertSymbol: bits.length > 4 && bits[4] == 'idx' ? null : symbol,
      ));
    } catch (_) {
      // one underlying without a listed option is not the page's problem
    }
  }
  return out;
});

/// Options you actually hold, by contract id — a held card never hides.
final heldOptionConidsProvider = Provider<Set<int>>((ref) {
  // BOTH DESKS. A held card never hides, and a call held at the desk that is
  // not selected is still held — its card hiding on a desk switch was the
  // whole point of the rule.
  final ps = ref.watch(allPositionsProvider).data?.rows ?? const <Position>[];
  return {for (final p in ps.where((p) => p.quantity > 0)) p.conid};
});

/// Underlyings on which you hold options — their alerts bypass the sliding
/// gate so a held call's card can keep resolving and showing.
final heldOptionUnderlyingsProvider = Provider<Set<String>>((ref) {
  final ps = ref.watch(allPositionsProvider).data?.rows ?? const <Position>[];
  return {
    for (final p in ps.where((p) => p.quantity > 0 && p.assetClass == 'OPT'))
      p.symbol,
  };
});
