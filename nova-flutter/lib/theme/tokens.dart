import 'package:flutter/material.dart';

/// NOVA TERMINAL design tokens — a 1:1 port of quant-forge-os/src/styles.css.
/// The web app declares every colour in oklch(); each one below is that exact
/// colour converted to sRGB, so the app and the site are the same build.
@immutable
class NovaColors extends ThemeExtension<NovaColors> {
  final Color background, foreground;
  final Color surface1, surface2, surface3, grid;
  final Color card, popover;
  final Color primary, primaryFg;
  final Color secondary, secondaryFg;
  final Color muted, mutedFg;
  final Color accent, destructive;
  final Color border, input, ring;
  final Color bull, bear, warn, info, violet;
  final Color chart1, chart2, chart3, chart4, chart5;
  final Color sidebar;

  /// Gradient end-stops (`--gradient-*`).
  final Color gradEnd, bullGradEnd, bearGradEnd;

  /// Background decor blooms (`--bg-decor`) and the translucent topbar.
  final Color decorBlue, decorViolet, topbarBg;

  /// Hairlines + glass (`--line*`, `--glass-grad`).
  final Color line, lineSoft, lineStrong, glassTop, glassBottom;

  const NovaColors({
    required this.background,
    required this.foreground,
    required this.surface1,
    required this.surface2,
    required this.surface3,
    required this.grid,
    required this.card,
    required this.popover,
    required this.primary,
    required this.primaryFg,
    required this.secondary,
    required this.secondaryFg,
    required this.muted,
    required this.mutedFg,
    required this.accent,
    required this.destructive,
    required this.border,
    required this.input,
    required this.ring,
    required this.bull,
    required this.bear,
    required this.warn,
    required this.info,
    required this.violet,
    required this.chart1,
    required this.chart2,
    required this.chart3,
    required this.chart4,
    required this.chart5,
    required this.sidebar,
    required this.gradEnd,
    required this.bullGradEnd,
    required this.bearGradEnd,
    required this.decorBlue,
    required this.decorViolet,
    required this.topbarBg,
    required this.line,
    required this.lineSoft,
    required this.lineStrong,
    required this.glassTop,
    required this.glassBottom,
  });

  /// Deep graphite base with electric blue + emerald accents — the default.
  static const dark = NovaColors(
    background: Color(0xFF0A0D12),
    foreground: Color(0xFFF3F5F8),
    surface1: Color(0xFF10141A),
    surface2: Color(0xFF161B22),
    surface3: Color(0xFF1F242D),
    grid: Color(0x0FFFFFFF),
    card: Color(0xFF12161D),
    popover: Color(0xFF141920),
    primary: Color(0xFF00B9FF),
    primaryFg: Color(0xFF03060D),
    secondary: Color(0xFF1F242D),
    secondaryFg: Color(0xFFECEFF2),
    muted: Color(0xFF1B1F26),
    mutedFg: Color(0xFF8B939D),
    accent: Color(0xFF1A3040),
    destructive: Color(0xFFF93F4E),
    border: Color(0x14FFFFFF),
    input: Color(0x1AFFFFFF),
    ring: Color(0xFF00B9FF),
    bull: Color(0xFF42D77B),
    bear: Color(0xFFFC4351),
    warn: Color(0xFFFCB52C),
    info: Color(0xFF00B9FF),
    violet: Color(0xFFA883FF),
    chart1: Color(0xFF00B9FF),
    chart2: Color(0xFF42D77B),
    chart3: Color(0xFFA883FF),
    chart4: Color(0xFFFCB52C),
    chart5: Color(0xFFFC4351),
    sidebar: Color(0xFF0C1015),
    gradEnd: Color(0xFFA883FF),
    bullGradEnd: Color(0xFF00CAD7),
    bearGradEnd: Color(0xFFDF3798),
    decorBlue: Color(0xFF002E5D),
    decorViolet: Color(0xFF331F5A),
    topbarBg: Color(0x990C1015),
    line: Color(0x14FFFFFF),
    lineSoft: Color(0x0FFFFFFF),
    lineStrong: Color(0x1AFFFFFF),
    glassTop: Color(0x0AFFFFFF),
    glassBottom: Color(0x05FFFFFF),
  );

  /// `.light` on the web app's `html` element.
  static const light = NovaColors(
    background: Color(0xFFF1F4F7),
    foreground: Color(0xFF151B24),
    surface1: Color(0xFFE7EAED),
    surface2: Color(0xFFDADEE3),
    surface3: Color(0xFFCCD1D7),
    grid: Color(0x0D000000),
    card: Color(0xFFF9FAFC),
    popover: Color(0xFFFBFCFD),
    primary: Color(0xFF0079C9),
    primaryFg: Color(0xFFF8FAFD),
    secondary: Color(0xFFDADEE3),
    secondaryFg: Color(0xFF1C222B),
    muted: Color(0xFFE2E5E8),
    mutedFg: Color(0xFF515963),
    accent: Color(0xFFC7DBEA),
    destructive: Color(0xFFD01C29),
    border: Color(0x1A000000),
    input: Color(0x14000000),
    ring: Color(0xFF0079C9),
    bull: Color(0xFF00863F),
    bear: Color(0xFFD01C29),
    warn: Color(0xFFA87600),
    info: Color(0xFF0079C9),
    violet: Color(0xFF734DBE),
    chart1: Color(0xFF0079C9),
    chart2: Color(0xFF00863F),
    chart3: Color(0xFF734DBE),
    chart4: Color(0xFFA87600),
    chart5: Color(0xFFD01C29),
    sidebar: Color(0xFFF5F7F9),
    gradEnd: Color(0xFF734DBE),
    bullGradEnd: Color(0xFF008994),
    bearGradEnd: Color(0xFFB51C79),
    decorBlue: Color(0xFFA7C8EA),
    decorViolet: Color(0xFFCCC5E8),
    topbarBg: Color(0xB3F5F7F9),
    line: Color(0x1A000000),
    lineSoft: Color(0x12000000),
    lineStrong: Color(0x24000000),
    glassTop: Color(0xC7FFFFFF),
    glassBottom: Color(0x94FFFFFF),
  );

  bool get isDark => background.computeLuminance() < 0.5;

  /// `--gradient-primary`
  LinearGradient get gradientPrimary => LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [primary, gradEnd],
      );

  /// `--gradient-bull`
  LinearGradient get gradientBull => LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [bull, bullGradEnd],
      );

  /// `--gradient-bear`
  LinearGradient get gradientBear => LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [bear, bearGradEnd],
      );

  /// `.glass` — the frosted panel every card in the app is built from.
  LinearGradient get glassGradient => LinearGradient(
        begin: Alignment.topCenter,
        end: Alignment.bottomCenter,
        colors: [glassTop, glassBottom],
      );

  /// `--glow-primary` / `--glow-bull` / `--glow-bear`
  List<BoxShadow> glow(Color c, {double blur = 32, double opacity = 0.35}) =>
      [BoxShadow(color: c.withValues(alpha: opacity), blurRadius: blur, spreadRadius: -2)];

  /// `--shadow-card`
  List<BoxShadow> get shadowCard => [
        BoxShadow(
          color: Colors.black.withValues(alpha: isDark ? 0.60 : 0.16),
          blurRadius: 30,
          offset: const Offset(0, 10),
          spreadRadius: -12,
        ),
      ];

  @override
  NovaColors copyWith() => this;

  @override
  NovaColors lerp(ThemeExtension<NovaColors>? other, double t) {
    if (other is! NovaColors) return this;
    return t < 0.5 ? this : other;
  }
}

/// `--radius: 0.75rem` and the steps derived from it.
class R {
  static const sm = 8.0; // radius - 4px
  static const md = 10.0; // radius - 2px
  static const lg = 12.0; // radius
  static const xl = 16.0; // radius + 4px
  static const xxl = 20.0; // radius + 8px
  static const pill = 999.0;
}
