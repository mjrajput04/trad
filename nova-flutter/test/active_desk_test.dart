// The remembered desk.
//
// There are two funded accounts at two firms, and before this the phone opened
// every trade ticket at IBKR: showQuickTrade defaulted to BrokerId.ibkr and no
// call site passed anything else. The web has kept the choice in localStorage
// all along (lib/broker.ts, activeBroker); this is the same thing on
// SharedPreferences, and the ticket opens on whatever it says.
//
// Worth testing rather than eyeballing: the failure is silent. A ticket that
// opens on the wrong desk looks exactly like one that opens on the right desk
// until the order has already gone to the wrong account.

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nova/models/broker.dart';
import 'package:nova/state/providers.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Launch: create the notifier and let its async _load() finish.
///
/// The provider is LAZY — nothing runs until something reads it — and
/// SharedPreferences.getInstance() resolves over a platform channel, so one
/// microtask is not enough. Read first to start the load, then drain.
Future<BrokerId> deskAfterLaunch(ProviderContainer c) async {
  c.read(activeDeskProvider);
  await pumpEventQueue();
  return c.read(activeDeskProvider);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('with nothing remembered it starts at IBKR', () async {
    SharedPreferences.setMockInitialValues({});
    final c = ProviderContainer();
    addTearDown(c.dispose);
    expect(await deskAfterLaunch(c), BrokerId.ibkr);
  });

  test('a remembered desk is restored on the next launch', () async {
    SharedPreferences.setMockInitialValues({'nova_active_desk': 'etrade'});
    final c = ProviderContainer();
    addTearDown(c.dispose);
    expect(await deskAfterLaunch(c), BrokerId.etrade,
        reason: 'the ticket must open where the last order went');
  });

  test('selecting a desk survives a restart', () async {
    SharedPreferences.setMockInitialValues({});
    final first = ProviderContainer();
    expect(await deskAfterLaunch(first), BrokerId.ibkr);
    await first.read(activeDeskProvider.notifier).select(BrokerId.etrade);
    expect(first.read(activeDeskProvider), BrokerId.etrade);
    first.dispose();

    // A new container is a new launch reading the same store.
    final second = ProviderContainer();
    addTearDown(second.dispose);
    expect(await deskAfterLaunch(second), BrokerId.etrade);
  });

  test('a junk or removed value falls back to IBKR rather than throwing',
      () async {
    // firstWhere with no orElse throws on no match, which in a StateNotifier
    // constructor is a crash on launch with no way back. The fallback is not
    // decoration.
    SharedPreferences.setMockInitialValues({'nova_active_desk': 'schwab'});
    final c = ProviderContainer();
    addTearDown(c.dispose);
    expect(await deskAfterLaunch(c), BrokerId.ibkr);
  });

  test('selecting the desk already active writes nothing and stays put',
      () async {
    SharedPreferences.setMockInitialValues({'nova_active_desk': 'etrade'});
    final c = ProviderContainer();
    addTearDown(c.dispose);
    expect(await deskAfterLaunch(c), BrokerId.etrade);
    await c.read(activeDeskProvider.notifier).select(BrokerId.etrade);
    expect(c.read(activeDeskProvider), BrokerId.etrade);
  });

  test('a container disposed mid-load does not throw', () async {
    // _load() awaits SharedPreferences and then sets state. If the container
    // is gone by then, an unguarded write throws
    // "Tried to use ActiveDeskCtl after dispose was called" — which the app
    // hits whenever a screen is popped quickly after opening.
    SharedPreferences.setMockInitialValues({'nova_active_desk': 'etrade'});
    final c = ProviderContainer();
    c.read(activeDeskProvider); // starts the load
    c.dispose();                // ...and it is gone before the await returns
    await pumpEventQueue();     // no exception may escape here
  });
}
