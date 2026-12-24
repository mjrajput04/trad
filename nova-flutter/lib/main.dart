import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'api/config.dart';
import 'api/ibkr.dart';
import 'models/etrade_ids.dart';
import 'push/push.dart';
import 'router.dart';
import 'state/poller.dart';
import 'state/providers.dart';
import 'theme/theme.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  // Portrait only, as the TWA manifest pinned it.
  await SystemChrome.setPreferredOrientations([
    DeviceOrientation.portraitUp,
    DeviceOrientation.portraitDown,
  ]);

  await Supabase.initialize(
    url: ApiConfig.supabaseUrl,
    publishableKey: ApiConfig.supabasePublishableKey,
  );

  // The gateway cookie jar must exist before any brokerage call.
  await Ibkr.init();

  // E*TRADE names option contracts by (underlying, expiry, right, strike),
  // not by id, so the app mints its own ids and remembers them. Loading the
  // registry first means an id from the last run still resolves — otherwise a
  // held option's card would come back with nothing behind its conid.
  await EtradeIds.load();

  // Push, if this build has a Firebase project. It never throws and never
  // blocks: a terminal that would not start because notifications are
  // misconfigured would be a worse app than one that simply doesn't buzz.
  await Push.init();

  runApp(const ProviderScope(child: NovaApp()));
}

class NovaApp extends ConsumerStatefulWidget {
  const NovaApp({super.key});

  @override
  ConsumerState<NovaApp> createState() => _NovaAppState();
}

class _NovaAppState extends ConsumerState<NovaApp> with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // Keep the brokerage session warm; the gateway drops idle ones in minutes.
    Ibkr.startKeepalive(onRevived: PollerRegistry.refreshAll);
    // A push that launched the app has a page it wants open; the router only
    // exists once the first frame is built.
    WidgetsBinding.instance.addPostFrameCallback((_) => Push.flushPendingRoute());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    Ibkr.stopKeepalive();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Android throttles timers to a crawl in the background, so the polls
    // effectively stop there anyway. Park them on the way out and ping the
    // session the moment the app is back, rather than waiting a minute.
    switch (state) {
      case AppLifecycleState.resumed:
        PollerRegistry.resumeAll();
        Ibkr.onResumed(onRevived: PollerRegistry.refreshAll);
        Push.flushPendingRoute();
      case AppLifecycleState.paused:
      case AppLifecycleState.detached:
      case AppLifecycleState.hidden:
        PollerRegistry.pauseAll();
      case AppLifecycleState.inactive:
        break;
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = ref.watch(novaColorsProvider);
    final router = ref.watch(routerProvider);

    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: novaSystemUi(colors),
      child: MaterialApp.router(
        title: 'NOVA Terminal',
        debugShowCheckedModeBanner: false,
        theme: novaTheme(colors),
        routerConfig: router,
        builder: (context, child) {
          // Hold the text scale near 1 so the dense numeric tables stay
          // readable at any system font size, exactly as the web app's fixed
          // type scale does.
          final mq = MediaQuery.of(context);
          return MediaQuery(
            data: mq.copyWith(
              textScaler: TextScaler.linear(
                mq.textScaler.scale(1).clamp(0.9, 1.15),
              ),
            ),
            child: child ?? const SizedBox.shrink(),
          );
        },
      ),
    );
  }
}
