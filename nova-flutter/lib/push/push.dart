import 'dart:async';
import 'dart:io' show Platform;

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/material.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:go_router/go_router.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../router.dart';

/// Push notifications — FCM in, a banner and a route out.
///
/// Push is OPTIONAL at build time. Without `android/app/google-services.json`
/// there is no Firebase project to initialise, so [init] gives up quietly and
/// [available] stays false: every other part of the app works exactly as it
/// did. Drop the file in and push turns itself on, no code change.
///
/// The server side is nova-mailer, which already polls the alerts engine every
/// 60 seconds and already knows which alerts are new. It looks up this device
/// in `device_tokens` and sends through FCM HTTP v1.
class Push {
  Push._();

  // A factory returning a singleton, so this cannot be const.
  static final _plugin = FlutterLocalNotificationsPlugin();

  /// Did Firebase start? False when the app was built without a
  /// google-services.json, and when initialisation failed for any other reason.
  static bool available = false;

  /// The FCM registration token for this install, once we have one.
  static String? token;

  /// Set when a push is tapped before the router exists (app was dead). The
  /// first frame flushes it.
  static String? _pendingRoute;

  static StreamSubscription<RemoteMessage>? _onMessage;
  static StreamSubscription<RemoteMessage>? _onOpened;
  static StreamSubscription<String>? _onToken;
  static StreamSubscription<AuthState>? _onAuth;

  // ---- channels ----------------------------------------------------------
  //
  // Three, so someone who wants the trade alerts but not the nightly statement
  // can silence one without silencing the other. Android keeps a channel's
  // settings for the life of the install: importance set here is only the
  // DEFAULT, and changing it later has no effect on anyone who already has
  // the app. Hence getting it right the first time.

  static const _chanAlerts = AndroidNotificationChannel(
    'nova_alerts',
    'Stock alerts',
    description: 'A new BUY or SELL setup from the alerts engine.',
    importance: Importance.high,
  );
  static const _chanFills = AndroidNotificationChannel(
    'nova_fills',
    'Order fills',
    description: 'Your IBKR orders filling, and brackets being hit.',
    importance: Importance.high,
  );
  static const _chanDaily = AndroidNotificationChannel(
    'nova_daily',
    'Daily statement',
    description: 'The end-of-day P&L summary.',
    importance: Importance.defaultImportance,
  );

  /// Start Firebase, create the channels, ask for permission, register the
  /// token. Safe to call when there is no Firebase project — it returns false.
  static Future<bool> init() async {
    if (available) return true;
    try {
      // On Android this reads google-services.json, which the Gradle plugin
      // turned into resources at build time. No file, no plugin, no options —
      // and this throws, which is exactly the signal we want.
      await Firebase.initializeApp();
    } catch (e) {
      debugPrint('[push] Firebase not configured — push is off ($e)');
      available = false;
      return false;
    }

    try {
      await _initLocal();
      FirebaseMessaging.onBackgroundMessage(_onBackgroundMessage);

      _onMessage = FirebaseMessaging.onMessage.listen(_showForeground);
      _onOpened = FirebaseMessaging.onMessageOpenedApp.listen(
        (m) => _openRoute(_routeOf(m.data)),
      );

      // The app was launched BY a push: there is no onMessageOpenedApp event
      // for that one, only this.
      final initial = await FirebaseMessaging.instance.getInitialMessage();
      if (initial != null) _pendingRoute = _routeOf(initial.data);

      // getToken/onTokenRefresh are deprecated in favour of
      // register()/onRegistered, which hand back a Firebase Installation ID.
      // We stay on the registration token deliberately: it is what FCM HTTP
      // v1's `message.token` is specified to take, and that is the call
      // nova-mailer makes. Swapping identifiers would be a silent no-delivery
      // bug, which is the worst kind for a push channel.
      // ignore: deprecated_member_use
      _onToken = FirebaseMessaging.instance.onTokenRefresh.listen((t) {
        token = t;
        unawaited(_register(t));
      });

      // Follow the session: a token registered to one account must not keep
      // receiving another account's alerts after a sign-out and sign-in.
      _onAuth = Supabase.instance.client.auth.onAuthStateChange.listen((s) {
        switch (s.event) {
          case AuthChangeEvent.signedIn:
          case AuthChangeEvent.tokenRefreshed:
            if (token != null) unawaited(_register(token!));
          case AuthChangeEvent.signedOut:
            unawaited(unregister());
          default:
            break;
        }
      });

      available = true;
      return true;
    } catch (e) {
      debugPrint('[push] setup failed: $e');
      available = false;
      return false;
    }
  }

  static Future<void> _initLocal() async {
    const android = AndroidInitializationSettings('@drawable/ic_notification');
    await _plugin.initialize(
      settings: const InitializationSettings(android: android),
      onDidReceiveNotificationResponse: (r) {
        final route = r.payload;
        if (route != null && route.isNotEmpty) _openRoute(route);
      },
    );
    final android13 = _plugin.resolvePlatformSpecificImplementation<
        AndroidFlutterLocalNotificationsPlugin>();
    for (final c in [_chanAlerts, _chanFills, _chanDaily]) {
      await android13?.createNotificationChannel(c);
    }
  }

  /// Ask for the Android 13+ notification permission.
  ///
  /// Called after sign-in rather than at launch: a permission sheet thrown at
  /// someone before they have seen a single alert is the one they decline, and
  /// Android only lets you ask twice.
  static Future<bool> requestPermission() async {
    if (!available) return false;
    try {
      final s = await FirebaseMessaging.instance.requestPermission(
        alert: true,
        badge: true,
        sound: true,
      );
      final ok = s.authorizationStatus == AuthorizationStatus.authorized ||
          s.authorizationStatus == AuthorizationStatus.provisional;
      if (ok) await refreshToken();
      return ok;
    } catch (e) {
      debugPrint('[push] permission: $e');
      return false;
    }
  }

  /// Whether the user has already allowed notifications.
  static Future<bool> isAllowed() async {
    if (!available) return false;
    try {
      final s = await FirebaseMessaging.instance.getNotificationSettings();
      return s.authorizationStatus == AuthorizationStatus.authorized ||
          s.authorizationStatus == AuthorizationStatus.provisional;
    } catch (_) {
      return false;
    }
  }

  /// Fetch the FCM token and store it against the signed-in user.
  static Future<String?> refreshToken() async {
    if (!available) return null;
    try {
      // ignore: deprecated_member_use
      final t = await FirebaseMessaging.instance.getToken();
      if (t == null) return null;
      token = t;
      await _register(t);
      return t;
    } catch (e) {
      debugPrint('[push] token: $e');
      return null;
    }
  }

  // ---- the device_tokens table ------------------------------------------

  static Future<void> _register(String t) async {
    final user = Supabase.instance.client.auth.currentUser;
    if (user == null) return; // nothing to attach it to yet
    try {
      await Supabase.instance.client.from('device_tokens').upsert({
        'token': t,
        'user_id': user.id,
        'platform': Platform.isAndroid ? 'android' : 'ios',
        'last_seen': DateTime.now().toUtc().toIso8601String(),
      }, onConflict: 'token');
      debugPrint('[push] token registered (${t.substring(0, 12)}…)');
    } catch (e) {
      debugPrint('[push] register: $e');
    }
  }

  /// Drop this device's token on sign-out, so the next person to use the phone
  /// does not get the last person's trade alerts.
  static Future<void> unregister() async {
    final t = token;
    if (t == null) return;
    try {
      await Supabase.instance.client.from('device_tokens').delete().eq('token', t);
    } catch (e) {
      debugPrint('[push] unregister: $e');
    }
  }

  // ---- showing and opening ----------------------------------------------

  static String _routeOf(Map<String, dynamic> data) {
    final r = (data['route'] ?? '').toString();
    if (r.startsWith('/')) return r;
    final sym = (data['symbol'] ?? '').toString();
    if (sym.isNotEmpty) return '/stock/$sym';
    return '/alerts';
  }

  static String _channelOf(Map<String, dynamic> data) =>
      switch ((data['type'] ?? '').toString()) {
        'fill' => _chanFills.id,
        'daily' || 'monthly' => _chanDaily.id,
        _ => _chanAlerts.id,
      };

  /// Android draws nothing for a push that arrives while the app is open, so
  /// we draw it ourselves — otherwise an alert that lands while you are
  /// looking at the Positions page is simply lost.
  static Future<void> _showForeground(RemoteMessage m) async {
    final n = m.notification;
    if (n == null) return;
    final chanId = _channelOf(m.data);
    final chan = [_chanAlerts, _chanFills, _chanDaily].firstWhere(
      (c) => c.id == chanId,
      orElse: () => _chanAlerts,
    );
    await _plugin.show(
      id: m.hashCode,
      title: n.title,
      body: n.body,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          chan.id,
          chan.name,
          channelDescription: chan.description,
          importance: chan.importance,
          priority: Priority.high,
          icon: '@drawable/ic_notification',
          color: const Color(0xFF00B9FF),
          styleInformation: BigTextStyleInformation(n.body ?? ''),
        ),
      ),
      payload: _routeOf(m.data),
    );
  }

  static void _openRoute(String route) {
    final ctx = rootNavigatorKey.currentContext;
    if (ctx == null) {
      _pendingRoute = route; // router isn't up yet
      return;
    }
    // Signed out, the redirect guard would bounce this straight to /auth and
    // lose it. Hold it until they are in.
    if (Supabase.instance.client.auth.currentSession == null) {
      _pendingRoute = route;
      return;
    }
    GoRouter.of(ctx).go(route);
  }

  /// Open whatever a push asked for while the app was starting up. Call once
  /// the first frame is on screen and the user is signed in.
  static void flushPendingRoute() {
    final r = _pendingRoute;
    if (r == null) return;
    final ctx = rootNavigatorKey.currentContext;
    if (ctx == null || Supabase.instance.client.auth.currentSession == null) {
      return;
    }
    _pendingRoute = null;
    GoRouter.of(ctx).go(r);
  }

  static Future<void> dispose() async {
    await _onMessage?.cancel();
    await _onOpened?.cancel();
    await _onToken?.cancel();
    await _onAuth?.cancel();
  }
}

/// Runs in its own isolate when a push arrives with the app killed.
///
/// It must be a top-level function and it must carry the vm:entry-point
/// pragma, or release builds tree-shake it away and background pushes silently
/// stop working. There is nothing to do here — the system draws the banner
/// from the message's own notification block — but FCM requires the handler to
/// exist before onBackgroundMessage will deliver anything.
@pragma('vm:entry-point')
Future<void> _onBackgroundMessage(RemoteMessage message) async {
  debugPrint('[push] background: ${message.messageId}');
}
