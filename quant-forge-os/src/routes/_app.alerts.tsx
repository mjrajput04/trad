import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
  AlertTriangle, Loader2, Trophy, Bell, Newspaper,
  ArrowUpRight, ArrowDownRight, Gauge, Clock, TrendingDown, Lock,
} from "lucide-react";
import { useAuth } from "@/lib/auth-context";
import { TRADING_DISABLED_MESSAGE, useTradingAllowed } from "@/lib/app-flags";
import {
  getTsAlerts, getTsQuotes, getTsBacktest, getTsSymbolQuotes, bracketStop,
  alertSide, isWorking, alertProgress, issueWindowText, sessionState,
  type TsAlert, type TsBacktest, type AlertSide,
} from "@/lib/api/alerts";
import { getQuotes, type Position } from "@/lib/api/broker";
import { getAllPositions, type WithBroker } from "@/lib/api/multi-broker";
import { BrokerBadge } from "@/components/BrokerBadge";
import { QuickTradeModal, type QuickTradeDefaults } from "@/components/QuickTradeModal";
import { Level, LevelBar } from "@/components/TradeLevels";
import { fmtMoney } from "@/lib/market-data";
import { brokerInfo } from "@/lib/broker";
import { activeBroker, type BrokerId } from "@/lib/broker";

export const Route = createFileRoute("/_app/alerts")({
  head: () => ({ meta: [{ title: "AI Stock Alerts · NOVA" }, { name: "description", content: "Live AI stock alerts, long and short, with entry / target / stop, powered by the TradeScope engine." }] }),
  component: Alerts,
});

const money = (n?: number) => `$${fmtMoney(Number(n) || 0)}`;
const pct = (n?: number) => {
  const v = Number(n) || 0;
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
};
const timeAgo = (iso?: string) => {
  if (!iso) return "";
  const secs = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
};

function sentimentColor(s?: string) {
  if (s === "Bullish") return "text-bull bg-bull/15";
  if (s === "Bearish") return "text-bear bg-bear/15";
  return "text-muted-foreground bg-surface-2";
}

// Inverse ETFs rise when the market falls — buying one is a bearish play
// without a short sale (no borrow, cash account friendly). Shown when a major
// index is red; the engine's own SHORT alerts cover single names.
const INVERSE_ETFS = [
  { symbol: "SH", name: "Inverse S&P 500 (1x)" },
  { symbol: "PSQ", name: "Inverse NASDAQ-100 (1x)" },
  { symbol: "DOG", name: "Inverse Dow 30 (1x)" },
  { symbol: "SQQQ", name: "Inverse NASDAQ-100 (3x)" },
  { symbol: "SPXU", name: "Inverse S&P 500 (3x)" },
  { symbol: "SDOW", name: "Inverse Dow 30 (3x)" },
];

function Alerts() {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["ts-alerts"],
    queryFn: getTsAlerts,
    refetchInterval: 20_000,
  });
  // 2s, not 1s: the call itself takes 0.4-1.3s from a browser in India, so a
  // 1s timer only queued a second request behind the first. During regular
  // hours the prices on screen come from IBKR anyway (see livePrice) — this
  // feed is here for the indices and for telling pre/post from regular.
  const { data: quotesData } = useQuery({
    queryKey: ["ts-quotes"],
    queryFn: getTsQuotes,
    refetchInterval: 2_000,
  });
  const feedSession = quotesData?.quotes?.find((q) => q.session)?.session;
  const extendedHours = feedSession === "PRE" || feedSession === "POST";
  const { data: backtest } = useQuery({
    queryKey: ["ts-backtest"],
    queryFn: getTsBacktest,
    refetchInterval: 300_000,
  });

  // Your live holdings at BOTH desks — drives the Sell button, the owned-qty
  // prefill and the "your position" strip on every card. It used to read one
  // broker, whichever the header had selected, so a stock bought at the other
  // firm had no position strip, no Sell and no card of its own: money on
  // screen nowhere.
  const { data: posData } = useQuery({
    queryKey: ["all-positions"],
    queryFn: getAllPositions,
    refetchInterval: 15_000,
    retry: false,
  });
  // Signed: positive is long, negative is short. A short is a live position
  // with real money at risk, so it gets a card, a live price and an exit —
  // filtering on `> 0` used to hide it completely.
  const positions = (posData?.rows ?? []).filter((p) => p.quantity !== 0);

  // One symbol can be held at BOTH desks. Keep every lot, keyed by symbol, and
  // keep them apart by broker: the total is what you own, but a close order
  // reaches one firm and may only sell what that firm holds.
  const posBySym = new Map<string, WithBroker<Position>[]>();
  for (const p of positions) {
    const list = posBySym.get(p.symbol);
    if (list) list.push(p);
    else posBySym.set(p.symbol, [p]);
  }
  /** Signed quantity per desk — what the ticket may close where. */
  const ownedByBrokerFor = (sym: string): Partial<Record<BrokerId, number>> =>
    Object.fromEntries((posBySym.get(sym) ?? []).map((p) => [p.broker, p.quantity]));
  /** Signed quantity across every desk — "do I own this, and which way". */
  const ownedBySym = new Map(
    [...posBySym].map(([sym, lots]) => [sym, lots.reduce((n, p) => n + p.quantity, 0)]),
  );
  /** The desk holding the most of it — where a one-tap close should land. */
  const deskFor = (sym: string): BrokerId | undefined =>
    (posBySym.get(sym) ?? [])
      .slice()
      .sort((a, b) => Math.abs(b.quantity) - Math.abs(a.quantity))[0]?.broker;

  // Quick-trade popup state (Buy/Sell straight from an alert card).
  // `broker` is the desk the ticket should OPEN on — the one holding the stock
  // when there is one. The ticket can still be pointed at the other desk; its
  // size then re-reads from that desk, never carrying this one's across.
  const [trade, setTrade] = useState<{ symbol: string; side: "BUY" | "SELL"; broker?: BrokerId; defaults?: QuickTradeDefaults } | null>(null);
  const openBuy = (a: TsAlert) =>
    setTrade({ symbol: a.symbol, side: "BUY", defaults: { price: a.entry, stop: bracketStop(a) || undefined, takeProfit: a.target } });
  const openSell = (sym: string) => setTrade({ symbol: sym, side: "SELL", broker: deskFor(sym) });
  /** Close a short: buy back exactly what is owed (the modal fills the size). */
  const openCover = (sym: string) => setTrade({ symbol: sym, side: "BUY", broker: deskFor(sym) });
  /** Open a fresh SHORT from a short alert: sell at entry, protective stop ABOVE, target BELOW. */
  const openShort = (a: TsAlert) =>
    setTrade({ symbol: a.symbol, side: "SELL", defaults: { price: a.entry, stop: bracketStop(a) || undefined, takeProfit: a.target } });
  /** The two buttons under an alert card, resolved from the alert's side and what you hold. */
  const cardActions = (a: TsAlert) => {
    const owned = ownedBySym.get(a.symbol) ?? 0;
    const short = alertSide(a) === "SHORT";
    return {
      // Already short → the buy is the cover. A long alert buys with its bracket.
      // A SHORT alert's buy is a plain buy with NO bracket: its stop/target are
      // on the wrong sides for a long and must never be attached to one.
      onBuy: () => (owned < 0 ? openCover(a.symbol) : short ? setTrade({ symbol: a.symbol, side: "BUY" }) : openBuy(a)),
      // Holding a long → the sell CLOSES it (modal pre-fills the size); it is not
      // a short. Flat or already short on a SHORT alert → open/add the short with
      // the alert's levels. Everything else is today's plain sell.
      onSell: () => (short && owned <= 0 ? openShort(a) : openSell(a.symbol)),
    };
  };

  const quoteBySym = new Map((quotesData?.quotes ?? []).map((q) => [q.symbol, q]));
  const nowPrice = (sym: string) => quoteBySym.get(sym)?.price;

  // Real-time IBKR prices for EVERY symbol we render — held positions, every
  // alert, the best trade, and the inverse ETFs. The free TradeScope/Yahoo feed periodically
  // FREEZES mid-session (all symbols stall for 20-30 min) which leaves every
  // card stuck on an old price; even when fresh it lags a few minutes and its
  // P&L is a separate cached snapshot (a held card once showed "Now 171.63"
  // beside "-$303" while the stock was really 174+). IBKR's snapshot is the
  // real, tradeable price and stays live through Yahoo outages — so we pull it
  // for the whole page and recompute held P&L from the SAME number.
  // The inverse ETFs ride along in this SAME call. They used to have a poll of
  // their own, so the gateway got two overlapping snapshot requests every few
  // seconds for one page; one connection per request (keep-alive to the gateway
  // is off on purpose) is exactly what makes it stall.
  const displaySyms = [...new Set([
    ...positions.filter((p) => p.quantity !== 0).map((p) => p.symbol),
    ...(data?.alerts ?? []).map((a) => a.symbol).filter(Boolean),
    ...(data?.bestTrade?.symbol ? [data.bestTrade.symbol] : []),
    ...INVERSE_ETFS.map((e) => e.symbol),
  ])].sort();
  // The key no longer carries the symbol list. It changed on every 20s rescan,
  // and a new key is a BRAND-NEW query to React Query: no data while it loads,
  // and the 3s timer restarting from zero. The symbols travel in a ref instead,
  // so the poll keeps its cadence and its last result while the list churns.
  const symsRef = useRef<string[]>([]);
  symsRef.current = displaySyms;
  const { data: ibkrQuotes = [] } = useQuery({
    queryKey: [activeBroker(), "ibkr-live-quotes"],
    queryFn: () => getQuotes(symsRef.current),
    enabled: displaySyms.length > 0,
    refetchInterval: 3_000,
    // One quick retry. `false` meant a single dropped poll left the card on its
    // old price for the full interval, which is what "it is not updating" was.
    retry: 1,
    retryDelay: 400,
  });
  const etfBySym = new Map(ibkrQuotes.map((q) => [q.symbol, q]));
  // Persistent last-known IBKR price per symbol. The brokerage session flaps
  // (snapshot 500s for a beat) and the query key changes every ~20s as alerts
  // rescan — either one blanks ibkrQuotes momentarily, and WITHOUT persistence
  // the cards snapped back to the stale Yahoo price ("jumped to old data").
  // Merge each fresh price in; never drop a known one, so a card holds its last
  // real IBKR price through the gap instead of reverting.
  const ibkrPxRef = useRef<Map<string, number>>(new Map());
  for (const q of ibkrQuotes) {
    if ((q.last ?? 0) > 0) ibkrPxRef.current.set(q.symbol, q.last as number);
  }
  const ibkrPxBySym = ibkrPxRef.current;

  // Consolidated-tape quotes for HELD symbols that live OUTSIDE the scanner
  // universe (e.g. a held ETF like CIBR): the scanner feed doesn't carry them,
  // and IBKR's pre/post snapshot goes stale — this on-demand endpoint tracks
  // Yahoo's session-aware price for any symbol.
  // Only while the market is actually in pre/post. During regular hours IBKR's
  // last trade IS the truth and every held symbol is already in the snapshot
  // call above, so this was a third poll fetching a price nothing would use.
  // If the feed is down we cannot tell the session, so keep it on as a fallback.
  const heldSyms = [...new Set(positions.filter((p) => p.quantity !== 0).map((p) => p.symbol))].sort();
  const { data: adhocQuotes } = useQuery({
    queryKey: ["ts-adhoc-quotes", heldSyms.join(",")],
    queryFn: () => getTsSymbolQuotes(heldSyms),
    enabled: heldSyms.length > 0 && (extendedHours || !feedSession),
    refetchInterval: 5_000,
    retry: false,
  });
  const adhocBySym = new Map(
    (adhocQuotes?.quotes ?? []).filter((q) => (q.price ?? 0) > 0).map((q) => [q.symbol, q])
  );

  // Best "current price" for a symbol, session-aware:
  //  - REGULAR hours: IBKR's real-time last is the fresh, tradeable truth.
  //  - PRE/POST (extended) hours: IBKR's LAST-TRADE goes stale in the thin
  //    after-hours book (few trades → an old print stays "last"), so it reads
  //    LOWER than the price everyone sees on Yahoo/etc. The TradeScope pre/post
  //    price tracks the consolidated tape, so prefer it there.
  // Falls back across sources so a card always has a number.
  const livePrice = (sym: string) => {
    const tsq = quoteBySym.get(sym);
    const adhoc = adhocBySym.get(sym);
    const session = tsq?.session ?? adhoc?.session;
    const extended = session === "PRE" || session === "POST";
    const consolidated = tsq?.price ?? adhoc?.price ?? undefined;
    const ibkr = ibkrPxBySym.get(sym);
    return extended ? (consolidated ?? ibkr) : (ibkr ?? consolidated);
  };

  // A held position with P&L recomputed from the live price, so a card's "Now"
  // and its P&L can never contradict each other (both come from one number).
  const livePos = (sym: string): WithBroker<Position>[] | undefined => {
    const lots = posBySym.get(sym);
    if (!lots?.length) return undefined;
    const live = livePrice(sym);
    return lots.map((pos) => {
      if (!live || live <= 0 || !(pos.entryPrice > 0)) return pos;
      // Signed quantity makes the cash P&L come out right for a short on its
      // own. The PERCENTAGE does not: a short gains when the price falls, so
      // its sign has to be flipped or a winning short reads as a loss.
      const dir = pos.quantity < 0 ? -1 : 1;
      return {
        ...pos,
        currentPrice: live,
        pnl: (live - pos.entryPrice) * pos.quantity,
        pnlPct: ((live - pos.entryPrice) / pos.entryPrice) * 100 * dir,
      };
    });
  };

  // Same silent quality-gate as buy alerts: a short play only appears while it
  // is genuinely WORKING — the inverse ETF is up ≥0.2% AND above today's open
  // (its index is actually falling). Nothing strong → the whole section hides.
  // EXCEPTION: an ETF you actually HOLD stays visible until you sell it.
  const strongEtfs = [...INVERSE_ETFS]
    .map((e) => {
      const q = etfBySym.get(e.symbol);
      const anchor = q?.open || q?.prevClose || 0;
      const strong = !!q && q.last > 0 && (q.changePct ?? 0) >= 0.2 && anchor > 0 && q.last >= anchor;
      return { ...e, q, strong, owned: ownedBySym.get(e.symbol) ?? 0 };
    })
    .filter((x) => x.strong || x.owned !== 0)
    .sort((a, b) => (b.q?.changePct ?? 0) - (a.q?.changePct ?? 0));

  const INDEX_SYMS = ["SPY", "QQQ", "DIA", "IWM"];
  const indices = (quotesData?.quotes ?? []).filter((q) => INDEX_SYMS.includes(q.symbol));

  // Market direction from the major indices — used to surface downside plays.
  const indexAvg = indices.length ? indices.reduce((a, q) => a + (q.changePct || 0), 0) / indices.length : 0;
  const marketDown = indices.length > 0 && indexAvg < -0.05;

  // Defensive locals + validity: only keep alerts/best-trade with real levels
  // (the engine occasionally emits an empty best-trade → "Score NaN / $0.00").
  const valid = (a?: TsAlert | null): a is TsAlert =>
    !!a && !!a.symbol && Number(a.entry) > 0 && Number.isFinite(Number(a.score));

  // QUALITY GATE (silent): a setup only ever appears while it is WORKING —
  // live price at/beyond entry in the trade's direction, or at most a hair
  // against it (<15% of the way to the stop). Anything already sliding never
  // shows up at all; no "hidden" notice, no padding to a fixed count.
  // Re-checked every second. The rule lives in isWorking so the F&O signals
  // use the identical gate, mirrored for shorts.
  const working = (a: TsAlert) => isWorking(a, nowPrice(a.symbol));

  // HOLDING override: once you actually own a symbol, its card NEVER hides —
  // not by the sliding gate, not by target/stop — until the position is sold.
  const holding = (sym: string) => (ownedBySym.get(sym) ?? 0) !== 0;

  const alerts = (data?.alerts ?? [])
    .filter(valid)
    .filter((a) => working(a) || holding(a.symbol))
    // Strongest first: in-profit distance toward target (signed by side, so a
    // falling short ranks as a winner, not the weakest card), then score.
    .sort((x, y) => alertProgress(y, nowPrice(y.symbol)) - alertProgress(x, nowPrice(x.symbol)) || y.score - x.score);

  // The engine may have CLOSED the alert (target/stop hit) while you still hold
  // the shares — resurrect the latest closed card per held symbol so the levels
  // stay on screen until you sell.
  const liveSyms = new Set(alerts.map((a) => a.symbol));
  const heldClosed = Object.values(
    (data?.closed ?? [])
      .filter(valid)
      .filter((c) => holding(c.symbol) && !liveSyms.has(c.symbol))
      .reduce<Record<string, TsAlert>>((acc, c) => {
        const prev = acc[c.symbol];
        if (!prev || new Date(c.closedAt ?? 0) > new Date(prev.closedAt ?? 0)) acc[c.symbol] = c;
        return acc;
      }, {})
  );

  // GUARANTEE: any live stock position ALWAYS has a card here, even when the
  // engine has no alert data for it (closed[] only keeps the last few and is
  // wiped on engine restarts — that must never hide a real position).
  const cardSyms = new Set([...alerts.map((a) => a.symbol), ...heldClosed.map((a) => a.symbol)]);
  const bareHoldings = positions.filter(
    (p) =>
      p.quantity !== 0 &&
      p.assetClass === "STK" &&
      !cardSyms.has(p.symbol) &&
      !INVERSE_ETFS.some((e) => e.symbol === p.symbol)
  );

  const rawBest = data?.bestTrade;
  // Best Trade must pass the same gate; otherwise promote the top working alert.
  const bestTrade = valid(rawBest) && working(rawBest) ? rawBest : (alerts[0] ?? null);

  return (
    <div className="p-6 space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <Bell className="h-5 w-5 text-info" /> AI Stock Alerts
          </h1>
          <p className="text-sm text-muted-foreground">
            Swing setups, long and short — up to {data?.maxPerSide ?? 3} of each, held up to {data?.holdSessions ?? 12} sessions, with entry, target and stop.
            BUY only while SPY is in an uptrend, SELL only in a downtrend. New setups {issueWindowText(data?.issueWindow)},
            pre-market and after-hours included.
          </p>
        </div>
        {data && (
          <div className="flex items-center gap-2 text-[11px]">
            {(() => {
              // Pre-market and after-hours are trading sessions here, so the badge
              // names the one that is live instead of calling them both "closed".
              const ss = sessionState(data);
              const tint = ss.tone === "bull" ? "bg-bull/15 text-bull"
                : ss.tone === "info" ? "bg-info/15 text-info"
                  : "bg-surface-2 text-muted-foreground";
              const dot = ss.tone === "bull" ? "bg-bull" : ss.tone === "info" ? "bg-info" : "bg-muted-foreground";
              return (
                <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium ${tint}`}>
                  <span className={`h-1.5 w-1.5 rounded-full ${dot} ${ss.live ? "animate-pulse" : ""}`} />
                  {ss.label}
                </span>
              );
            })()}
            {/* Hidden until the engine has measured SPY (checkedAt null right after a restart). */}
            {data.regime && data.regime.checkedAt !== null && (
              <span
                className={`rounded-full px-2.5 py-1 font-medium ${data.regime.strong ? "bg-bull/15 text-bull" : data.regime.strongDown ? "bg-bear/15 text-bear" : "bg-warn/15 text-warn"}`}
                title="SPY vs its 20/50-day EMAs on completed daily bars. It gates new alerts: BUY setups only in a strong uptrend (close and EMA20 above EMA50), SELL setups only in the mirror downtrend, none while mixed. Chosen by a 12-year walk-forward (Dec 2026)."
              >
                SPY {data.regime.strong ? "uptrend · BUY on" : data.regime.strongDown ? "downtrend · SELL on" : "mixed · no new setups"}
              </span>
            )}
            {data.issuing === false && (
              <span className="rounded-full px-2.5 py-1 font-medium bg-surface-2 text-muted-foreground" title="Open alerts keep being tracked; new ones are only issued inside this window, on US market days.">
                New alerts {issueWindowText(data.issueWindow)}
              </span>
            )}
            <span className="text-muted-foreground inline-flex items-center gap-1">
              <Clock className="h-3 w-3" /> {timeAgo(data.updated)} · {data.scanned} scanned
            </span>
          </div>
        )}
      </div>

      {isLoading ? (
        <div className="flex justify-center py-20"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
      ) : isError ? (
        <div className="rounded-2xl glass p-10 text-center text-sm">
          <AlertTriangle className="h-6 w-6 text-warn mx-auto mb-3" />
          <div className="font-semibold mb-1">Could not load alerts</div>
          <div className="text-muted-foreground text-xs">{(error as Error)?.message}</div>
        </div>
      ) : (
        <>
          {/* ---- Best Trade (only when valid) ---- */}
          {bestTrade && (
            <BestTrade
              a={bestTrade}
              now={livePrice(bestTrade.symbol)}
              owned={ownedBySym.get(bestTrade.symbol) ?? 0}
              pos={livePos(bestTrade.symbol)}
              {...cardActions(bestTrade)}
            />
          )}

          {/* ---- Inverse-ETF plays — ONLY while genuinely strong, else hidden ---- */}
          {strongEtfs.length > 0 && (
          <section className="rounded-2xl glass p-5 border border-bear/30">
            <div className="flex items-center gap-2">
              <TrendingDown className="h-4 w-4 text-bear" />
              <h2 className="text-sm font-semibold">
                {strongEtfs.some((e) => e.strong)
                  ? <>Market falling{marketDown ? ` (${indexAvg.toFixed(2)}%)` : ""} — {strongEtfs.filter((e) => e.strong).length} inverse-ETF play{strongEtfs.filter((e) => e.strong).length > 1 ? "s" : ""} working</>
                  : <>Your inverse-ETF holdings</>}
              </h2>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1 mb-3">
              Bearish without shorting: these go UP when the market falls, so buying one bets the market DOWN with no borrow
              (all {brokerInfo().short}-tradable). Single-stock shorts come as SHORT alerts below. 3x versions move faster and are riskier.
            </p>
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {strongEtfs
                .map((e) => {
                  const q = e.q;
                  const now = q?.last || nowPrice(e.symbol) || 0;
                  const chg = q?.changePct;
                  const active = e.strong;
                  const owned = e.owned;
                  // Play levels anchored to today's open: target +3%, stop -2% —
                  // the same defaults the trade popup suggests.
                  const base = q?.open || q?.prevClose || now;
                  const entry = base > 0 ? +base.toFixed(2) : 0;
                  const target = entry > 0 ? +(entry * 1.03).toFixed(2) : 0;
                  const stopL = entry > 0 ? +(entry * 0.98).toFixed(2) : 0;
                  return (
                    <div key={e.symbol} className={`rounded-2xl p-4 flex flex-col gap-3 ${active ? "glass border border-bull/25" : "glass"}`}>
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2 min-w-0">
                          <Link to="/stock/$symbol" params={{ symbol: e.symbol }} className="text-lg font-bold hover:text-primary transition" title="Open chart">
                            {e.symbol}
                          </Link>
                          {active && <span className="rounded bg-bull/15 text-bull text-[9px] font-bold px-1.5 py-0.5">ACTIVE</span>}
                          <PosBadge qty={owned} />
                        </div>
                        {chg != null && (
                          <span className={`text-xs num font-semibold ${chg >= 0 ? "text-bull" : "text-bear"}`}>{pct(chg)}</span>
                        )}
                      </div>
                      <div className="text-[10px] text-muted-foreground -mt-2">{e.name}</div>

                      {entry > 0 ? (
                        <>
                          <div className="flex gap-2">
                            <Level label="Entry" value={entry} tone="info" />
                            <Level label="Target" value={target} sub="+3.00%" tone="bull" />
                            <Level label="Stop" value={stopL} sub="-2.00%" tone="bear" />
                          </div>
                          <LevelBar entry={entry} target={target} stop={stopL} now={now || undefined} />
                          <YourPosition pos={livePos(e.symbol)} />
                          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                            <span>Bearish play · rises when the market falls</span>
                            {now > 0 && <span className="num">Now {money(now)}</span>}
                          </div>
                        </>
                      ) : (
                        <div className="text-[11px] text-muted-foreground py-2">Log in to {brokerInfo().short} for live levels.</div>
                      )}

                      <TradeButtons
                        qty={owned}
                        onBuy={() =>
                          owned < 0
                            ? openCover(e.symbol)
                            : setTrade({ symbol: e.symbol, side: "BUY", defaults: now > 0 ? { price: now, stop: +(now * 0.98).toFixed(2), takeProfit: +(now * 1.03).toFixed(2) } : undefined })
                        }
                        onSell={() => openSell(e.symbol)}
                      />
                    </div>
                  );
                })}
            </div>
          </section>
          )}

          {/* ---- Stock Alerts (long and short) ---- */}
          <section>
            <div className="flex items-center gap-2 mb-3">
              <h2 className="text-sm font-semibold">Stock Alerts</h2>
              <span className="text-[11px] text-muted-foreground">
                {alerts.length} working{(heldClosed.length + bareHoldings.length) > 0 && <> · {heldClosed.length + bareHoldings.length} holding</>}
              </span>
            </div>
            {alerts.length === 0 && heldClosed.length === 0 && bareHoldings.length === 0 ? (
              <div className="rounded-2xl glass p-8 text-center text-muted-foreground text-sm">
                {data?.issuing === false
                  ? `No open setups. New long and short setups are issued ${issueWindowText(data?.issueWindow)}, US market days — pre-market and after-hours included.`
                  : data?.regime && data.regime.checkedAt && data.mode === "daily-swing" && !data.regime.strong && !data.regime.strongDown
                    ? "SPY is mixed (neither a clear uptrend nor downtrend), so no new BUY or SELL setups are issued until it trends. This is the rule the 12-year backtest chose — not a fault."
                    : "No strong setups right now. Quality over quantity — new long and short setups appear as soon as they qualify."}
              </div>
            ) : (
              <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                {[...alerts, ...heldClosed].map((a) => (
                  <AlertCard
                    key={a.id}
                    a={a}
                    now={livePrice(a.symbol)}
                    owned={ownedBySym.get(a.symbol) ?? 0}
                    pos={livePos(a.symbol)}
                    {...cardActions(a)}
                  />
                ))}
                {bareHoldings.map((p) => (
                  <HoldingCard
                    key={`${p.broker}:${p.conid}`}
                    p={p}
                    now={livePrice(p.symbol)}
                    onBuy={() => setTrade({ symbol: p.symbol, side: "BUY", broker: p.broker })}
                    onSell={() => setTrade({ symbol: p.symbol, side: "SELL", broker: p.broker })}
                  />
                ))}
              </div>
            )}
          </section>

          {/* ---- Market Mood (indices only — the full quote wall was noise) ---- */}
          <section className="rounded-2xl glass p-5">
            <div className="text-sm font-semibold mb-3 flex items-center gap-2"><Gauge className="h-4 w-4 text-violet" /> Market Mood</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {indices.map((q) => (
                <Link
                  key={q.symbol}
                  to="/stock/$symbol"
                  params={{ symbol: q.symbol }}
                  title="Open chart"
                  className="flex items-center justify-between rounded-lg hairline bg-surface-1 px-3 py-2 transition hover:ring-1 hover:ring-primary/40"
                >
                  <div className="text-xs">
                    <div className="font-semibold">{q.symbol}</div>
                    <div className="text-[10px] text-muted-foreground">{(q.name ?? q.symbol ?? "").replace(/ · .*/, "")}</div>
                  </div>
                  <div className="text-right num">
                    <div className="text-sm font-semibold">{money(q.price)}</div>
                    <div className={`text-[11px] ${q.changePct >= 0 ? "text-bull" : "text-bear"}`}>{pct(q.changePct)}</div>
                  </div>
                </Link>
              ))}
            </div>
          </section>

          {/* ---- Strategy Reality Check ---- */}
          {backtest && <RealityCheck b={backtest} stats={data?.stats} closed={data?.closed ?? []} />}
        </>
      )}

      {trade && (
        <QuickTradeModal
          symbol={trade.symbol}
          side={trade.side}
          broker={trade.broker}
          ownedByBroker={ownedByBrokerFor(trade.symbol)}
          defaults={trade.defaults}
          onClose={() => setTrade(null)}
        />
      )}
    </div>
  );
}

// Card for a live position that has NO alert data — position itself is the
// source of truth: avg cost, live price, P&L, and the Buy/Sell buttons.
function HoldingCard({ p, now, onBuy, onSell }: {
  /** `quantity` is signed: positive long, negative short. */
  p: { symbol: string; quantity: number; entryPrice: number; currentPrice: number; pnl: number; pnlPct: number; broker: BrokerId };
  now?: number;
  onBuy: () => void;
  onSell: () => void;
}) {
  const live = now ?? p.currentPrice ?? 0;
  // Recompute P&L from the SAME live price shown as "Now" so they always agree
  // (never a stale-snapshot P&L beside a differently-stale price).
  const short = p.quantity < 0;
  const size = Math.abs(p.quantity);
  const consistent = live > 0 && p.entryPrice > 0;
  const pnl = consistent ? (live - p.entryPrice) * p.quantity : (p.pnl ?? 0);
  // A short gains when the price falls, so the percentage flips with it.
  const pnlPct = consistent
    ? ((live - p.entryPrice) / p.entryPrice) * 100 * (short ? -1 : 1)
    : (p.pnlPct ?? 0);
  const up = pnl >= 0;
  return (
    <div className={`rounded-2xl glass p-4 flex flex-col gap-3 border ${short ? "border-bear/30" : "border-info/25"}`}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Link to="/stock/$symbol" params={{ symbol: p.symbol }} className="text-lg font-bold hover:text-primary transition" title="Open chart">
            {p.symbol}
          </Link>
          <span className={`rounded text-[9px] font-bold px-1.5 py-0.5 ${short ? "bg-bear/15 text-bear" : "bg-info/15 text-info"}`}>
            {short ? "SHORT" : "HOLDING"} {size}
          </span>
          <BrokerBadge broker={p.broker} />
        </div>
        <span className={`text-xs num font-semibold ${up ? "text-bull" : "text-bear"}`}>
          {up ? "+" : ""}${fmtMoney(pnl)} ({pct(pnlPct)})
        </span>
      </div>
      <div className="flex gap-2">
        <Level label={short ? "Avg Short" : "Avg Cost"} value={p.entryPrice} tone="info" />
        <Level label="Now" value={live} tone={up ? "bull" : "bear"} />
      </div>
      <div className="text-[11px] text-muted-foreground">
        {short
          ? `You are short ${size} — buying ${size} back closes it.`
          : `Your live ${brokerInfo(p.broker).short} position — no active alert on this symbol right now.`}
      </div>
      <TradeButtons qty={p.quantity} onBuy={onBuy} onSell={onSell} />
    </div>
  );
}

// The action pair under every card.
//
// `qty` is the SIGNED position: positive long, negative short, zero flat. The
// close is whichever side returns the position to zero — sell for a long, buy
// for a short — and it is labelled with the size, so the exit is one tap and
// never a guess. `side` is the ALERT's direction (default LONG, so HoldingCard
// and the inverse-ETF cards are untouched): on a SHORT setup the primary,
// solid button is the Sell that opens the short, because the primary action
// under a card must be the action the alert is for. With trading switched off
// for the account the pair renders faded and inert; the card still shows the
// setup, it just cannot be acted on.
function TradeButtons({ qty, onBuy, onSell, tall, side = "LONG" }: { qty: number; onBuy: () => void; onSell: () => void; tall?: boolean; side?: AlertSide }) {
  const h = tall ? "h-10" : "h-9";
  const { user } = useAuth();
  const { allowed } = useTradingAllowed(user?.email);
  const off = !allowed;
  const dim = off ? "opacity-40 cursor-not-allowed grayscale" : "hover:opacity-90";
  const title = off ? TRADING_DISABLED_MESSAGE : undefined;
  const short = qty < 0;
  const size = Math.abs(qty);
  const shortSetup = side === "SHORT";

  const buyLabel = short ? `Cover ${size}` : "Buy";
  const sellLabel = qty > 0 ? `Sell ${size}` : short && shortSetup ? "Add short" : "Sell short";
  // A short's exit is the BUY, so that is the one that gets the solid treatment.
  // A SHORT setup with no short on → the Sell is the entry and gets it instead;
  // holding a long on a SHORT setup → the Sell is the exit and still leads.
  const showSell = qty > 0 || short || shortSetup;
  const primarySell = shortSetup && qty >= 0;
  const solidBuy = `bg-bull ${off ? "" : "glow-bull"} text-background`;
  const solidSell = `bg-bear ${off ? "" : "glow-bear"} text-background`;
  const muted = "hairline bg-surface-1 text-muted-foreground";

  const buyTitle = short
    ? `Buy ${size} back to close the short`
    : shortSetup
      ? "Plain buy — this is a SHORT setup, so no bracket is attached"
      : undefined;
  const sellTitle = qty > 0
    ? shortSetup
      ? `You hold ${size} — selling closes the long, it does not open a short`
      : `Sell all ${size}`
    : shortSetup && !short
      ? "Open the short at the alert's entry with its stop above and target below"
      : "Add to the short";

  return (
    <div className="flex gap-2 mt-auto">
      <button
        onClick={off ? undefined : onBuy}
        disabled={off}
        title={off ? title : buyTitle}
        className={`flex-1 ${h} rounded-lg ${primarySell ? muted : solidBuy} text-sm font-bold inline-flex items-center justify-center gap-1.5 transition ${dim}`}
      >
        {off ? <Lock className="h-3.5 w-3.5" /> : <ArrowUpRight className="h-4 w-4" />} {buyLabel}
      </button>
      {showSell && (
        <button
          onClick={off ? undefined : onSell}
          disabled={off}
          title={off ? title : sellTitle}
          className={`flex-1 ${h} rounded-lg ${primarySell ? solidSell : short ? muted : solidSell} text-sm font-bold inline-flex items-center justify-center gap-1.5 transition ${dim}`}
        >
          {off ? <Lock className="h-3.5 w-3.5" /> : <ArrowDownRight className="h-4 w-4" />} {sellLabel}
        </button>
      )}
    </div>
  );
}

/** Position badge for a card header. `qty` is signed; zero renders nothing. */
function PosBadge({ qty, big }: { qty: number; big?: boolean }) {
  if (!qty) return null;
  const short = qty < 0;
  const size = Math.abs(qty);
  const cls = big
    ? "rounded-md text-[11px] font-bold px-2 py-0.5"
    : "rounded text-[9px] font-bold px-1.5 py-0.5";
  return (
    <span className={`${cls} ${short ? "bg-bear/15 text-bear" : "bg-info/15 text-info"}`}>
      {short ? "SHORT" : "HOLDING"} {size}
    </span>
  );
}

interface TradeCardProps {
  a: TsAlert;
  now?: number;
  owned: number;
  /** One entry per desk holding this symbol. */
  pos?: WithBroker<Position>[];
  onBuy: () => void;
  onSell: () => void;
}

// "Your position" strip shown on any card whose symbol you actually hold:
// YOUR average cost + live P&L, alongside the engine's levels.
function YourPosition({ pos }: { pos?: WithBroker<Position>[] }) {
  if (!pos?.length) return null;
  // One line per desk. The same stock can be held at both firms at different
  // average costs, and a single merged line would invent an average nobody
  // paid — and hide which desk a close would act on.
  return (
    <div className="space-y-1">
      {pos.map((p) => {
        const up = (p.pnl ?? 0) >= 0;
        return (
          <div
            key={`${p.broker}:${p.conid}`}
            className="flex items-center gap-2 rounded-lg bg-info/10 border border-info/20 px-2.5 py-1.5 text-[11px]"
          >
            <BrokerBadge broker={p.broker} />
            <span className="text-info font-semibold">
              {p.quantity < 0 ? "Short" : "Long"} <span className="num">{Math.abs(p.quantity)}</span> · avg ${fmtMoney(p.entryPrice)}
            </span>
            <span className={`ml-auto num font-semibold ${up ? "text-bull" : "text-bear"}`}>
              {up ? "+" : ""}${fmtMoney(p.pnl ?? 0)} ({pct(p.pnlPct)})
            </span>
          </div>
        );
      })}
    </div>
  );
}

function BestTrade({ a, now, owned, pos, onBuy, onSell }: TradeCardProps) {
  const side = alertSide(a);
  return (
    <div className="rounded-2xl glass p-5 relative overflow-hidden">
      <div className={`absolute -top-16 -right-10 h-48 w-48 rounded-full ${side === "SHORT" ? "bg-bear/10" : "bg-bull/10"} blur-3xl`} />
      <div className="flex items-center gap-2 mb-4">
        <Trophy className="h-4 w-4 text-warn" />
        <span className="text-[11px] font-bold uppercase tracking-[0.16em] text-warn">Best Trade of the Moment</span>
      </div>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <Link to="/stock/$symbol" params={{ symbol: a.symbol }} className="text-2xl font-bold hover:text-primary transition" title="Open chart">
              {a.symbol}
            </Link>
            {/* Setup direction. Distinct from PosBadge, which always carries a size ("SHORT 100" = you hold a short). */}
            {side === "SHORT" && <span title="Short setup — sell first, buy back lower" className="rounded-md bg-bear/15 text-bear text-[11px] font-bold px-2 py-0.5">SHORT</span>}
            <span className="rounded-md bg-primary/15 text-primary text-[11px] font-bold px-2 py-0.5">Score {Math.round(a.score)}</span>
            <PosBadge qty={owned} big />
            <span className="text-[11px] text-muted-foreground">{a.timeframe}</span>
            {now != null && <span className="text-sm num text-muted-foreground">Now {money(now)}</span>}
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {(a.reasons ?? []).slice(0, 4).map((r, i) => (
              <span key={i} className="text-[11px] rounded-md bg-surface-2 px-2 py-0.5 text-muted-foreground">{r}</span>
            ))}
          </div>
          {a.news?.headline && (
            <div className="mt-3 flex items-start gap-2 text-xs">
              <Newspaper className="h-3.5 w-3.5 mt-0.5 text-muted-foreground shrink-0" />
              <div>
                <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold mr-1.5 ${sentimentColor(a.news.sentiment)}`}>{a.news.sentiment}</span>
                <span className="text-muted-foreground">{a.news.headline}</span>
                <span className="text-[10px] text-muted-foreground/70"> · {a.news.source}</span>
              </div>
            </div>
          )}
        </div>
        <div className="flex flex-col items-stretch gap-3 w-full sm:w-auto sm:min-w-[280px]">
          {/* The engine's pcts are signed per side and shown as-is: a short's
              Target reads "-1.20%" in green (it is the profit) and its Stop
              "+1.65%" in red. No arithmetic here. */}
          <div className="flex gap-2">
            <Level label="Entry" value={a.entry} tone="info" />
            <Level label="Target" value={a.target} sub={pct(a.targetPct)} tone="bull" />
            <Level label="Stop" value={a.stop} sub={pct(a.stopPct)} tone="bear" />
          </div>
          <LevelBar entry={a.entry} target={a.target} stop={a.stop} now={now} side={side} />
          <YourPosition pos={pos} />
          <TradeButtons qty={owned} onBuy={onBuy} onSell={onSell} tall side={side} />
        </div>
      </div>
    </div>
  );
}

function AlertCard({ a, now, owned, pos, onBuy, onSell }: TradeCardProps) {
  const side = alertSide(a);
  return (
    <div className="rounded-2xl glass p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Link to="/stock/$symbol" params={{ symbol: a.symbol }} className="text-lg font-bold hover:text-primary transition" title="Open chart">
            {a.symbol}
          </Link>
          {/* Setup direction. Distinct from PosBadge, which always carries a size ("SHORT 100" = you hold a short). */}
          {side === "SHORT" && <span title="Short setup — sell first, buy back lower" className="rounded bg-bear/15 text-bear text-[9px] font-bold px-1.5 py-0.5">SHORT</span>}
          <PosBadge qty={owned} />
          <span className="text-[10px] text-muted-foreground">{a.timeframe}</span>
        </div>
        <span className="rounded-md bg-primary/15 text-primary text-[10px] font-bold px-1.5 py-0.5">Score {Math.round(a.score)}</span>
      </div>

      {/* Signed pcts straight from the engine (see BestTrade). */}
      <div className="flex gap-2">
        <Level label="Entry" value={a.entry} tone="info" />
        <Level label="Target" value={a.target} sub={pct(a.targetPct)} tone="bull" />
        <Level label="Stop" value={a.stop} sub={pct(a.stopPct)} tone="bear" />
      </div>

      <LevelBar entry={a.entry} target={a.target} stop={a.stop} now={now} side={side} />

      <YourPosition pos={pos} />

      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
        <span>R/R {a.riskReward?.toFixed(1)} · RSI {Math.round(a.rsi)} · Vol {a.relVol?.toFixed(1)}x</span>
        {now != null && <span className="num">Now {money(now)}</span>}
      </div>
      {side === "SHORT" && owned > 0 && (
        <div className="text-[11px] text-warn">You hold {owned} long — Sell closes that position; the short setup needs you flat first.</div>
      )}

      {a.reasons?.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {a.reasons.slice(0, 3).map((r, i) => (
            <span key={i} className="text-[10px] rounded bg-surface-2 px-1.5 py-0.5 text-muted-foreground">{r}</span>
          ))}
        </div>
      )}

      {a.news?.headline && (
        <div className="flex items-start gap-1.5 text-[11px]">
          <span className={`rounded px-1.5 py-0.5 text-[9px] font-bold shrink-0 ${sentimentColor(a.news.sentiment)}`}>{a.news.sentiment}</span>
          <span className="text-muted-foreground line-clamp-2">{a.news.headline}</span>
        </div>
      )}

      <TradeButtons qty={owned} onBuy={onBuy} onSell={onSell} side={side} />
    </div>
  );
}

function RealityCheck({ b, stats, closed }: { b: TsBacktest; stats?: { wins: number; losses: number; scratches: number }; closed: TsAlert[] }) {
  const cells = [
    { k: "Win Rate", v: `${b.winRate?.toFixed(1)}%`, c: "text-info" },
    { k: "Profit Factor", v: b.profitFactor?.toFixed(2), c: b.profitFactor >= 1 ? "text-bull" : "text-bear" },
    { k: "Avg Win", v: `${b.avgWinR?.toFixed(2)}R`, c: "text-bull" },
    { k: "Avg Loss", v: `${b.avgLossR?.toFixed(2)}R`, c: "text-bear" },
    { k: "Total Return", v: pct(b.totalReturnPct), c: b.totalReturnPct >= 0 ? "text-bull" : "text-bear" },
    { k: "Max Drawdown", v: `-${b.maxDrawdownPct?.toFixed(1)}%`, c: "text-bear" },
    { k: "Max Consec Losses", v: String(b.maxConsecLosses), c: "text-warn" },
    { k: "Backtest Trades", v: String(b.trades), c: "text-muted-foreground" },
  ];
  return (
    <section className="rounded-2xl glass p-5">
      <div className="flex items-center justify-between mb-1">
        <div className="text-sm font-semibold flex items-center gap-2"><Gauge className="h-4 w-4 text-warn" /> Strategy Reality Check</div>
        {stats && <div className="text-[11px] text-muted-foreground">Today: <span className="text-bull">{stats.wins}W</span> · <span className="text-bear">{stats.losses}L</span> · {stats.scratches} scratch</div>}
      </div>
      <p className="text-[11px] text-muted-foreground mb-4">Honest, backtested on {b.symbols} symbols over {b.trades} trades. Risk {b.riskPerTrade}% per trade. Past performance ≠ future results.</p>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        {cells.map((c) => (
          <div key={c.k} className="rounded-lg hairline bg-surface-1 p-3">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{c.k}</div>
            <div className={`text-lg font-bold num mt-1 ${c.c}`}>{c.v}</div>
          </div>
        ))}
      </div>

      {closed.length > 0 && (
        <div className="mt-4">
          <div className="text-[11px] uppercase tracking-wider text-muted-foreground mb-2">Recently Closed</div>
          <div className="space-y-1.5">
            {closed.slice(0, 6).map((c) => {
              // resultPct is sign-correct on both sides (the engine flips it for
              // shorts), so "profit >= 0" is the win test whichever way it went.
              const win = (c.resultPct ?? 0) >= 0;
              return (
                <div key={c.id} className="flex items-center justify-between rounded-lg hairline bg-surface-1 px-3 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold">{c.symbol}</span>
                    <span className="text-[10px] text-muted-foreground">{c.status}</span>
                    {alertSide(c) === "SHORT" && <span className="text-[9px] font-bold text-bear">SHORT</span>}
                  </div>
                  <div className="flex items-center gap-3 num">
                    <span className="text-muted-foreground">{money(c.entry)} → {money(c.closePrice ?? 0)}</span>
                    <span className={`font-semibold ${win ? "text-bull" : "text-bear"}`}>{pct(c.resultPct ?? 0)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
