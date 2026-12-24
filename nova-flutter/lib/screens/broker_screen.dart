import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../api/broker.dart';
import '../api/etrade.dart';
import '../api/ibkr.dart';
import '../models/broker.dart';
import '../state/poller.dart';
import '../state/providers.dart';
import '../theme/theme.dart';
import '../util/format.dart';
import '../util/session.dart';
import '../widgets/alert_cards.dart';
import '../widgets/gateway_login.dart';
import '../widgets/glass.dart';
import '../widgets/primitives.dart';
import '../widgets/quick_trade.dart';
import '../widgets/symbol_picker.dart';

/// Broker — a port of routes/_app.broker.tsx: the gateway's health, the
/// account snapshot and the full order ticket.
///
/// One thing differs from the web by necessity. There, "Log in to Gateway"
/// opens a browser tab and the browser keeps the cookie. Here the login page
/// opens inside the app and the cookies it sets are copied into the app's own
/// jar, which is what makes every other brokerage call work.
class BrokerScreen extends ConsumerStatefulWidget {
  const BrokerScreen({super.key});

  @override
  ConsumerState<BrokerScreen> createState() => _BrokerScreenState();
}

class _BrokerScreenState extends ConsumerState<BrokerScreen> {
  // Seeded the way the web seeds it from search params, minus the params:
  // a phone has no address bar to carry them.
  String _side = 'BUY';
  String _type = 'LMT';
  String _symbol = 'AAPL';
  double _qty = 100;
  double _price = 0;
  double _stop = 0;
  double _tp = 0;
  /// WHERE THIS ORDER GOES. Both desks report above; money leaves the one
  /// picked here, like the web's "Send to" row.
  BrokerId _desk = BrokerId.ibkr;

  // Follows the desk, because the two keep different hours: from 20:00 to
  // 04:00 ET IBKR is trading and E*TRADE is shut, and a shared "after hours"
  // box would be wrong for one of them half the night.
  late bool _afterHours = inExtendedHours(BrokerId.ibkr);
  String _tif = 'GTC';

  bool _placing = false;
  bool _busy = false;

  /// Which symbol the levels were auto-filled for, so picking a NEW stock
  /// refills them but typing in the fields does not stamp over your edits.
  String _autofilledFor = '';

  final _qtyCtl = TextEditingController(text: '100');
  final _priceCtl = TextEditingController();
  final _stopCtl = TextEditingController();
  final _tpCtl = TextEditingController();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) ref.read(displaySymbolsProvider.notifier).set([_symbol]);
    });
  }

  @override
  void dispose() {
    _qtyCtl.dispose();
    _priceCtl.dispose();
    _stopCtl.dispose();
    _tpCtl.dispose();
    super.dispose();
  }

  /* --------------------------------------------------------- levels */

  void _seedLevels(double p) {
    final price = double.parse(p.toStringAsFixed(2));
    _price = price;
    if (_side == 'BUY') {
      _stop = double.parse((price * 0.98).toStringAsFixed(2));
      _tp = double.parse((price * 1.03).toStringAsFixed(2));
    } else {
      _stop = double.parse((price * 1.02).toStringAsFixed(2));
      _tp = double.parse((price * 0.97).toStringAsFixed(2));
    }
    _priceCtl.text = _price.toStringAsFixed(2);
    _stopCtl.text = _stop.toStringAsFixed(2);
    _tpCtl.text = _tp.toStringAsFixed(2);
  }

  Future<void> _pickSymbol() async {
    final picked = await showSymbolPicker(context, title: 'Order symbol');
    if (picked == null || !mounted) return;
    setState(() {
      _symbol = picked.symbol;
      _price = 0;
      _stop = 0;
      _tp = 0;
      _priceCtl.clear();
      _stopCtl.clear();
      _tpCtl.clear();
      _autofilledFor = '';
    });
    ref.read(displaySymbolsProvider.notifier).set([_symbol]);
  }

  /* --------------------------------------------------------- actions */

  Future<void> _reconnect() async {
    if (_busy) return;
    setState(() => _busy = true);
    final messenger = ScaffoldMessenger.of(context);
    try {
      try {
        await Ibkr.tickle();
      } catch (_) {
        // a dead tickle is exactly what ensureSession is for
      }
      final ok = await Ibkr.ensureSession(force: true);
      await _syncAll();
      messenger.showSnackBar(
        SnackBar(
          content: Text(
            ok
                ? 'Session refreshed'
                : 'Could not revive the session — log in to the gateway',
          ),
        ),
      );
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
      );
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _syncAll() async {
    await Future.wait([
      ref.read(authStatusProvider.notifier).refresh(),
      ref.read(summaryProvider.notifier).refresh(),
      ref.read(positionsProvider.notifier).refresh(),
      ref.read(ordersProvider.notifier).refresh(),
    ]);
  }

  Future<void> _login() async {
    final ok = await showGatewayLogin(context);
    if (!mounted) return;
    await _syncAll();
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          ok
              ? 'Gateway session adopted — the terminal is live.'
              : 'No live session was picked up. Finish the IBKR login, then '
                  'tap "Use session".',
        ),
      ),
    );
  }

  /* ----------------------------------------------------------- order */

  String? _validate(double nowPrice) {
    if (_symbol.trim().isEmpty) return 'Enter a symbol';
    if (_qty <= 0 || !_qty.isFinite) return 'Enter a valid quantity';
    if (_type != 'MKT' && _price <= 0) return '$_type orders need a price';
    // Bracket sanity: a long's stop sits below its target (and, for a priced
    // order, below the entry with the target above); a short is the mirror.
    if (_stop > 0 && _tp > 0) {
      if (_side == 'BUY' && _stop >= _tp) {
        return 'BUY bracket: stop-loss must be below take-profit';
      }
      if (_side == 'SELL' && _stop <= _tp) {
        return 'SELL bracket: stop-loss must be above take-profit';
      }
    }
    if (_type != 'MKT' && _price > 0) {
      if (_side == 'BUY' && _stop > 0 && _stop >= _price) {
        return 'BUY: stop-loss must be below the limit price';
      }
      if (_side == 'BUY' && _tp > 0 && _tp <= _price) {
        return 'BUY: take-profit must be above the limit price';
      }
      if (_side == 'SELL' && _stop > 0 && _stop <= _price) {
        return 'SELL: stop-loss must be above the limit price';
      }
      if (_side == 'SELL' && _tp > 0 && _tp >= _price) {
        return 'SELL: take-profit must be below the limit price';
      }
    }
    if (_afterHours && _type == 'MKT') {
      return 'After-hours ma LIMIT order j chale — LMT select karo';
    }
    return null;
  }

  Future<void> _confirmAndPlace(double nowPrice) async {
    final err = _validate(nowPrice);
    if (err != null) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(err)));
      return;
    }
    final ok = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (_) => _ConfirmSheet(
        side: _side,
        symbol: _symbol,
        qty: _qty,
        type: _type,
        price: _price,
        stop: _stop,
        tp: _tp,
        tif: _tif,
        afterHours: _afterHours,
        nowPrice: nowPrice,
        // Name the desk the money actually leaves, not whichever one the
        // screen was built around.
        account: _desk == BrokerId.etrade
            ? 'E*TRADE'
            : (Ibkr.account.isEmpty ? 'IBKR' : 'IBKR ${Ibkr.account}'),
      ),
    );
    if (ok != true || !mounted) return;
    await _place();
  }

  Future<void> _place() async {
    setState(() => _placing = true);
    final messenger = ScaffoldMessenger.of(context);
    final desk = _desk;
    try {
      // E*TRADE will not take an order on a session that has lapsed, and says
      // so only after the order is "sent" — check before, not after.
      if (desk == BrokerId.etrade) {
        final st = ref.read(etradeSessionProvider).data;
        if (st?.connected != true) {
          throw Exception(
            'E*TRADE is ${st?.state.toLowerCase() ?? 'not connected'} — '
            'authorise it on the card above before sending here',
          );
        }
      }
      final r = await Broker.placeOrderAt(
        desk,
        symbol: _symbol.trim(),
        side: _side,
        quantity: _qty,
        orderType: _type,
        price: _type == 'MKT' ? null : _price,
        stopLoss: _stop > 0 ? _stop : null,
        takeProfit: _tp > 0 ? _tp : null,
        tif: _type == 'MKT' ? 'DAY' : _tif,
        outsideRth: _afterHours && _type == 'LMT',
      );
      messenger.showSnackBar(
        SnackBar(
          content: Text(
            '$_side ${_qty.toStringAsFixed(0)} $_symbol sent to '
            '${desk.short} — #${r.orderId} (${r.status})',
          ),
        ),
      );
      // A broker can ACK an order and still silently drop it (a dead bridge)
      // — confirm it actually exists in the real order book.
      _verify(desk, r.orderId, messenger);
      await _syncAll();
    } catch (e) {
      messenger.showSnackBar(
        SnackBar(content: Text(e.toString().replaceFirst('Exception: ', ''))),
      );
    } finally {
      if (mounted) setState(() => _placing = false);
    }
  }

  /// Ask THE DESK THE ORDER WENT TO. Checking IBKR's book for an E*TRADE order
  /// would always report it missing, and send someone chasing an order that is
  /// perfectly fine.
  void _verify(
    BrokerId desk,
    String orderId,
    ScaffoldMessengerState messenger,
  ) {
    Broker.verifyOrderLiveAt(desk, orderId).then((st) {
      if (st != null) {
        messenger.showSnackBar(
          SnackBar(
            duration: const Duration(seconds: 8),
            content:
                Text('✅ $_symbol order ${desk.short} par LIVE che ($st)'),
          ),
        );
      } else {
        messenger.showSnackBar(
          SnackBar(
            duration: const Duration(seconds: 20),
            content: Text(
              '⚠️ $_symbol order ${desk.short} na order book ma NATHI '
              'dekhato — Orders page check karo, jarur pade FARI muko!',
            ),
          ),
        );
      }
    }).catchError((_) {});
  }

  /* ------------------------------------------------------------ view */

  @override
  Widget build(BuildContext context) {
    final c = context.nova;

    ref.listen<Polled<List<Snapshot>>>(displayQuotesProvider, (_, next) {
      final snaps = next.data;
      if (snaps != null) ref.read(livePricesProvider.notifier).merge(snaps);
    });

    final auth = ref.watch(authStatusProvider).data;
    final connected = auth?.authenticated == true && auth?.connected == true;
    final summaryState = ref.watch(summaryProvider);
    final summary = summaryState.data;
    final tradingOn = ref.watch(tradingAllowedProvider);

    final q = (ref.watch(displayQuotesProvider).data ?? const <Snapshot>[])
        .where((s) => s.symbol == _symbol)
        .firstOrNull;
    final nowPrice = ref.watch(priceBookProvider)(_symbol) ?? q?.last ?? 0;
    final nowChange = q?.changePct ?? 0;

    // Auto-fill the ticket from the live price when a NEW symbol arrives.
    if (nowPrice > 0 && _autofilledFor != _symbol) {
      _autofilledFor = _symbol;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) setState(() => _seedLevels(nowPrice));
      });
    }

    final est = _qty * _price;

    return RefreshIndicator(
      color: c.primary,
      backgroundColor: c.surface1,
      onRefresh: _syncAll,
      child: ListView(
        padding: const EdgeInsets.fromLTRB(14, 16, 14, 40),
        children: [
          /* ---- connection ---- */
          Glass(
            padding: const EdgeInsets.all(16),
            clipBehavior: Clip.antiAlias,
            child: Stack(
              children: [
                Positioned(
                  top: -60,
                  right: -40,
                  child: CornerWash(color: c.bull, size: 160),
                ),
                Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Row(
                      children: [
                        Container(
                          width: 40,
                          height: 40,
                          decoration: BoxDecoration(
                            gradient: c.gradientPrimary,
                            borderRadius: BorderRadius.circular(R.lg),
                            boxShadow: c.glow(c.primary, blur: 24),
                          ),
                          child: Icon(
                            Icons.power_rounded,
                            size: 20,
                            color: c.background,
                          ),
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                'Interactive Brokers',
                                style: NovaText.display(
                                  size: 13,
                                  weight: FontWeight.w600,
                                  color: c.foreground,
                                ),
                              ),
                              Text(
                                '${Ibkr.account} · Live · Client Portal',
                                style: NovaText.display(
                                  size: 11,
                                  color: c.mutedFg,
                                ),
                              ),
                            ],
                          ),
                        ),
                        Chip2(
                          connected ? 'Connected' : 'Disconnected',
                          color: connected ? c.bull : c.bear,
                          leading: PulseDot(
                            color: connected ? c.bull : c.bear,
                            animate: connected,
                          ),
                          size: 10.5,
                        ),
                      ],
                    ),
                    const SizedBox(height: 16),
                    GridView.count(
                      crossAxisCount: 2,
                      shrinkWrap: true,
                      physics: const NeverScrollableScrollPhysics(),
                      mainAxisSpacing: 8,
                      crossAxisSpacing: 8,
                      childAspectRatio: 4.2,
                      children: [
                        _Health('API', connected),
                        _Health('Gateway', auth?.connected == true),
                        _Health('Auth', auth?.authenticated == true),
                        _Health('Order Router', connected),
                      ],
                    ),
                    const SizedBox(height: 14),
                    Hairline(
                      radius: R.lg,
                      padding: const EdgeInsets.all(12),
                      child: Row(
                        children: [
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  'Live Trading',
                                  style: NovaText.display(
                                    size: 13,
                                    weight: FontWeight.w500,
                                    color: c.foreground,
                                  ),
                                ),
                                Text(
                                  'Real money — orders execute on IBKR. '
                                  '(No paper account linked.)',
                                  style: NovaText.display(
                                    size: 11,
                                    color: c.mutedFg,
                                    height: 1.35,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 10),
                          Chip2('LIVE', color: c.bull, size: 10),
                        ],
                      ),
                    ),
                    if (!connected) ...[
                      const SizedBox(height: 12),
                      _Button(
                        label: 'Log in to IBKR Gateway',
                        icon: Icons.open_in_new_rounded,
                        tone: c.primary,
                        filled: false,
                        onTap: _login,
                      ),
                    ],
                    const SizedBox(height: 10),
                    Row(
                      children: [
                        Expanded(
                          child: _Button(
                            label: 'Reconnect',
                            icon: Icons.refresh_rounded,
                            busy: _busy,
                            onTap: _reconnect,
                          ),
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: _Button(
                            label: 'Sync Account',
                            icon: Icons.shield_outlined,
                            onTap: _syncAll,
                          ),
                        ),
                      ],
                    ),
                    if (connected) ...[
                      const SizedBox(height: 8),
                      Center(
                        child: TextButton(
                          onPressed: _login,
                          child: Text(
                            'Open gateway login anyway',
                            style: NovaText.display(
                              size: 11,
                              color: c.mutedFg,
                            ),
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ],
            ),
          ),
          const SizedBox(height: 14),

          /* ---- the other desk ---- */
          //
          // A CARD PER DESK, each polling, connecting and reconnecting only
          // itself — E*TRADE expiring overnight must not blank out IBKR beside
          // it. The web's Broker page is built the same way, and the engine
          // page tells you to authorise E*TRADE "on the Broker page", so the
          // flow has to exist here too.
          const _EtradeDeskCard(),
          const SizedBox(height: 14),

          /* ---- account snapshot ---- */
          Glass(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const SectionTitle(title: 'Account Snapshot'),
                const SizedBox(height: 12),
                if (summaryState.loading && summary == null)
                  const Spinner(padding: 24)
                else
                  GridView.count(
                    crossAxisCount: 2,
                    shrinkWrap: true,
                    physics: const NeverScrollableScrollPhysics(),
                    mainAxisSpacing: 8,
                    crossAxisSpacing: 8,
                    childAspectRatio: 2.3,
                    children: [
                      _Cell('Net Liquidation', summary?.netLiquidation),
                      _Cell('Buying Power', summary?.buyingPower),
                      _Cell('Available Funds', summary?.availableFunds),
                      _Cell('Initial Margin', summary?.initMarginReq),
                      _Cell('Maintenance Margin', summary?.maintMarginReq),
                      _Cell('Excess Liquidity', summary?.excessLiquidity),
                    ],
                  ),
              ],
            ),
          ),
          const SizedBox(height: 14),

          /* ---- order ticket ---- */
          Glass(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                SectionTitle(
                  icon: Icons.bolt_rounded,
                  iconColor: c.info,
                  title: 'Order Ticket',
                  note: 'Live · Smart Routing',
                ),
                const SizedBox(height: 14),

                /* ---- where this order goes ---- */
                //
                // Both desks report above; MONEY LEAVES THE ONE PICKED HERE.
                // Each shows its own free cash, so the choice is made against
                // the number that decides whether it can fill at all.
                _Label('Send to'),
                const SizedBox(height: 6),
                Row(
                  children: [
                    for (final b in BrokerId.values) ...[
                      if (b != BrokerId.values.first) const SizedBox(width: 8),
                      Expanded(
                        child: _DeskPick(
                          desk: b,
                          active: _desk == b,
                          funds: b == BrokerId.etrade
                              ? ref
                                  .watch(etradeSummaryProvider)
                                  .data
                                  ?.availableFunds
                              : summary?.availableFunds,
                          onTap: () => setState(() {
                            _desk = b;
                            // The two keep different hours; re-read the box
                            // for the desk now chosen.
                            _afterHours = inExtendedHours(b);
                          }),
                        ),
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: 12),

                Row(
                  children: [
                    Expanded(
                      child: _SideBtn(
                        label: 'BUY',
                        tone: c.bull,
                        active: _side == 'BUY',
                        onTap: () => setState(() {
                          _side = 'BUY';
                          if (nowPrice > 0) _seedLevels(nowPrice);
                        }),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: _SideBtn(
                        label: 'SELL',
                        tone: c.bear,
                        active: _side == 'SELL',
                        onTap: () => setState(() {
                          _side = 'SELL';
                          if (nowPrice > 0) _seedLevels(nowPrice);
                        }),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 14),

                _Label('Symbol'),
                Hairline(
                  radius: R.lg,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 12,
                    vertical: 10,
                  ),
                  onTap: _pickSymbol,
                  child: Row(
                    children: [
                      Text(
                        _symbol,
                        style: NovaText.display(
                          size: 14,
                          weight: FontWeight.w700,
                          color: c.foreground,
                        ),
                      ),
                      const Spacer(),
                      Icon(
                        Icons.unfold_more_rounded,
                        size: 16,
                        color: c.mutedFg,
                      ),
                    ],
                  ),
                ),
                if (nowPrice > 0) ...[
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Text(
                        'Current price',
                        style: NovaText.display(size: 11, color: c.mutedFg),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        '\$${fmtMoney(nowPrice)}',
                        style: NovaText.mono(
                          size: 11.5,
                          weight: FontWeight.w600,
                          color: c.foreground,
                        ),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        '${nowChange >= 0 ? '+' : ''}'
                        '${nowChange.toStringAsFixed(2)}%',
                        style: NovaText.mono(
                          size: 11.5,
                          color: nowChange >= 0 ? c.bull : c.bear,
                        ),
                      ),
                      const Spacer(),
                      GestureDetector(
                        onTap: () => setState(() => _seedLevels(nowPrice)),
                        child: Text(
                          'Use live price',
                          style: NovaText.display(
                            size: 11,
                            weight: FontWeight.w600,
                            color: c.primary,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
                const SizedBox(height: 12),

                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          _Label('Quantity'),
                          _NumField(
                            controller: _qtyCtl,
                            onChanged: (v) => setState(() => _qty = v),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          _Label('Order Type'),
                          _Segmented(
                            options: const ['MKT', 'LMT', 'STP'],
                            value: _type,
                            onChanged: (v) => setState(() => _type = v),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                if (_type != 'MKT') ...[
                  const SizedBox(height: 12),
                  _Label(
                    _type == 'STP' ? 'Stop Trigger Price' : 'Limit Price',
                  ),
                  _NumField(
                    controller: _priceCtl,
                    onChanged: (v) => setState(() => _price = v),
                  ),
                ],
                const SizedBox(height: 12),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          _Label('Stop Loss (bracket)'),
                          _NumField(
                            controller: _stopCtl,
                            tone: c.bear,
                            onChanged: (v) => setState(() => _stop = v),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          _Label('Take Profit (bracket)'),
                          _NumField(
                            controller: _tpCtl,
                            tone: c.bull,
                            onChanged: (v) => setState(() => _tp = v),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 12),

                _Check(
                  on: _afterHours,
                  onChanged: (v) => setState(() {
                    _afterHours = v;
                    if (v && _type == 'MKT') _type = 'LMT';
                  }),
                  title: 'After-hours execution',
                  note: ' — $extendedHintIbkr',
                ),
                if (_type != 'MKT') ...[
                  const SizedBox(height: 8),
                  _Check(
                    on: _tif == 'GTC',
                    onChanged: (v) => setState(() => _tif = v ? 'GTC' : 'DAY'),
                    title: 'GTC — order expire NAHI thay',
                    note: ' — fill na thay tya sudhi roj live rahe '
                        '(logout/app bandh thi farak nahi). Off karo to aaje '
                        'close par mari jase.',
                  ),
                ],

                // The "GOOGL 332 didn't buy" trap: a limit on the wrong side
                // of the market cannot fill now, and nothing else says so.
                if (_type == 'LMT' &&
                    _price > 0 &&
                    nowPrice > 0 &&
                    ((_side == 'BUY' && _price < nowPrice) ||
                        (_side == 'SELL' && _price > nowPrice))) ...[
                  const SizedBox(height: 10),
                  Container(
                    padding: const EdgeInsets.all(11),
                    decoration: BoxDecoration(
                      color: c.warn.withValues(alpha: 0.10),
                      borderRadius: BorderRadius.circular(R.lg),
                      border: Border.all(color: c.warn.withValues(alpha: 0.25)),
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Icon(
                          Icons.warning_amber_rounded,
                          size: 15,
                          color: c.warn,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            _side == 'BUY'
                                ? 'Limit \$${fmtMoney(_price)} atyar na bhaav '
                                    '\$${fmtMoney(nowPrice)} thi NICHE che — '
                                    'atyare fill NAHI thay, price niche aave '
                                    'tyare j. Turant kharidva "Use live price" '
                                    'dabao ke limit \$${fmtMoney(nowPrice)} kar.'
                                : 'Limit \$${fmtMoney(_price)} atyar na bhaav '
                                    '\$${fmtMoney(nowPrice)} thi UPAR che — '
                                    'atyare fill NAHI thay. Turant vechva limit '
                                    '\$${fmtMoney(nowPrice)} ke niche kar.',
                            style: NovaText.display(
                              size: 11,
                              color: c.warn,
                              height: 1.45,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],

                const SizedBox(height: 14),
                Hairline(
                  radius: R.lg,
                  padding: const EdgeInsets.all(12),
                  child: Column(
                    children: [
                      if (_type != 'MKT' && _price > 0)
                        _SumRow('Estimated cost', '\$${fmtMoney(est, 0)}'),
                      if (_stop > 0 && _tp > 0 && _price > _stop)
                        _SumRow(
                          'Reward / Risk',
                          '${((_tp - _price) / (_price - _stop)).toStringAsFixed(2)}R',
                          tone: c.bull,
                        ),
                      _SumRow(
                        'Buying power used',
                        (summary?.buyingPower ?? 0) > 0 && est > 0
                            ? '${((est / summary!.buyingPower) * 100).toStringAsFixed(1)}%'
                            : '—',
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 14),

                _Button(
                  label: _type == 'MKT'
                      ? '$_side ${_qty.toStringAsFixed(0)} $_symbol MKT'
                      : _price > 0
                          ? '$_side ${_qty.toStringAsFixed(0)} $_symbol @ '
                              '\$${fmtMoney(_price)}'
                          : '$_side ${_qty.toStringAsFixed(0)} $_symbol',
                  tone: _side == 'BUY' ? c.bull : c.bear,
                  filled: true,
                  tall: true,
                  busy: _placing,
                  enabled: connected && tradingOn && !_placing,
                  disabledHint: !tradingOn
                      ? tradingDisabledMessage
                      : 'Log in to the gateway first — the order router is '
                          'disconnected.',
                  onTap: () => _confirmAndPlace(nowPrice),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// One choice in the ticket's "Send to" row: a desk and its free cash.
///
/// The cash is on the button on purpose — the desk with the money is usually
/// the right answer, and null (not $0) when a desk has not answered, because
/// "$0" reads as "this desk is empty", a very different thing from "this desk
/// is down".
class _DeskPick extends StatelessWidget {
  final BrokerId desk;
  final bool active;
  final double? funds;
  final VoidCallback onTap;

  const _DeskPick({
    required this.desk,
    required this.active,
    required this.funds,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final tint = desk == BrokerId.etrade ? c.warn : c.primary;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(R.lg),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
        decoration: BoxDecoration(
          color: active ? tint.withValues(alpha: 0.15) : c.surface1,
          borderRadius: BorderRadius.circular(R.lg),
          border: Border.all(
            color: active ? tint.withValues(alpha: 0.55) : c.border,
            width: active ? 1.4 : 1,
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Flexible(
                  child: Text(
                    desk.short,
                    overflow: TextOverflow.ellipsis,
                    style: NovaText.display(
                      size: 12,
                      weight: FontWeight.w700,
                      color: active ? tint : c.foreground,
                    ),
                  ),
                ),
                if (active) ...[
                  const SizedBox(width: 4),
                  Icon(Icons.check_circle_rounded, size: 13, color: tint),
                ],
              ],
            ),
            const SizedBox(height: 2),
            Text(
              funds == null ? 'not read' : '${money(funds!)} free',
              overflow: TextOverflow.ellipsis,
              style: NovaText.mono(size: 10, color: c.mutedFg),
            ),
          ],
        ),
      ),
    );
  }
}

/* ------------------------------------------------------- the E*TRADE desk */

/// The second desk's own card: session state, health, snapshot, and the daily
/// authorise flow.
///
/// E*TRADE's token dies at midnight ET and idles out after two hours. A renew
/// revives an idled one without anybody present; a dead one needs a person to
/// approve at E*TRADE and type back the five-character code. Both paths are
/// here because the engine page points at this screen for them.
class _EtradeDeskCard extends ConsumerStatefulWidget {
  const _EtradeDeskCard();

  @override
  ConsumerState<_EtradeDeskCard> createState() => _EtradeDeskCardState();
}

class _EtradeDeskCardState extends ConsumerState<_EtradeDeskCard> {
  bool _busy = false;

  Future<void> _say(String msg) async {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
  }

  Future<void> _run(Future<void> Function() op) async {
    setState(() => _busy = true);
    try {
      await op();
      // This desk's own data, and the merged tables it feeds.
      ref.read(etradeSessionProvider.notifier).refresh();
      ref.read(etradeSummaryProvider.notifier).refresh();
      ref.read(allPositionsProvider.notifier).refresh();
      ref.read(allOrdersProvider.notifier).refresh();
      ref.read(allBalancesProvider.notifier).refresh();
    } catch (e) {
      await _say(e is EtradeException ? e.message : 'Failed: $e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _reconnect() => _run(() async {
        final ok = await Etrade.ensureSession();
        await _say(ok
            ? 'E*TRADE session refreshed'
            : 'E*TRADE needs authorising — use Authorise below');
      });

  /// The two-step daily login. Step 1 opens E*TRADE's approval page; step 2
  /// takes the code it shows back.
  Future<void> _authorise() async {
    setState(() => _busy = true);
    String url;
    try {
      url = await Etrade.startAuth();
    } catch (e) {
      if (mounted) setState(() => _busy = false);
      await _say(e is EtradeException ? e.message : 'Could not start: $e');
      return;
    }
    if (mounted) setState(() => _busy = false);
    if (!mounted) return;

    final code = await showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => _VerifierDialog(authorizeUrl: url),
    );
    if (code == null || code.trim().isEmpty) return;
    await _run(() async {
      await Etrade.completeAuth(code);
      await _say('E*TRADE connected for the day');
    });
  }

  Future<void> _logout() async {
    final c = context.nova;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: c.popover,
        title: Text('Disconnect E*TRADE?',
            style: NovaText.display(size: 16, color: c.foreground)),
        content: Text(
          'Open positions and working orders are untouched — this only revokes '
          "the app's token. Nothing can be read or traded here until you "
          'authorise again.',
          style: NovaText.display(size: 12.5, color: c.mutedFg, height: 1.45),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text('Stay connected',
                style: NovaText.display(size: 12.5, color: c.mutedFg)),
          ),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text('Disconnect',
                style: NovaText.display(size: 12.5, color: c.bear)),
          ),
        ],
      ),
    );
    if (ok != true) return;
    await _run(() async {
      await Etrade.logout();
      await _say('E*TRADE disconnected');
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final session = ref.watch(etradeSessionProvider).data;
    final summaryState = ref.watch(etradeSummaryProvider);
    final summary = summaryState.data;
    final connected = session?.connected == true;
    final state = (session?.state ?? 'UNKNOWN').toUpperCase();
    // Idled, not dead: a renew brings this back with nobody present.
    final idle = state == 'INACTIVE';

    return Glass(
      padding: const EdgeInsets.all(16),
      clipBehavior: Clip.antiAlias,
      child: Stack(
        children: [
          Positioned(
            top: -60,
            right: -40,
            child: CornerWash(color: connected ? c.bull : c.bear, size: 160),
          ),
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Container(
                    width: 40,
                    height: 40,
                    decoration: BoxDecoration(
                      gradient: c.gradientPrimary,
                      borderRadius: BorderRadius.circular(R.lg),
                      boxShadow: c.glow(c.warn, blur: 24),
                    ),
                    child: Icon(Icons.power_rounded,
                        size: 20, color: c.background),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Flexible(
                              child: Text(
                                'E*TRADE',
                                overflow: TextOverflow.ellipsis,
                                style: NovaText.display(
                                    size: 13,
                                    weight: FontWeight.w600,
                                    color: c.foreground),
                              ),
                            ),
                            const SizedBox(width: 6),
                            const DeskBadge(BrokerId.etrade),
                          ],
                        ),
                        Text(
                          'Live · OAuth · $state',
                          style: NovaText.display(size: 11, color: c.mutedFg),
                        ),
                      ],
                    ),
                  ),
                  Chip2(
                    connected ? 'Connected' : 'Disconnected',
                    color: connected ? c.bull : c.bear,
                    leading: PulseDot(
                      color: connected ? c.bull : c.bear,
                      animate: connected,
                    ),
                    size: 10.5,
                  ),
                ],
              ),
              const SizedBox(height: 16),
              GridView.count(
                crossAxisCount: 2,
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                mainAxisSpacing: 8,
                crossAxisSpacing: 8,
                childAspectRatio: 4.2,
                children: [
                  _Health('API', session?.error == null),
                  _Health('Session', connected),
                  _Health('Auth', connected),
                  _Health('Order Router', connected),
                ],
              ),

              if (session?.error != null) ...[
                const SizedBox(height: 12),
                Text(
                  'The proxy did not answer — ${session!.error}',
                  style: NovaText.display(size: 11, color: c.bear, height: 1.4),
                ),
              ] else if (!connected) ...[
                const SizedBox(height: 12),
                Text(
                  idle
                      ? 'Idled past the two-hour limit. Reconnect revives it '
                          'without re-approving.'
                      : "The token expired at midnight ET. Only you can renew "
                          'it: approve at E*TRADE, then type back the code it '
                          'shows.',
                  style:
                      NovaText.display(size: 11, color: c.mutedFg, height: 1.4),
                ),
              ],

              const SizedBox(height: 12),
              Row(
                children: [
                  Expanded(
                    child: _Button(
                      label: 'Reconnect',
                      icon: Icons.refresh_rounded,
                      busy: _busy,
                      onTap: _reconnect,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: _Button(
                      label: connected ? 'Re-authorise' : 'Authorise',
                      icon: Icons.open_in_new_rounded,
                      tone: connected ? null : c.primary,
                      filled: false,
                      busy: _busy,
                      onTap: _authorise,
                    ),
                  ),
                ],
              ),

              const SizedBox(height: 14),
              const SectionTitle(title: 'Account Snapshot'),
              const SizedBox(height: 8),
              if (summaryState.hasError && summary == null)
                Text(
                  'Could not read the balance — ${summaryState.error}',
                  style: NovaText.display(size: 11, color: c.bear),
                )
              else if (summary == null)
                const Center(
                  child: Padding(
                    padding: EdgeInsets.symmetric(vertical: 14),
                    child: Spinner(),
                  ),
                )
              else
                GridView.count(
                  crossAxisCount: 2,
                  shrinkWrap: true,
                  physics: const NeverScrollableScrollPhysics(),
                  mainAxisSpacing: 8,
                  crossAxisSpacing: 8,
                  childAspectRatio: 2.6,
                  children: [
                    _Cell('Net Liquidation', summary.netLiquidation),
                    _Cell('Buying Power', summary.buyingPower),
                    _Cell('Free Cash', summary.availableFunds),
                    _Cell('Unrealized P&L', summary.unrealizedPnl),
                  ],
                ),

              if (connected) ...[
                const SizedBox(height: 8),
                Center(
                  child: TextButton(
                    onPressed: _busy ? null : _logout,
                    child: Text(
                      'Disconnect this desk',
                      style: NovaText.display(size: 11, color: c.mutedFg),
                    ),
                  ),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

/// Step 2 of the E*TRADE login: open the approval page, bring back the code.
class _VerifierDialog extends StatefulWidget {
  final String authorizeUrl;
  const _VerifierDialog({required this.authorizeUrl});

  @override
  State<_VerifierDialog> createState() => _VerifierDialogState();
}

class _VerifierDialogState extends State<_VerifierDialog> {
  final _ctl = TextEditingController();
  bool _opened = false;

  @override
  void dispose() {
    _ctl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return AlertDialog(
      backgroundColor: c.popover,
      title: Text('Authorise E*TRADE',
          style: NovaText.display(size: 16, color: c.foreground)),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            '1. Open E*TRADE and approve the app.\n'
            '2. It shows a five-character code.\n'
            '3. Type that code here.',
            style: NovaText.display(size: 12.5, color: c.mutedFg, height: 1.5),
          ),
          const SizedBox(height: 12),
          // The approval page is E*TRADE's own and sets no cookie this app
          // needs — unlike the IBKR gateway, which is why that one opens
          // in-app and this one does not.
          _Button(
            label: _opened ? 'Open the approval page again' : 'Open E*TRADE',
            icon: Icons.open_in_new_rounded,
            tone: c.primary,
            filled: !_opened,
            onTap: () async {
              setState(() => _opened = true);
              final messenger = ScaffoldMessenger.of(context);
              final uri = Uri.tryParse(widget.authorizeUrl);
              final ok = uri != null &&
                  await launchUrl(uri, mode: LaunchMode.externalApplication);
              // Worth saying: without the approval page there is no code to
              // type, and the dialog would otherwise just sit there.
              if (!ok) {
                messenger.showSnackBar(const SnackBar(
                  content: Text('Could not open the browser — approve at '
                      'E*TRADE on another device and type the code here'),
                ));
              }
            },
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _ctl,
            autofocus: false,
            textCapitalization: TextCapitalization.characters,
            maxLength: 12,
            style: NovaText.mono(size: 16, color: c.foreground),
            decoration: InputDecoration(
              hintText: 'verification code',
              counterText: '',
              hintStyle: NovaText.mono(size: 14, color: c.mutedFg),
              filled: true,
              fillColor: c.surface1,
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(R.sm),
                borderSide: BorderSide(color: c.border),
              ),
            ),
            onSubmitted: (v) => Navigator.pop(context, v),
          ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text('Cancel',
              style: NovaText.display(size: 12.5, color: c.mutedFg)),
        ),
        TextButton(
          onPressed: () => Navigator.pop(context, _ctl.text),
          child: Text('Connect',
              style: NovaText.display(size: 12.5, color: c.primary)),
        ),
      ],
    );
  }
}

/* ------------------------------------------------------------- pieces */

class _Health extends StatelessWidget {
  final String label;
  final bool ok;
  const _Health(this.label, this.ok);

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Hairline(
      radius: R.lg,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Text(label, style: NovaText.display(size: 11.5, color: c.mutedFg)),
          Row(
            children: [
              Icon(
                ok ? Icons.check_rounded : Icons.close_rounded,
                size: 12,
                color: ok ? c.bull : c.bear,
              ),
              const SizedBox(width: 3),
              Text(
                ok ? 'OK' : 'ERR',
                style: NovaText.display(
                  size: 10.5,
                  weight: FontWeight.w500,
                  color: ok ? c.bull : c.bear,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _Cell extends StatelessWidget {
  final String label;
  final double? value;
  const _Cell(this.label, this.value);

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Hairline(
      radius: R.lg,
      padding: const EdgeInsets.all(10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Text(
            label.toUpperCase(),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: NovaText.display(
              size: 9.5,
              color: c.mutedFg,
              letterSpacing: 0.8,
            ),
          ),
          const SizedBox(height: 3),
          FittedBox(
            fit: BoxFit.scaleDown,
            alignment: Alignment.centerLeft,
            child: Text(
              '\$${fmtMoney(value ?? 0)}',
              style: NovaText.mono(
                size: 14,
                weight: FontWeight.w600,
                color: c.foreground,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _Label extends StatelessWidget {
  final String text;
  const _Label(this.text);

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 5),
      child: Text(
        text.toUpperCase(),
        style: NovaText.display(
          size: 9.5,
          color: context.nova.mutedFg,
          letterSpacing: 0.9,
        ),
      ),
    );
  }
}

class _NumField extends StatelessWidget {
  final TextEditingController controller;
  final ValueChanged<double> onChanged;
  final Color? tone;

  const _NumField({
    required this.controller,
    required this.onChanged,
    this.tone,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return SizedBox(
      height: 38,
      child: TextField(
        controller: controller,
        keyboardType: const TextInputType.numberWithOptions(decimal: true),
        inputFormatters: [
          FilteringTextInputFormatter.allow(RegExp(r'[0-9.]')),
        ],
        onChanged: (v) => onChanged(double.tryParse(v) ?? 0),
        style: NovaText.mono(
          size: 13,
          weight: FontWeight.w600,
          color: tone ?? c.foreground,
        ),
        decoration: InputDecoration(
          isDense: true,
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
          filled: true,
          fillColor: c.surface1,
          hintText: '0',
          hintStyle: NovaText.mono(size: 13, color: c.mutedFg),
          border: OutlineInputBorder(
            borderRadius: BorderRadius.circular(R.lg),
            borderSide: BorderSide(color: c.line),
          ),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(R.lg),
            borderSide: BorderSide(color: c.line),
          ),
          focusedBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(R.lg),
            borderSide: BorderSide(color: c.primary.withValues(alpha: 0.5)),
          ),
        ),
      ),
    );
  }
}

class _Segmented extends StatelessWidget {
  final List<String> options;
  final String value;
  final ValueChanged<String> onChanged;

  const _Segmented({
    required this.options,
    required this.value,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Container(
      height: 38,
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: c.surface1,
        borderRadius: BorderRadius.circular(R.lg),
        border: Border.all(color: c.line),
      ),
      child: Row(
        children: [
          for (final o in options)
            Expanded(
              child: GestureDetector(
                onTap: () => onChanged(o),
                child: Container(
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: o == value
                        ? c.primary.withValues(alpha: 0.18)
                        : Colors.transparent,
                    borderRadius: BorderRadius.circular(R.md),
                  ),
                  child: Text(
                    o,
                    style: NovaText.display(
                      size: 11,
                      weight: o == value ? FontWeight.w700 : FontWeight.w500,
                      color: o == value ? c.primary : c.mutedFg,
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _Check extends StatelessWidget {
  final bool on;
  final ValueChanged<bool> onChanged;
  final String title;
  final String note;

  const _Check({
    required this.on,
    required this.onChanged,
    required this.title,
    required this.note,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Hairline(
      radius: R.lg,
      padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
      onTap: () => onChanged(!on),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: 16,
            height: 16,
            margin: const EdgeInsets.only(top: 1),
            decoration: BoxDecoration(
              color: on ? c.primary : Colors.transparent,
              borderRadius: BorderRadius.circular(4),
              border: Border.all(color: on ? c.primary : c.lineStrong),
            ),
            child: on
                ? Icon(Icons.check_rounded, size: 12, color: c.background)
                : null,
          ),
          const SizedBox(width: 9),
          Expanded(
            child: Text.rich(
              TextSpan(
                children: [
                  TextSpan(
                    text: title,
                    style: NovaText.display(
                      size: 11,
                      weight: FontWeight.w600,
                      color: c.foreground,
                      height: 1.45,
                    ),
                  ),
                  TextSpan(
                    text: note,
                    style: NovaText.display(
                      size: 11,
                      color: c.mutedFg,
                      height: 1.45,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _SideBtn extends StatelessWidget {
  final String label;
  final Color tone;
  final bool active;
  final VoidCallback onTap;

  const _SideBtn({
    required this.label,
    required this.tone,
    required this.active,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(R.lg),
      child: Container(
        height: 40,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: active ? tone : c.surface1,
          borderRadius: BorderRadius.circular(R.lg),
          border: active ? null : Border.all(color: c.line),
          boxShadow: active ? c.glow(tone, blur: 22, opacity: 0.35) : null,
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
    );
  }
}

class _Button extends StatelessWidget {
  final String label;
  final IconData? icon;
  final Color? tone;
  final bool filled;
  final bool tall;
  final bool busy;
  final bool enabled;
  final String? disabledHint;
  final VoidCallback onTap;

  const _Button({
    required this.label,
    required this.onTap,
    this.icon,
    this.tone,
    this.filled = false,
    this.tall = false,
    this.busy = false,
    this.enabled = true,
    this.disabledHint,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final accent = tone ?? c.foreground;
    return Opacity(
      opacity: enabled ? 1 : 0.4,
      child: InkWell(
        onTap: busy
            ? null
            : enabled
                ? onTap
                : disabledHint == null
                    ? null
                    : () => ScaffoldMessenger.of(context).showSnackBar(
                          SnackBar(content: Text(disabledHint!)),
                        ),
        borderRadius: BorderRadius.circular(R.lg),
        child: Container(
          height: tall ? 46 : 38,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: filled
                ? (enabled ? accent : c.surface3)
                : tone != null
                    ? accent.withValues(alpha: 0.15)
                    : c.surface1,
            borderRadius: BorderRadius.circular(R.lg),
            border: filled || tone != null ? null : Border.all(color: c.line),
            boxShadow:
                filled && enabled ? c.glow(accent, blur: 24, opacity: 0.4) : null,
          ),
          child: busy
              ? SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(
                    strokeWidth: 1.8,
                    color: filled ? c.background : accent,
                  ),
                )
              : Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (icon != null) ...[
                      Icon(
                        enabled ? icon : Icons.lock_outline_rounded,
                        size: 15,
                        color: filled
                            ? (enabled ? c.background : c.mutedFg)
                            : accent,
                      ),
                      const SizedBox(width: 7),
                    ],
                    Flexible(
                      child: Text(
                        label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: NovaText.display(
                          size: tall ? 13.5 : 12,
                          weight: filled ? FontWeight.w700 : FontWeight.w500,
                          color: filled
                              ? (enabled ? c.background : c.mutedFg)
                              : accent,
                        ),
                      ),
                    ),
                  ],
                ),
        ),
      ),
    );
  }
}

class _SumRow extends StatelessWidget {
  final String label;
  final String value;
  final Color? tone;
  const _SumRow(this.label, this.value, {this.tone});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 3),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Text(label, style: NovaText.display(size: 11.5, color: c.mutedFg)),
          Text(
            value,
            style: NovaText.mono(
              size: 12,
              weight: FontWeight.w600,
              color: tone ?? c.foreground,
            ),
          ),
        ],
      ),
    );
  }
}

/// The confirm step — the web's modal, as a sheet.
class _ConfirmSheet extends StatelessWidget {
  final String side;
  final String symbol;
  final double qty;
  final String type;
  final double price;
  final double stop;
  final double tp;
  final String tif;
  final bool afterHours;
  final double nowPrice;
  final String account;

  const _ConfirmSheet({
    required this.side,
    required this.symbol,
    required this.qty,
    required this.type,
    required this.price,
    required this.stop,
    required this.tp,
    required this.tif,
    required this.afterHours,
    required this.nowPrice,
    required this.account,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    final buy = side == 'BUY';
    final est = qty * price;

    return SafeArea(
      child: Container(
        margin: const EdgeInsets.all(12),
        padding: const EdgeInsets.all(18),
        decoration: BoxDecoration(
          color: c.popover,
          borderRadius: BorderRadius.circular(R.xxl),
          border: Border.all(color: c.line),
          boxShadow: c.shadowCard,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.bolt_rounded, size: 16, color: c.info),
                const SizedBox(width: 7),
                Text(
                  'Confirm order',
                  style: NovaText.display(
                    size: 15,
                    weight: FontWeight.w600,
                    color: c.foreground,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              'Sending to your $account live account.',
              style: NovaText.display(size: 11.5, color: c.mutedFg),
            ),
            const SizedBox(height: 14),
            Hairline(
              radius: R.xl,
              padding: const EdgeInsets.all(14),
              child: Column(
                children: [
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      Text(
                        side,
                        style: NovaText.display(
                          size: 17,
                          weight: FontWeight.w700,
                          color: buy ? c.bull : c.bear,
                        ),
                      ),
                      Text(
                        '${qty.toStringAsFixed(0)} $symbol',
                        style: NovaText.mono(
                          size: 17,
                          weight: FontWeight.w700,
                          color: c.foreground,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  _SumRow(
                    'Order type',
                    type == 'MKT' ? 'Market' : '$type @ \$${fmtMoney(price)}',
                  ),
                  if (type != 'MKT')
                    _SumRow(
                      'Time in force',
                      tif == 'GTC' ? 'GTC · till filled' : 'DAY · expires at close',
                    ),
                  if (afterHours && type == 'LMT')
                    _SumRow(
                      'Session',
                      'Outside RTH · ${sessionLabel[usSession()]} (23x5)',
                      tone: c.warn,
                    ),
                  if (nowPrice > 0)
                    _SumRow('Current price', '\$${fmtMoney(nowPrice)}'),
                  if (stop > 0)
                    _SumRow('Stop loss', '\$${fmtMoney(stop)}', tone: c.bear),
                  if (tp > 0)
                    _SumRow('Take profit', '\$${fmtMoney(tp)}', tone: c.bull),
                  if (type != 'MKT' && price > 0)
                    _SumRow('Estimated cost', '\$${fmtMoney(est, 0)}'),
                ],
              ),
            ),
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
              decoration: BoxDecoration(
                color: c.bear.withValues(alpha: 0.10),
                borderRadius: BorderRadius.circular(R.lg),
                border: Border.all(color: c.bear.withValues(alpha: 0.22)),
              ),
              child: Row(
                children: [
                  Icon(Icons.warning_amber_rounded, size: 15, color: c.bear),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      'Live account — this places a real-money order.',
                      style: NovaText.display(size: 11, color: c.bear),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 16),
            Row(
              children: [
                Expanded(
                  child: _Button(
                    label: 'Cancel',
                    onTap: () => Navigator.pop(context, false),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: _Button(
                    label: 'Confirm $side',
                    tone: buy ? c.bull : c.bear,
                    filled: true,
                    onTap: () => Navigator.pop(context, true),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
