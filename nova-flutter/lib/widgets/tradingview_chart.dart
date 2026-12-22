import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';

import '../api/config.dart';
import '../theme/theme.dart';

/// The free TradingView Advanced Chart embed, exactly the widget
/// components/TradingViewChart.tsx builds — candles, indicators, drawing
/// tools and timeframes, hosted by TradingView, no API key.
///
/// The embed is a script that writes its own iframe, so it needs a real
/// document with a real origin. It gets one here: a small page served to the
/// web view under the site's own origin, with the same JSON config the web
/// passes.
class TradingViewChart extends StatefulWidget {
  final String symbol;
  const TradingViewChart({super.key, required this.symbol});

  @override
  State<TradingViewChart> createState() => _TradingViewChartState();
}

class _TradingViewChartState extends State<TradingViewChart>
    with AutomaticKeepAliveClientMixin {
  bool _loading = true;

  @override
  bool get wantKeepAlive => true;

  String _html(bool light, Color background) {
    final config = jsonEncode({
      'symbol': widget.symbol,
      'interval': '5',
      'timezone': 'America/New_York',
      'theme': light ? 'light' : 'dark',
      'style': '1',
      'locale': 'en',
      'withdateranges': true,
      'allow_symbol_change': false,
      'hide_side_toolbar': true,
      'details': false,
      'calendar': false,
      'autosize': true,
      'support_host': 'https://www.tradingview.com',
    });
    final bg = '#${(background.toARGB32() & 0xFFFFFF).toRadixString(16).padLeft(6, '0')}';
    return '''
<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>
  html,body{margin:0;padding:0;height:100%;width:100%;background:$bg;overflow:hidden}
  .tradingview-widget-container,.tradingview-widget-container__widget{height:100%;width:100%}
</style>
</head>
<body>
<div class="tradingview-widget-container">
  <div class="tradingview-widget-container__widget"></div>
  <script type="text/javascript"
    src="https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js"
    async>$config</script>
</div>
</body>
</html>
''';
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final c = context.nova;
    final light = Theme.of(context).brightness == Brightness.light;

    return Stack(
      children: [
        Positioned.fill(
          child: InAppWebView(
            key: ValueKey('tv-${widget.symbol}-$light'),
            initialData: InAppWebViewInitialData(
              data: _html(light, c.background),
              baseUrl: WebUri(ApiConfig.site),
              mimeType: 'text/html',
              encoding: 'utf-8',
            ),
            initialSettings: InAppWebViewSettings(
              transparentBackground: true,
              javaScriptEnabled: true,
              supportZoom: false,
              useHybridComposition: true,
              mediaPlaybackRequiresUserGesture: true,
              // The chart is the page; nothing it links to belongs in here.
              useShouldOverrideUrlLoading: false,
              verticalScrollBarEnabled: false,
              horizontalScrollBarEnabled: false,
            ),
            onLoadStop: (_, __) {
              if (mounted) setState(() => _loading = false);
            },
          ),
        ),
        if (_loading)
          Positioned.fill(
            child: ColoredBox(
              color: c.surface1,
              child: Center(
                child: SizedBox(
                  width: 20,
                  height: 20,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: c.primary,
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }
}
