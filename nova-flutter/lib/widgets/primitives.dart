import 'package:flutter/material.dart';

import '../theme/theme.dart';
import '../util/format.dart';
import 'glass.dart';

/// `<Level>` from components/TradeLevels.tsx — the Entry / Target / Stop tile.
class Level extends StatelessWidget {
  final String label;
  final double value;
  final String? sub;

  /// "info" | "bull" | "bear"
  final String tone;

  const Level({
    super.key,
    required this.label,
    required this.value,
    this.sub,
    required this.tone,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final color = tone == 'bull'
        ? c.bull
        : tone == 'bear'
            ? c.bear
            : c.info;
    return Expanded(
      child: Hairline(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 7),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              label.toUpperCase(),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: NovaText.display(
                size: 9,
                weight: FontWeight.w500,
                color: c.mutedFg,
                letterSpacing: 0.6,
              ),
            ),
            const SizedBox(height: 1),
            FittedBox(
              fit: BoxFit.scaleDown,
              child: Text(
                money(value),
                style: NovaText.mono(size: 13.5, weight: FontWeight.w700, color: color),
              ),
            ),
            if (sub != null)
              Text(
                sub!,
                maxLines: 1,
                style: NovaText.mono(size: 10, color: color),
              ),
          ],
        ),
      ),
    );
  }
}

/// `<LevelBar>` — live position of the price between Stop (left/red) and
/// Target (right/green), with Entry marked. For a SHORT the axis is mirrored
/// so profit still reads to the right.
class LevelBar extends StatelessWidget {
  final double entry;
  final double target;
  final double stop;
  final double? now;
  final String side; // "LONG" | "SHORT"

  const LevelBar({
    super.key,
    required this.entry,
    required this.target,
    required this.stop,
    this.now,
    this.side = 'LONG',
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final dir = side == 'SHORT' ? -1 : 1;
    final lo = stop < target ? stop : target;
    final hi = stop > target ? stop : target;
    final span = (hi - lo) == 0 ? 1.0 : hi - lo;

    double clamp(double p) => p.clamp(0, 100);
    double pos(double v) => clamp(((dir > 0 ? v - lo : hi - v) / span) * 100);

    final entryPos = pos(entry);
    final nowPos = now != null ? pos(now!) : null;
    final inProfit = now != null && dir * (now! - entry) >= 0;
    final toTarget = target != entry
        ? (dir * ((now ?? entry) - entry) / (target - entry).abs()) * 100
        : 0.0;
    final toStop =
        entry != stop ? (dir * (entry - (now ?? entry)) / (entry - stop).abs()) * 100 : 0.0;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        LayoutBuilder(
          builder: (context, box) {
            final w = box.maxWidth;
            return SizedBox(
              height: 14,
              child: Stack(
                clipBehavior: Clip.none,
                alignment: Alignment.centerLeft,
                children: [
                  // the 8px track
                  Container(
                    height: 8,
                    decoration: BoxDecoration(
                      color: c.surface2,
                      borderRadius: BorderRadius.circular(R.pill),
                    ),
                  ),
                  // loss side, entry -> left end
                  Positioned(
                    left: 0,
                    width: w * entryPos / 100,
                    child: Container(
                      height: 8,
                      decoration: BoxDecoration(
                        color: c.bear.withValues(alpha: 0.30),
                        borderRadius: const BorderRadius.horizontal(
                          left: Radius.circular(R.pill),
                        ),
                      ),
                    ),
                  ),
                  // profit side, entry -> right end
                  Positioned(
                    left: w * entryPos / 100,
                    width: w * (100 - entryPos) / 100,
                    child: Container(
                      height: 8,
                      decoration: BoxDecoration(
                        color: c.bull.withValues(alpha: 0.30),
                        borderRadius: const BorderRadius.horizontal(
                          right: Radius.circular(R.pill),
                        ),
                      ),
                    ),
                  ),
                  // entry tick
                  Positioned(
                    left: (w * entryPos / 100) - 1,
                    child: Container(width: 2, height: 12, color: c.info),
                  ),
                  // live price dot — animates as the price ticks
                  if (nowPos != null)
                    AnimatedPositioned(
                      duration: const Duration(milliseconds: 700),
                      curve: Curves.easeOutCubic,
                      left: (w * nowPos / 100) - 7,
                      child: Container(
                        width: 14,
                        height: 14,
                        decoration: BoxDecoration(
                          color: inProfit ? c.bull : c.bear,
                          shape: BoxShape.circle,
                          border: Border.all(color: c.background, width: 2),
                          boxShadow: [
                            BoxShadow(
                              color: Colors.black.withValues(alpha: 0.4),
                              blurRadius: 4,
                              offset: const Offset(0, 1),
                            ),
                          ],
                        ),
                      ),
                    ),
                ],
              ),
            );
          },
        ),
        const SizedBox(height: 4),
        Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Text('Stop', style: NovaText.display(size: 9, color: c.bear)),
            if (now == null && side == 'SHORT')
              Text('price falls →', style: NovaText.display(size: 9, color: c.mutedFg))
            else if (now != null)
              Text(
                inProfit
                    ? '▲ ${clamp(toTarget).toStringAsFixed(0)}% to target'
                    : '▼ ${clamp(toStop).toStringAsFixed(0)}% to stop',
                style: NovaText.display(
                  size: 9,
                  weight: FontWeight.w600,
                  color: inProfit ? c.bull : c.bear,
                ),
              ),
            Text('Target', style: NovaText.display(size: 9, color: c.bull)),
          ],
        ),
      ],
    );
  }
}

/// `<Delta>` — a signed percentage with its arrow, green up / red down.
class Delta extends StatelessWidget {
  final double value;
  final String suffix;
  final double size;
  const Delta({super.key, required this.value, this.suffix = '%', this.size = 11});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final up = value >= 0;
    return Row(
      mainAxisSize: MainAxisSize.min,
      mainAxisAlignment: MainAxisAlignment.end,
      children: [
        Icon(
          up ? Icons.arrow_drop_up_rounded : Icons.arrow_drop_down_rounded,
          size: size + 6,
          color: up ? c.bull : c.bear,
        ),
        Text(
          '${up ? '+' : ''}${value.toStringAsFixed(2)}$suffix',
          style: NovaText.mono(
            size: size,
            weight: FontWeight.w600,
            color: up ? c.bull : c.bear,
          ),
        ),
      ],
    );
  }
}

/// A rounded chip: `rounded-full px-2.5 py-1 text-[11px] font-medium`.
class Chip2 extends StatelessWidget {
  final String text;
  final Color color;
  final Color? background;
  final Widget? leading;
  final bool pill;
  final double size;

  const Chip2(
    this.text, {
    super.key,
    required this.color,
    this.background,
    this.leading,
    this.pill = true,
    this.size = 11,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: EdgeInsets.symmetric(horizontal: pill ? 10 : 6, vertical: pill ? 4 : 2),
      decoration: BoxDecoration(
        color: background ?? color.withValues(alpha: 0.15),
        borderRadius: BorderRadius.circular(pill ? R.pill : R.sm - 2),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (leading != null) ...[leading!, const SizedBox(width: 5)],
          Text(
            text,
            style: NovaText.display(
              size: size,
              weight: pill ? FontWeight.w500 : FontWeight.w700,
              color: color,
            ),
          ),
        ],
      ),
    );
  }
}

/// The small reasons/tags pill: `rounded bg-surface-2 px-1.5 py-0.5`.
class Tag extends StatelessWidget {
  final String text;
  final double size;
  const Tag(this.text, {super.key, this.size = 10});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: c.surface2,
        borderRadius: BorderRadius.circular(R.sm - 2),
      ),
      child: Text(text, style: NovaText.display(size: size, color: c.mutedFg)),
    );
  }
}

/// A pulsing status dot — `.pulse-dot` / `animate-pulse`.
class PulseDot extends StatefulWidget {
  final Color color;
  final double size;
  final bool animate;
  const PulseDot({super.key, required this.color, this.size = 6, this.animate = true});

  @override
  State<PulseDot> createState() => _PulseDotState();
}

class _PulseDotState extends State<PulseDot> with SingleTickerProviderStateMixin {
  late final AnimationController _ctl = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1600),
  );

  @override
  void initState() {
    super.initState();
    if (widget.animate) _ctl.repeat(reverse: true);
  }

  @override
  void didUpdateWidget(covariant PulseDot old) {
    super.didUpdateWidget(old);
    if (widget.animate && !_ctl.isAnimating) {
      _ctl.repeat(reverse: true);
    } else if (!widget.animate && _ctl.isAnimating) {
      _ctl.stop();
      _ctl.value = 0;
    }
  }

  @override
  void dispose() {
    _ctl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final dot = Container(
      width: widget.size,
      height: widget.size,
      decoration: BoxDecoration(color: widget.color, shape: BoxShape.circle),
    );
    if (!widget.animate) return dot;
    return FadeTransition(
      opacity: Tween(begin: 1.0, end: 0.4).animate(
        CurvedAnimation(parent: _ctl, curve: Curves.easeInOut),
      ),
      child: ScaleTransition(
        scale: Tween(begin: 1.0, end: 0.85).animate(
          CurvedAnimation(parent: _ctl, curve: Curves.easeInOut),
        ),
        child: dot,
      ),
    );
  }
}

/// Centered spinner — `<Loader2 className="animate-spin text-primary" />`.
class Spinner extends StatelessWidget {
  final double padding;
  const Spinner({super.key, this.padding = 80});

  @override
  Widget build(BuildContext context) => Padding(
        padding: EdgeInsets.symmetric(vertical: padding),
        child: Center(
          child: SizedBox(
            width: 24,
            height: 24,
            child: CircularProgressIndicator(strokeWidth: 2.4, color: context.nova.primary),
          ),
        ),
      );
}

/// The empty-state panel every list falls back to.
class EmptyPanel extends StatelessWidget {
  final String message;
  const EmptyPanel(this.message, {super.key});

  @override
  Widget build(BuildContext context) => Glass(
        padding: const EdgeInsets.all(32),
        child: Text(
          message,
          textAlign: TextAlign.center,
          style: NovaText.display(size: 13, color: context.nova.mutedFg, height: 1.5),
        ),
      );
}

/// The error panel: warning triangle, headline, the thrown message.
class ErrorPanel extends StatelessWidget {
  final String title;
  final String? detail;
  final String? hint;
  const ErrorPanel({super.key, required this.title, this.detail, this.hint});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Glass(
      padding: const EdgeInsets.all(32),
      child: Column(
        children: [
          Icon(Icons.warning_amber_rounded, color: c.warn, size: 26),
          const SizedBox(height: 12),
          Text(
            title,
            textAlign: TextAlign.center,
            style: NovaText.display(size: 14, weight: FontWeight.w600, color: c.foreground),
          ),
          if (detail != null) ...[
            const SizedBox(height: 4),
            Text(
              detail!,
              textAlign: TextAlign.center,
              style: NovaText.display(size: 11.5, color: c.mutedFg, height: 1.45),
            ),
          ],
          if (hint != null) ...[
            const SizedBox(height: 8),
            Text(
              hint!,
              textAlign: TextAlign.center,
              style: NovaText.display(size: 11.5, color: c.mutedFg, height: 1.45),
            ),
          ],
        ],
      ),
    );
  }
}

/// Page heading block: title row + subtitle, as every route opens with.
class PageHeader extends StatelessWidget {
  final IconData? icon;
  final Color? iconColor;
  final String title;
  final String? subtitle;
  final Widget? trailing;

  const PageHeader({
    super.key,
    this.icon,
    this.iconColor,
    required this.title,
    this.subtitle,
    this.trailing,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            if (icon != null) ...[
              Icon(icon, size: 19, color: iconColor ?? c.info),
              const SizedBox(width: 8),
            ],
            Expanded(
              child: Text(
                title,
                style: NovaText.display(
                  size: 19,
                  weight: FontWeight.w600,
                  color: c.foreground,
                  letterSpacing: -0.3,
                ),
              ),
            ),
          ],
        ),
        if (subtitle != null) ...[
          const SizedBox(height: 3),
          Text(
            subtitle!,
            style: NovaText.display(size: 13, color: c.mutedFg, height: 1.4),
          ),
        ],
        if (trailing != null) ...[const SizedBox(height: 10), trailing!],
      ],
    );
  }
}

/// Section sub-heading: `text-sm font-semibold` with an optional count.
class SectionTitle extends StatelessWidget {
  final IconData? icon;
  final Color? iconColor;
  final String title;
  final String? note;
  final Widget? trailing;

  const SectionTitle({
    super.key,
    this.icon,
    this.iconColor,
    required this.title,
    this.note,
    this.trailing,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Row(
      children: [
        if (icon != null) ...[
          Icon(icon, size: 16, color: iconColor ?? c.violet),
          const SizedBox(width: 8),
        ],
        Flexible(
          child: Text(
            title,
            style: NovaText.display(size: 13.5, weight: FontWeight.w600, color: c.foreground),
          ),
        ),
        if (note != null) ...[
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              note!,
              style: NovaText.display(size: 11, color: c.mutedFg),
            ),
          ),
        ],
        if (trailing != null) ...[const Spacer(), trailing!],
      ],
    );
  }
}
