import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, BarChart3, Loader2, Trophy, TrendingDown } from "lucide-react";
import { Bar, BarChart, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { Position, Trade } from "@/lib/api/broker";
import { deskUnread, loadDesks } from "@/lib/trade-store";
import { dayKey, dayLabel, summarizeDesk } from "@/lib/pnl";
import { useLivePrices, repriced } from "@/hooks/use-live-prices";
import { fmtMoney } from "@/lib/market-data";
import { BROKERS, brokerInfo, type BrokerId } from "@/lib/broker";
import { etClock } from "@/lib/session";
import { BrokerBadge } from "@/components/BrokerBadge";

export const Route = createFileRoute("/_app/analysis")({
  head: () => ({ meta: [{ title: "Analysis · NOVA" }, { name: "description", content: "Where your profit and loss actually came from." }] }),
  component: Analysis,
});

const BULL = "var(--bull)";
const BEAR = "var(--bear)";

// To the cent first, so that a rounding crumb below zero is not printed as "−$0.00".
const cents = (n: number) => Math.round(n * 100) / 100 || 0;
const signed = (n: number) => `${cents(n) >= 0 ? "+" : "−"}$${fmtMoney(Math.abs(cents(n)))}`;

// Every desk, like the rest of the app: "where did the money come from" spans
// both accounts, and each row says which one it belongs to.
const DESKS: readonly BrokerId[] = BROKERS.map((b) => b.id);
const short = (b: BrokerId) => brokerInfo(b).short;

/** One desk's realized figures, kept apart so a total can always be taken to pieces. */
interface DeskFigures {
  broker: BrokerId;
  /** After costs, over everything the history holds. */
  total: number;
  /** After costs, today (US/Eastern). */
  today: number;
  /** When this desk's history starts, for the label. */
  firstMs: number | null;
  /** What the broker itself says it realized today, where it says. */
  own: number | null;
  /** Nothing could be read from this desk at all: its figures are unknown, not zero. */
  unread: boolean;
}

const shortDate = (ms: number) =>
  new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });

type DeskTrade = Trade & { broker: BrokerId };
type DeskPosition = Position & { broker: BrokerId };
interface SymbolRow {
  symbol: string;
  realized: number;
  qtyClosed: number;
  trips: number;
  wins: number;
  losses: number;
  desks: BrokerId[];
}

function Analysis() {
  const deskNames = DESKS.map(short).join(" + ");
  const many = DESKS.length > 1;

  const { data, isError, error } = useQuery({
    // Full archived history (our DB) + each broker's live window — not just 7 days.
    // The Combined page reads through the same query, so the two always agree.
    queryKey: ["desks-pnl"],
    queryFn: loadDesks,
    refetchInterval: 15_000, // provisional fills make fresh trades visible in seconds
  });
  const desks = data ?? [];
  // No figure is printed until there is an answer to print. A page that is
  // still asking, or could not ask, has made no "+$0.00" and must not show one.
  const ready = data !== undefined && !isError;
  const todayKey = dayKey(Date.now());
  // A broker's own figure for "today" is set beside ours only while the two
  // can mean the same day. Ours is the New York calendar day. IBKR dates a
  // fill made after 8 PM New York to the NEXT day — its night session opens
  // the following trading day — and the hour at which its daily figure starts
  // over has not been observed. So from 8 PM until midnight New York the
  // figure is left off, rather than set against a day it may have left.
  const ownComparable = etClock().mins < 20 * 60;
  const figures: DeskFigures[] = [];

  // Each broker is walked on its own: a buy at one firm and a sell at the other
  // are two open positions, not a round trip. Only the results are added up.
  //
  // Every realized figure below is AFTER commissions and fees — what the trade
  // made once it was paid for, which is the number each broker shows. `gross`
  // and `costs` are kept beside it so the page can say how it got there.
  const bySymbol = new Map<string, SymbolRow>();
  const dayTotals = new Map<string, number>();
  const dayStamp = new Map<string, number>();
  const mismatched: string[] = [];
  let wins = 0;
  let losses = 0;
  let realizedGross = 0;
  let realizedCosts = 0;
  for (const d of desks) {
    const desk = summarizeDesk(d.history.trades, d.positions, todayKey);
    const r = desk.realized;
    wins += r.wins;
    losses += r.losses;
    realizedGross += r.gross;
    realizedCosts += r.costs;
    figures.push({
      broker: d.broker,
      total: r.total,
      today: desk.today,
      firstMs: desk.firstMs,
      own: brokerInfo(d.broker).reportsRealizedPnl && ownComparable ? d.ownRealized : null,
      unread: deskUnread(d),
    });
    for (const s of r.symbols) {
      const cur = bySymbol.get(s.symbol) ?? { symbol: s.symbol, realized: 0, qtyClosed: 0, trips: 0, wins: 0, losses: 0, desks: [] };
      cur.realized += s.realized;
      cur.qtyClosed += s.qtyClosed;
      cur.trips += s.trips;
      cur.wins += s.wins;
      cur.losses += s.losses;
      cur.desks.push(d.broker);
      bySymbol.set(s.symbol, cur);
    }
    for (const [k, v] of r.byDayKey) dayTotals.set(k, (dayTotals.get(k) ?? 0) + v);
    for (const t of d.history.trades) {
      const k = dayKey(t.time);
      if (!dayStamp.has(k)) dayStamp.set(k, t.time);
    }

    // Does the fill history account for the position actually held? See
    // summarizeDesk. A broker whose positions could not be read cannot be
    // checked at all, and says so in the banner below instead.
    for (const sym of desk.mismatched) mismatched.push(many ? `${sym} (${short(d.broker)})` : sym);
  }
  const symbols = [...bySymbol.values()].sort((a, b) => b.realized - a.realized);
  const daily = [...dayTotals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, pnl]) => ({ label: dayStamp.has(k) ? dayLabel(dayStamp.get(k)!) : k.slice(5), pnl: Number(pnl.toFixed(2)) }));
  const realizedTotal = symbols.reduce((a, s) => a + s.realized, 0);

  // A desk that could not be read contributes nothing, which makes any total a
  // guess. Name it rather than let a one-broker number pass for both.
  //
  // Which side failed matters, because what is left is different: with no
  // session the saved history is all there is; with no saved history the
  // broker's own window is (a week at IBKR, two years at E*TRADE).
  const missing = desks.flatMap((d) => {
    const h = d.history;
    if (deskUnread(d))
      return [`${short(d.broker)} — could not be read at all (${h.error ?? "no session, no saved history"}). Nothing from it is counted on this page. Reconnect it and this page adds it in.`];
    if (!h.liveOk)
      return [`${short(d.broker)} — ${h.error ?? "no session"}. Its saved history is still counted, but today's fills and open positions are not. Reconnect it and this page adds them in.`];
    if (!h.archiveOk)
      return [`${short(d.broker)} — its saved history could not be read (${h.error ?? "archive unavailable"}). What ${short(d.broker)} itself still reports is counted; anything older than that is not.`];
    if (d.positions === null) return [`${short(d.broker)} — open positions could not be read.`];
    return [];
  });

  // Fills that were read but could not be saved take nothing off this page
  // today. They will, once the broker stops returning them.
  const unsaved = desks.flatMap((d) =>
    d.history.saveError ? [`${short(d.broker)}'s fills could not be saved to the history (${d.history.saveError}).`] : [],
  );

  const trades: DeskTrade[] = desks.flatMap((d) => d.history.trades.map((t) => ({ ...t, broker: d.broker })));
  // What is open is priced the way the Positions page prices it: from the
  // live price, not from the broker's own mark. That mark is cached for up to
  // a minute and goes stale in the thin book outside regular hours, which is
  // when this account trades. 23 Dec 2026, 09:04 ET: 212 MP read -$51.94 on
  // the broker's mark, eleven seconds before they were sold $30.74 above cost.
  // (Shares only: an option row carries its underlying's ticker.)
  const held: DeskPosition[] = desks.flatMap((d) => (d.positions ?? []).map((p) => ({ ...p, broker: d.broker })));
  const { livePrice } = useLivePrices(
    [...new Set(held.filter((p) => p.quantity !== 0 && p.assetClass === "STK").map((p) => p.symbol))],
    "analysis",
  );
  const positions: DeskPosition[] = held.map((p) => (p.assetClass === "STK" ? repriced(p, livePrice(p.symbol)) : p));

  // Everything paid on every fill, open positions included — so this is not
  // the same figure as `realizedCosts`, which is only what closed quantity cost.
  const commissions = trades.reduce((a, t) => a + Math.abs(t.commission || 0), 0);
  const unrealized = positions.reduce((a, p) => a + (p.pnl || 0), 0);
  const trips = wins + losses;
  const winRate = trips > 0 ? (wins / trips) * 100 : null;
  const best = symbols[0];
  const worst = symbols.length > 1 ? symbols[symbols.length - 1] : null;

  // ---- Today only ----
  const todayTrades = trades.filter((t) => dayKey(t.time) === todayKey).sort((a, b) => b.time - a.time);
  const todayBuys = todayTrades.filter((t) => t.side === "BUY").length;
  const todayCommission = todayTrades.reduce((a, t) => a + Math.abs(t.commission || 0), 0);
  const todayGross = todayTrades.reduce((a, t) => a + Math.abs(t.netAmount || t.price * t.quantity), 0);
  const todayRealized = dayTotals.get(todayKey) ?? 0;
  // Fills known from the order list alone (see provisionalFills): the trade is
  // real, but its commission has not arrived, so the day reads a little high.
  const isPending = (t: Trade) => t.orderRef === "provisional";
  const todayPending = todayTrades.filter(isPending).length;

  const maxAbsSym = Math.max(1, ...symbols.map((s) => Math.abs(s.realized)));
  const maxAbsPos = Math.max(1, ...positions.map((p) => Math.abs(p.pnl || 0)));

  // A figure that adds two desks cannot carry one date: their histories start
  // on different days, and the earlier date would be claimed for both. Each
  // desk's own date is on its chip at the top. With one desk, its date.
  const firstTradeMs = trades.reduce((a, t) => (t.time > 0 && t.time < a ? t.time : a), Infinity);
  const sinceLabel = !many && Number.isFinite(firstTradeMs) ? `since ${shortDate(firstTradeMs)}` : "to date";

  const deskTag = (broker: BrokerId) => (many ? <BrokerBadge broker={broker} className="ml-1.5 align-middle" /> : null);

  return (
    <div className="p-6 space-y-5">
      {ready && mismatched.length > 0 && (
        <div className="rounded-2xl p-4 bg-warn/10 border border-warn/30 flex items-start gap-3">
          <AlertTriangle className="h-4 w-4 text-warn shrink-0 mt-0.5" />
          <div className="text-[11.5px] leading-snug">
            <span className="font-semibold">These figures are not reliable right now.</span>{" "}
            <span className="text-muted-foreground">
              Walking the fills for{" "}
              <span className="font-semibold text-foreground">{mismatched.join(", ")}</span> ends on a
              position {many ? "the broker" : deskNames} does not report holding, which means the history here
              does not reach back to where those positions were opened. Without the opening fills
              there is no cost basis, so the realized numbers for those symbols are wrong rather
              than merely incomplete — and so is every total here that includes them.
            </span>
          </div>
        </div>
      )}
      {ready && missing.length > 0 && (
        <div className="rounded-2xl p-4 bg-warn/10 border border-warn/30 flex items-start gap-3">
          <AlertTriangle className="h-4 w-4 text-warn shrink-0 mt-0.5" />
          <div className="text-[11.5px] leading-snug">
            <span className="font-semibold">Not everything could be read.</span>{" "}
            <span className="text-muted-foreground">{missing.join(" ")}</span>
          </div>
        </div>
      )}
      {ready && unsaved.length > 0 && (
        <p className="text-[11px] text-muted-foreground">
          {unsaved.join(" ")} Nothing is missing from this page because of it — but a broker only keeps its
          fills for so long, and what is not saved by then is gone from here too.
        </p>
      )}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <BarChart3 className="h-5 w-5 text-info" /> P&L Analysis
          </h1>
          <p className="text-sm text-muted-foreground">
            Where your profit and loss actually came from — every closed round trip the brokers and the saved history hold, plus your open positions
            {many ? `, ${deskNames} together.` : ` at ${deskNames}.`}
          </p>
        </div>
        {/* Per-desk realized, so the combined figures can always be taken apart:
            today, the whole history, and — where the broker publishes one —
            its own figure for today, to check ours against. */}
        {ready && figures.length > 0 && (
          <div className="flex flex-wrap items-stretch gap-2 w-full sm:w-auto">
            {figures.map((d) => (
              <div key={d.broker} className="flex-1 sm:flex-none rounded-xl glass px-3 py-2.5">
                <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                  <BrokerBadge broker={d.broker} /> realized today
                </div>
                <div className={`text-sm font-semibold num ${d.unread ? "" : d.today >= 0 ? "text-bull" : "text-bear"}`}>{d.unread ? "—" : signed(d.today)}</div>
                <div className="text-[10px] text-muted-foreground mt-0.5">
                  {d.unread ? (
                    "could not be read"
                  ) : (
                    <>
                      {d.firstMs !== null ? `since ${shortDate(d.firstMs)}` : "to date"}{" "}
                      <span className={`num font-semibold whitespace-nowrap ${d.total >= 0 ? "text-bull" : "text-bear"}`}>{signed(d.total)}</span>
                    </>
                  )}
                </div>
                {d.own !== null && (
                  <div className="text-[10px] text-muted-foreground">
                    {short(d.broker)}'s own figure{" "}
                    <span className="num font-semibold text-foreground whitespace-nowrap">{signed(d.own)}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {isError ? (
        <div className="rounded-2xl glass p-10 text-center text-sm">
          <AlertTriangle className="h-6 w-6 text-warn mx-auto mb-3" />
          <div className="font-semibold mb-1">Could not load executions from {deskNames}</div>
          <div className="text-muted-foreground text-xs">{(error as Error)?.message}</div>
        </div>
      ) : !ready ? (
        <div className="flex flex-col items-center gap-3 py-16 text-xs text-muted-foreground">
          <Loader2 className="h-6 w-6 animate-spin text-primary" />
          Reading {deskNames}…
        </div>
      ) : (
        <>
          {/* ---- TODAY'S SESSION — same-day only ---- */}
          <section className="rounded-2xl glass p-5 border border-info/20">
            <div className="flex items-center justify-between mb-3">
              <div className="text-sm font-semibold flex items-center gap-2">
                <BarChart3 className="h-4 w-4 text-info" /> Today's Session
              </div>
              <span className="text-[11px] text-muted-foreground">{new Date().toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "America/New_York" })} · US market day</span>
            </div>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
              <Tile label="Trades today" value={String(todayTrades.length)} tone="muted" sub={`${todayBuys} buys · ${todayTrades.length - todayBuys} sells`} />
              <Tile
                label="Realized P&L today"
                value={signed(todayRealized)}
                tone={todayRealized >= 0 ? "bull" : "bear"}
                sub={many ? `${figures.map((d) => `${short(d.broker)} ${d.unread ? "—" : signed(d.today)}`).join(" · ")} · after costs` : "closed round-trips, after costs"}
              />
              <Tile label="Commissions & fees today" value={`$${fmtMoney(todayCommission)}`} tone="muted" sub={`deducted by ${deskNames}`} />
              <Tile label="Gross traded today" value={`$${fmtMoney(todayGross, 0)}`} tone="muted" sub="buy + sell value" />
            </div>
            {todayPending > 0 && (
              <p className="text-[11px] text-muted-foreground -mt-1 mb-3">
                {todayPending === 1 ? "One of today's fills is" : `${todayPending} of today's fills are`} known from the order
                list only — the broker has not reported {todayPending === 1 ? "its" : "their"} commission yet, so today's
                realized reads a little high until it does, usually within a few minutes.
              </p>
            )}
            {todayTrades.length === 0 ? (
              <div className="text-center text-xs text-muted-foreground py-3">No executions yet today.</div>
            ) : (
              <div className="overflow-x-auto scrollbar-thin rounded-xl hairline">
                <div className="min-w-[620px]">
                  <div className="grid grid-cols-12 px-3 py-2 text-[10px] uppercase tracking-wider text-muted-foreground hairline-b bg-surface-1/60">
                    <div className="col-span-2">Time</div>
                    <div className="col-span-2">Symbol</div>
                    <div className="col-span-1">Side</div>
                    <div className="col-span-2 text-right">Qty</div>
                    <div className="col-span-2 text-right">Price</div>
                    <div className="col-span-1 text-right">Comm.</div>
                    <div className="col-span-2 text-right">Value</div>
                  </div>
                  {todayTrades.map((t) => (
                    <div key={`${t.broker}:${t.executionId}`} className="grid grid-cols-12 items-center px-3 py-2 hairline-b last:border-0 text-sm">
                      <div className="col-span-2 text-xs text-muted-foreground num whitespace-nowrap">
                        {new Date(t.time).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", timeZone: "America/New_York" })} ET
                      </div>
                      <div className="col-span-2 font-semibold whitespace-nowrap">{t.symbol}{deskTag(t.broker)}</div>
                      <div className="col-span-1">
                        <span className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded ${t.side === "BUY" ? "bg-bull/15 text-bull" : "bg-bear/15 text-bear"}`}>{t.side}</span>
                      </div>
                      <div className="col-span-2 text-right num">{t.quantity}</div>
                      <div className="col-span-2 text-right num whitespace-nowrap">${fmtMoney(t.price)}</div>
                      <div className="col-span-1 text-right num text-warn whitespace-nowrap">{isPending(t) ? "…" : `$${fmtMoney(Math.abs(t.commission || 0))}`}</div>
                      <div className="col-span-2 text-right num text-muted-foreground whitespace-nowrap">${fmtMoney(Math.abs(t.netAmount || t.price * t.quantity), 0)}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* ---- Stat tiles (all-time archive) ---- */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <Tile label={`Realized P&L (${sinceLabel})`} value={signed(realizedTotal)} tone={realizedTotal >= 0 ? "bull" : "bear"} sub={`${trips} trips · ${signed(realizedGross)} before $${fmtMoney(realizedCosts)} of costs`} />
            <Tile label="Unrealized P&L (open)" value={signed(unrealized)} tone={unrealized >= 0 ? "bull" : "bear"} sub={`${positions.length} open position${positions.length === 1 ? "" : "s"}`} />
            <Tile label="Win rate" value={winRate != null ? `${winRate.toFixed(0)}%` : "—"} tone={winRate != null && winRate >= 50 ? "bull" : "muted"} sub={trips > 0 ? `${wins}W · ${losses}L` : "no closed trades yet"} />
            <Tile label={`Commissions & fees (${sinceLabel})`} value={`$${fmtMoney(commissions)}`} tone="muted" sub={`deducted by ${deskNames}, on every fill`} />
          </div>

          {/* ---- Biggest winner / loser ---- */}
          {(best || worst) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {best && best.realized > 0 && (
                <div className="rounded-2xl glass p-4 flex items-center gap-3">
                  <div className="h-9 w-9 rounded-lg bg-bull/15 grid place-items-center"><Trophy className="h-4 w-4 text-bull" /></div>
                  <div>
                    <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Best stock ({sinceLabel})</div>
                    <div className="text-sm font-semibold">{best.symbol} <span className="num text-bull">{signed(best.realized)}</span></div>
                  </div>
                </div>
              )}
              {worst && worst.realized < 0 && (
                <div className="rounded-2xl glass p-4 flex items-center gap-3">
                  <div className="h-9 w-9 rounded-lg bg-bear/15 grid place-items-center"><TrendingDown className="h-4 w-4 text-bear" /></div>
                  <div>
                    <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Worst stock ({sinceLabel})</div>
                    <div className="text-sm font-semibold">{worst.symbol} <span className="num text-bear">{signed(worst.realized)}</span></div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ---- Daily realized P&L ---- */}
          {daily.length > 0 && (
            <div className="rounded-2xl glass p-5">
              <div className="text-sm font-semibold mb-1">Daily Realized P&L</div>
              <p className="text-[11px] text-muted-foreground mb-3">Green above the line = profitable day, red below = losing day. Each day is after commissions and fees.</p>
              <div className="h-[220px]">
                <ResponsiveContainer>
                  <BarChart data={daily} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                    <XAxis dataKey="label" tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} />
                    <YAxis tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} width={56} tickFormatter={(v) => `$${v}`} />
                    <Tooltip
                      cursor={{ fill: "var(--grid)" }}
                      contentStyle={{ background: "var(--popover)", color: "var(--popover-foreground)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 11 }}
                      formatter={(v: any) => [signed(Number(v)), "Realized P&L"]}
                    />
                    <ReferenceLine y={0} stroke="var(--line-strong)" />
                    <Bar dataKey="pnl" radius={3} maxBarSize={48}>
                      {daily.map((d, i) => (
                        <Cell key={i} fill={d.pnl >= 0 ? BULL : BEAR} fillOpacity={0.85} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}

          {/* ---- Realized P&L per symbol ---- */}
          <div className="rounded-2xl glass p-5">
            <div className="text-sm font-semibold mb-1">Realized P&L by Stock</div>
            <p className="text-[11px] text-muted-foreground mb-3">What was both opened and closed inside the history, stock by stock. Each figure is after commissions and fees.</p>
            {symbols.length === 0 ? (
              <div className="py-8 text-center text-muted-foreground text-sm">No closed round-trips yet.</div>
            ) : (
              <div className="space-y-1.5">
                {symbols.map((s) => {
                  const upSym = s.realized >= 0;
                  const w = Math.max(3, (Math.abs(s.realized) / maxAbsSym) * 100);
                  return (
                    <div key={s.symbol} className="flex items-center gap-3 rounded-lg hairline bg-surface-1 px-3 py-2">
                      <Link to="/stock/$symbol" params={{ symbol: s.symbol }} className="w-16 shrink-0 text-sm font-semibold hover:text-primary transition">{s.symbol}</Link>
                      <div className="flex-1 min-w-0">
                        <div className="h-2 rounded-full bg-surface-2 overflow-hidden">
                          <div className="h-full rounded-full" style={{ width: `${w}%`, background: upSym ? BULL : BEAR, opacity: 0.85 }} />
                        </div>
                        <div className="text-[10px] text-muted-foreground mt-0.5">{s.trips} trip{s.trips === 1 ? "" : "s"} · {s.qtyClosed} sh · {s.wins}W/{s.losses}L{many && s.desks.map((b) => <span key={b}>{deskTag(b)}</span>)}</div>
                      </div>
                      <div className={`w-24 shrink-0 text-right num text-sm font-semibold ${upSym ? "text-bull" : "text-bear"}`}>{signed(s.realized)}</div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* ---- Open positions (unrealized) ---- */}
          <div className="rounded-2xl glass p-5">
            <div className="text-sm font-semibold mb-1">Open Positions — Unrealized P&L</div>
            <p className="text-[11px] text-muted-foreground mb-3">Open at {deskNames}, at the live price — about what you'd realize if you closed now.</p>
            {positions.length === 0 ? (
              <div className="py-8 text-center text-muted-foreground text-sm">No open positions.</div>
            ) : (
              <div className="space-y-1.5">
                {[...positions].sort((a, b) => (b.pnl || 0) - (a.pnl || 0)).map((p) => {
                  const upPos = (p.pnl || 0) >= 0;
                  const w = Math.max(3, (Math.abs(p.pnl || 0) / maxAbsPos) * 100);
                  return (
                    <div key={`${p.broker}:${p.conid}:${p.symbol}`} className="flex items-center gap-3 rounded-lg hairline bg-surface-1 px-3 py-2">
                      <Link to="/stock/$symbol" params={{ symbol: p.symbol }} className="w-16 shrink-0 text-sm font-semibold hover:text-primary transition">{p.symbol}</Link>
                      <div className="flex-1 min-w-0">
                        <div className="h-2 rounded-full bg-surface-2 overflow-hidden">
                          <div className="h-full rounded-full" style={{ width: `${w}%`, background: upPos ? BULL : BEAR, opacity: 0.85 }} />
                        </div>
                        <div className="text-[10px] text-muted-foreground mt-0.5">
                          {p.quantity} sh · ${fmtMoney(p.entryPrice)} → ${fmtMoney(p.currentPrice)} · {p.side}{deskTag(p.broker)}
                        </div>
                      </div>
                      <div className={`w-24 shrink-0 text-right num text-sm font-semibold ${upPos ? "text-bull" : "text-bear"}`}>{signed(p.pnl || 0)}</div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* ---- How the realized figures are made ---- */}
          <p className="text-[11px] text-muted-foreground">
            Realized is what a trade made after its commissions and fees, matched against the position's average
            cost, and each broker is worked out on its own. That is how IBKR reports it; E*TRADE's own gain and
            loss report can divide the same total differently between days. A sale with no earlier purchase in
            the history is read as a short sale, so a history that begins partway through a position gives wrong
            figures for that stock — the warning at the top of this page appears when what the fills leave over
            does not match what the broker holds.
          </p>
        </>
      )}
    </div>
  );
}

function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone: "bull" | "bear" | "muted" }) {
  const cls = tone === "bull" ? "text-bull" : tone === "bear" ? "text-bear" : "text-foreground";
  return (
    <div className="rounded-xl glass p-4">
      <div className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">{label}</div>
      <div className={`mt-2 text-xl font-semibold num ${cls}`}>{value}</div>
      {sub && <div className="text-[10px] text-muted-foreground mt-0.5">{sub}</div>}
    </div>
  );
}
