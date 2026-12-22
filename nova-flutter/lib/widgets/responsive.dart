import 'package:flutter/material.dart';

/// `grid gap-4 md:grid-cols-2 xl:grid-cols-3` — the card grid the alert pages
/// use. On a phone that is one column, which is what the web layout collapses
/// to; a tablet or a landscape phone gets two or three, same as the site.
class CardGrid extends StatelessWidget {
  final List<Widget> children;
  final double spacing;

  /// Width below which the grid stays a single column.
  final double breakpoint;

  const CardGrid({
    super.key,
    required this.children,
    this.spacing = 14,
    this.breakpoint = 560,
  });

  @override
  Widget build(BuildContext context) {
    if (children.isEmpty) return const SizedBox.shrink();

    return LayoutBuilder(
      builder: (context, box) {
        final w = box.maxWidth;
        final columns = w >= 1024 ? 3 : (w >= breakpoint ? 2 : 1);

        if (columns == 1) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (var i = 0; i < children.length; i++) ...[
                if (i > 0) SizedBox(height: spacing),
                children[i],
              ],
            ],
          );
        }

        // Masonry-free: equal-width columns, each a Column of its own cards, so
        // a tall card never stretches its neighbours (CSS grid rows would).
        final buckets = List.generate(columns, (_) => <Widget>[]);
        for (var i = 0; i < children.length; i++) {
          buckets[i % columns].add(children[i]);
        }

        return Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            for (var col = 0; col < columns; col++) ...[
              if (col > 0) SizedBox(width: spacing),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (var i = 0; i < buckets[col].length; i++) ...[
                      if (i > 0) SizedBox(height: spacing),
                      buckets[col][i],
                    ],
                  ],
                ),
              ),
            ],
          ],
        );
      },
    );
  }
}

/// A table that scrolls sideways rather than letting its columns collide —
/// the `overflow-x-auto` + `min-w-[720px]` pattern every data page uses.
class WideTable extends StatelessWidget {
  final double minWidth;
  final Widget header;
  final List<Widget> rows;

  const WideTable({
    super.key,
    required this.minWidth,
    required this.header,
    required this.rows,
  });

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, box) {
        final content = SizedBox(
          width: box.maxWidth > minWidth ? box.maxWidth : minWidth,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [header, ...rows],
          ),
        );
        if (box.maxWidth >= minWidth) return content;
        return SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: content,
        );
      },
    );
  }
}
