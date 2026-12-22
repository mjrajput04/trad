import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:google_fonts/google_fonts.dart';

import 'tokens.dart';

export 'tokens.dart';

/// Shorthand so widgets read like the web app's utility classes:
/// `context.nova.bull` is `text-bull`.
extension NovaTheme on BuildContext {
  NovaColors get nova => Theme.of(this).extension<NovaColors>()!;
}

/// `--font-display: Inter` and `--font-mono: JetBrains Mono`, the two the web
/// app loads. `.num` cells use mono with tabular figures so columns line up.
class NovaText {
  static TextStyle display({
    double size = 14,
    FontWeight weight = FontWeight.w500,
    Color? color,
    double? height,
    double? letterSpacing,
  }) =>
      GoogleFonts.inter(
        fontSize: size,
        fontWeight: weight,
        color: color,
        height: height,
        letterSpacing: letterSpacing,
      );

  /// `.num { font-variant-numeric: tabular-nums; letter-spacing: -0.01em }`
  static TextStyle mono({
    double size = 13,
    FontWeight weight = FontWeight.w500,
    Color? color,
    double? height,
  }) =>
      GoogleFonts.jetBrainsMono(
        fontSize: size,
        fontWeight: weight,
        color: color,
        height: height,
        letterSpacing: -0.01 * size,
        fontFeatures: const [FontFeature.tabularFigures()],
      );
}

ThemeData novaTheme(NovaColors c) {
  final base = c.isDark ? ThemeData.dark() : ThemeData.light();
  return base.copyWith(
    scaffoldBackgroundColor: c.background,
    canvasColor: c.background,
    dividerColor: c.border,
    splashFactory: InkSparkle.splashFactory,
    colorScheme: ColorScheme(
      brightness: c.isDark ? Brightness.dark : Brightness.light,
      primary: c.primary,
      onPrimary: c.primaryFg,
      secondary: c.secondary,
      onSecondary: c.secondaryFg,
      error: c.destructive,
      onError: Colors.white,
      surface: c.card,
      onSurface: c.foreground,
      surfaceContainerHighest: c.surface3,
      outline: c.border,
    ),
    textTheme: GoogleFonts.interTextTheme(base.textTheme).apply(
      bodyColor: c.foreground,
      displayColor: c.foreground,
    ),
    iconTheme: IconThemeData(color: c.mutedFg, size: 18),
    dividerTheme: DividerThemeData(color: c.border, thickness: 1, space: 1),
    tooltipTheme: TooltipThemeData(
      decoration: BoxDecoration(
        color: c.popover,
        borderRadius: BorderRadius.circular(R.sm),
        border: Border.all(color: c.border),
      ),
      textStyle: NovaText.display(size: 11, color: c.foreground),
    ),
    snackBarTheme: SnackBarThemeData(
      backgroundColor: c.popover,
      contentTextStyle: NovaText.display(size: 13, color: c.foreground),
      actionTextColor: c.primary,
      behavior: SnackBarBehavior.floating,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(R.lg),
        side: BorderSide(color: c.border),
      ),
    ),
    bottomSheetTheme: BottomSheetThemeData(
      backgroundColor: c.popover,
      surfaceTintColor: Colors.transparent,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(R.xxl)),
      ),
    ),
    dialogTheme: DialogThemeData(
      backgroundColor: c.popover,
      surfaceTintColor: Colors.transparent,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(R.xl),
        side: BorderSide(color: c.border),
      ),
    ),
    progressIndicatorTheme: ProgressIndicatorThemeData(color: c.primary),
    extensions: [c],
  );
}

/// Dark status/nav bars so the chrome matches `--background`, the same job the
/// TWA manifest's themeColor did.
SystemUiOverlayStyle novaSystemUi(NovaColors c) => SystemUiOverlayStyle(
      statusBarColor: Colors.transparent,
      statusBarIconBrightness: c.isDark ? Brightness.light : Brightness.dark,
      statusBarBrightness: c.isDark ? Brightness.dark : Brightness.light,
      systemNavigationBarColor: c.background,
      systemNavigationBarIconBrightness:
          c.isDark ? Brightness.light : Brightness.dark,
    );
