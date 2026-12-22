import 'package:flutter/material.dart';

import '../theme/theme.dart';

/// One column of a data page's table.
class Col {
  final String label;

  /// `col-span-N` out of 12, as the web grid uses.
  final int span;
  final TextAlign align;

  const Col(this.label, {this.span = 1, this.align = TextAlign.left});
}

/// `grid-cols-12 px-4 py-3 text-[11px] uppercase tracking-wider` header row.
class TableHead extends StatelessWidget {
  final List<Col> columns;
  const TableHead(this.columns, {super.key});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.line)),
      ),
      child: Row(
        children: [
          for (var i = 0; i < columns.length; i++) ...[
            if (i > 0) const SizedBox(width: 6),
            Expanded(
              flex: columns[i].span,
              child: Text(
                columns[i].label.toUpperCase(),
                textAlign: columns[i].align,
                maxLines: 1,
                overflow: TextOverflow.clip,
                style: NovaText.display(
                  size: 10,
                  color: c.mutedFg,
                  letterSpacing: 0.8,
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// One table row, with the same hairline separator and tap highlight.
class TableRow2 extends StatelessWidget {
  final List<Col> columns;
  final List<Widget> cells;
  final VoidCallback? onTap;
  final bool last;

  const TableRow2({
    super.key,
    required this.columns,
    required this.cells,
    this.onTap,
    this.last = false,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final row = Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
      decoration: BoxDecoration(
        border: last ? null : Border(bottom: BorderSide(color: c.line)),
      ),
      child: Row(
        children: [
          for (var i = 0; i < cells.length; i++) ...[
            if (i > 0) const SizedBox(width: 6),
            Expanded(
              flex: i < columns.length ? columns[i].span : 1,
              child: Align(
                alignment: i < columns.length
                    ? (columns[i].align == TextAlign.right
                        ? Alignment.centerRight
                        : columns[i].align == TextAlign.center
                            ? Alignment.center
                            : Alignment.centerLeft)
                    : Alignment.centerLeft,
                child: cells[i],
              ),
            ),
          ],
        ],
      ),
    );

    if (onTap == null) return row;
    return Material(
      color: Colors.transparent,
      child: InkWell(onTap: onTap, child: row),
    );
  }
}

/// A plain right-aligned mono cell — the one every number uses.
class NumCell extends StatelessWidget {
  final String text;
  final Color? color;
  final double size;
  final FontWeight weight;

  const NumCell(
    this.text, {
    super.key,
    this.color,
    this.size = 12.5,
    this.weight = FontWeight.w500,
  });

  @override
  Widget build(BuildContext context) => FittedBox(
        fit: BoxFit.scaleDown,
        alignment: Alignment.centerRight,
        child: Text(
          text,
          maxLines: 1,
          style: NovaText.mono(
            size: size,
            weight: weight,
            color: color ?? context.nova.foreground,
          ),
        ),
      );
}

/// A left-aligned label cell.
class TextCell extends StatelessWidget {
  final String text;
  final Color? color;
  final double size;
  final FontWeight weight;
  final int maxLines;

  const TextCell(
    this.text, {
    super.key,
    this.color,
    this.size = 12.5,
    this.weight = FontWeight.w500,
    this.maxLines = 1,
  });

  @override
  Widget build(BuildContext context) => Text(
        text,
        maxLines: maxLines,
        overflow: TextOverflow.ellipsis,
        style: NovaText.display(
          size: size,
          weight: weight,
          color: color ?? context.nova.foreground,
        ),
      );
}

/// The small uppercase BUY / SELL / LONG / SHORT pill used in every table.
class SideBadge extends StatelessWidget {
  final String text;
  final bool bullish;
  const SideBadge(this.text, {super.key, required this.bullish});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final tone = bullish ? c.bull : c.bear;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: 0.15),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Text(
        text.toUpperCase(),
        style: NovaText.display(
          size: 9.5,
          weight: FontWeight.w700,
          color: tone,
          letterSpacing: 0.6,
        ),
      ),
    );
  }
}

/// A compact stat tile — the `<Mini>` / KPI block the pages open with.
class StatTile extends StatelessWidget {
  final String label;
  final String value;
  final Color? valueColor;
  final IconData? icon;
  final Widget? footer;

  const StatTile({
    super.key,
    required this.label,
    required this.value,
    this.valueColor,
    this.icon,
    this.footer,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        gradient: c.glassGradient,
        borderRadius: BorderRadius.circular(R.xl),
        border: Border.all(color: c.line),
        boxShadow: c.shadowCard,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisAlignment: MainAxisAlignment.center,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  label.toUpperCase(),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: NovaText.display(
                    size: 10,
                    color: c.mutedFg,
                    letterSpacing: 1.3,
                  ),
                ),
              ),
              if (icon != null)
                Container(
                  height: 30,
                  width: 30,
                  decoration: BoxDecoration(
                    color: c.surface2,
                    borderRadius: BorderRadius.circular(R.sm),
                    border: Border.all(color: c.line),
                  ),
                  child: Icon(icon, size: 15, color: c.info),
                ),
            ],
          ),
          const SizedBox(height: 7),
          FittedBox(
            fit: BoxFit.scaleDown,
            alignment: Alignment.centerLeft,
            child: Text(
              value,
              style: NovaText.mono(
                size: 20,
                weight: FontWeight.w600,
                color: valueColor ?? c.foreground,
              ),
            ),
          ),
          if (footer != null) ...[const SizedBox(height: 6), footer!],
        ],
      ),
    );
  }
}
