import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// What a polled endpoint looks like to the UI — the same four things
/// React Query hands the web app's components.
@immutable
class Polled<T> {
  final T? data;
  final Object? error;
  final bool loading;
  final DateTime? updatedAt;

  const Polled({this.data, this.error, this.loading = false, this.updatedAt});

  bool get hasData => data != null;
  bool get hasError => error != null && data == null;

  Polled<T> copyWith({
    T? data,
    Object? error,
    bool? loading,
    DateTime? updatedAt,
    bool clearError = false,
  }) =>
      Polled<T>(
        data: data ?? this.data,
        error: clearError ? null : (error ?? this.error),
        loading: loading ?? this.loading,
        updatedAt: updatedAt ?? this.updatedAt,
      );
}

/// A repeating fetch that keeps its last good value.
///
/// This is the one behaviour the web app leans on hardest: a single dropped
/// poll must never blank a card. `data` is only ever replaced by a newer
/// success, so a failed refetch leaves the previous numbers on screen and
/// records the error alongside them.
class Poller<T> extends StateNotifier<Polled<T>> {
  final Future<T> Function() fetch;
  final Duration interval;

  /// How many times to retry a failed fetch before surfacing the error.
  final int retries;
  final Duration retryDelay;

  Timer? _timer;
  bool _inFlight = false;
  bool _paused = false;
  bool _disposed = false;

  Poller({
    required this.fetch,
    required this.interval,
    this.retries = 1,
    this.retryDelay = const Duration(milliseconds: 400),
    bool immediate = true,
  }) : super(const Polled(loading: true)) {
    if (immediate) unawaited(refresh());
    _start();
  }

  void _start() {
    _timer?.cancel();
    if (interval == Duration.zero) return;
    _timer = Timer.periodic(interval, (_) {
      if (!_paused) unawaited(refresh());
    });
  }

  /// Stop polling while the app is backgrounded; Android throttles timers to a
  /// crawl there anyway, and a burst of catch-up requests on resume is exactly
  /// what makes the gateway stall.
  void pause() => _paused = true;

  void resume({bool refetch = true}) {
    _paused = false;
    if (refetch) unawaited(refresh());
  }

  Future<void> refresh() async {
    if (_inFlight || _disposed) return;
    _inFlight = true;
    try {
      for (var attempt = 0; attempt <= retries; attempt++) {
        try {
          final value = await fetch();
          if (_disposed) return;
          state = Polled<T>(
            data: value,
            loading: false,
            updatedAt: DateTime.now(),
          );
          return;
        } catch (e) {
          if (attempt == retries) {
            if (_disposed) return;
            // Keep whatever is already on screen; only note the failure.
            state = state.copyWith(error: e, loading: false);
            return;
          }
          await Future<void>.delayed(retryDelay);
        }
      }
    } finally {
      _inFlight = false;
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _timer?.cancel();
    super.dispose();
  }
}

/// Registry of every live poller, so the app can pause them all when it goes
/// to the background and ping them when it comes back.
class PollerRegistry {
  static final Set<Poller> _all = {};

  static void add(Poller p) => _all.add(p);
  static void remove(Poller p) => _all.remove(p);

  static void pauseAll() {
    for (final p in _all) {
      p.pause();
    }
  }

  static void resumeAll() {
    for (final p in _all) {
      p.resume();
    }
  }

  static void refreshAll() {
    for (final p in _all) {
      unawaited(p.refresh());
    }
  }
}

/// Builds a Poller provider that registers and unregisters itself.
StateNotifierProvider<Poller<T>, Polled<T>> pollerProvider<T>(
  Future<T> Function(Ref ref) fetch, {
  required Duration interval,
  int retries = 1,
  Duration retryDelay = const Duration(milliseconds: 400),
}) {
  return StateNotifierProvider<Poller<T>, Polled<T>>((ref) {
    final p = Poller<T>(
      fetch: () => fetch(ref),
      interval: interval,
      retries: retries,
      retryDelay: retryDelay,
    );
    PollerRegistry.add(p);
    ref.onDispose(() => PollerRegistry.remove(p));
    return p;
  });
}
