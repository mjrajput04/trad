import 'dart:io' as io show Cookie;

import 'package:flutter/material.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';

import '../api/config.dart';
import '../api/ibkr.dart';
import '../theme/theme.dart';

/// Sign in to the IBKR Client Portal Gateway without leaving the app.
///
/// On the web the browser already holds the gateway's session cookie, so the
/// site just links to the login page. Here the cookie jar is the app's own:
/// the user signs in on IBKR's real page inside this web view, and the cookies
/// it sets are copied into the Dio jar, after which every brokerage call in
/// the app is authenticated exactly as the site's are. The credentials are
/// typed into IBKR's own page and never pass through the app.
Future<bool> showGatewayLogin(BuildContext context) async {
  final adopted = await Navigator.of(context).push<bool>(
    MaterialPageRoute(builder: (_) => const GatewayLoginPage(), fullscreenDialog: true),
  );
  return adopted ?? false;
}

class GatewayLoginPage extends StatefulWidget {
  const GatewayLoginPage({super.key});

  @override
  State<GatewayLoginPage> createState() => _GatewayLoginPageState();
}

class _GatewayLoginPageState extends State<GatewayLoginPage> {
  InAppWebViewController? _web;
  double _progress = 0;
  bool _adopting = false;
  bool _adopted = false;
  String _url = ApiConfig.gatewayLogin;

  /// Copy whatever the gateway host has set into the app's jar, then ask the
  /// gateway whether that session is actually authenticated. "Cookies exist"
  /// is not the same as "logged in", and only the second one matters.
  Future<bool> _adopt({bool quiet = false}) async {
    if (_adopting) return false;
    if (!quiet) setState(() => _adopting = true);
    try {
      final jar = CookieManager.instance();
      final raw = await jar.getCookies(url: WebUri(ApiConfig.gateway));
      final cookies = <io.Cookie>[];
      for (final c in raw) {
        if (c.name.isEmpty) continue;
        try {
          cookies.add(
            io.Cookie(c.name, '${c.value}')
              ..domain = Uri.parse(ApiConfig.gateway).host,
          );
        } catch (_) {
          // a cookie whose value the Dart parser rejects is not ours to fix
        }
      }
      if (cookies.isEmpty) return false;
      await Ibkr.adoptCookies(cookies);
      final ok = await Ibkr.ensureSession(force: true);
      if (ok && mounted) setState(() => _adopted = true);
      return ok;
    } catch (_) {
      return false;
    } finally {
      if (mounted && !quiet) setState(() => _adopting = false);
    }
  }

  Future<void> _finish() async {
    final ok = _adopted || await _adopt();
    if (!mounted) return;
    Navigator.of(context).pop(ok);
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;

    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _finish();
      },
      child: Scaffold(
        backgroundColor: c.background,
        appBar: AppBar(
          backgroundColor: c.surface1,
          elevation: 0,
          leading: IconButton(
            icon: Icon(Icons.close_rounded, color: c.foreground, size: 20),
            onPressed: _finish,
          ),
          title: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                'IBKR Gateway login',
                style: NovaText.display(
                  size: 14,
                  weight: FontWeight.w600,
                  color: c.foreground,
                ),
              ),
              Text(
                Uri.tryParse(_url)?.host ?? ApiConfig.gateway,
                style: NovaText.mono(size: 10.5, color: c.mutedFg),
              ),
            ],
          ),
          actions: [
            if (_adopting)
              Padding(
                padding: const EdgeInsets.only(right: 16),
                child: Center(
                  child: SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(
                      strokeWidth: 1.8,
                      color: c.primary,
                    ),
                  ),
                ),
              )
            else
              TextButton(
                onPressed: _finish,
                child: Text(
                  _adopted ? 'Done' : 'Use session',
                  style: NovaText.display(
                    size: 12.5,
                    weight: FontWeight.w600,
                    color: _adopted ? c.bull : c.primary,
                  ),
                ),
              ),
          ],
          bottom: PreferredSize(
            preferredSize: const Size.fromHeight(2),
            child: SizedBox(
              height: 2,
              child: _progress < 1
                  ? LinearProgressIndicator(
                      value: _progress,
                      minHeight: 2,
                      backgroundColor: Colors.transparent,
                      color: c.primary,
                    )
                  : const SizedBox.shrink(),
            ),
          ),
        ),
        body: Column(
          children: [
            if (_adopted)
              Container(
                width: double.infinity,
                color: c.bull.withValues(alpha: 0.12),
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
                child: Row(
                  children: [
                    Icon(Icons.check_circle_outline_rounded,
                        size: 15, color: c.bull),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'Session live — tap Done to go back to the terminal.',
                        style: NovaText.display(size: 11.5, color: c.bull),
                      ),
                    ),
                  ],
                ),
              ),
            Expanded(
              child: InAppWebView(
                initialUrlRequest: URLRequest(url: WebUri(ApiConfig.gatewayLogin)),
                initialSettings: InAppWebViewSettings(
                  javaScriptEnabled: true,
                  useHybridComposition: true,
                  thirdPartyCookiesEnabled: true,
                  sharedCookiesEnabled: true,
                  // IBKR's login page refuses an obviously-embedded client, so
                  // it gets a plain mobile browser's identity. Nothing about
                  // the user or this project travels in it.
                  userAgent:
                      'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 '
                      '(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
                  supportZoom: true,
                  useOnDownloadStart: false,
                ),
                onWebViewCreated: (ctl) => _web = ctl,
                onProgressChanged: (_, p) {
                  if (mounted) setState(() => _progress = p / 100);
                },
                onLoadStop: (ctl, url) async {
                  if (mounted) setState(() => _url = url?.toString() ?? _url);
                  // The gateway redirects to a "Client login succeeds" page
                  // once the handshake is done; try quietly on every stop so
                  // the banner appears without anyone pressing anything.
                  await _adopt(quiet: true);
                },
              ),
            ),
            Container(
              color: c.surface1,
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      'Sign in with your IBKR username, password and the '
                      '2-factor prompt. The page is IBKR\'s own — nothing you '
                      'type here passes through NOVA.',
                      style: NovaText.display(
                        size: 10.5,
                        color: c.mutedFg,
                        height: 1.4,
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  IconButton(
                    tooltip: 'Reload',
                    icon: Icon(Icons.refresh_rounded, size: 18, color: c.mutedFg),
                    onPressed: () => _web?.reload(),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
