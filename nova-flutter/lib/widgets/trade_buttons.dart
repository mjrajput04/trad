import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../state/providers.dart';
import '../theme/theme.dart';

/// The action pair under every card — a port of `TradeButtons` in
/// routes/_app.alerts.tsx.
///
/// `qty` is the SIGNED position: positive long, negative short, zero flat. The
/// close is whichever side returns the position to zero — sell for a long, buy
/// for a short — and it is labelled with the size, so the exit is one tap and
/// never a guess. `side` is the ALERT's direction: on a SHORT setup the
/// primary, solid button is the Sell that opens the short, because the primary
/// action under a card must be the action the alert is for.
///
/// With trading switched off for the account the pair renders faded and inert;
/// the card still shows the setup, it just cannot be acted on.
class TradeButtons extends ConsumerWidget {
  final double qty;
  final VoidCallback onBuy;
  final VoidCallback onSell;
  final bool tall;
  final String side; // "LONG" | "SHORT"

  const TradeButtons({
    super.key,
    required this.qty,
    required this.onBuy,
    required this.onSell,
    this.tall = false,
    this.side = 'LONG',
  });

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.nova;
    final off = !ref.watch(tradingAllowedProvider);
    final h = tall ? 40.0 : 36.0;

    final short = qty < 0;
    final size = qty.abs();
    final sizeLabel = size == size.roundToDouble()
        ? size.toStringAsFixed(0)
        : size.toStringAsFixed(2);
    final shortSetup = side == 'SHORT';

    final buyLabel = short ? 'Cover $sizeLabel' : 'Buy';
    final sellLabel = qty > 0
        ? 'Sell $sizeLabel'
        : (short && shortSetup ? 'Add short' : 'Sell short');

    // A short's exit is the BUY, so that is the one that gets the solid
    // treatment. A SHORT setup with no short on → the Sell is the entry and
    // gets it instead; holding a long on a SHORT setup → the Sell is the exit
    // and still leads.
    final showSell = qty > 0 || short || shortSetup;
    final primarySell = shortSetup && qty >= 0;

    final buyTitle = short
        ? 'Buy $sizeLabel back to close the short'
        : shortSetup
            ? 'Plain buy — this is a SHORT setup, so no bracket is attached'
            : null;
    final sellTitle = qty > 0
        ? (shortSetup
            ? 'You hold $sizeLabel — selling closes the long, it does not open a short'
            : 'Sell all $sizeLabel')
        : (shortSetup && !short
            ? "Open the short at the alert's entry with its stop above and target below"
            : 'Add to the short');

    Widget btn({
      required String label,
      required IconData icon,
      required bool solid,
      required Color tone,
      required VoidCallback onTap,
      required String? tip,
    }) {
      final body = Container(
        height: h,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: solid ? tone : c.surface1,
          borderRadius: BorderRadius.circular(R.sm),
          border: solid ? null : Border.all(color: c.line),
          boxShadow: solid && !off ? c.glow(tone, blur: 24, opacity: 0.40) : null,
        ),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              off ? Icons.lock_outline_rounded : icon,
              size: off ? 14 : 16,
              color: solid ? c.background : c.mutedFg,
            ),
            const SizedBox(width: 6),
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: NovaText.display(
                  size: 13,
                  weight: FontWeight.w700,
                  color: solid ? c.background : c.mutedFg,
                ),
              ),
            ),
          ],
        ),
      );

      final faded = off
          ? Opacity(
              opacity: 0.40,
              child: ColorFiltered(
                colorFilter: const ColorFilter.matrix(<double>[
                  0.2126, 0.7152, 0.0722, 0, 0,
                  0.2126, 0.7152, 0.0722, 0, 0,
                  0.2126, 0.7152, 0.0722, 0, 0,
                  0, 0, 0, 1, 0,
                ]),
                child: body,
              ),
            )
          : body;

      return Expanded(
        child: Tooltip(
          message: off ? tradingDisabledMessage : (tip ?? ''),
          child: Material(
            color: Colors.transparent,
            borderRadius: BorderRadius.circular(R.sm),
            clipBehavior: Clip.antiAlias,
            child: InkWell(onTap: off ? null : onTap, child: faded),
          ),
        ),
      );
    }

    return Row(
      children: [
        btn(
          label: buyLabel,
          icon: Icons.north_east_rounded,
          solid: !primarySell,
          tone: c.bull,
          onTap: onBuy,
          tip: buyTitle,
        ),
        if (showSell) ...[
          const SizedBox(width: 8),
          btn(
            label: sellLabel,
            icon: Icons.south_east_rounded,
            // Holding a short → the Sell is the "add", so it is the muted one.
            solid: primarySell || !short,
            tone: c.bear,
            onTap: onSell,
            tip: sellTitle,
          ),
        ],
      ],
    );
  }
}

/// Position badge for a card header. `qty` is signed; zero renders nothing.
class PosBadge extends StatelessWidget {
  final double qty;
  final bool big;
  const PosBadge({super.key, required this.qty, this.big = false});

  @override
  Widget build(BuildContext context) {
    if (qty == 0) return const SizedBox.shrink();
    final c = context.nova;
    final short = qty < 0;
    final size = qty.abs();
    final label = size == size.roundToDouble()
        ? size.toStringAsFixed(0)
        : size.toStringAsFixed(2);
    final tone = short ? c.bear : c.info;
    return Container(
      padding: EdgeInsets.symmetric(horizontal: big ? 8 : 6, vertical: big ? 2 : 1.5),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: 0.15),
        borderRadius: BorderRadius.circular(big ? R.sm - 2 : 4),
      ),
      child: Text(
        '${short ? 'SHORT' : 'HOLDING'} $label',
        style: NovaText.display(
          size: big ? 11 : 9,
          weight: FontWeight.w700,
          color: tone,
        ),
      ),
    );
  }
}
