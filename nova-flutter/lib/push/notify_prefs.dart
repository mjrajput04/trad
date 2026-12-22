import 'package:supabase_flutter/supabase_flutter.dart';

/// What a user wants to be told about, and how.
///
/// One row per user in Supabase `notify_prefs`, read by the app for the
/// Settings switches and by nova-mailer before it sends anything. Keeping the
/// switches server-side rather than on the phone is the point: the server has
/// to know whether to send at all, and a preference that only exists on the
/// device cannot stop an email.
class NotifyPrefs {
  /// New BUY / SELL setups from the alerts engine.
  final bool alertsPush;
  final bool alertsEmail;

  /// IBKR fills and bracket hits.
  final bool fillsPush;
  final bool fillsEmail;

  /// The 16:10 ET statement and the month rollup.
  final bool dailyEmail;

  const NotifyPrefs({
    this.alertsPush = true,
    this.alertsEmail = true,
    this.fillsPush = true,
    this.fillsEmail = true,
    this.dailyEmail = true,
  });

  /// What a user who has never touched Settings gets. Everything on: someone
  /// who installed a trade-alert app wants the trade alerts, and each switch
  /// is one tap away.
  static const defaults = NotifyPrefs();

  NotifyPrefs copyWith({
    bool? alertsPush,
    bool? alertsEmail,
    bool? fillsPush,
    bool? fillsEmail,
    bool? dailyEmail,
  }) =>
      NotifyPrefs(
        alertsPush: alertsPush ?? this.alertsPush,
        alertsEmail: alertsEmail ?? this.alertsEmail,
        fillsPush: fillsPush ?? this.fillsPush,
        fillsEmail: fillsEmail ?? this.fillsEmail,
        dailyEmail: dailyEmail ?? this.dailyEmail,
      );

  factory NotifyPrefs.fromJson(Map<String, dynamic> j) => NotifyPrefs(
        // A missing column reads as ON, matching [defaults]: a row written by
        // an older build must not silently mute a channel it never knew about.
        alertsPush: j['alerts_push'] != false,
        alertsEmail: j['alerts_email'] != false,
        fillsPush: j['fills_push'] != false,
        fillsEmail: j['fills_email'] != false,
        dailyEmail: j['daily_email'] != false,
      );

  Map<String, dynamic> toJson() => {
        'alerts_push': alertsPush,
        'alerts_email': alertsEmail,
        'fills_push': fillsPush,
        'fills_email': fillsEmail,
        'daily_email': dailyEmail,
      };

  /// This user's switches, or [defaults] if they have never saved any (or if
  /// the table isn't there yet — the app must not break over a preference).
  static Future<NotifyPrefs> load() async {
    final user = Supabase.instance.client.auth.currentUser;
    if (user == null) return defaults;
    try {
      final row = await Supabase.instance.client
          .from('notify_prefs')
          .select()
          .eq('user_id', user.id)
          .maybeSingle();
      if (row == null) return defaults;
      return NotifyPrefs.fromJson(Map<String, dynamic>.from(row));
    } catch (_) {
      return defaults;
    }
  }

  /// Save, and report whether it stuck. The caller shows the old value again
  /// if it didn't, rather than leaving a switch that lies.
  static Future<bool> save(NotifyPrefs p) async {
    final user = Supabase.instance.client.auth.currentUser;
    if (user == null) return false;
    try {
      await Supabase.instance.client.from('notify_prefs').upsert({
        'user_id': user.id,
        ...p.toJson(),
        'updated_at': DateTime.now().toUtc().toIso8601String(),
      }, onConflict: 'user_id');
      return true;
    } catch (_) {
      return false;
    }
  }
}
