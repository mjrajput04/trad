/// Where the app points. These are the same hosts the live site uses — the
/// values come straight from quant-forge-os/.env and vite.config.ts.
class ApiConfig {
  /// The live site. nginx exposes the TradeScope alerts engine under
  /// /ts-api -> 127.0.0.1:3100/api on this host.
  static const site = 'https://nassphx.com';

  /// TradeScope alerts engine, same-origin on the site: no CORS, no cookies.
  static const tsBase = '$site/ts-api';

  /// E*TRADE proxy, reverse-proxied on the site under /etrade-api.
  ///
  /// NOT /api. That prefix belongs to the React app's own server, which
  /// answers an unknown path with its 404 page (and some routes with a 500),
  /// so pointing the desk there made every E*TRADE call fail while the web,
  /// which builds with VITE_BROKER_API_URL=https://nassphx.com/etrade-api,
  /// worked. The proxy's own routes all sit under /api, so that is folded in
  /// here and the call sites pass the path below it.
  static const etradeApi = '$site/etrade-api/api';

  /// IBKR Client Portal Gateway, reverse-proxied on the VPS. Port 7175 is the
  /// gateway's local port there and is NOT exposed publicly.
  static const gateway = 'https://backend.nassphx.com';

  /// Every brokerage call hangs off this prefix.
  static const gatewayApi = '$gateway/v1/api';

  /// Where the user signs in to the gateway. The login path, not the bare
  /// host: the page builds its form in JavaScript and pulls that bundle from a
  /// RELATIVE src, so only /sso/Login resolves it correctly.
  static const gatewayLogin = '$gateway/sso/Login';

  /// Supabase project — the one the LIVE site actually uses.
  ///
  /// These were read out of https://nassphx.com's own JS bundle, not out of
  /// quant-forge-os/.env: that file still points at an older project
  /// (eujwbegzqyotdtiazixf) whose host no longer resolves at all, so anything
  /// built from it cannot sign in. The publishable key below is the same one
  /// every visitor to the site already downloads; it is safe on a client and
  /// is gated by row-level security.
  static const supabaseUrl = 'https://vdurrhxaffcszjfawfie.supabase.co';
  static const supabasePublishableKey =
      'sb_publishable_fpUJr6d1d0oAxqOf1BF_ng_fE0AoNuV';

  /// The account this build trades, pinned exactly as VITE_IBKR_ACCOUNT_ID
  /// pins it on the web. Empty would mean "adopt whatever the gateway reports".
  static const ibkrAccountId = 'U25901412';

  /// The one account that owns the global switches (app-flags.ts).
  static const controlEmail = 'vivekvora3226@gmail.com';
}
