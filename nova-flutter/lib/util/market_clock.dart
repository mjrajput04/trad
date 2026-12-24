/// US market session helpers. The web app computes these from the browser's
/// clock converted to America/New_York; Dart has no tz database in core, so
/// the offset is derived from US DST rules (second Sunday in March to the
/// first Sunday in November), which is what the exchange calendar follows.
class MarketClock {
  /// Now, in Eastern Time.
  static DateTime nowEt() => toEt(DateTime.now().toUtc());

  static DateTime toEt(DateTime utc) =>
      utc.add(Duration(hours: _isUsDst(utc) ? -4 : -5));

  /// Regular session: weekdays 09:30–16:00 ET.
  static bool isOpen([DateTime? at]) {
    final et = at ?? nowEt();
    if (et.weekday < DateTime.monday || et.weekday > DateTime.friday) return false;
    final mins = et.hour * 60 + et.minute;
    return mins >= 9 * 60 + 30 && mins < 16 * 60;
  }

  /// The engine only issues NEW alerts 09:45–15:45 ET.
  static bool inIssueWindow([DateTime? at]) {
    final et = at ?? nowEt();
    if (et.weekday < DateTime.monday || et.weekday > DateTime.friday) return false;
    final mins = et.hour * 60 + et.minute;
    return mins >= 9 * 60 + 45 && mins < 15 * 60 + 45;
  }

  static String clockEt([DateTime? at]) {
    final et = at ?? nowEt();
    final h12 = et.hour % 12 == 0 ? 12 : et.hour % 12;
    final mm = et.minute.toString().padLeft(2, '0');
    final ss = et.second.toString().padLeft(2, '0');
    return '$h12:$mm:$ss ${et.hour < 12 ? 'AM' : 'PM'}';
  }

  /// `YYYY-MM-DD` in ET — the key History groups trading days by, so one US
  /// session is never split across two days by the viewer's own clock.
  static String dayKeyEt(int msSinceEpoch) {
    final et = toEt(DateTime.fromMillisecondsSinceEpoch(msSinceEpoch, isUtc: true));
    return '${et.year.toString().padLeft(4, '0')}-'
        '${et.month.toString().padLeft(2, '0')}-'
        '${et.day.toString().padLeft(2, '0')}';
  }

  static const _weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  static const _months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];

  /// "Mon, Dec 22" from a `YYYY-MM-DD` ET day key.
  ///
  /// The label is the day, so noon ET is enough: any hour inside the day would
  /// do, and midday cannot be pushed onto a neighbouring date by the offset.
  static String dayLabelOfKeyEt(String key) {
    final p = key.split('-');
    if (p.length != 3) return key;
    final y = int.tryParse(p[0]);
    final m = int.tryParse(p[1]);
    final d = int.tryParse(p[2]);
    if (y == null || m == null || d == null) return key;
    return '${_weekdays[DateTime.utc(y, m, d).weekday - 1]}, '
        '${_months[m - 1]} $d';
  }

  /// "Mon, Dec 22" in ET.
  static String dayLabelEt(int msSinceEpoch) {
    final et = toEt(DateTime.fromMillisecondsSinceEpoch(msSinceEpoch, isUtc: true));
    return '${_weekdays[et.weekday - 1]}, ${_months[et.month - 1]} ${et.day}';
  }

  /// "09:41 AM ET".
  static String timeLabelEt(int msSinceEpoch) {
    if (msSinceEpoch <= 0) return '—';
    final et = toEt(DateTime.fromMillisecondsSinceEpoch(msSinceEpoch, isUtc: true));
    final h12 = et.hour % 12 == 0 ? 12 : et.hour % 12;
    return '${h12.toString().padLeft(2, '0')}:${et.minute.toString().padLeft(2, '0')} '
        '${et.hour < 12 ? 'AM' : 'PM'} ET';
  }

  /// "09:41" local, for chart axes and order rows.
  static String hhmm(int msSinceEpoch) {
    final d = DateTime.fromMillisecondsSinceEpoch(msSinceEpoch);
    final h12 = d.hour % 12 == 0 ? 12 : d.hour % 12;
    return '${h12.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')} '
        '${d.hour < 12 ? 'AM' : 'PM'}';
  }

  // US DST: 02:00 local on the second Sunday in March until the first Sunday
  // in November. Evaluated against UTC, so the switch lands at 07:00Z.
  static bool _isUsDst(DateTime utc) {
    final y = utc.year;
    final start = _nthWeekdayUtc(y, 3, DateTime.sunday, 2).add(const Duration(hours: 7));
    final end = _nthWeekdayUtc(y, 11, DateTime.sunday, 1).add(const Duration(hours: 6));
    return !utc.isBefore(start) && utc.isBefore(end);
  }

  static DateTime _nthWeekdayUtc(int year, int month, int weekday, int n) {
    var d = DateTime.utc(year, month, 1);
    var count = 0;
    while (true) {
      if (d.weekday == weekday) {
        count++;
        if (count == n) return d;
      }
      d = d.add(const Duration(days: 1));
    }
  }
}
