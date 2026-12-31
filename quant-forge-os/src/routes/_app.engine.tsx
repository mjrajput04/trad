import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Activity, AlertTriangle, BookOpen, Bot, Landmark, Loader2, Lock, Octagon, Power,
  Radar, TrendingDown, TrendingUp, Wallet, X,
} from "lucide-react";
import { useAuth } from "@/lib/auth-context";
import { isControlAccount } from "@/lib/app-flags";
import { fmtMoney } from "@/lib/market-data";
import {
  closeEngineAuto, getEngineStatus, killEngine, setEngineAuto, setEngineAutoDesk,
  setEngineAutoMargin, setEngineAutoSide,
  type AutoPosition, type AutoStatus, type EngineStatus,
} from "@/lib/api/engine";
import { getAllBalances } from "@/lib/api/multi-broker";
import { BROKERS, brokerInfo, type BrokerId } from "@/lib/broker";
import { BrokerBadge } from "@/components/BrokerBadge";
import { EngineSettings } from "@/components/EngineSettings";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_app/engine")({
  head: () => ({ meta: [{ title: "Auto-Trader · NOVA" }, { name: "robots", content: "noindex" }] }),
  component: EnginePage,
});

const time = (t: number | null | undefined) =>
  t ? new Date(t).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) : "—";

const dayTime = (t: number | null | undefined) =>
  t ? new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";

/** A share price: to the cent, or to four places when the broker filled between cents. */
const px = (n: number | null | undefined) =>
  (n ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

/** A running clock. The status refetches every 2s; elapsed time ticks on its own. */
function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** "2h 13m", "4m 02s", "just now" — how long since `t`. */
function elapsed(t: number | null | undefined, now: number): string {
  if (!t) return "—";
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function EnginePage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const control = isControlAccount(user?.email);

  // Private page: every other account is sent away (the engine API refuses
  // them too, so this is about not showing it, not about security).
  useEffect(() => {
    if (user && !control) navigate({ to: "/alerts", replace: true });
  }, [user, control, navigate]);

  const { data: st, error, isLoading } = useQuery({
    queryKey: ["engine-status"],
    queryFn: getEngineStatus,
    refetchInterval: 2_000,
    enabled: control,
    retry: 1,
  });

  if (!control) return null;

  if (isLoading) {
    return (
      <div className="p-10 grid place-items-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }
  if (error || !st) {
    return (
      <div className="p-6">
        <div className="max-w-lg mx-auto rounded-2xl glass p-8 text-center">
          <AlertTriangle className="h-7 w-7 text-warn mx-auto mb-3" />
          <div className="text-base font-semibold mb-1">Auto-trader not reachable</div>
          <div className="text-xs text-muted-foreground">
            {(error as Error)?.message ?? "No response"}
            {/sign/i.test((error as Error)?.message ?? "")
              ? " The auto-trader itself keeps running on the server."
              : " — the nova-engine service on the server may be stopped."}
          </div>
        </div>
      </div>
    );
  }

  // The web app and nova-engine deploy separately. An engine from before the
  // cash-sized auto-trader answers without these fields, and the dashboard
  // would crash on the first one it reads — say what is wrong instead.
  if (!st.auto || st.auto.fundsPct == null) {
    return (
      <div className="p-6">
        <div className="max-w-lg mx-auto rounded-2xl glass p-8 text-center">
          <AlertTriangle className="h-7 w-7 text-warn mx-auto mb-3" />
          <div className="text-base font-semibold mb-1">The engine on the server is older than this page</div>
          <div className="text-xs text-muted-foreground">
            nova-engine is running a version without the auto-trader this page drives. Deploy the
            current nova-engine and this page comes up on its own.
          </div>
        </div>
      </div>
    );
  }

  return <EngineDashboard st={st} />;
}

// ---------------------------------------------------------------------------
// The page is the auto-trader, and nothing else.
// ---------------------------------------------------------------------------
//
// It used to be two strategies stacked on one screen: an opening-bell
// stocks-in-play scalper — scan 09:36, enter on the 15-minute range at 09:45,
// flatten 15:55, with its own phase bar, candidate table, settings form and
// track record — and the auto-trader underneath it. Only the second one is
// used, and the first filled the page with a clock and a vocabulary that do
// not apply to it. The scalper is dormant in the engine and gone from here.
function EngineDashboard({ st }: { st: EngineStatus }) {
  const qc = useQueryClient();
  const auto = st.auto;
  const session = st.session;
  const now = useNow();

  const refresh = (s: EngineStatus) => qc.setQueryData(["engine-status"], s);
  const kill = useMutation({
    mutationFn: killEngine,
    onSuccess: (s) => { refresh(s); toast.warning("Kill switch: everything flattened, auto-trader OFF"); },
    onError: (e: Error) => toast.error(e.message),
  });
  // Each desk is switched on or off on its own. This used to be one choice
  // between the two — "trade here" moved the auto-trader to that broker and
  // silently turned the other off — so one funded account always sat idle.
  // They are two accounts at two firms with two balances; each gets its own
  // slot, and both can hold a trade at the same time.
  const toggleDesk = useMutation({
    mutationFn: (v: { broker: BrokerId; on: boolean }) => setEngineAutoDesk(v.broker, v.on),
    onSuccess: (s, v) => {
      refresh(s);
      toast.success(`${brokerInfo(v.broker).name}: ${v.on ? "will take new trades" : "no new trades"}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  // Long and short, each on its own. Which side wins when both are on is the
  // engine's business and is not duplicated here: risers are tried first and
  // a faller only when none of them could be traded, never while anything is
  // held long. This sends one flag and shows back what the engine says.
  const toggleSide = useMutation({
    mutationFn: (v: { side: "long" | "short"; on: boolean }) => setEngineAutoSide(v.side, v.on),
    onSuccess: (s, v) => {
      refresh(s);
      toast.success(`${v.side === "long" ? "Long" : "Short"}: ${v.on ? "new trades allowed" : "no new trades"}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  // Whose money the next trade spends. Off, each trade is sized from cash the
  // account holds, and no loan exists to be called. On, it is sized from the
  // broker's buying power, and the part above the cash is borrowed. This page
  // only sends the flag; the sizing, and the refusal to go past what a broker
  // says it will allow, are the engine's.
  const toggleMargin = useMutation({
    mutationFn: (on: boolean) => setEngineAutoMargin(on),
    onSuccess: (s, on) => {
      refresh(s);
      toast.success(on ? "Margin ON — new trades can use borrowed money" : "Cash only — nothing is borrowed");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // BOTH DESKS, like every other page. The auto-trader sizes from free cash,
  // so free cash is the number that decides whether it can trade at all —
  // and the money sits at two firms. This comes from the browser's own broker
  // layer; the engine reads the cash of the one desk it trades at itself.
  const { data: balances } = useQuery({
    queryKey: ["all-balances"],
    queryFn: getAllBalances,
    refetchInterval: 15_000,
  });
  const deskOf = (id: BrokerId) => balances?.results.find((r) => r.broker === id);

  // A scan is kept across restarts, so the list on screen can be yesterday
  // morning's. Shown plain it reads as names the auto-trader has found and is
  // refusing to buy — the opposite of the truth, which is that it has not
  // looked yet today because the market has not opened.
  // No key at all means a scan written before the engine stamped them, which
  // is by definition not today's — the first version of this test asked for a
  // key before comparing it, so the very list that prompted the check sailed
  // straight through as fresh.
  const scanStale = !!auto.lastScan && auto.lastScan.key !== st.day.key;

  return (
    <div className="p-4 md:p-6 space-y-5">
      {/* ---- header ---- */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Bot className="h-5 w-5 text-primary" />
            <h1 className="text-xl font-semibold">Auto-Trader</h1>
            <span className="inline-flex items-center gap-1 rounded-md bg-surface-2 hairline px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              <Lock className="h-3 w-3" /> Private
            </span>
          </div>
          <p className="text-sm text-muted-foreground mt-0.5">
            One trade per desk, both brokers at once · {auto.fundsPct}% of that desk's free cash,
            never borrowed · the winner runs and a profit stop follows it · no stop loss · runs on
            the server
          </p>
        </div>
        <button
          onClick={() => {
            if (window.confirm("Kill switch: close the open position now and turn the auto-trader OFF?")) kill.mutate();
          }}
          disabled={kill.isPending}
          className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg bg-bear/15 text-bear hover:bg-bear/25 text-xs font-semibold transition disabled:opacity-60"
        >
          {kill.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Octagon className="h-3.5 w-3.5" />}
          Kill
        </button>
      </div>

      <AutoTrader auto={auto} now={now} />

      {auto.enabled && !auto.paper && (
        <div className="rounded-xl border border-bear/40 bg-bear/10 px-4 py-2.5 text-xs text-bear font-medium flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          ARMED AND LIVE — the auto-trader places real orders with real money, and sets no stop loss.
        </div>
      )}

      {/* ---- which way it may trade ----
          Long and short are separate switches on the engine, so they are
          separate switches here. An engine from before they existed sends
          neither flag; there `longOnly` is the whole answer and the buttons
          are shown disabled rather than quietly doing nothing. */}
      {(() => {
        const hasSides = auto.allowLongs !== undefined;
        const longOn = auto.allowLongs ?? true;
        const shortOn = auto.allowShorts ?? !auto.longOnly;
        const busy = (s: "long" | "short") => toggleSide.isPending && toggleSide.variables?.side === s;
        const SIDES = [
          {
            id: "long" as const, label: "Long", on: longOn, Icon: TrendingUp,
            tone: "bull" as const,
            // A long needs no standing-down line: nothing blocks one.
            note: longOn ? "buys risers" : null,
          },
          {
            id: "short" as const, label: "Short", on: shortOn, Icon: TrendingDown,
            tone: "bear" as const,
            note: !shortOn
              ? null
              : auto.shortReady === false
                ? "standing down — a long is held"
                : "only when no riser can be traded",
          },
        ];
        return (
          <div className="rounded-2xl glass p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold">Direction</span>
              <span className="text-[11px] text-muted-foreground">
                risers first · a faller only when none of them can be traded · never both at once
              </span>
              <div className="ml-auto flex items-center gap-2">
                {SIDES.map(({ id, label, on, Icon }) => (
                  <button
                    key={id}
                    type="button"
                    disabled={!hasSides || busy(id)}
                    title={hasSides ? undefined : "This engine build has one direction — deploy the current nova-engine"}
                    onClick={() => {
                      if (on && !window.confirm(
                        `Stop opening NEW ${label.toLowerCase()} trades? Anything already open stays open and is still managed.`,
                      )) return;
                      if (!on && id === "short" && !window.confirm(
                        "Allow SHORT trades?\n\nA short has no ceiling on its loss, and this engine sets no stop loss — " +
                        "the broker ends a short that runs, by margin call, at the worst available price.\n\n" +
                        "Risers are still tried first, and a short never opens while anything is held long.",
                      )) return;
                      toggleSide.mutate({ side: id, on: !on });
                    }}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-50",
                      on
                        ? id === "long" ? "bg-bull/15 text-bull hover:bg-bull/25" : "bg-bear/15 text-bear hover:bg-bear/25"
                        : "bg-surface-2 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {busy(id) ? <Loader2 className="h-3 w-3 animate-spin" /> : <Icon className="h-3 w-3" />}
                    {label} · {on ? "on" : "off"}
                  </button>
                ))}
              </div>
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-muted-foreground">
              {SIDES.filter((s) => s.note).map((s) => (
                <span key={s.id} className="inline-flex items-center gap-1">
                  <span className={cn("size-1 rounded-full", s.tone === "bull" ? "bg-bull" : "bg-bear")} />
                  {s.label}: {s.note}
                </span>
              ))}
            </div>
            {hasSides && !longOn && !shortOn && (
              <div className="mt-3 rounded-lg border border-bear/40 bg-bear/10 px-3 py-2 text-[11px] text-bear font-medium flex items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                Both sides off — what is open is still managed, nothing new will be opened.
              </div>
            )}
          </div>
        );
      })()}

      {/* ---- whose money it spends ----
          One switch, and the only one on this page that changes what a LOSING
          trade can do to the account. Off (the default), a trade is sized from
          cash and the worst case is the money put in. On, it is sized from
          buying power, the part above the cash is the broker's, and because
          nothing in this engine sets a stop loss, the broker's own margin call
          becomes the only stop the position has. */}
      {(() => {
        const hasMargin = auto.useMargin !== undefined;
        const on = auto.useMargin ?? false;
        return (
          <div className={cn("rounded-2xl glass p-4", on && "ring-1 ring-warn/40")}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold">Money</span>
              <span className="text-[11px] text-muted-foreground">
                {on
                  ? "sized from buying power — the part above your cash is borrowed"
                  : "sized from your own cash · nothing borrowed, so nothing can be called"}
              </span>
              <button
                type="button"
                disabled={!hasMargin || toggleMargin.isPending}
                title={hasMargin ? undefined : "This engine build is cash-only — deploy the current nova-engine"}
                onClick={() => {
                  if (!on && !window.confirm(
                    "Use MARGIN for new trades?\n\n" +
                    "Trades are sized from buying power instead of your cash, so a trade can be several " +
                    "times larger than the money in the account — and the loss scales with it, not with the cash.\n\n" +
                    "This engine sets NO STOP LOSS and holds a loser for as long as it takes. On borrowed money that " +
                    "is the one shape a broker can end itself: a margin call closes the position at the broker's " +
                    "moment and the broker's price.\n\n" +
                    "Cash only is the safe setting. Turn this on only if you mean it.",
                  )) return;
                  if (on && !window.confirm(
                    "Back to cash only?\n\nNew trades will be sized from cash again. Anything already open stays " +
                    "exactly as it is, borrowed money included — this changes the NEXT trade, not this one.",
                  )) return;
                  toggleMargin.mutate(!on);
                }}
                className={cn(
                  "ml-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-50",
                  on
                    ? "bg-warn/15 text-warn hover:bg-warn/25"
                    : "bg-surface-2 text-muted-foreground hover:text-foreground",
                )}
              >
                {toggleMargin.isPending
                  ? <Loader2 className="h-3 w-3 animate-spin" />
                  : on ? <Landmark className="h-3 w-3" /> : <Wallet className="h-3 w-3" />}
                Margin · {on ? "on" : "off"}
              </button>
            </div>
            {hasMargin && on && (
              <div className="mt-3 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[11px] text-warn font-medium flex items-start gap-2">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" />
                <span>
                  Borrowed money, and no stop loss. A trade that runs against you can be closed by the broker,
                  at its price — switch this off to go back to spending only what you hold.
                </span>
              </div>
            )}
          </div>
        );
      })()}

      <EngineSettings auto={auto} />

      <SessionBar session={session} />

      {/* ---- the desks ---- */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {BROKERS.map((b) => {
          const r = deskOf(b.id);
          const desk = auto.desks?.find((d) => d.id === b.id);
          // An engine from before the desks became independent sends no list:
          // there, `broker` names the single desk and switching is exclusive.
          const tradesHere = desk ? desk.enabled : b.id === (auto.broker ?? "ibkr");
          const canSwitch = !!auto.desks;
          const switching = toggleDesk.isPending && toggleDesk.variables?.broker === b.id;
          const held = desk?.position ?? auto.positions?.[b.id] ?? null;
          return (
            <div key={b.id} className={cn("rounded-2xl glass p-4", !tradesHere && "opacity-80")}>
              <div className="flex items-center gap-2">
                <BrokerBadge broker={b.id} />
                <span className="text-sm font-semibold">{brokerInfo(b.id).name}</span>
                <button
                  type="button"
                  disabled={!canSwitch || switching}
                  title={canSwitch ? undefined : "This engine build trades one desk at a time — deploy the current nova-engine"}
                  onClick={() => {
                    if (tradesHere && !window.confirm(`Stop opening NEW trades at ${brokerInfo(b.id).name}? Anything already open there stays open and is still managed.`)) return;
                    toggleDesk.mutate({ broker: b.id, on: !tradesHere });
                  }}
                  className={cn(
                    "ml-auto inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-[10px] font-semibold transition disabled:opacity-50",
                    tradesHere
                      ? "bg-bull/15 text-bull hover:bg-bull/25"
                      : "bg-surface-2 text-muted-foreground hover:text-foreground",
                  )}
                >
                  {switching
                    ? <Loader2 className="h-3 w-3 animate-spin" />
                    : <span className={cn("size-1.5 rounded-full", tradesHere ? "bg-bull" : "bg-muted-foreground")} />}
                  {tradesHere ? "trades here" : "off"}
                </button>
              </div>
              {/* ---- this desk's own clock ----
                  Not the market's. From 20:00 to 04:00 IBKR is trading and
                  E*TRADE is shut, and one shared session row said otherwise on
                  whichever card it was wrong for. */}
              {desk?.hours && (
                <div className="mt-2 flex items-center gap-1.5 text-[10px]">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-semibold",
                      desk.session ? "bg-bull/15 text-bull" : "bg-surface-2 text-muted-foreground",
                    )}
                  >
                    <span className={cn("size-1 rounded-full", desk.session ? "bg-bull" : "bg-muted-foreground")} />
                    {desk.session
                      ? `open · ${DESK_SESSION_LABEL[desk.session]}`
                      : `shut · opens ${desk.opens ?? "04:00"} ET`}
                  </span>
                  <span className="num text-muted-foreground">{desk.hours}</span>
                </div>
              )}
              {desk?.note && (
                <div className="mt-2 flex items-start gap-1.5 text-[10px] text-muted-foreground">
                  <span className="shrink-0 mt-[3px] size-1 rounded-full bg-muted-foreground/70" />
                  <span>
                    {desk.note.text}
                    <span className="num opacity-70"> · {elapsed(desk.note.at, now)}</span>
                  </span>
                </div>
              )}
              {r && !r.ok ? (
                <div className="mt-3 text-[11px] text-bear">Did not answer — {r.error}</div>
              ) : (
                <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                  <div className="rounded-lg hairline bg-surface-1 p-2.5">
                    <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Free cash</div>
                    <div className="text-sm font-semibold num mt-1">
                      {r?.data ? `$${fmtMoney(r.data.availableFunds)}` : "—"}
                    </div>
                  </div>
                  <div className="rounded-lg hairline bg-surface-1 p-2.5">
                    <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Next trade size</div>
                    <div className="text-sm font-semibold num mt-1">
                      {r?.data
                        ? `$${fmtMoney(Math.min(Math.max(r.data.availableFunds, 0) * (auto.fundsPct / 100), auto.maxNotionalUsd))}`
                        : "—"}
                    </div>
                  </div>
                </div>
              )}
              {tradesHere && b.id === "etrade" && auto.etrade && !auto.etrade.engineAccess && (
                <div className="mt-2 text-[10px] text-bear">
                  The engine has no E*TRADE access token on the server — it cannot place orders here yet.
                </div>
              )}
              {tradesHere && b.id === "etrade" && auto.etrade?.engineAccess && !auto.etrade.connected && (
                <div className="mt-2 text-[10px] text-warn">
                  E*TRADE session is {auto.etrade.state.toLowerCase()} — authorise it on the Broker page.
                  No trade opens until it is connected.
                </div>
              )}
              {tradesHere && b.id === "etrade" && auto.etrade?.connected && (
                <div className="mt-2 text-[10px] text-muted-foreground">
                  Orders and cash here; the scanner and quotes still come from IBKR. E*TRADE takes
                  limit orders only outside regular hours (pre-market from 04:00 ET), and its
                  profit stop triggers in regular hours only.
                </div>
              )}
              {!tradesHere && b.id === "ibkr" && (
                <div className="mt-2 text-[10px] text-muted-foreground">
                  No new orders go here. IBKR still supplies the auto-trader's scanner and quotes,
                  so its gateway has to stay logged in either way.
                </div>
              )}
              {!tradesHere && b.id === "etrade" && (
                <div className="mt-2 text-[10px] text-muted-foreground">
                  No new orders go here. Anything already open stays open and is still managed.
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-5">
        {/* ---- what the scan is seeing ---- */}
        <section className="lg:col-span-3 rounded-2xl glass overflow-hidden">
          <div className="px-5 py-3 hairline-b flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Radar className="h-4 w-4 text-primary" /> What it is watching
            </div>
            <div className={cn("text-[11px] num", scanStale ? "text-warn" : "text-muted-foreground")}>
              {auto.lastScan
                ? `${auto.lastScan.scanned} scanned at ${time(auto.lastScan.at)} ET${scanStale ? " · a previous session" : ""}`
                : `up ≥ ${auto.minMovePct ?? 2}%, spread ≤ ${auto.maxSpreadPct ?? 1}%`}
            </div>
          </div>
          <div className="px-5 py-2 hairline-b text-[11px] text-muted-foreground">
            {/* Which way it may trade is a setting now, so this line asks rather
                than asserting. It said "Long only" through an afternoon of
                shorts. */}
            {(() => {
              const L = auto.allowLongs ?? true;
              const S = auto.allowShorts ?? !auto.longOnly;
              if (L && S) return "Risers and fallers, risers tried first";
              if (S) return "Fallers only — it sells short, it does not buy";
              if (L) return "Long only";
              return "Neither side is switched on";
            })()}
            {" "}· stocks only, no ETFs or funds · the whole US market (NYSE, Nasdaq, AMEX):
            gainers, most traded, unusual volume{(auto.allowShorts ?? !auto.longOnly) ? ", losers" : ""}.
            Best = biggest move × how much heavier than normal it trades, and in regular hours it
            must be holding the move — a riser near the day's high, a faller near its low.
            {auto.lastScan?.skipped && (
              <span className="num">
                {" "}Last scan left out {auto.lastScan.skipped.funds} ETF/fund
                {auto.lastScan.skipped.fading ? `, ${auto.lastScan.skipped.fading} fading` : ""}
                {auto.lastScan.skipped.quiet ? `, ${auto.lastScan.skipped.quiet} on thin volume` : ""}.
              </span>
            )}
          </div>
          <ScanTable auto={auto} stale={scanStale} session={session} />
        </section>

        {/* ---- activity ---- */}
        <section className="lg:col-span-2 rounded-2xl glass overflow-hidden flex flex-col">
          <div className="px-5 py-3 hairline-b flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold"><Activity className="h-4 w-4 text-primary" /> Activity</div>
            <DeskBadges st={st} />
          </div>
          <div className="max-h-[360px] overflow-y-auto scrollbar-thin px-5 py-3 space-y-1.5 font-mono text-[11px]">
            {st.log.length === 0 && <div className="text-muted-foreground">No events yet.</div>}
            {[...st.log].reverse().map((l, i) => (
              <div key={i} className="flex gap-2">
                <span className="text-muted-foreground shrink-0">{time(l.t)}</span>
                <span className={cn(
                  l.level === "error" ? "text-bear" : l.level === "warn" ? "text-warn" : l.level === "trade" ? "text-primary" : "text-foreground/80",
                )}>{l.msg}</span>
              </div>
            ))}
          </div>
        </section>
      </div>

      <HowItWorks auto={auto} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// How it works, in the page rather than in someone's head
// ---------------------------------------------------------------------------
//
// Every number here is read from the engine's own config, so the explanation
// cannot drift away from what the thing actually does — which is the usual
// fate of written-down rules.
function HowItWorks({ auto }: { auto: AutoStatus }) {
  const steps: { t: string; d: React.ReactNode }[] = [
    {
      t: "It watches the whole US market",
      d: <>NYSE, Nasdaq and AMEX — the day's gainers, the most traded, and names trading far heavier
        than normal. It looks again every few minutes while a session is open. Stocks only: ETFs and
        funds are thrown out.</>,
    },
    (auto.allowShorts ?? !auto.longOnly)
      ? {
        t: "Risers first, and a faller only when none can be traded",
        d: <>It tries the day's risers before anything else, and reaches a faller only when not one
          riser on the board could be traded. A short never opens while anything is held long, so it
          is never on both sides at once. The sides are not alike: a long can at worst go to zero,
          while a short has no ceiling on its loss — and with no stop loss set here, the broker ends
          a short that runs, by margin call, at the worst available price. Either side can be
          switched off above.</>,
      }
      : {
        t: "It only ever buys",
        d: <>Long only, while the short side is switched off. It never sells short, so the most a
          trade can cost is the stock going to zero — never more than was put in.</>,
      },
    {
      t: "Best = biggest move × heaviest trading",
      d: <>A big move on normal volume is noise; a big move on many times the normal volume is people
        acting. In regular hours it also has to be holding the move, not fading from it — a riser
        near the day's high, a faller near its low. It needs at least {auto.minMovePct ?? 2}% on the
        day and a spread no wider than {auto.maxSpreadPct ?? 1}%.</>,
    },
    {
      t: "Size: free cash, never borrowed",
      d: <>{auto.fundsPct}% of that desk's own free cash, capped at ${fmtMoney(auto.maxNotionalUsd)}.
        Buying power is never touched, so nothing is on margin and a margin call cannot happen.
        Each desk sizes from its own balance.</>,
    },
    {
      t: "One trade per desk, both desks at once",
      d: <>IBKR and E*TRADE each hold at most one position, and never the same stock — that would be
        one bigger bet with extra steps.</>,
    },
    {
      t: "There is no stop loss",
      d: <>A losing trade is held until it recovers — days, weeks or months — and that desk opens
        nothing new while it does. The other desk carries on. This is the whole bargain: no trade is
        ever cut, so no trade is ever cut at the bottom.</>,
    },
    {
      t: "The winner runs, then a floor follows it",
      d: <>No fixed target. Once a trade is up ${fmtMoney(auto.minProfitUsd)} a protective stop goes
        in at exactly that, and from then on it climbs with the high and never moves down — handing
        back ${fmtMoney(auto.giveBackUsd)}, or {auto.bigTrailPct}% of the peak once the peak
        passes ${fmtMoney(auto.bigProfitUsd)}.</>,
    },
    {
      t: "Outside regular hours it changes how it orders",
      d: <>Pre-market and after-hours a market order is rejected and a plain limit just sits there, so
        every order goes as a marketable limit carrying the outside-RTH flag. Both desks open
        pre-market at 04:00 ET; only IBKR runs the overnight session, because E*TRADE's covers
        ETFs only and nothing here trades funds.</>,
    },
    {
      t: "After a trade closes it waits, then looks again",
      d: <>{auto.reentryMinutes > 0
        ? `${auto.reentryMinutes} minutes between looks at each desk, so one bad minute of the tape cannot start three trades.`
        : "It looks again on the next tick."} A restart always disarms it — nothing resumes hunting on its own.</>,
    },
  ];
  return (
    <details className="rounded-2xl glass overflow-hidden group">
      <summary className="px-5 py-3 flex items-center gap-2 text-sm font-semibold cursor-pointer select-none hover:bg-surface-2/50">
        <BookOpen className="h-4 w-4 text-primary" />
        How it works
        <span className="ml-auto text-[11px] font-normal text-muted-foreground group-open:hidden">show</span>
        <span className="ml-auto text-[11px] font-normal text-muted-foreground hidden group-open:inline">hide</span>
      </summary>
      <ol className="px-5 pb-5 pt-1 space-y-3">
        {steps.map((s, i) => (
          <li key={s.t} className="flex gap-3">
            <span className="shrink-0 mt-0.5 grid place-items-center size-5 rounded-full bg-surface-2 text-[10px] font-bold num text-muted-foreground">
              {i + 1}
            </span>
            <div>
              <div className="text-xs font-semibold">{s.t}</div>
              <div className="text-[11px] text-muted-foreground leading-relaxed">{s.d}</div>
            </div>
          </li>
        ))}
      </ol>
    </details>
  );
}

/** What a desk's own session is called on its card. */
const DESK_SESSION_LABEL: Record<"night" | "pre" | "rth" | "post", string> = {
  night: "overnight",
  pre: "pre-market",
  rth: "regular hours",
  post: "after-hours",
};

// ---------------------------------------------------------------------------
// Which session is open, and which ones it may trade
// ---------------------------------------------------------------------------
//
// This replaced the old phase bar (Pre-market → Scan 09:36 → Entry 09:45 →
// Managing → Flatten → Done), which described a strategy that no longer runs.
// The auto-trader is bound by one thing: whether a session is open.
function SessionBar({ session }: { session: EngineStatus["session"] }) {
  // IBKR's week, which is the longer of the two: it routes the 23x5 night
  // session and opens pre-market at 04:00. E*TRADE trades only the middle two
  // cells and the last three hours of pre-market — each desk's card below
  // carries its own clock, because this one is not true for both.
  const cells: { id: "night" | "pre" | "rth" | "post"; label: string; on: boolean }[] = [
    { id: "night", label: "Overnight", on: session.overnight !== false },
    { id: "pre", label: "Pre-market", on: session.premarket },
    { id: "rth", label: "Regular hours", on: true },
    { id: "post", label: "After-hours", on: session.afterHours },
  ];
  return (
    <div className="rounded-2xl glass p-4">
      <div className="flex items-center justify-between gap-3 mb-3">
        <div className="text-sm font-semibold">
          {session.now ? (
            <>
              <span className="text-bull">{session.label}</span>
              <span className="text-muted-foreground font-normal"> — open now</span>
            </>
          ) : (
            <span className="text-muted-foreground">Market closed</span>
          )}
        </div>
        <div className="text-[11px] text-muted-foreground num">
          {session.now
            ? session.tradable
              ? "trading this session"
              : "this session is switched off"
            : session.opens
              ? `next session opens ${session.opens} ET`
              : "next session opens 21:00 ET"}
        </div>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {cells.map((c) => {
          const live = session.now === c.id;
          return (
            <div
              key={c.id}
              className={cn(
                "rounded-xl px-3 py-2 text-xs hairline",
                live && c.on ? "bg-bull/12 text-bull ring-1 ring-inset ring-bull/35"
                  : live ? "bg-warn/10 text-warn ring-1 ring-inset ring-warn/35"
                    : c.on ? "bg-surface-1 text-foreground/80"
                      : "bg-surface-1 text-muted-foreground line-through decoration-muted-foreground/50",
              )}
            >
              <div className="font-semibold">{c.label}</div>
              <div className="num text-[11px] opacity-80">{session.hours[c.id] ?? "21:00–04:00"} ET</div>
            </div>
          );
        })}
      </div>
      <div className="mt-2 text-[10px] text-muted-foreground">
        Outside regular hours every order goes as a marketable limit with the outside-RTH flag —
        a market order is rejected there and a plain limit sits unfilled until the bell. This is
        IBKR's week; E*TRADE keeps the same hours from 04:00 but sits the overnight session
        out, so each desk below shows its own hours.
      </div>
    </div>
  );
}

function ScanTable({ auto, stale, session }: { auto: AutoStatus; stale: boolean; session: EngineStatus["session"] }) {
  const rows = auto.lastScan?.rows ?? [];
  if (!rows.length || stale) {
    // "Armed but nothing happening" is the question this answers, so it says
    // which of the three reasons it is rather than one general sentence.
    const why = !session.now
      ? `The market is closed. The scan runs when a session opens${session.opens ? ` — ${session.opens} ET` : ""}.`
      : !session.tradable
        ? `${session.label} is open, but it is switched off for the auto-trader.`
        : !auto.enabled
          ? "The scan runs while the auto-trader is armed."
          : "Nothing has passed the filters yet — it looks again every few minutes while it is flat.";
    return <div className="px-5 py-8 text-center text-sm text-muted-foreground">{why}</div>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[460px] text-sm">
        <thead>
          <tr className="text-[10px] uppercase tracking-wider text-muted-foreground hairline-b">
            <th className="text-left font-medium px-5 py-2">Symbol</th>
            <th className="text-right font-medium px-3 py-2">Last</th>
            <th className="text-right font-medium px-3 py-2">Today</th>
            <th className="text-right font-medium px-3 py-2">Rel. vol</th>
            <th className="text-right font-medium px-5 py-2">Spread</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.symbol} className="hairline-b last:border-0">
              <td className="px-5 py-2">
                <div className="font-semibold">
                  {r.symbol}
                  {/* A falling name was never a pick: AUTO is long only. */}
                  {i === 0 && r.chgPct > 0 && (
                    <span className="ml-1.5 text-[9px] font-semibold uppercase text-bull">best</span>
                  )}
                </div>
                {r.industry && <div className="text-[10px] text-muted-foreground truncate max-w-[140px]">{r.industry}</div>}
              </td>
              <td className="px-3 py-2 text-right num">${fmtMoney(r.last)}</td>
              <td className={cn("px-3 py-2 text-right num", r.chgPct >= 0 ? "text-bull" : "text-bear")}>
                {r.chgPct >= 0 ? "+" : ""}{r.chgPct}%
              </td>
              <td className="px-3 py-2 text-right num text-muted-foreground">{r.rvol != null ? `${r.rvol}×` : "—"}</td>
              <td className="px-5 py-2 text-right num text-muted-foreground">{r.spreadPct}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Both desks' connections, not just IBKR's.
 *
 * This badge read "IBKR live" alone, which was true and misleading in equal
 * measure: trades go to two firms, and a lone green light over a log carrying
 * both desks' lines reads as "everything is connected". The one thing it
 * could never show is the thing most worth knowing — that E*TRADE's session
 * has lapsed, which it does at midnight ET every night, and which no amount
 * of IBKR health will reveal.
 *
 * E*TRADE has two separate things that can be wrong, so they stay distinct
 * rather than collapsing into one red dot: the engine's server-to-server
 * token can be missing (nothing will work until it is installed on the box),
 * or the token is fine and the OAuth session has simply expired (re-authorise
 * on the Broker page). Merging them sends you to the wrong place half the
 * time.
 */
function DeskBadges({ st }: { st: EngineStatus }) {
  const ib = st.gateway.authenticated;
  const et = st.auto?.etrade;
  const etState = !et
    ? null
    : !et.engineAccess
      ? { ok: false, text: "E*TRADE no token", title: "The engine's E*TRADE access token is not installed on the server." }
      : et.connected
        ? { ok: true, text: "E*TRADE live", title: `E*TRADE session ${et.state.toLowerCase()}` }
        : { ok: false, text: "E*TRADE off", title: `E*TRADE session is ${et.state.toLowerCase()} — authorise it on the Broker page.` };

  return (
    <div className="flex items-center gap-1.5">
      <DeskDot
        ok={ib}
        text={ib ? "IBKR live" : "IBKR down"}
        title={st.gateway.account ? `IBKR ${st.gateway.account}` : "no account"}
      />
      {etState && <DeskDot ok={etState.ok} text={etState.text} title={etState.title} />}
    </div>
  );
}

function DeskDot({ ok, text, title }: { ok: boolean; text: string; title: string }) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap",
        ok ? "bg-bull/15 text-bull" : "bg-bear/15 text-bear",
      )}
    >
      <span className={cn("size-1.5 rounded-full", ok ? "bg-bull" : "bg-bear")} />
      {text}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Auto-trader — one position per desk, the winner runs, NO stop loss
// ---------------------------------------------------------------------------
//
// The panel states the downside in plain words on purpose. A trade with a
// capped profit and an uncapped loss is a specific choice, and someone glancing
// at a green "ARMED" pill should still be able to see what it costs when it is
// wrong. See the AUTO block in nova-engine.cjs.
function AutoTrader({ auto, now }: { auto: AutoStatus; now: number }) {
  const qc = useQueryClient();
  const [armOpen, setArmOpen] = useState(false);
  const [typed, setTyped] = useState("");

  const refresh = () => qc.invalidateQueries({ queryKey: ["engine-status"] });
  const arm = useMutation({
    mutationFn: (on: boolean) => setEngineAuto(on, on ? "AUTO" : undefined),
    onSuccess: (_d, on) => { refresh(); setArmOpen(false); setTyped(""); toast.success(on ? "Auto-trader armed" : "Auto-trader off"); },
    onError: (e: Error) => toast.error(e.message),
  });
  const closeNow = useMutation({
    // The desk is named: two trades can be open at once and the engine refuses
    // to guess which one a bare "close" meant.
    mutationFn: (broker?: BrokerId) => closeEngineAuto(broker),
    onSuccess: () => { refresh(); toast.success("Position closed"); },
    onError: (e: Error) => toast.error(e.message),
  });

  // Every desk that is holding something, not just one. `position` alone is
  // the old single slot, still sent for the Flutter app — it is read here only
  // when the engine on the server predates the independent desks.
  const open: AutoPosition[] = auto.desks
    ? auto.desks.map((d) => d.position).filter((x): x is AutoPosition => !!x && x.status !== "closed")
    : auto.position ? [auto.position] : [];
  const busy = arm.isPending || closeNow.isPending;

  return (
    <div className="rounded-2xl glass p-4 space-y-3">
      <div className="flex items-center gap-3">
        <span className={cn("h-2 w-2 rounded-full", auto.enabled ? "bg-bull animate-pulse" : "bg-muted-foreground")} />
        <div className="flex-1">
          <div className="text-sm font-semibold flex flex-wrap items-center gap-x-2">
            <span>
              Auto-trader <span className={auto.enabled ? "text-bull" : "text-muted-foreground"}>{auto.enabled ? "ARMED" : "OFF"}</span>
            </span>
            {/* Practice is said next to the word ARMED, because that is the word
                people read: an armed rehearsal must not look like real money. */}
            {auto.paper && (
              <span className="rounded px-1.5 py-0.5 text-[10px] font-bold bg-info/15 text-info">PRACTICE · no real orders</span>
            )}
            {/* How long it has been running. The engine disarms on every restart,
                so this clock also says when it was last restarted. */}
            {auto.enabled && auto.armedAt && (
              <span className="num text-[11px] font-normal text-muted-foreground">
                running {elapsed(auto.armedAt, now)} · armed {time(auto.armedAt)} ET
              </span>
            )}
          </div>
          <div className="text-[11px] text-muted-foreground">
            {auto.fundsPct}% of that desk's free cash per trade (no leverage) · profit stop arms at
            +${fmtMoney(auto.minProfitUsd)} then trails · one trade per desk · no stop loss
          </div>
        </div>
        <button
          onClick={() => (auto.enabled ? arm.mutate(false) : setArmOpen(true))}
          disabled={busy}
          className={cn(
            "inline-flex items-center gap-1.5 h-9 px-3 rounded-lg text-xs font-semibold transition disabled:opacity-60",
            auto.enabled ? "bg-bear/15 text-bear hover:bg-bear/25" : "bg-bull/15 text-bull hover:bg-bull/25",
          )}
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />}
          {auto.enabled ? "Turn off" : "Arm"}
        </button>
      </div>

      {auto.disarmedOnBoot && (
        <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[11px] text-warn">
          The engine restarted, so the auto-trader was disarmed. Any open position is still managed.
        </div>
      )}

      {open.length > 0 ? open.map((p) => (
        <div key={p.id} className="rounded-xl hairline p-3 space-y-2">
          <div className="flex items-center gap-2">
            <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-bold", p.dir > 0 ? "bg-bull/15 text-bull" : "bg-bear/15 text-bear")}>
              {p.dir > 0 ? "LONG" : "SHORT"}
            </span>
            <span className="font-semibold">{p.symbol}</span>
            <BrokerBadge broker={p.broker === "etrade" ? "etrade" : "ibkr"} />
            <span className="text-[11px] text-muted-foreground">
              {p.qty} sh · ${fmtMoney(p.notional)} · open {elapsed(p.opened, now)}
              {p.kind === "paper" && " · PAPER"}
            </span>
            <span className={cn("ml-auto num font-semibold", p.pnl >= 0 ? "text-bull" : "text-bear")}>
              {p.pnl >= 0 ? "+" : "−"}${fmtMoney(Math.abs(p.pnl))}
            </span>
          </div>
          <div className="grid grid-cols-4 gap-2 text-[11px]">
            <div><div className="text-muted-foreground">Entry</div><div className="num">${fmtMoney(p.entry ?? p.ref)}</div></div>
            <div><div className="text-muted-foreground">Last</div><div className="num">${fmtMoney(p.last)}</div></div>
            <div>
              <div className="text-muted-foreground">Peak</div>
              <div className="num text-bull">+${fmtMoney(p.peakPnl ?? 0)}</div>
            </div>
            <div>
              <div className="text-muted-foreground">Profit stop</div>
              {p.trailArmed && p.trailStop != null ? (
                <div className="num text-bull">${fmtMoney(p.trailStop)}</div>
              ) : (
                <div className="num text-muted-foreground">not armed</div>
              )}
            </div>
          </div>
          {p.trailArmed && p.trailLevelUsd != null ? (
            <div className="text-[11px] text-bull">
              Locked in: this trade can no longer end below +${fmtMoney(p.trailLevelUsd)}. The stop
              climbs with the high and never moves down.
            </div>
          ) : (
            <div className="text-[11px] text-muted-foreground">
              Running free — nothing rests at the broker until it earns +${fmtMoney(auto.minProfitUsd)}.
              There is no stop loss.
            </div>
          )}
          {p.pnl < 0 && (
            <div className="text-[11px] text-bear">
              Down {Math.abs(p.downPct ?? 0).toFixed(1)}%. There is no stop loss — this is held until
              it recovers, and this desk opens nothing new until it closes. The other desk is not
              held back by it.
            </div>
          )}
          {p.closing ? (
            <div className="rounded-lg border border-bear/45 bg-bear/10 p-2.5 text-[11px] text-bear">
              {p.broker === "etrade"
                ? "Close order sent — waiting for E*TRADE to confirm the fill. The shares are still held and the profit stop has been cancelled. If this does not clear, close it on E*TRADE with a limit order."
                : "Close order sent — waiting for IBKR to confirm the fill. The shares are still held and the target order has been cancelled. Outside regular hours IBKR rejects market orders, so if this does not clear, close it with a limit order in TWS."}
            </div>
          ) : (
            <button
              onClick={() => {
                const at = brokerInfo(p.broker === "etrade" ? "etrade" : "ibkr").name;
                if (window.confirm(`Close ${p.symbol} at ${at}, at market, now?`)) closeNow.mutate(p.broker);
              }}
              disabled={busy}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-bear/15 text-bear hover:bg-bear/25 text-[11px] font-semibold transition disabled:opacity-60"
            >
              <X className="h-3 w-3" /> Close now at market
            </button>
          )}
        </div>
      )) : (
        <div className="text-[11px] text-muted-foreground">
          Flat at both desks. {auto.enabled
            ? "The next qualifying setup opens a trade automatically."
            : "Nothing will open while this is off."}
        </div>
      )}

      {auto.trades > 0 && (
        <div className="text-[11px] text-muted-foreground">
          {auto.trades} closed · {auto.wins}W / {auto.losses}L ·
          <span className={auto.realized >= 0 ? "text-bull" : "text-bear"}>
            {" "}{auto.realized >= 0 ? "+" : "−"}${fmtMoney(Math.abs(auto.realized))}
          </span>
          {" "}after costs
          {(auto.estimated ?? 0) > 0 && (
            <span>
              {" "}· {auto.estimated} of them {auto.estimated === 1 ? "is an estimate" : "are estimates"} (≈):
              the broker's own fills could not be read for {auto.estimated === 1 ? "it" : "them"}
            </span>
          )}
        </div>
      )}

      {/* The last trades, each at the price the broker actually sold it at.
          A trade used to be written down at the engine's last quote, and a
          sale made above the entry could read as a loss. The figure is the
          broker's now — and where it is not, it carries "≈" and says so. */}
      {auto.closed.length > 0 && (
        <div className="rounded-xl hairline px-3 py-1">
          {auto.closed.slice(0, 10).map((p) => {
            const est = p.kind === "live" && p.settled !== "broker";
            return (
              <div key={`${p.id}-${p.closed}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-1 text-[11px]">
                <span className="font-semibold">{p.symbol}</span>
                <BrokerBadge broker={p.broker === "etrade" ? "etrade" : "ibkr"} />
                <span className="num text-muted-foreground">
                  {p.qty}{p.addedQty ? ` + ${p.addedQty} by hand` : ""} sh · ${px(p.entry ?? p.ref)} → ${px(p.exit ?? p.last)}
                </span>
                <span className="text-muted-foreground">
                  {dayTime(p.exitAt ?? p.closed)} ET{p.kind === "paper" ? " · PAPER" : ""}
                </span>
                <span
                  className={cn("ml-auto num font-semibold", p.pnl >= 0 ? "text-bull" : "text-bear")}
                  title={est
                    ? "An estimate from the last quote the engine saw. The broker's own fill could not be read."
                    : p.kind === "paper" ? "A practice trade: no order was sent." : "From the broker's own fills, after its fees."}
                >
                  {est ? "≈ " : ""}{p.pnl >= 0 ? "+" : "−"}${fmtMoney(Math.abs(p.pnl))}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <Dialog open={armOpen} onOpenChange={setArmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Arm the auto-trader?</DialogTitle>
            <DialogDescription asChild>
              <ul className="list-disc pl-4 space-y-1 text-xs">
                <li>
                  Sized at {auto.fundsPct}% of each desk's own <strong>free cash</strong> — never
                  buying power, so nothing is borrowed and a margin call cannot happen. Capped at
                  ${fmtMoney(auto.maxNotionalUsd)}. One position per desk: both brokers can hold a
                  trade at the same time, always in different stocks.
                </li>
                <li className="text-bull">
                  No fixed target: a winner keeps running. Once it earns +${fmtMoney(auto.minProfitUsd)}
                  a protective stop goes in at exactly that, and climbs with the high —
                  giving back ${fmtMoney(auto.giveBackUsd)}, or {auto.bigTrailPct}% once the peak
                  passes ${fmtMoney(auto.bigProfitUsd)}. It never moves down.
                </li>
                <li className="text-bear">
                  NO STOP LOSS. A losing trade is held until it recovers — days, weeks or months —
                  and blocks every new trade while it does.
                </li>
                {!auto.paper && (
                  <li className="text-bear">
                    This sends REAL orders with REAL money as soon as a setup qualifies.
                    There is no second switch behind this one.
                  </li>
                )}
              </ul>
            </DialogDescription>
          </DialogHeader>
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value.toUpperCase())}
            placeholder="Type AUTO to confirm"
            className="w-full h-10 rounded-lg bg-surface-2 hairline px-3 text-sm num"
          />
          <DialogFooter>
            <button onClick={() => setArmOpen(false)} className="h-9 px-3 rounded-lg text-xs text-muted-foreground">Cancel</button>
            <button
              onClick={() => arm.mutate(true)}
              disabled={typed !== "AUTO" || arm.isPending}
              className="h-9 px-3 rounded-lg bg-bear/15 text-bear text-xs font-semibold disabled:opacity-40"
            >
              Arm
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
