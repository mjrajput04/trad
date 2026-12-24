import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/etrade.dart';
import '../api/ibkr.dart';
import '../models/broker.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../util/session.dart';
import 'glass.dart';

/// Suggested values an alert hands the ticket.
class QuickTradeDefaults {
  /// Suggested entry/limit price (e.g. the alert's entry).
  final double? price;

  /// Fixed stop level: below `price` for a buy, ABOVE it for a sell-short.
  /// Used to derive the trailing % and the position size.
  final double? stop;

  /// Take-profit level: above price for a buy, below for a sell-short.
  final double? takeProfit;

  const QuickTradeDefaults({this.price, this.stop, this.takeProfit});
}

/// Is an outside-RTH LIMIT order the right default right now? IBKR trades US
/// stocks 23x5 since 2026-12-06 — pre-market, after-hours AND the 9 PM–4 AM
/// night session. Regular-hours MKT orders don't work in any of them.
///
/// It takes the DESK, because the two do not keep the same hours: at 05:00
/// IBKR is an hour into pre-market and E*TRADE does not open until 07:00.
/// This used to take no argument at all and answer for IBKR whatever desk the
/// ticket was pointed at. See util/session.dart.
bool inExtendedHours(BrokerId broker) => extendedSessionNow(broker: broker);

/// One-tap trade ticket, used by the alert cards — a port of
/// components/QuickTradeModal.tsx.
///
/// Pre-fills sensible values (the alert's levels, a 1%-risk position size, the
/// owned quantity for sells, a trailing stop) for a buy OR a sell-short;
/// brackets attach to whichever order opens exposure. Everything stays
/// editable before the order is sent to the broker.
Future<void> showQuickTrade(
  BuildContext context, {
  required String symbol,
  required String side,
  double ownedQty = 0,
  QuickTradeDefaults? defaults,
  /// Leave null to open on the remembered desk (activeDeskProvider). Pass one
  /// only when the row itself names a desk — an E*TRADE holding, say.
  BrokerId? broker,
}) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    backgroundColor: Colors.transparent,
    barrierColor: Colors.black.withValues(alpha: 0.60),
    builder: (_) => QuickTradeSheet(
      symbol: symbol,
      initialSide: side,
      ownedQty: ownedQty,
      defaults: defaults,
      broker: broker,
    ),
  );
}

class QuickTradeSheet extends ConsumerStatefulWidget {
  final String symbol;
  final String initialSide;

  /// The position in this symbol, SIGNED: positive is long, negative is short.
  /// A long pre-fills the SELL quantity; a short pre-fills the BUY that covers.
  final double ownedQty;
  final QuickTradeDefaults? defaults;

  /// Which desk the ticket opens on. A row that came from a desk opens on that
  /// desk; anywhere else it starts at IBKR and can be switched.
  final BrokerId? broker;

  const QuickTradeSheet({
    super.key,
    required this.symbol,
    required this.initialSide,
    this.ownedQty = 0,
    this.defaults,
    this.broker,
  });

  @override
  ConsumerState<QuickTradeSheet> createState() => _QuickTradeSheetState();
}

class _QuickTradeSheetState extends ConsumerState<QuickTradeSheet> {
  /// The desk this order goes to. There are two live accounts at two firms
  /// with two balances; an order has to name one, and the app used to send
  /// every order to IBKR without ever saying so.
  /// Set in initState: it falls back to the REMEMBERED desk, which needs a
  /// ref, and the two fields below are derived from it.
  late BrokerId _broker;

  /// E*TRADE's session and balance, fetched only once that desk is chosen.
  /// Its session expires at midnight ET and only a person can renew it, so an
  /// order must not be sent hopefully.
  EtradeSession? _etSession;
  AccountSummary? _etSummary;
  /// Signed quantity E*TRADE holds in this symbol. Null means "not read yet".
  double? _etHeld;
  bool _etLoading = false;

  late String _side = widget.initialSide;

  /// Both of these follow _broker and are recomputed when the desk changes —
  /// they were evaluated once at init, so switching desks left the ticket
  /// holding the other desk's answer. Switching E*TRADE -> IBKR at 05:00 left
  /// MKT selected, and IBKR rejects a MKT outside regular hours.
  late bool _afterHours;

  // Extended hours accepts LMT only — default accordingly.
  late String _type;

  // GTC by default: a DAY limit dies at the close, and "my order was gone the
  // day the price finally touched" is exactly the trap that costs money.
  String _tif = 'GTC';

  late String _slMode = widget.defaults?.stop != null ? 'trail' : 'none';

  final _qtyCtl = TextEditingController();
  final _priceCtl = TextEditingController();
  final _trailCtl = TextEditingController();
  final _stopCtl = TextEditingController();
  final _tpCtl = TextEditingController();

  bool _seeded = false;
  bool _busy = false;
  String? _error;

  double get _qty => double.tryParse(_qtyCtl.text) ?? 0;
  double get _price => double.tryParse(_priceCtl.text) ?? 0;
  double get _trailPct => double.tryParse(_trailCtl.text) ?? 0;
  double get _fixedStop => double.tryParse(_stopCtl.text) ?? 0;
  double get _tp => double.tryParse(_tpCtl.text) ?? 0;

  /// What the CHOSEN desk holds in this symbol, signed.
  ///
  /// The quantity handed to the ticket belongs to whichever desk the row came
  /// from. Carrying it across a desk switch would be a real error with real
  /// money: "sell the 41 you hold" against an account holding none is not a
  /// close, it is a short sale — and E*TRADE would dutifully open one.
  double get _owned => _broker == BrokerId.etrade ? (_etHeld ?? 0) : widget.ownedQty;

  // A short is a negative position. The size that closes it is its magnitude,
  // and the side that closes it is the opposite one.
  double get _longQty => _owned > 0 ? _owned : 0;
  double get _shortQty => _owned < 0 ? -_owned : 0;
  String? get _closingSide =>
      _longQty > 0 ? 'SELL' : (_shortQty > 0 ? 'BUY' : null);
  double get _closingQty => _longQty > 0 ? _longQty : _shortQty;

  /// Does this order OPEN exposure (buy when flat/long, sell when flat/short)
  /// or CLOSE it? Brackets belong to opening orders only: a child attached to
  /// a close would re-open the position the other way the moment it fired.
  bool get _opening => _side != _closingSide;
  bool get _shortEntry => _opening && _side == 'SELL';

  @override
  void initState() {
    super.initState();
    // The desk the ticket opens on: the one this row named, else the one the
    // app is pointed at. It was hard-coded to IBKR and no caller overrode it.
    _broker = widget.broker ?? ref.read(activeDeskProvider);
    _afterHours = inExtendedHours(_broker);
    _type = _afterHours ? 'LMT' : 'MKT';
    if (_broker == BrokerId.etrade) _loadEtrade();
    if (widget.defaults?.takeProfit != null) {
      _tpCtl.text = widget.defaults!.takeProfit!.toStringAsFixed(2);
    }
    if (widget.defaults?.stop != null) {
      _stopCtl.text = widget.defaults!.stop!.toStringAsFixed(2);
    }
  }

  /// Ask the E*TRADE desk where it stands. Failure is reported, not hidden:
  /// an order typed against a dead session is worse than no ticket at all.
  Future<void> _loadEtrade() async {
    if (_etLoading) return;
    setState(() => _etLoading = true);
    final st = await Etrade.status();
    AccountSummary? sum;
    double? held;
    if (st.connected) {
      try {
        sum = await Etrade.summary();
      } catch (_) {
        /* the session is up but the balance did not read — sizing falls back */
      }
      held = await Etrade.heldQuantity(widget.symbol);
    }
    if (!mounted) return;
    setState(() {
      _etSession = st;
      _etSummary = sum;
      _etHeld = held;
      _etLoading = false;
    });
  }

  /// The balance an order is sized against: the chosen desk's own, never the
  /// other one's. Sizing an E*TRADE order off IBKR's equity was the quiet way
  /// to buy far more than that account holds.
  AccountSummary? _deskSummary(AccountSummary? ibkr) =>
      _broker == BrokerId.etrade ? _etSummary : ibkr;

  @override
  void dispose() {
    _qtyCtl.dispose();
    _priceCtl.dispose();
    _trailCtl.dispose();
    _stopCtl.dispose();
    _tpCtl.dispose();
    super.dispose();
  }

  /// Seed qty + trailing % once prices are known:
  ///  - closing order: everything owned / owed (editable).
  ///  - opening orders (BUY, or SELL short): size the position so a stop-out
  ///    loses ~1% of the account — the single most effective "small losses"
  ///    rule there is, and the same on both sides; only the direction of the
  ///    risk flips.
  ///  - trail % = distance from entry to the alert's stop, in the adverse
  ///    direction.
  void _seed(double now, AccountSummary? summary) {
    final ref = widget.defaults?.price ?? now;
    if (_qty == 0) {
      if (_closingSide != null && _side == _closingSide && _closingQty > 0) {
        _qtyCtl.text = _closingQty.abs().toStringAsFixed(0);
      } else if (_opening && ref > 0) {
        final stopRef = widget.defaults?.stop ?? 0;
        // Risk per share is the distance to the stop in the ADVERSE direction:
        // down to it for a buy, up to it for a short. A stop on the wrong side
        // falls back to 2% so the size is never computed from a negative risk.
        final dist = _side == 'BUY' ? ref - stopRef : stopRef - ref;
        final perShareRisk = (stopRef > 0 && dist > 0) ? dist : ref * 0.02;
        final netLiq = summary?.netLiquidation ?? 0;
        if (netLiq > 0 && perShareRisk > 0) {
          final suggested = ((netLiq * 0.01) / perShareRisk).floor();
          final affordable = ((netLiq * 0.95) / ref).floor();
          final n = suggested < affordable ? suggested : affordable;
          _qtyCtl.text = (n < 1 ? 1 : n).toString();
        } else {
          _qtyCtl.text = '1';
        }
      }
    }
    if (_trailPct == 0 && ref > 0 && widget.defaults?.stop != null) {
      final dist = _side == 'BUY'
          ? ref - widget.defaults!.stop!
          : widget.defaults!.stop! - ref;
      if (dist > 0) _trailCtl.text = ((dist / ref) * 100).toStringAsFixed(2);
    }
    if (_price == 0 && ref > 0) _priceCtl.text = ref.toStringAsFixed(2);
    _seeded = true;
  }

  Future<void> _submit() async {
    final now = _liveNow;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      if (_qty <= 0) throw Exception('Enter a valid quantity');
      if (_type != 'MKT' && _price <= 0) throw Exception('$_type orders need a price');
      if (_slMode == 'trail' && _trailPct <= 0) throw Exception('Enter a trailing %');
      if (_slMode == 'fixed' && _fixedStop <= 0) throw Exception('Enter a stop price');

      if (_broker == BrokerId.etrade && _etSession?.connected != true) {
        throw Exception(
          'E*TRADE is ${_etSession?.state.toLowerCase() ?? 'not connected'} — '
          'authorise it on the Broker page before trading here',
        );
      }

      // Selling out of a position? First cancel its leftover bracket orders
      // (GTC stop/target) — otherwise they fire later and flip you short.
      if (_closingSide != null && _side == _closingSide && _closingQty > 0) {
        try {
          if (_broker == BrokerId.etrade) {
            await Etrade.cancelWorkingOrders(widget.symbol);
          } else {
            await Ibkr.cancelWorkingOrders(symbol: widget.symbol);
          }
        } catch (_) {
          /* the close matters more */
        }
      }

      if (_afterHours && _type != 'LMT') {
        throw Exception('After-hours ma LIMIT order j chale — LMT select karo');
      }

      // Bracket orientation: a buy's stop below / target above, a short's stop
      // above / target below. An inverted pair would fill the "stop" on entry,
      // so it must never reach a broker. A MKT order with no quote yet has no
      // price to check against and must not be blocked by that.
      if (_opening) {
        final ref = _type != 'MKT' ? _price : now;
        final stopOk = _slMode != 'fixed' ||
            !(ref > 0) ||
            (_side == 'BUY' ? _fixedStop < ref : _fixedStop > ref);
        final tpOk = !(_tp > 0) || !(ref > 0) || (_side == 'BUY' ? _tp > ref : _tp < ref);
        if (!stopOk) {
          throw Exception(_side == 'BUY'
              ? "A buy's stop must sit BELOW the entry price"
              : "A short's stop must sit ABOVE the entry price");
        }
        if (!tpOk) {
          throw Exception(_side == 'BUY'
              ? "A buy's take-profit must sit ABOVE the entry price"
              : "A short's take-profit must sit BELOW the entry price");
        }
        if (_slMode == 'fixed' &&
            _tp > 0 &&
            (_side == 'BUY' ? _fixedStop >= _tp : _fixedStop <= _tp)) {
          throw Exception('Stop and take-profit are on the wrong sides of each other');
        }
      }

      // Brackets ride on the order that OPENS exposure, whichever side it is.
      final trail = _opening && _slMode == 'trail' ? _trailPct : null;
      final stop = _opening && _slMode == 'fixed' ? _fixedStop : null;
      final target = _opening && _tp > 0 ? _tp : null;

      final String orderId;
      final String orderStatus;
      if (_broker == BrokerId.etrade) {
        final r = await Etrade.placeOrder(
          symbol: widget.symbol,
          side: _side,
          quantity: _qty,
          orderType: _type,
          price: _type != 'MKT' ? _price : null,
          trailingStopPct: trail,
          stopLoss: stop,
          takeProfit: target,
          tif: _type == 'MKT' ? 'DAY' : _tif,
          outsideRth: _afterHours && _type == 'LMT',
        );
        orderId = r.orderId;
        orderStatus = r.status;
      } else {
        final r = await Ibkr.placeOrder(
          symbol: widget.symbol,
          side: _side,
          quantity: _qty,
          orderType: _type,
          price: _type != 'MKT' ? _price : null,
          trailingStopPct: trail,
          stopLoss: stop,
          takeProfit: target,
          tif: _type == 'MKT' ? 'DAY' : _tif,
          outsideRth: _afterHours && _type == 'LMT',
        );
        orderId = r.orderId;
        orderStatus = r.status;
      }

      if (!mounted) return;
      final messenger = ScaffoldMessenger.of(context);
      final label = _shortEntry ? 'SELL SHORT' : _side;
      messenger.showSnackBar(
        SnackBar(
          content: Text(
            '$label ${_qty.toStringAsFixed(0)} ${widget.symbol} sent to '
            '${_broker.short} — #$orderId ($orderStatus)',
          ),
        ),
      );

      // A broker has ACKed and still dropped an order before (dead bridge,
      // live money) — always confirm it exists in the real order book.
      unawaitedVerify(orderId, messenger);

      ref.read(ordersProvider.notifier).refresh();
      ref.read(positionsProvider.notifier).refresh();
      ref.read(summaryProvider.notifier).refresh();
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = e.toString().replaceFirst('Exception: ', '');
          _busy = false;
        });
      }
    }
  }

  void unawaitedVerify(String orderId, ScaffoldMessengerState messenger) {
    // Ask the desk the order actually went to. Checking IBKR's book for an
    // E*TRADE order would always report it missing, and send someone chasing
    // an order that is perfectly fine.
    final desk = _broker;
    final check = desk == BrokerId.etrade
        ? Etrade.verifyOrderLive(orderId)
        : Ibkr.verifyOrderLive(orderId);
    check.then((st) {
      if (st != null) {
        messenger.showSnackBar(
          SnackBar(
            duration: const Duration(seconds: 8),
            content: Text('✅ ${widget.symbol} order ${desk.short} par LIVE che ($st)'),
          ),
        );
      } else {
        messenger.showSnackBar(
          SnackBar(
            duration: const Duration(seconds: 20),
            content: Text(
              '⚠️ ${widget.symbol} order ${desk.short} na order book ma NATHI dekhato! '
              'Orders page check karo — jarur pade FARI muko.',
            ),
          ),
        );
      }
    }).catchError((_) {});
  }

  double _liveNow = 0;

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final summary = _deskSummary(ref.watch(summaryProvider).data);

    // A per-symbol quote while the ticket is open, at the same 3s cadence the
    // web modal polls at.
    final book = ref.watch(priceBookProvider);
    final snaps = ref.watch(displayQuotesProvider).data ?? const <Snapshot>[];
    final fromSnap = snaps
        .where((s) => s.symbol == widget.symbol && s.last > 0)
        .map((s) => s.last)
        .firstOrNull;
    _liveNow = fromSnap ?? book(widget.symbol) ?? 0;

    if (!_seeded) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && !_seeded) setState(() => _seed(_liveNow, summary));
      });
    }

    final refPx = _type != 'MKT' ? _price : _liveNow;
    final est = _qty * refPx;
    final netLiq = summary?.netLiquidation ?? 0;
    final riskPct = (_opening && netLiq > 0 && _qty > 0)
        ? (_slMode == 'trail' && _trailPct > 0
            ? ((_qty * refPx * (_trailPct / 100)) / netLiq) * 100
            : (_slMode == 'fixed' && _fixedStop > 0
                ? ((_qty * (_side == 'BUY' ? refPx - _fixedStop : _fixedStop - refPx)) /
                        netLiq) *
                    100
                : null))
        : null;

    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.of(context).viewInsets.bottom),
      child: Container(
        decoration: BoxDecoration(
          color: c.popover,
          borderRadius: const BorderRadius.vertical(top: Radius.circular(R.xxl)),
          border: Border(top: BorderSide(color: c.lineStrong)),
        ),
        constraints: BoxConstraints(
          maxHeight: MediaQuery.of(context).size.height * 0.92,
        ),
        child: SafeArea(
          top: false,
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(18, 10, 18, 18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 36,
                    height: 4,
                    margin: const EdgeInsets.only(bottom: 14),
                    decoration: BoxDecoration(
                      color: c.surface3,
                      borderRadius: BorderRadius.circular(R.pill),
                    ),
                  ),
                ),
                Row(
                  children: [
                    Icon(Icons.bolt_rounded, size: 16, color: c.info),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        '${_shortEntry ? 'Sell short' : (_side == 'BUY' ? 'Buy' : 'Sell')} '
                        '${widget.symbol}',
                        style: NovaText.display(
                          size: 16,
                          weight: FontWeight.w600,
                          color: c.foreground,
                        ),
                      ),
                    ),
                    IconButton(
                      visualDensity: VisualDensity.compact,
                      onPressed: () => Navigator.of(context).pop(),
                      icon: Icon(Icons.close_rounded, size: 18, color: c.mutedFg),
                    ),
                  ],
                ),
                Text(
                  _liveNow > 0
                      ? 'Live ${money(_liveNow)}${_owned != 0 ? ' · you hold ${_owned.toStringAsFixed(0)} at ${_broker.short}' : ''}'
                      : 'Waiting for a live price…',
                  style: NovaText.display(size: 11.5, color: c.mutedFg),
                ),
                const SizedBox(height: 12),

                /* ---- which desk this order goes to ---- */
                Row(
                  children: [
                    for (final b in BrokerId.values) ...[
                      Expanded(
                        child: _Toggle(
                          label: b.short,
                          active: _broker == b,
                          tone: c.info,
                          onTap: () {
                            if (_broker == b) return;
                            setState(() {
                              _broker = b;
                              // Size and side belong to the desk they were
                              // worked out for, so start them again here.
                              _qtyCtl.clear();
                              _seeded = false;
                              // So does the session. The new desk may be shut
                              // while the old one trades, and a MKT order the
                              // new desk cannot accept is moved to one it can
                              // — a workable choice is left alone. Same rule
                              // as components/QuickTradeModal.tsx.
                              _afterHours = inExtendedHours(b);
                              if (_afterHours && _type == 'MKT') _type = 'LMT';
                            });
                            // Remember it, so the next ticket opens here.
                            ref.read(activeDeskProvider.notifier).select(b);
                            if (b == BrokerId.etrade) _loadEtrade();
                          },
                        ),
                      ),
                      if (b != BrokerId.values.last) const SizedBox(width: 8),
                    ],
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  _broker == BrokerId.etrade
                      ? (_etLoading
                          ? 'Checking the E*TRADE session…'
                          : _etSession == null
                              ? 'E*TRADE desk'
                              : _etSession!.connected
                                  ? 'E*TRADE · free cash '
                                      '${money(_etSummary?.availableFunds ?? 0)}'
                                  : 'E*TRADE is ${_etSession!.state.toLowerCase()} — '
                                      'authorise it on the Broker page first')
                      : 'IBKR · free cash ${money(summary?.availableFunds ?? 0)}',
                  style: NovaText.display(
                    size: 11,
                    color: _broker == BrokerId.etrade && _etSession?.connected == false
                        ? c.bear
                        : c.mutedFg,
                  ),
                ),
                const SizedBox(height: 14),

                /* ---- side ---- */
                Row(
                  children: [
                    Expanded(
                      child: _Toggle(
                        label: 'BUY',
                        active: _side == 'BUY',
                        tone: c.bull,
                        onTap: () => setState(() {
                          _side = 'BUY';
                          if (_closingSide == 'BUY') {
                            _qtyCtl.text = _closingQty.abs().toStringAsFixed(0);
                          }
                        }),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: _Toggle(
                        label: 'SELL',
                        active: _side == 'SELL',
                        tone: c.bear,
                        onTap: () => setState(() {
                          _side = 'SELL';
                          if (_closingSide == 'SELL') {
                            _qtyCtl.text = _closingQty.abs().toStringAsFixed(0);
                          }
                        }),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),

                /* ---- quantity + order type ---- */
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(
                      child: _Field(
                        label: 'Quantity',
                        controller: _qtyCtl,
                        onChanged: (_) => setState(() {}),
                        integer: true,
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: _Picker(
                        label: 'Order type',
                        value: _type,
                        options: const ['MKT', 'LMT', 'MIT'],
                        labels: const {
                          'MKT': 'Market',
                          'LMT': 'Limit',
                          'MIT': 'Touch → Market',
                        },
                        onChanged: (v) => setState(() => _type = v),
                      ),
                    ),
                  ],
                ),
                if (_type != 'MKT') ...[
                  const SizedBox(height: 12),
                  _Field(
                    label: _type == 'LMT' ? 'Limit price' : 'Trigger price',
                    controller: _priceCtl,
                    onChanged: (_) => setState(() {}),
                  ),
                  const SizedBox(height: 12),
                  _Picker(
                    label: 'Time in force',
                    value: _tif,
                    options: const ['GTC', 'DAY'],
                    labels: const {
                      'GTC': 'GTC — until cancelled',
                      'DAY': 'DAY — expires at the close',
                    },
                    onChanged: (v) => setState(() => _tif = v),
                  ),
                ],
                const SizedBox(height: 12),

                /* ---- extended hours ---- */
                _Check(
                  value: _afterHours,
                  label: 'After-hours execution',
                  hint: extendedHint(_broker),
                  onChanged: (v) => setState(() {
                    _afterHours = v;
                    if (v) _type = 'LMT';
                  }),
                ),

                /* ---- brackets — only on an order that opens exposure ---- */
                if (_opening) ...[
                  const SizedBox(height: 14),
                  Text(
                    'PROTECTION',
                    style: NovaText.display(
                      size: 10,
                      color: c.mutedFg,
                      letterSpacing: 1.1,
                    ),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      for (final m in const [
                        ['trail', 'Trailing'],
                        ['fixed', 'Fixed stop'],
                        ['none', 'None'],
                      ]) ...[
                        Expanded(
                          child: _Pill(
                            label: m[1],
                            active: _slMode == m[0],
                            onTap: () => setState(() => _slMode = m[0]),
                          ),
                        ),
                        if (m[0] != 'none') const SizedBox(width: 6),
                      ],
                    ],
                  ),
                  if (_slMode == 'trail') ...[
                    const SizedBox(height: 10),
                    _Field(
                      label: 'Trailing stop %',
                      controller: _trailCtl,
                      onChanged: (_) => setState(() {}),
                      suffix: '%',
                    ),
                    if (_trailPct > 0 && _liveNow > 0 && _qty > 0)
                      Padding(
                        padding: const EdgeInsets.only(top: 6),
                        child: Builder(
                          builder: (_) {
                            // Where the stop would first sit, and whether that
                            // locks in a profit — worth knowing before the
                            // order goes in, not after it fills.
                            final signed = _side == 'BUY' ? _qty : -_qty;
                            final pv = Ibkr.trailPreview(
                              refPx > 0 ? refPx : _liveNow,
                              _liveNow,
                              signed,
                              _trailPct,
                            );
                            final good = pv.locksProfit;
                            return Text(
                              'First stop ≈ ${money(pv.stop)} · '
                              '${good ? 'locks in' : 'risks'} '
                              '${money(pv.locked.abs())}',
                              style: NovaText.display(
                                size: 11,
                                color: good ? c.bull : c.warn,
                              ),
                            );
                          },
                        ),
                      ),
                  ],
                  if (_slMode == 'fixed') ...[
                    const SizedBox(height: 10),
                    _Field(
                      label: _side == 'BUY' ? 'Stop price (below entry)' : 'Stop price (above entry)',
                      controller: _stopCtl,
                      onChanged: (_) => setState(() {}),
                    ),
                  ],
                  const SizedBox(height: 12),
                  _Field(
                    label: _side == 'BUY'
                        ? 'Take profit (above entry) — optional'
                        : 'Take profit (below entry) — optional',
                    controller: _tpCtl,
                    onChanged: (_) => setState(() {}),
                  ),
                ],

                /* ---- summary ---- */
                const SizedBox(height: 14),
                Hairline(
                  padding: const EdgeInsets.all(12),
                  child: Column(
                    children: [
                      _SummaryRow(
                        k: 'Estimated value',
                        v: est > 0 ? money(est) : '—',
                      ),
                      if (riskPct != null)
                        _SummaryRow(
                          k: 'Risk if stopped out',
                          v: '${riskPct.abs().toStringAsFixed(2)}% of the account',
                          tone: riskPct.abs() > 2 ? c.warn : c.mutedFg,
                        ),
                      _SummaryRow(
                        k: 'Account',
                        // The desk THIS ticket is pointed at. IBKR's account
                        // number here while the picker said E*TRADE named the
                        // wrong firm on the last screen before the money left.
                        v: _broker == BrokerId.etrade
                            ? 'E*TRADE'
                            : (Ibkr.account.isEmpty
                                ? 'not detected'
                                : Ibkr.account),
                      ),
                    ],
                  ),
                ),

                // Selling more than is held is a short sale, not a close.
                if (_side == 'SELL' && _longQty > 0 && _qty > _longQty) ...[
                  const SizedBox(height: 10),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(Icons.warning_amber_rounded, size: 14, color: c.warn),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          'You hold ${_longQty.toStringAsFixed(0)} — selling '
                          '${_qty.toStringAsFixed(0)} closes that and opens a short of '
                          '${(_qty - _longQty).toStringAsFixed(0)}.',
                          style: NovaText.display(size: 11, color: c.warn, height: 1.35),
                        ),
                      ),
                    ],
                  ),
                ],

                if (_error != null) ...[
                  const SizedBox(height: 10),
                  Container(
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: c.bear.withValues(alpha: 0.10),
                      borderRadius: BorderRadius.circular(R.sm),
                      border: Border.all(color: c.bear.withValues(alpha: 0.30)),
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Icon(Icons.error_outline_rounded, size: 14, color: c.bear),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            _error!,
                            style: NovaText.display(size: 11.5, color: c.bear, height: 1.35),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],

                const SizedBox(height: 16),
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton(
                        style: OutlinedButton.styleFrom(
                          minimumSize: const Size.fromHeight(44),
                          backgroundColor: c.surface1,
                          side: BorderSide(color: c.line),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(R.sm),
                          ),
                        ),
                        onPressed: _busy ? null : () => Navigator.of(context).pop(),
                        child: Text(
                          'Cancel',
                          style: NovaText.display(
                            size: 13.5,
                            weight: FontWeight.w600,
                            color: c.foreground,
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      flex: 2,
                      child: FilledButton(
                        style: FilledButton.styleFrom(
                          minimumSize: const Size.fromHeight(44),
                          backgroundColor: _side == 'BUY' ? c.bull : c.bear,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(R.sm),
                          ),
                        ),
                        onPressed: _busy || _qty <= 0 ? null : _submit,
                        child: _busy
                            ? SizedBox(
                                width: 18,
                                height: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: c.background,
                                ),
                              )
                            : Text(
                                '${_shortEntry ? 'SELL SHORT' : _side} '
                                '${_qty > 0 ? _qty.toStringAsFixed(0) : ''} ${widget.symbol}',
                                style: NovaText.display(
                                  size: 13.5,
                                  weight: FontWeight.w700,
                                  color: c.background,
                                ),
                              ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/* ------------------------------------------------------------- controls */

class _Toggle extends StatelessWidget {
  final String label;
  final bool active;
  final Color tone;
  final VoidCallback onTap;
  const _Toggle({
    required this.label,
    required this.active,
    required this.tone,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Material(
      color: active ? tone : c.surface1,
      borderRadius: BorderRadius.circular(R.sm),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onTap,
        child: Container(
          height: 38,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(R.sm),
            border: active ? null : Border.all(color: c.line),
            boxShadow: active ? c.glow(tone, blur: 22, opacity: 0.40) : null,
          ),
          child: Text(
            label,
            style: NovaText.display(
              size: 13.5,
              weight: FontWeight.w700,
              color: active ? c.background : c.mutedFg,
            ),
          ),
        ),
      ),
    );
  }
}

class _Field extends StatelessWidget {
  final String label;
  final TextEditingController controller;
  final ValueChanged<String> onChanged;
  final bool integer;
  final String? suffix;

  const _Field({
    required this.label,
    required this.controller,
    required this.onChanged,
    this.integer = false,
    this.suffix,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          label,
          style: NovaText.display(size: 11, color: c.mutedFg),
        ),
        const SizedBox(height: 5),
        TextField(
          controller: controller,
          onChanged: onChanged,
          keyboardType: TextInputType.numberWithOptions(decimal: !integer),
          inputFormatters: [
            FilteringTextInputFormatter.allow(
              integer ? RegExp(r'[0-9]') : RegExp(r'[0-9.]'),
            ),
          ],
          style: NovaText.mono(size: 14, color: c.foreground),
          decoration: InputDecoration(
            isDense: true,
            filled: true,
            fillColor: c.surface1,
            suffixText: suffix,
            suffixStyle: NovaText.mono(size: 13, color: c.mutedFg),
            contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
            border: OutlineInputBorder(
              borderRadius: BorderRadius.circular(R.sm),
              borderSide: BorderSide(color: c.line),
            ),
            enabledBorder: OutlineInputBorder(
              borderRadius: BorderRadius.circular(R.sm),
              borderSide: BorderSide(color: c.line),
            ),
            focusedBorder: OutlineInputBorder(
              borderRadius: BorderRadius.circular(R.sm),
              borderSide: BorderSide(color: c.primary.withValues(alpha: 0.6), width: 1.6),
            ),
          ),
        ),
      ],
    );
  }
}

class _Picker extends StatelessWidget {
  final String label;
  final String value;
  final List<String> options;
  final Map<String, String> labels;
  final ValueChanged<String> onChanged;

  const _Picker({
    required this.label,
    required this.value,
    required this.options,
    required this.labels,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: NovaText.display(size: 11, color: c.mutedFg)),
        const SizedBox(height: 5),
        Container(
          height: 42,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          decoration: BoxDecoration(
            color: c.surface1,
            borderRadius: BorderRadius.circular(R.sm),
            border: Border.all(color: c.line),
          ),
          child: DropdownButtonHideUnderline(
            child: DropdownButton<String>(
              value: value,
              isExpanded: true,
              dropdownColor: c.popover,
              borderRadius: BorderRadius.circular(R.sm),
              icon: Icon(Icons.keyboard_arrow_down_rounded, size: 18, color: c.mutedFg),
              style: NovaText.display(size: 13, color: c.foreground),
              items: [
                for (final o in options)
                  DropdownMenuItem(
                    value: o,
                    child: Text(
                      labels[o] ?? o,
                      overflow: TextOverflow.ellipsis,
                      style: NovaText.display(size: 13, color: c.foreground),
                    ),
                  ),
              ],
              onChanged: (v) {
                if (v != null) onChanged(v);
              },
            ),
          ),
        ),
      ],
    );
  }
}

class _Pill extends StatelessWidget {
  final String label;
  final bool active;
  final VoidCallback onTap;
  const _Pill({required this.label, required this.active, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Material(
      color: active ? c.primary.withValues(alpha: 0.20) : c.surface1,
      borderRadius: BorderRadius.circular(R.sm),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onTap,
        child: Container(
          height: 34,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(R.sm),
            border: Border.all(color: c.line),
          ),
          child: Text(
            label,
            style: NovaText.display(
              size: 12,
              weight: FontWeight.w600,
              color: active ? c.primary : c.mutedFg,
            ),
          ),
        ),
      ),
    );
  }
}

class _Check extends StatelessWidget {
  final bool value;
  final String label;
  final String? hint;
  final ValueChanged<bool> onChanged;
  const _Check({
    required this.value,
    required this.label,
    this.hint,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Hairline(
      onTap: () => onChanged(!value),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      child: Row(
        children: [
          SizedBox(
            width: 20,
            height: 20,
            child: Checkbox(
              value: value,
              onChanged: (v) => onChanged(v ?? false),
              activeColor: c.primary,
              checkColor: c.background,
              side: BorderSide(color: c.lineStrong),
              materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
              visualDensity: VisualDensity.compact,
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(label, style: NovaText.display(size: 11.5, color: c.foreground)),
                if (hint != null)
                  Text(hint!, style: NovaText.display(size: 10, color: c.mutedFg)),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _SummaryRow extends StatelessWidget {
  final String k;
  final String v;
  final Color? tone;
  const _SummaryRow({required this.k, required this.v, this.tone});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        children: [
          Expanded(child: Text(k, style: NovaText.display(size: 11.5, color: c.mutedFg))),
          Text(v, style: NovaText.mono(size: 11.5, color: tone ?? c.foreground)),
        ],
      ),
    );
  }
}
