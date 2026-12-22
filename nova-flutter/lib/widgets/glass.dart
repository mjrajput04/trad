import 'dart:ui';

import 'package:flutter/material.dart';

import '../theme/theme.dart';

/// `.glass` — frosted panel, hairline border, card shadow. Every section and
/// card in the web app is one of these, so it is the app's basic surface.
class Glass extends StatelessWidget {
  final Widget child;
  final EdgeInsetsGeometry? padding;
  final double radius;

  /// A coloured hairline instead of the neutral one (`border border-bear/30`).
  final Color? borderColor;
  final bool strong;
  final VoidCallback? onTap;
  final Clip clipBehavior;

  const Glass({
    super.key,
    required this.child,
    this.padding,
    this.radius = R.xxl,
    this.borderColor,
    this.strong = false,
    this.onTap,
    this.clipBehavior = Clip.antiAlias,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final br = BorderRadius.circular(radius);
    final panel = DecoratedBox(
      decoration: BoxDecoration(
        gradient: strong
            ? LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: [
                  c.glassTop.withValues(alpha: c.glassTop.a * 1.5),
                  c.glassBottom.withValues(alpha: c.glassBottom.a * 1.5),
                ],
              )
            : c.glassGradient,
        borderRadius: br,
        border: Border.all(color: borderColor ?? (strong ? c.lineStrong : c.line)),
        boxShadow: c.shadowCard,
      ),
      child: Padding(padding: padding ?? EdgeInsets.zero, child: child),
    );

    // backdrop-filter: blur(20px) saturate(140%)
    final blurred = ClipRRect(
      borderRadius: br,
      clipBehavior: clipBehavior,
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 10, sigmaY: 10),
        child: panel,
      ),
    );

    if (onTap == null) return blurred;
    return Material(
      color: Colors.transparent,
      borderRadius: br,
      clipBehavior: Clip.antiAlias,
      child: InkWell(onTap: onTap, borderRadius: br, child: blurred),
    );
  }
}

/// `.hairline` + `bg-surface-1` — the inset tile used for stat cells and rows.
class Hairline extends StatelessWidget {
  final Widget child;
  final EdgeInsetsGeometry? padding;
  final double radius;
  final Color? background;
  final Color? borderColor;
  final VoidCallback? onTap;

  const Hairline({
    super.key,
    required this.child,
    this.padding,
    this.radius = R.md,
    this.background,
    this.borderColor,
    this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final br = BorderRadius.circular(radius);
    final box = Container(
      padding: padding,
      decoration: BoxDecoration(
        color: background ?? c.surface1,
        borderRadius: br,
        border: Border.all(color: borderColor ?? c.line),
      ),
      child: child,
    );
    if (onTap == null) return box;
    return Material(
      color: Colors.transparent,
      borderRadius: br,
      clipBehavior: Clip.antiAlias,
      child: InkWell(onTap: onTap, borderRadius: br, child: box),
    );
  }
}

/// `body { background-image: var(--bg-decor) }` — the two soft radial blooms
/// behind every page, fixed to the viewport.
class NovaBackdrop extends StatelessWidget {
  final Widget child;
  const NovaBackdrop({super.key, required this.child});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Stack(
      children: [
        Positioned.fill(child: ColoredBox(color: c.background)),
        // radial-gradient(1200px 600px at 80% -10%, decorBlue/25, transparent)
        Positioned(
          top: -260,
          right: -200,
          child: _Bloom(color: c.decorBlue, size: 620, opacity: c.isDark ? 0.25 : 0.40),
        ),
        // radial-gradient(900px 500px at -10% 10%, decorViolet/18, transparent)
        Positioned(
          top: -60,
          left: -220,
          child: _Bloom(color: c.decorViolet, size: 520, opacity: c.isDark ? 0.18 : 0.30),
        ),
        Positioned.fill(child: child),
      ],
    );
  }
}

class _Bloom extends StatelessWidget {
  final Color color;
  final double size;
  final double opacity;
  const _Bloom({required this.color, required this.size, required this.opacity});

  @override
  Widget build(BuildContext context) => IgnorePointer(
        child: Container(
          width: size,
          height: size * 0.62,
          decoration: BoxDecoration(
            shape: BoxShape.rectangle,
            borderRadius: BorderRadius.all(Radius.elliptical(size, size * 0.62)),
            gradient: RadialGradient(
              colors: [color.withValues(alpha: opacity), color.withValues(alpha: 0)],
              stops: const [0, 0.65],
            ),
          ),
        ),
      );
}

/// A soft colour wash in a card corner — `absolute -top-16 -right-10 h-48 w-48
/// rounded-full bg-bull/10 blur-3xl` on the Best Trade panel.
class CornerWash extends StatelessWidget {
  final Color color;
  final double size;
  const CornerWash({super.key, required this.color, this.size = 192});

  @override
  Widget build(BuildContext context) => Positioned(
        top: -64,
        right: -40,
        child: IgnorePointer(
          child: Container(
            width: size,
            height: size,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              gradient: RadialGradient(
                colors: [color.withValues(alpha: 0.10), color.withValues(alpha: 0)],
                stops: const [0, 0.7],
              ),
            ),
          ),
        ),
      );
}
