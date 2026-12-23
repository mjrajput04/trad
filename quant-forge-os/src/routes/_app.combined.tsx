// Both desks on one page.
//
// Every other page in here shows the broker you have selected, which is right
// for trading and useless for the one question that spans them: what has this
// money done in total. Two accounts at two firms, so the only way to answer it
// is to read both and add them up.
//
// Two rules this page lives by.
//
// A total built from one broker because the other had no session is not a
// smaller total, it is a wrong one. So each side reports whether it could be
// read, and the combined figure refuses to call itself complete when it could
// not be.
//
// And "what did I make" has two answers that must not be mistaken for each
// other: today, and since the history began. This page used to show only the
// second. On 23 Dec 2026 E*TRADE made +3,762.18 on the day and its card said
// "Realized −2,377.76", which is true of the five weeks behind it and reads as
// a mistake to someone who has just had a good morning. Both are shown, each
// under its own name.

import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Building2, Layers, Loader2, Scale, TrendingUp } from "lucide-react";
import { Bar, BarChart, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { deskUnread, loadDesks } from "@/lib/trade-store";
import { dayKey, dayLabel, summarizeDesk } from "@/lib/pnl";
import { brokerInfo, type BrokerId } from "@/lib/broker";
import { fmtMoney } from "@/lib/market-data";
import { etClock } from "@/lib/session";
import { useLivePrices, repriced } from "@/hooks/use-live-prices";

export const Route = createFileRoute("/_app/combined")({
  head: () => ({
    meta: [
      { title: "Combined P&L · NOVA" },
      { name: "description", content: "Every broker's profit and loss in one total." },
    ],
  }),
  component: Combined,
});

const BULL = "var(--bull)";
const BEAR = "var(--bear)";
// To the cent first, so that a rounding crumb below zero is not printed as "−$0.00".
const cents = (n: number) => Math.round(n * 100) / 100 || 0;
const signed = (n: number) => `${cents(n) >= 0 ? "+" : "−"}$${fmtMoney(Math.abs(cents(n)))}`;
const tone = (n: number) => (cents(n) >= 0 ? "text-bull" : "text-bear");
const shortDate = (ms: number) =>
  new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });

interface Side {
  broker: BrokerId;
  name: string;
  short: string;
  /** After costs, over everything the history holds. */
  realized: number;
  /** After costs, today (New York). */
  today: number;
  /** When this desk's history starts. */
  firstMs: number | null;
  /** null, not 0: "we could not ask" and "nothing open" are different answers. */
  unrealized: number | null;
  trips: number;
  wins: number;
  losses: number;
  symbols: Array<{ symbol: string; realized: number; trips: number }>;
  /** Realized P&L per ET day, for the combined chart. */
  byDay: Map<string, number>;
  /** A day key → one timestamp in it, so the chart can label it. */
  dayStamp: Map<string, number>;
  /** Symbols whose fills do not add up to what the broker says is open. */
  mismatched: string[];
  /** Today's fills known from the order list only: their commission is still to come. */
  pending: number;
  /** What the broker itself says it realized today, where it says. */
  own: number | null;
  liveOk: boolean;
  archiveOk: boolean;
  /** Nothing could be read from this desk at all: its figures are unknown, not zero. */
  unread: boolean;
  error: string | null;
}

function Tile({
  label,
  value,
  sub,
  valueTone,
  className,
}: {
  label: string;
  value: string;
  sub?: string;
  valueTone?: string;
  className?: string;
}) {
  return (
    <div className={`rounded-2xl glass hairline p-4 ${className ?? ""}`}>
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={`mt-1 text-xl font-semibold num ${valueTone ?? ""}`}>{value}</div>
      {sub ? <div className="mt-0.5 text-[11px] text-muted-foreground">{sub}</div> : null}
    </div>
  );
}

function Combined() {
  const { data, isLoading, isError, error } = useQuery({
    // The Analysis page reads through the same query, so the two always agree.
    queryKey: ["desks-pnl"],
    queryFn: loadDesks,
    refetchInterval: 15_000,
  });
  const desks = data ?? [];

  // What is open is priced the way the Positions page prices it: from the live
  // price, not from the broker's own mark, which is cached for up to a minute
  // and goes stale in the thin book outside regular hours — when this account
  // trades. (Shares only: an option row carries its underlying's ticker.)
  const held = desks.flatMap((d) => d.positions ?? []);
  const { livePrice } = useLivePrices(
    [...new Set(held.filter((p) => p.quantity !== 0 && p.assetClass === "STK").map((p) => p.symbol))],
    "combined",
  );

  if (isLoading) {
    return (
      <div className="p-10 grid place-items-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="p-6">
        <div className="rounded-2xl glass hairline p-6 flex items-start gap-3">
          <AlertTriangle className="h-5 w-5 text-warn shrink-0 mt-0.5" />
          <div className="text-sm">
            <div className="font-semibold">Could not build the combined view</div>
            <div className="text-xs text-muted-foreground mt-1">
              {(error as any)?.message ?? "Neither broker could be read."}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const todayKey = dayKey(Date.now());
  const todayName = new Date().toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "America/New_York",
  });
  // A broker's own figure for "today" is shown only while it can mean the same
  // day as ours (the New York calendar day): IBKR dates a fill made after 8 PM
  // New York to the next day, and when its daily figure starts over has not
  // been observed. From 8 PM to midnight New York it is left off.
  const ownComparable = etClock().mins < 20 * 60;

  const sides: Side[] = desks.map((d) => {
    const info = brokerInfo(d.broker);
    const desk = summarizeDesk(d.history.trades, d.positions, todayKey);
    const r = desk.realized;

    // The chart needs a timestamp per day as well as the day's total, and
    // computeRealized only hands back labels — so key off the trades again.
    const dayStamp = new Map<string, number>();
    for (const t of d.history.trades) {
      const k = dayKey(t.time);
      if (!dayStamp.has(k)) dayStamp.set(k, t.time);
    }

    return {
      broker: d.broker,
      name: info.name,
      short: info.short,
      realized: r.total,
      today: desk.today,
      firstMs: desk.firstMs,
      unrealized:
        d.positions === null
          ? null
          : d.positions.reduce(
              (a, p) => a + ((p.assetClass === "STK" ? repriced(p, livePrice(p.symbol)) : p).pnl || 0),
              0,
            ),
      trips: r.wins + r.losses,
      wins: r.wins,
      losses: r.losses,
      symbols: r.symbols.map((s) => ({ symbol: s.symbol, realized: s.realized, trips: s.trips })),
      byDay: r.byDayKey,
      dayStamp,
      mismatched: desk.mismatched,
      pending: d.history.trades.filter((t) => t.orderRef === "provisional" && dayKey(t.time) === todayKey).length,
      own: info.reportsRealizedPnl && ownComparable ? d.ownRealized : null,
      liveOk: d.history.liveOk,
      archiveOk: d.history.archiveOk,
      unread: deskUnread(d),
      error: d.history.error,
    };
  });

  const realized = sides.reduce((a, s) => a + s.realized, 0);
  const today = sides.reduce((a, s) => a + s.today, 0);
  const unrealizedKnown = sides.filter((s) => s.unrealized !== null);
  const unrealized = unrealizedKnown.reduce((a, s) => a + (s.unrealized ?? 0), 0);
  const trips = sides.reduce((a, s) => a + s.trips, 0);
  const wins = sides.reduce((a, s) => a + s.wins, 0);
  const winRate = trips > 0 ? (wins / trips) * 100 : null;
  const pending = sides.reduce((a, s) => a + s.pending, 0);
  // Fills that were read but could not be saved take nothing off this page
  // today. They will, once the broker stops returning them.
  const unsaved = desks.flatMap((d) =>
    d.history.saveError
      ? [`${brokerInfo(d.broker).short}'s fills could not be saved to the history (${d.history.saveError}).`]
      : [],
  );

  // A side that could not be read at all contributes nothing and makes the
  // total a guess. Name those plainly rather than letting the number stand.
  const incomplete = sides.filter((s) => !s.liveOk || !s.archiveOk);
  // And a side whose fills do not add up to what it holds: see summarizeDesk.
  const mismatched = sides.flatMap((s) => s.mismatched.map((sym) => `${sym} (${s.short})`));

  // Combined daily P&L: add the brokers together day by day.
  const dayTotals = new Map<string, number>();
  const stamps = new Map<string, number>();
  for (const s of sides) {
    for (const [k, v] of s.byDay) dayTotals.set(k, (dayTotals.get(k) ?? 0) + v);
    for (const [k, t] of s.dayStamp) if (!stamps.has(k)) stamps.set(k, t);
  }
  const daily = [...dayTotals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, pnl]) => ({
      label: stamps.has(k) ? dayLabel(stamps.get(k)!) : k.slice(5),
      pnl: Number(pnl.toFixed(2)),
    }));

  // One merged leaderboard. A symbol traded at both desks gets one row, so the
  // figure is what that name earned you, not what it earned you at one firm.
  const bySymbol = new Map<string, { symbol: string; realized: number; trips: number; desks: Set<string> }>();
  for (const s of sides) {
    for (const sym of s.symbols) {
      const cur =
        bySymbol.get(sym.symbol) ?? { symbol: sym.symbol, realized: 0, trips: 0, desks: new Set<string>() };
      cur.realized += sym.realized;
      cur.trips += sym.trips;
      cur.desks.add(s.short);
      bySymbol.set(sym.symbol, cur);
    }
  }
  const leaderboard = [...bySymbol.values()].sort((a, b) => b.realized - a.realized);

  return (
    <div className="p-6 space-y-5">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <Scale className="h-5 w-5 text-primary" />
          Combined P&amp;L
        </h1>
        <p className="text-sm text-muted-foreground">
          Every broker added together — today, since the history began, and what is still open.
        </p>
      </div>

      {mismatched.length > 0 && (
        <div className="rounded-2xl p-4 bg-warn/10 border border-warn/30 flex items-start gap-3">
          <AlertTriangle className="h-4 w-4 text-warn shrink-0 mt-0.5" />
          <div className="text-[11.5px] leading-snug">
            <span className="font-semibold">These figures are not reliable right now.</span>{" "}
            <span className="text-muted-foreground">
              Walking the fills for{" "}
              <span className="font-semibold text-foreground">{mismatched.join(", ")}</span> ends on a
              position the broker does not report holding, which means the history here does not reach
              back to where those positions were opened. Without the opening fills there is no cost
              basis, so the realized numbers for those symbols are wrong rather than merely incomplete —
              and so is every total here that includes them.
            </span>
          </div>
        </div>
      )}

      {incomplete.length > 0 && (
        <div className="rounded-2xl p-4 bg-warn/10 border border-warn/30 flex items-start gap-3">
          <AlertTriangle className="h-4 w-4 text-warn shrink-0 mt-0.5" />
          <div className="text-[11.5px] leading-snug">
            <span className="font-semibold">This total is not complete.</span>{" "}
            <span className="text-muted-foreground">
              {incomplete
                .map((s) =>
                  s.liveOk
                    ? `${s.short} — its saved history could not be read (${s.error ?? "archive unavailable"}). What ${s.short} itself still reports is counted; anything older than that is not.`
                    : `${s.short} — ${s.error ?? "no session"}. Reconnect it and this page will add it in.`,
                )
                .join(" ")}
            </span>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <Tile
          className="col-span-2 lg:col-span-1"
          label={`Realized today · ${todayName}`}
          value={signed(today)}
          valueTone={tone(today)}
          sub={`${sides.map((s) => `${s.short} ${s.unread ? "—" : signed(s.today)}`).join(" · ")} · after costs`}
        />
        <Tile
          label="Realized to date"
          value={signed(realized)}
          valueTone={tone(realized)}
          sub={`${trips} round trip${trips === 1 ? "" : "s"} · after costs · each broker since its own start, below`}
        />
        <Tile
          label="Open P&L"
          value={unrealizedKnown.length ? signed(unrealized) : "—"}
          valueTone={unrealizedKnown.length ? tone(unrealized) : undefined}
          sub={
            unrealizedKnown.length === sides.length
              ? "at live prices, both brokers"
              : unrealizedKnown.length
                ? `${unrealizedKnown.map((s) => s.short).join(" + ")} only`
                : "no broker could be asked"
          }
        />
        <Tile
          label="Realized + open"
          value={unrealizedKnown.length ? signed(realized + unrealized) : signed(realized)}
          valueTone={tone(realized + unrealized)}
          sub={
            unrealizedKnown.length === sides.length
              ? "to date, closed and still running"
              : unrealizedKnown.length
                ? `to date · open counted at ${unrealizedKnown.map((s) => s.short).join(" + ")} only`
                : "to date · nothing open could be read"
          }
        />
        <Tile
          label="Win rate"
          value={winRate === null ? "—" : `${winRate.toFixed(0)}%`}
          sub={winRate === null ? "no closed trips yet" : `${wins} won · ${trips - wins} lost`}
        />
      </div>

      {pending > 0 && (
        <p className="text-[11px] text-muted-foreground -mt-2">
          {pending === 1 ? "One of today's fills is" : `${pending} of today's fills are`} known from the order
          list only — the broker has not reported {pending === 1 ? "its" : "their"} commission yet, so today
          reads a little high until it does, usually within a few minutes.
        </p>
      )}

      {unsaved.length > 0 && (
        <p className="text-[11px] text-muted-foreground -mt-2">
          {unsaved.join(" ")} Nothing is missing from this page because of it — but a broker only keeps its
          fills for so long, and what is not saved by then is gone from here too.
        </p>
      )}

      {/* ---- per broker ---- */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {sides.map((s) => (
          <div key={s.broker} className="rounded-2xl glass hairline p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Building2 className="h-4 w-4 text-muted-foreground shrink-0" />
                <span className="font-semibold text-sm truncate">{s.name}</span>
              </div>
              {!s.liveOk || !s.archiveOk ? (
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-warn/15 text-warn font-semibold shrink-0">
                  {s.liveOk ? "no saved history" : "not connected"}
                </span>
              ) : (
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-bull/15 text-bull font-semibold shrink-0">
                  read
                </span>
              )}
            </div>

            <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-x-2 gap-y-3">
              <div>
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Today</div>
                <div className={`num text-base font-semibold whitespace-nowrap ${s.unread ? "" : tone(s.today)}`}>{s.unread ? "—" : signed(s.today)}</div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">To date</div>
                <div className={`num text-base font-semibold whitespace-nowrap ${s.unread ? "" : tone(s.realized)}`}>{s.unread ? "—" : signed(s.realized)}</div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Open</div>
                <div
                  className={`num text-base font-semibold whitespace-nowrap ${s.unrealized === null ? "" : tone(s.unrealized)}`}
                >
                  {s.unrealized === null ? "—" : signed(s.unrealized)}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Trips</div>
                <div className="num text-base font-semibold">{s.unread ? "—" : s.trips}</div>
              </div>
            </div>

            <div className="mt-2 text-[10.5px] text-muted-foreground leading-snug">
              {s.unread
                ? "Could not be read — nothing from it is counted in the totals above"
                : s.firstMs !== null
                  ? `To date is since ${shortDate(s.firstMs)}`
                  : "No fills in the history yet"}
              {s.trips > 0 ? ` · ${s.wins} won · ${s.losses} lost` : ""}
              {s.own !== null ? (
                <>
                  {" · "}
                  {s.short}'s own figure for today{" "}
                  <span className="num font-semibold text-foreground whitespace-nowrap">{signed(s.own)}</span>
                </>
              ) : null}
            </div>

            {s.error ? (
              <div className="mt-2 text-[10.5px] text-warn leading-snug">
                {!s.liveOk && !s.unread
                  ? "From the saved history only — anything traded since it was last saved is not here. "
                  : ""}
                {s.error}
              </div>
            ) : s.trips === 0 && !s.unread ? (
              <div className="mt-2 text-[10.5px] text-muted-foreground">
                Nothing has been opened and closed here yet.
              </div>
            ) : null}
          </div>
        ))}
      </div>

      {/* ---- combined daily ---- */}
      {daily.length > 0 && (
        <div className="rounded-2xl glass hairline p-4">
          <div className="flex items-center gap-2 mb-3">
            <TrendingUp className="h-4 w-4 text-primary" />
            <span className="text-sm font-semibold">Realized by day — both brokers</span>
          </div>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={daily}>
                <XAxis dataKey="label" tick={{ fontSize: 10 }} stroke="var(--muted-foreground)" />
                <YAxis tick={{ fontSize: 10 }} stroke="var(--muted-foreground)" width={52} />
                <Tooltip
                  contentStyle={{
                    background: "var(--surface-1)",
                    border: "1px solid var(--border)",
                    borderRadius: 10,
                    fontSize: 11,
                  }}
                  formatter={(v: any) => signed(Number(v))}
                />
                <ReferenceLine y={0} stroke="var(--border)" />
                <Bar dataKey="pnl" radius={[3, 3, 0, 0]}>
                  {daily.map((d, i) => (
                    <Cell key={i} fill={d.pnl >= 0 ? BULL : BEAR} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* ---- merged leaderboard ---- */}
      {leaderboard.length > 0 && (
        <div className="rounded-2xl glass hairline p-4">
          <div className="flex items-center gap-2 mb-3">
            <Layers className="h-4 w-4 text-primary" />
            <span className="text-sm font-semibold">By symbol, to date — across every broker</span>
          </div>
          <div className="grid grid-cols-12 text-[10px] uppercase tracking-wider text-muted-foreground pb-2">
            <div className="col-span-4">Symbol</div>
            <div className="col-span-3">Traded at</div>
            <div className="col-span-2 text-right">Trips</div>
            <div className="col-span-3 text-right">Realized</div>
          </div>
          <div className="space-y-1">
            {leaderboard.map((s) => (
              <div key={s.symbol} className="grid grid-cols-12 items-center text-[12px] py-1.5 border-t border-border/40">
                <div className="col-span-4 font-semibold">{s.symbol}</div>
                <div className="col-span-3 text-[10.5px] text-muted-foreground">
                  {[...s.desks].join(" + ")}
                </div>
                <div className="col-span-2 text-right num text-muted-foreground">{s.trips}</div>
                <div className={`col-span-3 text-right num font-semibold whitespace-nowrap ${tone(s.realized)}`}>
                  {signed(s.realized)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <p className="text-[11px] text-muted-foreground">
        Realized counts quantity that was both opened and closed in what the brokers and the saved
        history hold, matched against the position's average cost and after commissions and fees.
        That is how IBKR reports it; E*TRADE's own gain and loss report can divide the same total
        differently between days. Each broker is worked out on its own and only the results are
        added. A sale with no earlier purchase in the history is read as a short sale, so a history
        that begins partway through a position gives wrong figures for that stock — the warning
        above appears when what the fills leave over does not match what the broker holds. "Today"
        is the New York calendar day; "to date" is everything since each broker's history here
        begins. What is open is valued at the live price.
      </p>
    </div>
  );
}
