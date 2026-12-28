import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, FileSpreadsheet, FileText, Loader2, History as HistoryIcon } from "lucide-react";
import { buildPdf, buildXlsx, exportRows, nyDay, PDF_MIME, pickTrades, saveFile, XLSX_MIME } from "@/lib/export-trades";
import { BROKERS, type BrokerId } from "@/lib/broker";
import { getAllTimeHistoryAllBrokers } from "@/lib/trade-store";
import { BrokerBadge } from "@/components/BrokerBadge";
import { fmtMoney } from "@/lib/market-data";
import { brokerInfo } from "@/lib/broker";
import { activeBroker } from "@/lib/broker";

export const Route = createFileRoute("/_app/history")({
  head: () => ({ meta: [{ title: "History · NOVA" }, { name: "description", content: `Your executed ${brokerInfo().short} trades.` }] }),
  component: History,
});

// Trading days/times are US/Eastern — grouping by the viewer's IST clock
// split one US session across two days.
const dayKey = (t: number) =>
  new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" }); // YYYY-MM-DD
const dayLabel = (t: number) =>
  new Date(t).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "America/New_York" });
const timeLabel = (t: number) =>
  t ? `${new Date(t).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", timeZone: "America/New_York" })} ET` : "—";

function History() {
  // Every desk's fills, archive plus live window, newest first. Each broker's
  // week of executions is archived into our own DB on every load, so this is
  // ALL-TIME history, not just the last 7 days.
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["trades-all-time-all-brokers"],
    queryFn: () => getAllTimeHistoryAllBrokers(),
    refetchInterval: 10_000, // provisional fills make fresh trades visible in seconds
  });

  const all = data?.trades ?? [];
  const brokenSources = (data?.sources ?? []).filter((s) => s.error);

  // What is listed, counted and exported: the days and the desk picked here.
  // Dates are New York dates, like the day headings below. An empty box is
  // open-ended, so with both empty it is everything since the first trade.
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [desk, setDesk] = useState("all");
  const trades = pickTrades(all, from, to, desk);
  const firstDay = all.length ? nyDay(Math.min(...all.map((t) => t.time))) : "";
  const today = nyDay(Date.now());

  const exportAs = (kind: "xlsx" | "pdf") => {
    const rows = exportRows(trades, (b) => brokerInfo(b as BrokerId).short);
    const span = `${from || firstDay || today} to ${to || today}`;
    const about = [
      "NOVA Terminal - trade history",
      `${desk === "all" ? "All desks" : brokerInfo(desk as BrokerId).short} | ${span} (New York dates) | ${rows.length} executions`,
      `Made ${new Date().toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" })} New York time`,
    ];
    const name = `nova-trades_${desk}_${from || firstDay || today}_to_${to || today}`;
    if (kind === "xlsx") saveFile(buildXlsx(rows, about), `${name}.xlsx`, XLSX_MIME);
    else saveFile(buildPdf(rows, about), `${name}.pdf`, PDF_MIME);
  };

  const buys = trades.filter((t) => t.side === "BUY").length;
  const sells = trades.length - buys;
  const grossTraded = trades.reduce((a, t) => a + Math.abs(t.netAmount || t.price * t.quantity), 0);
  const totalCommission = trades.reduce((a, t) => a + Math.abs(t.commission), 0);

  // Group by day (most recent first)
  const groups = new Map<string, typeof trades>();
  for (const t of [...trades].sort((a, b) => b.time - a.time)) {
    const k = dayKey(t.time);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(t);
  }

  return (
    <div className="p-6 space-y-5">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <HistoryIcon className="h-5 w-5 text-info" /> Trade History
        </h1>
        <p className="text-sm text-muted-foreground">
          All your executed {brokerInfo().short} trades — auto-archived to your own database every time the app loads
          ({brokerInfo().short} itself only keeps ~7 days).
        </p>
      </div>

      <div className="rounded-2xl glass p-4 flex flex-wrap items-end gap-3">
        <label className="text-[10px] uppercase tracking-wider text-muted-foreground">
          From
          <input
            type="date"
            value={from}
            min={firstDay || undefined}
            max={to || today}
            onChange={(e) => setFrom(e.target.value)}
            className="mt-1 block h-9 rounded-lg bg-surface-2 border border-border px-2 text-sm text-foreground num"
          />
        </label>
        <label className="text-[10px] uppercase tracking-wider text-muted-foreground">
          To
          <input
            type="date"
            value={to}
            min={from || firstDay || undefined}
            max={today}
            onChange={(e) => setTo(e.target.value)}
            className="mt-1 block h-9 rounded-lg bg-surface-2 border border-border px-2 text-sm text-foreground num"
          />
        </label>
        <label className="text-[10px] uppercase tracking-wider text-muted-foreground">
          Desk
          <select
            value={desk}
            onChange={(e) => setDesk(e.target.value)}
            className="mt-1 block h-9 rounded-lg bg-surface-2 border border-border px-2 text-sm text-foreground"
          >
            <option value="all">All desks</option>
            {BROKERS.map((b) => (
              <option key={b.id} value={b.id}>{b.short}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={() => { setFrom(""); setTo(""); }}
          disabled={!from && !to}
          className="h-9 rounded-lg border border-border px-3 text-xs font-medium hover:bg-surface-2 disabled:opacity-50"
        >
          All time{firstDay ? ` (since ${firstDay})` : ""}
        </button>
        <div className="flex gap-2 sm:ml-auto">
          <button
            type="button"
            onClick={() => exportAs("xlsx")}
            disabled={trades.length === 0}
            className="h-9 rounded-lg bg-bull/15 text-bull px-3 text-xs font-semibold flex items-center gap-1.5 hover:bg-bull/25 disabled:opacity-50"
          >
            <FileSpreadsheet className="h-4 w-4" /> Excel
          </button>
          <button
            type="button"
            onClick={() => exportAs("pdf")}
            disabled={trades.length === 0}
            className="h-9 rounded-lg bg-bear/15 text-bear px-3 text-xs font-semibold flex items-center gap-1.5 hover:bg-bear/25 disabled:opacity-50"
          >
            <FileText className="h-4 w-4" /> PDF
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Mini label="Executions" value={String(trades.length)} color="text-info" />
        <Mini label="Buys / Sells" value={`${buys} / ${sells}`} color="text-violet" />
        <Mini label="Gross Traded" value={`$${fmtMoney(grossTraded, 0)}`} color="text-bull" />
        <Mini label="Commissions" value={`$${fmtMoney(totalCommission)}`} color="text-bear" />
      </div>

      {isLoading ? (
        <div className="flex justify-center py-20"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
      ) : isError ? (
        <div className="rounded-2xl glass p-10 text-center text-sm">
          <AlertTriangle className="h-6 w-6 text-warn mx-auto mb-3" />
          <div className="font-semibold mb-1">Could not load trade history from {brokerInfo().short}</div>
          <div className="text-muted-foreground text-xs">{(error as Error)?.message}</div>
          <div className="text-muted-foreground text-xs mt-2">Make sure the {brokerInfo().short} gateway is logged in (Broker page).</div>
        </div>
      ) : trades.length === 0 ? (
        <div className="rounded-2xl glass p-10 text-center text-muted-foreground text-sm">
          {all.length === 0
            ? `No executed trades in the last 7 days. Trades placed from this app or ${brokerInfo().short} will appear here.`
            : "No executed trades in the dates and desk picked above."}
        </div>
      ) : (
        <div className="space-y-4">
          {[...groups.entries()].map(([k, dayTrades]) => {
            const dayGross = dayTrades.reduce((a, t) => a + Math.abs(t.netAmount || t.price * t.quantity), 0);
            return (
              <div key={k} className="rounded-2xl glass overflow-hidden">
                <div className="flex items-center justify-between px-4 py-2.5 hairline-b bg-surface-1/50">
                  <div className="text-sm font-semibold">{dayLabel(dayTrades[0].time)}</div>
                  <div className="text-[11px] text-muted-foreground num">{dayTrades.length} trades · ${fmtMoney(dayGross, 0)}</div>
                </div>
                {/* horizontal scroll on narrow screens so columns never collide */}
                <div className="overflow-x-auto scrollbar-thin">
                  <div className="min-w-[560px]">
                    <div className="grid grid-cols-12 px-4 py-2 text-[10px] uppercase tracking-wider text-muted-foreground hairline-b">
                      <div className="col-span-1">Desk</div>
                      <div className="col-span-2">Time</div>
                      <div className="col-span-2">Symbol</div>
                      <div className="col-span-2">Side</div>
                      <div className="col-span-1 text-right">Qty</div>
                      <div className="col-span-2 text-right">Price</div>
                      <div className="col-span-2 text-right">Value</div>
                    </div>
                    {dayTrades.map((t) => (
                      <div key={`${t.broker}:${t.executionId}`} className="grid grid-cols-12 items-center px-4 py-2.5 hairline-b last:border-0 hover:bg-surface-2 transition text-sm">
                        <div className="col-span-1"><BrokerBadge broker={t.broker} /></div>
                        <div className="col-span-2 text-xs text-muted-foreground num whitespace-nowrap">{timeLabel(t.time)}</div>
                        <div className="col-span-2 font-semibold">{t.symbol}</div>
                        <div className="col-span-2">
                          <span className={`text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded ${t.side === "BUY" ? "bg-bull/15 text-bull" : "bg-bear/15 text-bear"}`}>{t.side}</span>
                        </div>
                        <div className="col-span-1 text-right num">{t.quantity}</div>
                        <div className="col-span-2 text-right num whitespace-nowrap">${fmtMoney(t.price)}</div>
                        <div className="col-span-2 text-right num text-muted-foreground whitespace-nowrap">${fmtMoney(Math.abs(t.netAmount || t.price * t.quantity))}</div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Mini({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <div className="rounded-xl glass p-4">
      <div className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">{label}</div>
      <div className={`mt-2 text-xl font-semibold num ${color}`}>{value}</div>
    </div>
  );
}
