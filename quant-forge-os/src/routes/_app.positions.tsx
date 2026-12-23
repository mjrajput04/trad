import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Delta } from "@/components/Delta";
import { fmtMoney } from "@/lib/market-data";
import { type Position } from "@/lib/api/broker";
import {
  apiFor,
  failures,
  getAllPositions,
  rowKey,
  type WithBroker,
} from "@/lib/api/multi-broker";
import { BrokerBadge } from "@/components/BrokerBadge";
import { AlertTriangle, Loader2, X, Lock, Shield } from "lucide-react";
import { useState } from "react";
import { TrailStopModal } from "@/components/TrailStopModal";
import { useAuth } from "@/lib/auth-context";
import { TRADING_DISABLED_MESSAGE, useTradingAllowed } from "@/lib/app-flags";
import { toast } from "sonner";
import { brokerInfo, BROKERS } from "@/lib/broker";
import { useLivePrices, repriced } from "@/hooks/use-live-prices";

export const Route = createFileRoute("/_app/positions")({
  head: () => ({ meta: [{ title: "Positions · NOVA" }] }),
  component: Positions,
});

function Positions() {
  const qc = useQueryClient();
  const { user } = useAuth();
  const tradingOff = !useTradingAllowed(user?.email).allowed;
  const [trailing, setTrailing] = useState<WithBroker<Position> | null>(null);

  // Not keyed on the active broker any more: this page shows every desk at
  // once, so switching desks must not throw the cache away or refetch.
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["all-positions"],
    queryFn: () => getAllPositions(),
    refetchInterval: 5_000,
  });

  // The brokers' own marks are cached — IBKR's portfolio payload for up to a
  // minute, and in pre/post hours a thin book leaves an old print standing as
  // "last" at both desks. That is how this page came to show NUAI at $5.11 and
  // -$1,547 while the Alerts page, nine seconds later, had $5.35 and -$184.
  // Both pages now price a holding the same way, so the two can never
  // contradict each other again.
  const held = data?.rows ?? [];
  const { livePrice } = useLivePrices(
    [...new Set(held.filter((p) => p.quantity !== 0 && p.assetClass === "STK").map((p) => p.symbol))],
    "positions",
  );
  // Shares only. An option row carries its underlying's ticker, and pricing a
  // contract at the stock's price would be a number from nowhere.
  const positions = held.map((p) => (p.assetClass === "STK" ? repriced(p, livePrice(p.symbol)) : p));
  const down = failures(data?.results ?? []);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["all-positions"] });
    qc.invalidateQueries({ queryKey: ["all-orders"] });
    qc.invalidateQueries({ queryKey: ["all-balances"] });
  };

  // Every action goes to the row's OWN broker. Using the facade here would
  // send an E*TRADE close to IBKR whenever IBKR happened to be selected.
  const close = useMutation({
    mutationFn: (p: WithBroker<Position>) =>
      apiFor(p.broker).closePosition(p.conid, p.quantity),
    onSuccess: (result, p) => {
      toast.success(
        `Close order sent to ${brokerInfo(p.broker).short} — #${result.orderId} (${result.status})`,
      );
      refresh();
    },
    onError: (e: any) => toast.error(e?.message ?? "Close failed"),
  });

  // Protecting a position is not closing one, so it gets its own action and
  // its own confirmation: the number that matters is where the stop first
  // sits, and that belongs on screen before the order goes, not in a toast
  // afterwards. TrailStopModal works it out.
  const protect = useMutation({
    mutationFn: ({ p, pct }: { p: WithBroker<Position>; pct: number }) =>
      apiFor(p.broker).protectPosition(p.conid, p.quantity, pct),
    onSuccess: (result: any, { p }) => {
      toast.success(
        `Trailing stop placed at ${brokerInfo(p.broker).short} — #${result?.orderId ?? "sent"}`,
      );
      setTrailing(null);
      refresh();
    },
    onError: (e: any) =>
      toast.error(e?.message ?? "Could not place the trailing stop", { duration: 15000 }),
  });

  const confirmClose = (p: WithBroker<Position>) => {
    const side = p.quantity > 0 ? "SELL" : "BUY";
    if (
      window.confirm(
        `Close ${p.symbol}: ${side} ${Math.abs(p.quantity)} @ market — send to ${brokerInfo(p.broker).short}?`,
      )
    ) {
      close.mutate(p);
    }
  };

  const total = positions.reduce((a, r) => a + (r.pnl ?? 0), 0);

  // Per-desk subtotals, so a combined number can always be taken apart.
  const byBroker = BROKERS.map((b) => {
    const rows = positions.filter((p) => p.broker === b.id);
    return {
      id: b.id,
      short: b.short,
      count: rows.length,
      pnl: rows.reduce((a, r) => a + (r.pnl ?? 0), 0),
    };
  }).filter((b) => b.count > 0);

  return (
    <div className="p-6 space-y-5">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-semibold">Open Positions</h1>
          <p className="text-sm text-muted-foreground">
            Realtime mark-to-market P&amp;L across every connected broker.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {byBroker.map((b) => (
            <div key={b.id} className="rounded-xl glass px-3 py-2.5">
              <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                <BrokerBadge broker={b.id} /> {b.count}
              </div>
              <div
                className={`text-sm font-semibold num ${b.pnl >= 0 ? "text-bull" : "text-bear"}`}
              >
                {b.pnl >= 0 ? "+" : ""}${fmtMoney(b.pnl)}
              </div>
            </div>
          ))}
          <div className="rounded-xl glass px-4 py-2.5">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
              Total Unrealized
            </div>
            <div
              className={`text-lg font-semibold num ${total >= 0 ? "text-bull" : "text-bear"}`}
            >
              {total >= 0 ? "+" : ""}${fmtMoney(total)}
            </div>
          </div>
        </div>
      </div>

      {/* One broker failing must not blank the other's rows. */}
      {down.length > 0 && (
        <div className="rounded-xl border border-warn/40 bg-warn/10 px-4 py-2.5 text-[12px] flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 text-warn shrink-0 mt-px" />
          <div>
            {down.map((f) => (
              <div key={f.broker}>
                <span className="font-semibold">{f.label}</span> did not answer — its
                positions are not shown. {f.error}
              </div>
            ))}
          </div>
        </div>
      )}

      {isLoading ? (
        <div className="flex justify-center py-20">
          <Loader2 className="h-6 w-6 animate-spin text-primary" />
        </div>
      ) : isError ? (
        <div className="rounded-2xl glass p-10 text-center text-sm">
          <AlertTriangle className="h-6 w-6 text-warn mx-auto mb-3" />
          <div className="font-semibold mb-1">Could not load positions</div>
          <div className="text-muted-foreground text-xs">{(error as Error)?.message}</div>
        </div>
      ) : positions.length === 0 ? (
        <div className="rounded-2xl glass p-10 text-center text-muted-foreground text-sm">
          No open positions at {down.length ? "the brokers that answered" : "either broker"}
        </div>
      ) : (
        <div className="rounded-2xl glass overflow-hidden">
          {/* horizontal scroll on narrow screens so columns never collide */}
          <div className="overflow-x-auto scrollbar-thin">
            <div className="min-w-[780px]">
              <div className="grid grid-cols-12 px-4 py-3 text-[11px] uppercase tracking-wider text-muted-foreground hairline-b">
                <div className="col-span-1">Broker</div>
                <div className="col-span-2">Symbol</div>
                <div className="col-span-1 text-right">Qty</div>
                <div className="col-span-2 text-right">Entry</div>
                <div className="col-span-1 text-right">Mark</div>
                <div className="col-span-2 text-right">Unrealized P&amp;L</div>
                <div className="col-span-1 text-right">%</div>
                <div className="col-span-1 text-right">Side</div>
                <div className="col-span-1 text-right">Action</div>
              </div>
              {positions.map((r) => {
                const up = (r.pnl ?? 0) >= 0;
                return (
                  <div
                    key={rowKey(r.broker, r.conid, r.symbol)}
                    className="grid grid-cols-12 items-center px-4 py-3 hairline-b last:border-0 hover:bg-surface-2 transition"
                  >
                    <div className="col-span-1">
                      <BrokerBadge broker={r.broker} />
                    </div>
                    <div className="col-span-2">
                      <div className="text-sm font-semibold">{r.symbol}</div>
                      <div className="text-[11px] text-muted-foreground truncate">
                        {r.assetClass}
                      </div>
                    </div>
                    <div className="col-span-1 text-right num text-sm">{r.quantity}</div>
                    <div className="col-span-2 text-right num text-sm text-muted-foreground">
                      ${fmtMoney(r.entryPrice)}
                    </div>
                    <div className="col-span-1 text-right num text-sm">
                      ${fmtMoney(r.currentPrice)}
                    </div>
                    <div
                      className={`col-span-2 text-right num text-sm font-semibold ${up ? "text-bull" : "text-bear"}`}
                    >
                      {up ? "+" : ""}${fmtMoney(r.pnl ?? 0)}
                    </div>
                    <div className="col-span-1 text-right">
                      <Delta value={r.pnlPct} />
                    </div>
                    <div className="col-span-1 text-right">
                      <span
                        className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded ${r.side === "LONG" ? "bg-bull/15 text-bull" : "bg-bear/15 text-bear"}`}
                      >
                        {r.side}
                      </span>
                    </div>
                    <div className="col-span-1 flex justify-end">
                      <button
                        onClick={tradingOff ? undefined : () => setTrailing(r)}
                        disabled={protect.isPending || tradingOff}
                        title={
                          tradingOff
                            ? TRADING_DISABLED_MESSAGE
                            : `Protect with a trailing stop at ${brokerInfo(r.broker).short}`
                        }
                        className="h-7 w-7 mr-1.5 rounded-md hairline bg-surface-2 hover:bg-primary/20 grid place-items-center transition disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <Shield className="h-3.5 w-3.5 text-primary" />
                      </button>
                      <button
                        onClick={tradingOff ? undefined : () => confirmClose(r)}
                        disabled={close.isPending || tradingOff}
                        title={
                          tradingOff
                            ? TRADING_DISABLED_MESSAGE
                            : `Close at ${brokerInfo(r.broker).short} (${r.quantity > 0 ? "SELL" : "BUY"} ${Math.abs(r.quantity)} @ MKT)`
                        }
                        className="h-7 w-7 rounded-md hairline bg-surface-2 hover:bg-bear/20 grid place-items-center transition disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {tradingOff ? (
                          <Lock className="h-3 w-3 text-muted-foreground" />
                        ) : (
                          <X className="h-3.5 w-3.5 text-bear" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {trailing && (
        <TrailStopModal
          position={trailing}
          busy={protect.isPending}
          onConfirm={(pct) => protect.mutate({ p: trailing, pct })}
          onClose={() => setTrailing(null)}
        />
      )}
    </div>
  );
}
