import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueries, useMutation, useQueryClient } from "@tanstack/react-query";
import { LiveDot } from "@/components/Delta";
import { Check, ExternalLink, Plug, RefreshCw, Shield, Zap, Loader2, X, AlertTriangle } from "lucide-react";
import { useState, useEffect, useRef } from "react";
import { useAuth } from "@/lib/auth-context";
import { TRADING_DISABLED_MESSAGE, useTradingAllowed } from "@/lib/app-flags";
import { useTrading } from "@/lib/trading-context";
import { activeBroker, brokerInfo, BROKERS, type BrokerId } from "@/lib/broker";
import { apiFor, type AccountSummary } from "@/lib/api/multi-broker";
import { BrokerBadge } from "@/components/BrokerBadge";
import { extendedSessionNow, EXTENDED_HINT, SESSION_LABEL, usSession } from "@/lib/session";
import { EtradeConnect } from "@/components/EtradeConnect";
import { fmtMoney } from "@/lib/market-data";
import { SymbolPicker } from "@/components/SymbolPicker";
import { toast } from "sonner";

// Is an outside-RTH LIMIT order the right default right now? Outside RTH a plain
// LMT is ignored unless it carries the outsideRTH flag, and MKT is not accepted.
// IBKR trades US stocks 23x5 since 2026-12-06; E*TRADE keeps pre/after-hours
// only. See src/lib/session.ts. Takes the desk the ticket is pointed at — the
// two sessions are not the same length, so the default has to follow the desk.
function inExtendedHours(broker: BrokerId): boolean {
  return extendedSessionNow(broker);
}

type BrokerSearch = {
  symbol?: string;
  side?: "BUY" | "SELL";
  type?: "MKT" | "LMT" | "STP";
  price?: number;
  stop?: number;
  tp?: number;
  qty?: number;
};

export const Route = createFileRoute("/_app/broker")({
  head: () => ({ meta: [{ title: "Brokers · NOVA" }] }),
  // Lets other pages (e.g. an alert's "Trade this") pre-fill the ticket.
  validateSearch: (s: Record<string, unknown>): BrokerSearch => {
    const num = (v: unknown) => (v == null || v === "" ? undefined : Number(v));
    return {
      symbol: typeof s.symbol === "string" ? s.symbol : undefined,
      side: s.side === "SELL" ? "SELL" : s.side === "BUY" ? "BUY" : undefined,
      type: s.type === "MKT" || s.type === "LMT" || s.type === "STP" ? s.type : undefined,
      price: num(s.price),
      stop: num(s.stop),
      tp: num(s.tp),
      qty: num(s.qty),
    };
  },
  component: Broker,
});

function Broker() {
  const { user } = useAuth();
  const tradingOff = !useTradingAllowed(user?.email).allowed;
  const qc = useQueryClient();
  const search = Route.useSearch();
  const { isPaper } = useTrading();

  // WHICH DESK THIS TICKET SENDS TO.
  //
  // Both desks report above, side by side — but an order goes to one firm,
  // with that firm's money, so the ticket keeps a choice of its own. It opens
  // on the desk last used and says so on the button and in the confirm.
  const [broker, setBroker] = useState<BrokerId>(() => activeBroker());
  const api = apiFor(broker);
  const desk = brokerInfo(broker);

  // Seed from search params when arriving via an alert's "Trade this" link.
  const [side, setSide] = useState<"BUY" | "SELL">(search.side ?? "BUY");
  const [type, setType] = useState<string>(search.type ?? "LMT");
  const [symbol, setSymbol] = useState((search.symbol ?? "AAPL").toUpperCase());
  const [qty, setQty] = useState(search.qty && search.qty > 0 ? search.qty : 100);
  const [price, setPrice] = useState(search.price ?? 0);
  const [stop, setStop] = useState(search.stop ?? 0);
  const [tp, setTp] = useState(search.tp ?? 0);
  const [fromAlert, setFromAlert] = useState(!!search.symbol && (search.price ?? 0) > 0);
  // Extended-hours execution (pre/after market). Defaults ON when we're in an
  // extended session so a pre/after-market order actually executes.
  const [afterHours, setAfterHours] = useState<boolean>(() => inExtendedHours(broker));
  // GTC by default: a DAY order expires at the close; "I set it and it never
  // filled the next day" is exactly the silent-death trap we're closing.
  const [tif, setTif] = useState<"DAY" | "GTC">("GTC");

  // Live price for the selected symbol — shown next to the ticket and used to
  // auto-fill sensible levels when you pick a new stock.
  const { data: liveQuote } = useQuery({
    queryKey: [broker, "order-quote", symbol],
    queryFn: () => api.getQuotes([symbol]),
    enabled: symbol.trim().length > 0,
    refetchInterval: 3_000,
  });
  const q = liveQuote?.[0];
  const nowPrice = q?.last ?? 0;
  const nowChange = q?.changePct ?? 0;

  // When you pick a NEW symbol, auto-fill the limit price at the live price and
  // suggest a 2% stop / 3% target (mirrored for a short). You can adjust or
  // clear these before sending. Skips when the ticket was prefilled by an alert.
  const autofilledFor = useRef<string>(fromAlert ? symbol : "");
  useEffect(() => {
    if (nowPrice > 0 && autofilledFor.current !== symbol) {
      autofilledFor.current = symbol;
      const p = Number(nowPrice.toFixed(2));
      setPrice(p);
      if (side === "BUY") {
        setStop(Number((p * 0.98).toFixed(2)));
        setTp(Number((p * 1.03).toFixed(2)));
      } else {
        setStop(Number((p * 1.02).toFixed(2)));
        setTp(Number((p * 0.97).toFixed(2)));
      }
    }
  }, [nowPrice, symbol, side]);

  // Changing the symbol drops the old (alert) levels; the effect above then
  // re-fills from the new stock's live price.
  const changeSymbol = (s: string) => {
    setSymbol(s);
    setPrice(0);
    setStop(0);
    setTp(0);
    setFromAlert(false);
    autofilledFor.current = "";
  };

  // The ticket's own desk — the cards on the left each poll their own auth.
  const { data: auth } = useQuery({
    queryKey: [broker, "auth-status"],
    queryFn: () => api.getAuthStatus(),
    refetchInterval: 30_000,
  });

  // EVERY desk's balance, fetched once here and handed down.
  //
  // The cards need them and so does the ticket (the funds on each Send-to
  // button, and "buying power used"). One query set, shared: a second copy
  // behind the same numbers would double the polling for nothing.
  const summaries = useQueries({
    queries: BROKERS.map((b) => ({
      queryKey: [b.id, "summary"] as const,
      queryFn: () => apiFor(b.id).getAccountSummary(),
      refetchInterval: 10_000,
      retry: false,
    })),
  });
  const summaryOf = (id: BrokerId) => summaries[BROKERS.findIndex((b) => b.id === id)];
  // null, not 0, when a desk has not answered: "$0" reads as "this desk is
  // empty", which is a very different thing from "this desk is down".
  const deskFunds = Object.fromEntries(
    BROKERS.map((b) => [b.id, summaryOf(b.id)?.data?.availableFunds ?? null]),
  ) as Record<BrokerId, number | null>;
  const summary = summaryOf(broker)?.data;

  const order = useMutation({
    mutationFn: () => {
      if (!symbol.trim()) throw new Error("Enter a symbol");
      if (!qty || qty <= 0 || !Number.isFinite(qty)) throw new Error("Enter a valid quantity");
      if (type !== "MKT" && (!price || price <= 0)) throw new Error(`${type} orders need a price`);
      // Bracket sanity: a long's stop sits below its target (and, for a priced
      // order, below the entry with the target above); a short is the mirror.
      if (stop > 0 && tp > 0) {
        if (side === "BUY" && stop >= tp) throw new Error("BUY bracket: stop-loss must be below take-profit");
        if (side === "SELL" && stop <= tp) throw new Error("SELL bracket: stop-loss must be above take-profit");
      }
      if (type !== "MKT" && price > 0) {
        if (side === "BUY" && stop > 0 && stop >= price) throw new Error("BUY: stop-loss must be below the limit price");
        if (side === "BUY" && tp > 0 && tp <= price) throw new Error("BUY: take-profit must be above the limit price");
        if (side === "SELL" && stop > 0 && stop <= price) throw new Error("SELL: stop-loss must be above the limit price");
        if (side === "SELL" && tp > 0 && tp >= price) throw new Error("SELL: take-profit must be below the limit price");
      }
      if (afterHours && type === "MKT") throw new Error("After-hours ma LIMIT order j chale — LMT select karo");
      return api.placeOrder({
        symbol: symbol.trim(),
        side,
        quantity: qty,
        orderType: type as "MKT" | "LMT" | "STP",
        price: type === "MKT" ? undefined : price,
        stopLoss: stop > 0 ? stop : undefined,
        takeProfit: tp > 0 ? tp : undefined,
        tif: type === "MKT" ? "DAY" : tif,
        outsideRth: afterHours && type === "LMT",
      });
    },
    onSuccess: (result) => {
      toast.success(`${side} ${qty} ${symbol} sent to ${desk.short} — #${result.orderId} (${result.status})`);
      // The gateway can ACK an order and still silently drop it (dead bridge) —
      // confirm it actually exists in the real order book. On the desk it was
      // sent to: asking the other one would always answer "not there".
      api.verifyOrderLive(result.orderId).then((st) => {
        if (st) toast.success(`✅ ${symbol} order ${desk.short} par LIVE che (${st})`, { duration: 8000 });
        else toast.error(`⚠️ ${symbol} order ${desk.short} order book ma NATHI dekhato — Orders page check karo, jarur pade FARI muko!`, { duration: 20000 });
      });
      // The merged tables, and this desk's own cards.
      qc.invalidateQueries({ queryKey: ["all-orders"] });
      qc.invalidateQueries({ queryKey: ["all-positions"] });
      qc.invalidateQueries({ queryKey: [broker] });
    },
    onError: (e: any) => toast.error(e?.message ?? "Order failed"),
  });

  const [confirmOpen, setConfirmOpen] = useState(false);

  const confirmAndPlace = () => {
    if (!symbol.trim()) { toast.error("Enter a symbol"); return; }
    if (!qty || qty <= 0) { toast.error("Enter a valid quantity"); return; }
    if (type !== "MKT" && (!price || price <= 0)) { toast.error(`${type} orders need a price`); return; }
    setConfirmOpen(true);
  };

  const est = qty * price;
  const connected = auth?.authenticated && auth?.connected;

  return (
    // grid-cols-1, not a bare grid: an implicit column is as wide as its widest
    // unbreakable line, and E*TRADE's 22-character account key pushed both desk
    // cards past the edge of a phone. minmax(0, 1fr) holds the column to the
    // screen and lets that line truncate as it was meant to.
    <div className="p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-2 gap-4">
      {/* BOTH DESKS, ALWAYS.
          This page used to render whichever broker the header switcher had
          selected, so half the money was simply not on screen: a trader with
          an account at each firm saw one balance and had to switch to learn
          the other. The switcher is gone, so the page shows a card per desk
          and each one polls, connects and reconnects only itself — E*TRADE
          expiring overnight must not blank out IBKR beside it. */}
      <div className="min-w-0 space-y-4">
        {BROKERS.map((b) => (
          <DeskCard
            key={b.id}
            broker={b.id}
            summary={summaryOf(b.id)?.data}
            loading={!!summaryOf(b.id)?.isLoading}
          />
        ))}
      </div>

      <div className="rounded-2xl glass p-5">
        <div className="flex items-center justify-between mb-4">
          <div>
            <div className="text-sm font-semibold flex items-center gap-2"><Zap className="h-4 w-4 text-info" /> Order Ticket</div>
            <div className="text-[11px] text-muted-foreground">{isPaper ? "Paper" : "Live"} · Smart Routing</div>
          </div>
        </div>

        {/* WHERE THIS ORDER GOES. Both desks report on the left; money leaves
            exactly one of them, and which one is a decision, not a leftover
            setting from a switcher nobody can see any more. */}
        <div className="mb-3">
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Send to</div>
          <div className="grid grid-cols-2 gap-2">
            {BROKERS.map((b) => {
              const on = b.id === broker;
              return (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => {
                    setBroker(b.id);
                    // Each desk keeps its own session length, so the
                    // extended-hours default has to follow the desk. A MARKET
                    // order is rejected outside regular hours, and at 05:00
                    // IBKR is in pre-market while E*TRADE has not opened — so
                    // a type the new desk cannot accept is moved to one it can.
                    const ext = inExtendedHours(b.id);
                    setAfterHours(ext);
                    if (ext && type === "MKT") setType("LMT");
                  }}
                  className={`h-10 rounded-lg text-xs font-semibold transition inline-flex items-center justify-center gap-2 ${
                    on ? "bg-primary/15 text-primary ring-1 ring-inset ring-primary/40" : "hairline bg-surface-1 text-muted-foreground hover:bg-surface-2"
                  }`}
                >
                  <BrokerBadge broker={b.id} title="" />
                  <span className="num">{deskFunds[b.id] == null ? "—" : `$${fmtMoney(deskFunds[b.id] as number)}`}</span>
                </button>
              );
            })}
          </div>
          <div className="mt-1 text-[10px] text-muted-foreground">
            Available funds at each desk. The order uses {desk.short}'s money only.
          </div>
        </div>

        {fromAlert && (
          <div className="mb-3 rounded-lg bg-info/10 border border-info/20 px-3 py-2 text-[11px] text-info flex items-center gap-2">
            <Zap className="h-3.5 w-3.5 shrink-0" />
            <span>Pre-filled from a TradeScope alert — review the levels, then confirm to send to {desk.short}.</span>
          </div>
        )}

        <div className="grid grid-cols-2 gap-2 mb-3">
          <button onClick={() => setSide("BUY")} className={`h-10 rounded-lg text-sm font-bold transition ${side === "BUY" ? "bg-bull text-background glow-bull" : "hairline bg-surface-1 text-muted-foreground"}`}>BUY</button>
          <button onClick={() => setSide("SELL")} className={`h-10 rounded-lg text-sm font-bold transition ${side === "SELL" ? "bg-bear text-background glow-bear" : "hairline bg-surface-1 text-muted-foreground"}`}>SELL</button>
        </div>

        <div className="space-y-3">
          <Row label="Symbol">
            <SymbolPicker value={symbol} onChange={changeSymbol} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm font-semibold focus:outline-none" />
            {nowPrice > 0 && (
              <div className="mt-1 flex items-center gap-2 text-[11px]">
                <span className="text-muted-foreground">Current price</span>
                <span className="num font-semibold">${fmtMoney(nowPrice)}</span>
                <span className={`num ${nowChange >= 0 ? "text-bull" : "text-bear"}`}>
                  {nowChange >= 0 ? "+" : ""}{nowChange.toFixed(2)}%
                </span>
                <button
                  type="button"
                  onClick={() => { const p = Number(nowPrice.toFixed(2)); setPrice(p); if (side === "BUY") { setStop(Number((p * 0.98).toFixed(2))); setTp(Number((p * 1.03).toFixed(2))); } else { setStop(Number((p * 1.02).toFixed(2))); setTp(Number((p * 0.97).toFixed(2))); } }}
                  className="ml-auto text-primary hover:underline"
                >
                  Use live price
                </button>
              </div>
            )}
          </Row>
          <div className="grid grid-cols-2 gap-3">
            <Row label="Quantity">
              <input type="number" value={qty} onChange={(e) => setQty(+e.target.value)} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm num focus:outline-none" />
            </Row>
            <Row label="Order Type">
              <select value={type} onChange={(e) => setType(e.target.value)} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm focus:outline-none">
                <option>MKT</option><option>LMT</option><option>STP</option>
              </select>
            </Row>
          </div>
          {type !== "MKT" && (
            <Row label={type === "STP" ? "Stop Trigger Price" : "Limit Price"}>
              <input type="number" min={0} step="0.01" value={price} onChange={(e) => setPrice(+e.target.value)} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm num focus:outline-none" />
            </Row>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Row label="Stop Loss (bracket)">
              <input type="number" min={0} step="0.01" value={stop} onChange={(e) => setStop(+e.target.value)} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm num text-bear focus:outline-none" />
            </Row>
            <Row label="Take Profit (bracket)">
              <input type="number" min={0} step="0.01" value={tp} onChange={(e) => setTp(+e.target.value)} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm num text-bull focus:outline-none" />
            </Row>
          </div>

          {/* Extended-hours execution (pre-market / after-hours) */}
          <label className="flex items-center gap-2 text-[11px] cursor-pointer rounded-lg hairline bg-surface-1 px-3 py-2">
            <input
              type="checkbox"
              checked={afterHours}
              onChange={(e) => { setAfterHours(e.target.checked); if (e.target.checked && type === "MKT") setType("LMT"); }}
            />
            <span>
              <span className="font-semibold">After-hours execution</span>
              <span className="text-muted-foreground"> — {EXTENDED_HINT[broker]}</span>
            </span>
          </label>

          {/* GTC vs DAY */}
          {type !== "MKT" && (
            <label className="flex items-center gap-2 text-[11px] cursor-pointer rounded-lg hairline bg-surface-1 px-3 py-2">
              <input type="checkbox" checked={tif === "GTC"} onChange={(e) => setTif(e.target.checked ? "GTC" : "DAY")} />
              <span>
                <span className="font-semibold">GTC — order expire NAHI thay</span>
                <span className="text-muted-foreground"> — fill na thay tya sudhi roj live rahe (logout/app bandh thi farak nahi). Off karo to aaje close par mari jase.</span>
              </span>
            </label>
          )}

          {/* Limit won't fill NOW warning — the "GOOGL 332 didn't buy" trap */}
          {type === "LMT" && price > 0 && nowPrice > 0 &&
            ((side === "BUY" && price < nowPrice) || (side === "SELL" && price > nowPrice)) && (
            <div className="rounded-lg bg-warn/10 border border-warn/20 px-3 py-2 text-[11px] text-warn flex items-start gap-2">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>
                {side === "BUY"
                  ? <>Limit <span className="num font-semibold">${price}</span> atyar na bhaav <span className="num font-semibold">${fmtMoney(nowPrice)}</span> thi NICHE che — <span className="font-semibold">atyare fill NAHI thay</span>, price niche aave tyare j. Turant kharidva "Use live price" dabao ke limit ${fmtMoney(nowPrice)} kar.</>
                  : <>Limit <span className="num font-semibold">${price}</span> atyar na bhaav <span className="num font-semibold">${fmtMoney(nowPrice)}</span> thi UPAR che — <span className="font-semibold">atyare fill NAHI thay</span>. Turant vechva limit ${fmtMoney(nowPrice)} ke niche kar.</>}
              </span>
            </div>
          )}
        </div>

        <div className="mt-5 rounded-xl hairline bg-surface-1 p-4 space-y-2 text-xs">
          {type !== "MKT" && price > 0 && (
            <div className="flex justify-between"><span className="text-muted-foreground">Estimated cost</span><span className="num font-semibold">${est.toLocaleString()}</span></div>
          )}
          {stop > 0 && tp > 0 && price > stop && (
            <div className="flex justify-between"><span className="text-muted-foreground">Reward / Risk</span><span className="num text-bull">{((tp - price) / (price - stop)).toFixed(2)}R</span></div>
          )}
          <div className="flex justify-between"><span className="text-muted-foreground">Buying power used</span><span className="num">{summary?.buyingPower && est > 0 ? ((est / summary.buyingPower) * 100).toFixed(1) : "—"}%</span></div>
        </div>

        <button
          onClick={tradingOff ? undefined : confirmAndPlace}
          disabled={order.isPending || !connected || tradingOff}
          title={tradingOff ? TRADING_DISABLED_MESSAGE : undefined}
          className={`mt-4 w-full h-11 rounded-lg text-sm font-bold tracking-wide ${side === "BUY" ? "bg-bull glow-bull" : "bg-bear glow-bear"} text-background disabled:opacity-40 disabled:grayscale disabled:cursor-not-allowed inline-flex items-center justify-center gap-2`}
        >
          {order.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <>{side} {qty} {symbol}{type === "MKT" ? " MKT" : price > 0 ? ` @ $${price}` : ""}</>}
        </button>
      </div>

      {confirmOpen && (
        <div className="fixed inset-0 z-[60] grid place-items-center bg-black/60 backdrop-blur-sm p-4" onClick={() => setConfirmOpen(false)}>
          <div className="w-full max-w-sm rounded-2xl glass hairline p-6" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2 mb-1">
              <Zap className="h-4 w-4 text-info" />
              <h3 className="text-base font-semibold">Confirm order</h3>
            </div>
            <p className="text-xs text-muted-foreground mb-4">
              Sending to <span className="font-semibold">{desk.name}</span> {isPaper ? "paper" : "live"} account <span className="num">{api.getIBKRAccount()}</span>.
            </p>

            <div className="rounded-xl hairline bg-surface-1 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className={`text-lg font-bold ${side === "BUY" ? "text-bull" : "text-bear"}`}>{side}</span>
                <span className="text-lg font-bold num">{qty} {symbol}</span>
              </div>
              <div className="flex justify-between text-xs"><span className="text-muted-foreground">Order type</span><span className="num">{type === "MKT" ? "Market" : `${type} @ $${fmtMoney(price)}`}</span></div>
              {type !== "MKT" && <div className="flex justify-between text-xs"><span className="text-muted-foreground">Time in force</span><span className="num">{tif === "GTC" ? "GTC · till filled" : "DAY · expires at close"}</span></div>}
              {afterHours && type === "LMT" && <div className="flex justify-between text-xs"><span className="text-muted-foreground">Session</span><span className="num text-warn">{broker === "ibkr" ? `Outside RTH · ${SESSION_LABEL[usSession()]} (23x5)` : "Extended (pre/after-hours)"}</span></div>}
              {nowPrice > 0 && <div className="flex justify-between text-xs"><span className="text-muted-foreground">Current price</span><span className="num">${fmtMoney(nowPrice)}</span></div>}
              {stop > 0 && <div className="flex justify-between text-xs"><span className="text-muted-foreground">Stop loss</span><span className="num text-bear">${fmtMoney(stop)}</span></div>}
              {tp > 0 && <div className="flex justify-between text-xs"><span className="text-muted-foreground">Take profit</span><span className="num text-bull">${fmtMoney(tp)}</span></div>}
              {type !== "MKT" && price > 0 && <div className="flex justify-between text-xs"><span className="text-muted-foreground">Estimated cost</span><span className="num">${est.toLocaleString()}</span></div>}
            </div>

            {!isPaper && (
              <div className="mt-3 rounded-lg bg-bear/10 border border-bear/20 px-3 py-2 text-[11px] text-bear flex items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> Live account — this places a real-money order.
              </div>
            )}

            <div className="mt-5 flex gap-2">
              <button onClick={() => setConfirmOpen(false)} className="flex-1 h-10 rounded-lg hairline bg-surface-1 hover:bg-surface-2 text-sm font-semibold">Cancel</button>
              <button
                onClick={() => { setConfirmOpen(false); order.mutate(); }}
                disabled={order.isPending}
                className={`flex-1 h-10 rounded-lg text-sm font-bold text-background ${side === "BUY" ? "bg-bull glow-bull" : "bg-bear glow-bear"} disabled:opacity-50 inline-flex items-center justify-center gap-2`}
              >
                {order.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : `Confirm ${side}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * One broker's whole standing: who it is, whether it answers, how to bring it
 * back, and what is in it.
 *
 * Every query inside is keyed by THIS broker and reconnects only this broker.
 * That is the point of the card: E*TRADE's token dies at midnight ET every
 * night, and when it does, IBKR beside it must keep reporting — one desk down
 * is a card that says so, never a blank page. The balances come from the
 * parent, which fetches both at once, so a desk is polled once and not twice.
 */
function DeskCard({
  broker,
  summary,
  loading,
}: {
  broker: BrokerId;
  summary?: AccountSummary;
  loading: boolean;
}) {
  const qc = useQueryClient();
  const api = apiFor(broker);
  const info = brokerInfo(broker);
  const [busy, setBusy] = useState(false);

  const { data: auth } = useQuery({
    queryKey: [broker, "auth-status"],
    queryFn: () => api.getAuthStatus(),
    refetchInterval: 30_000,
    retry: false,
  });
  const connected = !!(auth?.authenticated && auth?.connected);
  const account = api.getIBKRAccount();

  const reconnect = async () => {
    setBusy(true);
    try {
      await api.tickle();
      await api.ensureSession(true);
      // This desk's own data, plus the merged tables it feeds.
      qc.invalidateQueries({ queryKey: [broker] });
      qc.invalidateQueries({ queryKey: ["all-positions"] });
      qc.invalidateQueries({ queryKey: ["all-orders"] });
      toast.success(`${info.short} session refreshed`);
    } catch (e: any) {
      toast.error(e?.message ?? `${info.short} reconnect failed — log in again`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-2xl glass p-4 sm:p-5 relative overflow-hidden">
      <div className={`absolute -top-12 -right-12 h-40 w-40 rounded-full blur-3xl ${connected ? "bg-bull/15" : "bg-bear/10"}`} />
      <div className="flex items-center gap-3">
        <div className="h-10 w-10 shrink-0 rounded-lg gradient-primary grid place-items-center glow-primary">
          <Plug className="h-5 w-5 text-background" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold flex flex-wrap items-center gap-x-2 gap-y-0.5">
            {info.name} <BrokerBadge broker={broker} title="" />
          </div>
          <div className="text-[11px] text-muted-foreground truncate">
            {account || "account not detected yet"} · Live · {broker === "etrade" ? "OAuth" : "Client Portal"}
          </div>
        </div>
        <div className={`ml-auto flex shrink-0 items-center gap-2 rounded-full px-2.5 py-1 text-[11px] font-medium ${connected ? "bg-bull/15 text-bull" : "bg-bear/15 text-bear"}`}>
          <LiveDot /> {connected ? "Connected" : "Disconnected"}
        </div>
      </div>

      <div className="mt-5 grid grid-cols-2 gap-2">
        <Health label="API" status={connected ? "OK" : "ERR"} ok={connected} />
        <Health label="Gateway" status={auth?.connected ? "OK" : "ERR"} ok={!!auth?.connected} />
        <Health label="Auth" status={auth?.authenticated ? "OK" : "ERR"} ok={!!auth?.authenticated} />
        <Health label="Order Router" status={connected ? "OK" : "ERR"} ok={connected} />
      </div>

      {/* How you connect depends on the broker: IBKR hands you off to its own
          gateway page, E*TRADE runs an OAuth dance that stays on this page. */}
      {!connected && (
        broker === "etrade" ? (
          <div className="mt-3"><EtradeConnect status={auth} /></div>
        ) : (
          <a href={api.GATEWAY_LOGIN_URL} target="_blank" rel="noreferrer"
            className="mt-3 flex items-center justify-center gap-2 h-10 rounded-lg bg-primary/15 text-primary text-xs font-semibold hover:bg-primary/25 transition">
            <ExternalLink className="h-3.5 w-3.5" /> Log in to {info.short} Gateway
          </a>
        )
      )}

      <div className="mt-3 flex gap-2">
        <button onClick={reconnect} disabled={busy}
          className="flex-1 h-9 rounded-lg hairline bg-surface-1 hover:bg-surface-2 disabled:opacity-50 text-xs font-medium inline-flex items-center justify-center gap-1.5">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Reconnect
        </button>
        <button onClick={() => qc.invalidateQueries({ queryKey: [broker] })}
          className="flex-1 h-9 rounded-lg hairline bg-surface-1 hover:bg-surface-2 text-xs font-medium inline-flex items-center justify-center gap-1.5">
          <Shield className="h-3.5 w-3.5" /> Sync Account
        </button>
      </div>

      <div className="mt-4 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">Account Snapshot</div>
      {loading && !summary ? (
        <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-primary" /></div>
      ) : (
        <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
          {([
            ["Net Liquidation", summary?.netLiquidation],
            ["Buying Power", summary?.buyingPower],
            ["Available Funds", summary?.availableFunds],
            ["Initial Margin", summary?.initMarginReq],
            ["Maintenance Margin", summary?.maintMarginReq],
            ["Excess Liquidity", summary?.excessLiquidity],
          ] as const).map(([k, v]) => (
            <div key={k} className="rounded-lg hairline bg-surface-1 p-2.5">
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{k}</div>
              <div className="text-sm font-semibold num mt-1">{v == null ? "—" : `$${fmtMoney(v)}`}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Health({ label, status, ok }: { label: string; status: string; ok: boolean }) {
  return (
    <div className="flex items-center justify-between rounded-lg hairline bg-surface-1 p-2.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className={`inline-flex items-center gap-1 text-[11px] font-medium ${ok ? "text-bull" : "text-bear"}`}>
        {ok ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />} {status}
      </span>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">{label}</div>
      {children}
    </label>
  );
}
