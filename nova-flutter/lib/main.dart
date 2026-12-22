import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'api/config.dart';
import 'api/ibkr.dart';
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
