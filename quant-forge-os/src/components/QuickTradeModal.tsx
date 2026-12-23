import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Loader2, X, Zap } from "lucide-react";
import { apiFor } from "@/lib/api/multi-broker";
import { useTrading } from "@/lib/trading-context";
import { fmtMoney } from "@/lib/market-data";
import { toast } from "sonner";
import { BROKERS, brokerInfo, activeBroker, type BrokerId } from "@/lib/broker";
import { extendedSessionNow, EXTENDED_HINT } from "@/lib/session";

export interface QuickTradeDefaults {
  /** Suggested entry/limit price (e.g. the alert's entry). */
  price?: number;
  /** Fixed stop level: below `price` for a buy, ABOVE it for a sell-short. Used to derive the trailing % and the position size. */
  stop?: number;
  /** Take-profit level: above price for a buy, below for a sell-short. */
  takeProfit?: number;
}

interface Props {
  symbol: string;
  side: "BUY" | "SELL";
  /** The position in this symbol, SIGNED: positive is long, negative is short.
   *  A long pre-fills the SELL quantity; a short pre-fills the BUY that covers it. */
  ownedQty?: number;
  /**
   * The same thing PER DESK, when the caller knows it.
   *
   * The same symbol can sit at both firms, and an order reaches one of them.
   * Pre-filling a close with the combined size would send a sell for shares
   * this desk does not hold — the other half shorts by accident. Given this
   * map, the ticket reads the size off whichever desk it is pointed at, and
   * re-reads it when that changes. `ownedQty` stays for callers with one
   * number and no desk to attribute it to.
   */
  ownedByBroker?: Partial<Record<BrokerId, number>>;
  /** Which desk the ticket opens on. Defaults to the one last used. */
  broker?: BrokerId;
  defaults?: QuickTradeDefaults;
  onClose: () => void;
}

/**
 * One-tap trade popup used by the Alerts page. Pre-fills sensible values
 * (alert levels, 1%-risk position size, owned quantity for sells, trailing
 * stop) for a buy OR a sell-short; brackets attach to whichever order opens
 * exposure. Everything stays editable before the order is sent to the broker.
 */
// Is an outside-RTH LIMIT order the right default right now? IBKR trades US stocks
// 23x5 since 2026-12-06; E*TRADE keeps pre/after-hours only. See src/lib/session.ts.
// Takes the broker rather than reading a global: the two keep different hours,
// and this ticket's answer must match the desk the order is actually going to.
function inExtendedHours(broker: BrokerId): boolean {
  return extendedSessionNow(broker);
}

export function QuickTradeModal({
  symbol,
  side: initialSide,
  ownedQty: ownedQtyProp = 0,
  ownedByBroker,
  broker: initialBroker,
  defaults,
  onClose,
}: Props) {
  const qc = useQueryClient();
  const { isPaper, currentAccount } = useTrading();

  // WHICH DESK THIS ORDER GOES TO.
  //
  // It used to come from the header switcher, which meant the ticket showed
  // no broker at all and the answer lived two components away. With both
  // brokers on screen everywhere else, the one place the choice genuinely
  // matters is here — an order goes to one firm, with that firm's money.
  const [broker, setBroker] = useState<BrokerId>(() => initialBroker ?? activeBroker());
  const api = apiFor(broker);

  // What THIS desk holds. A short is a negative position: the size that closes
  // it is its magnitude, and the side that closes it is the opposite one.
  const ownedQty = ownedByBroker ? (ownedByBroker[broker] ?? 0) : ownedQtyProp;
  const longQty = ownedQty > 0 ? ownedQty : 0;
  const shortQty = ownedQty < 0 ? -ownedQty : 0;
  const closingSide: "BUY" | "SELL" | null = longQty > 0 ? "SELL" : shortQty > 0 ? "BUY" : null;
  const closingQty = longQty > 0 ? longQty : shortQty;
  const [afterHours, setAfterHours] = useState<boolean>(() => inExtendedHours(broker));

  const [side, setSide] = useState<"BUY" | "SELL">(initialSide);
  // Does this order OPEN exposure (buy when flat/long, sell when flat/short) or
  // CLOSE it (sell a long, buy back a short)? Brackets belong to opening orders
  // only: a child attached to a close would re-open the position the other way
  // the moment it fired. `side` is state, so these follow the BUY/SELL toggle.
  const opening = side !== closingSide;
  const shortEntry = opening && side === "SELL";
  const [qty, setQty] = useState<number>(0);
  // extended hours accepts LMT only — default accordingly
  const [type, setType] = useState<"MKT" | "LMT" | "MIT">(() => (inExtendedHours(broker) ? "LMT" : "MKT"));
  const [price, setPrice] = useState<number>(defaults?.price ?? 0);
  // GTC by default: a DAY limit dies at the close, and "my order was gone the
  // day the price finally touched" is exactly the trap that costs money.
  const [tif, setTif] = useState<"DAY" | "GTC">("GTC");
  const [slMode, setSlMode] = useState<"trail" | "fixed" | "none">(defaults?.stop ? "trail" : "none");
  const [trailPct, setTrailPct] = useState<number>(0);
  const [fixedStop, setFixedStop] = useState<number>(defaults?.stop ?? 0);
  const [tp, setTp] = useState<number>(defaults?.takeProfit ?? 0);

  const { data: quotes } = useQuery({
    queryKey: [broker, "order-quote", symbol],
    queryFn: () => api.getQuotes([symbol]),
    refetchInterval: 3_000,
  });
  const now = quotes?.[0]?.last ?? 0;

  const { data: summary } = useQuery({
    queryKey: [broker, "ibkr-summary"],
    queryFn: () => api.getAccountSummary(),
    staleTime: 30_000,
  });

  // Seed qty + trailing % once prices are known:
  //  - closing order: everything you own / owe (editable).
  //  - opening orders (BUY, or SELL short): size the position so a stop-out
  //    loses ~1% of the account — the single most effective "small losses"
  //    rule there is, and the same on both sides; only the direction of the
  //    risk flips.
  //  - trail % = distance from entry to the alert's stop, in the adverse direction.
  useEffect(() => {
    const ref = defaults?.price || now;
    if (qty === 0) {
      if (closingSide && side === closingSide && closingQty > 0) setQty(closingQty);
      else if (opening && ref > 0) {
        const stopRef = defaults?.stop ?? 0;
        // Risk per share is the distance to the stop in the ADVERSE direction:
        // down to it for a buy, up to it for a short. A stop on the wrong side
        // falls back to 2% so the size is never computed from a negative risk.
        const dist = side === "BUY" ? ref - stopRef : stopRef - ref;
        const perShareRisk = stopRef > 0 && dist > 0 ? dist : ref * 0.02;
        const netLiq = summary?.netLiquidation ?? 0;
        if (netLiq > 0 && perShareRisk > 0) {
          const suggested = Math.floor((netLiq * 0.01) / perShareRisk);
          const affordable = Math.floor((netLiq * 0.95) / ref);
          setQty(Math.max(1, Math.min(suggested, affordable)));
        } else {
          setQty(1);
        }
      }
    }
    if (trailPct === 0 && ref > 0 && defaults?.stop) {
      const dist = side === "BUY" ? ref - defaults.stop : defaults.stop - ref;
      if (dist > 0) setTrailPct(Number(((dist / ref) * 100).toFixed(2)));
    }
    if (price === 0 && ref > 0) setPrice(Number(ref.toFixed(2)));
  }, [now, summary, side, opening, ownedQty, closingSide, closingQty, defaults, qty, trailPct, price]);

  const order = useMutation({
    mutationFn: async () => {
      if (!qty || qty <= 0) throw new Error("Enter a valid quantity");
      if (type !== "MKT" && (!price || price <= 0)) throw new Error(`${type} orders need a price`);
      if (slMode === "trail" && (!trailPct || trailPct <= 0)) throw new Error("Enter a trailing %");
      if (slMode === "fixed" && (!fixedStop || fixedStop <= 0)) throw new Error("Enter a stop price");
      // Selling out of a position? First cancel its leftover bracket orders
      // (GTC stop/target) — otherwise they fire later and flip you short.
      if (closingSide && side === closingSide && closingQty > 0) {
        await api.cancelWorkingOrders({ symbol }).catch(() => {});
      }
      if (afterHours && type !== "LMT") throw new Error("After-hours ma LIMIT order j chale — LMT select karo");
      // Bracket orientation: a buy's stop below / target above, a short's stop
      // above / target below. An inverted pair would fill the "stop" on entry,
      // so it must never reach a broker. A MKT order with no quote yet has no
      // price to check against and must not be blocked by that.
      if (opening) {
        const ref = type !== "MKT" ? price : now;
        const stopOk = slMode !== "fixed" || !(ref > 0) || (side === "BUY" ? fixedStop < ref : fixedStop > ref);
        const tpOk = !(tp > 0) || !(ref > 0) || (side === "BUY" ? tp > ref : tp < ref);
        if (!stopOk) throw new Error(side === "BUY" ? "A buy's stop must sit BELOW the entry price" : "A short's stop must sit ABOVE the entry price");
        if (!tpOk) throw new Error(side === "BUY" ? "A buy's take-profit must sit ABOVE the entry price" : "A short's take-profit must sit BELOW the entry price");
        if (slMode === "fixed" && tp > 0 && (side === "BUY" ? fixedStop >= tp : fixedStop <= tp)) throw new Error("Stop and take-profit are on the wrong sides of each other");
      }
      return api.placeOrder({
        symbol,
        side,
        quantity: qty,
        orderType: type,
        price: type !== "MKT" ? price : undefined,
        // Brackets ride on the order that OPENS exposure, whichever side that is.
        trailingStopPct: opening && slMode === "trail" ? trailPct : undefined,
        stopLoss: opening && slMode === "fixed" ? fixedStop : undefined,
        takeProfit: opening && tp > 0 ? tp : undefined,
        tif: type === "MKT" ? "DAY" : tif,
        outsideRth: afterHours && type === "LMT",
      });
    },
    onSuccess: (result) => {
      toast.success(`${shortEntry ? "SELL SHORT" : side} ${qty} ${symbol} sent to ${brokerInfo(broker).short} — #${result.orderId} (${result.status})`);
      // The gateway has ACKed and still dropped an order before (dead bridge,
      // live money) — always confirm it exists in the real order book.
      api.verifyOrderLive(result.orderId).then((st) => {
        if (st) {
          toast.success(`✅ ${symbol} order ${brokerInfo(broker).short} par LIVE che (${st})`, { duration: 8000 });
        } else {
          toast.error(
            `⚠️ ${symbol} order ${brokerInfo(broker).short} na order book ma NATHI dekhato! Orders page check karo — jarur pade FARI muko.`,
            { duration: 20000 }
          );
        }
      });
      qc.invalidateQueries({ queryKey: ["all-orders"] });
      qc.invalidateQueries({ queryKey: ["all-positions"] });
      qc.invalidateQueries({ queryKey: ["all-balances"] });
      onClose();
    },
    onError: (e: any) => toast.error(e?.message ?? "Order failed"),
  });

  const refPx = type !== "MKT" ? price : now;
  const est = qty * refPx;
  const riskPct =
    opening && summary?.netLiquidation && qty > 0
      ? slMode === "trail" && trailPct > 0
        ? ((qty * refPx * (trailPct / 100)) / summary.netLiquidation) * 100
        : slMode === "fixed" && fixedStop > 0
          ? ((qty * (side === "BUY" ? refPx - fixedStop : fixedStop - refPx)) / summary.netLiquidation) * 100
          : null
      : null;

  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/60 backdrop-blur-sm p-4" onClick={onClose}>
      {/* Never taller than the screen. On a phone the ticket is longer than
          the viewport, and centred without a limit both ends were cut off
          with nothing to scroll — the BUY/SELL button was simply not there.
          The form scrolls; the warnings and the buttons stay pinned below. */}
      <div className="w-full max-w-sm max-h-[calc(100dvh-2rem)] flex flex-col rounded-2xl glass hairline" onClick={(e) => e.stopPropagation()}>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-5 pb-2">
        <div className="flex items-center justify-between mb-1">
          <div className="flex items-center gap-2">
            <Zap className="h-4 w-4 text-info" />
            <h3 className="text-base font-semibold">{symbol}</h3>
            {now > 0 && <span className="text-sm num text-muted-foreground">${fmtMoney(now)}</span>}
          </div>
          <button onClick={onClose} className="h-7 w-7 grid place-items-center rounded-md hover:bg-surface-2">
            <X className="h-4 w-4 text-muted-foreground" />
          </button>
        </div>
        <p className="text-[11px] text-muted-foreground mb-3">
          {brokerInfo(broker).short} {isPaper ? "paper" : "live"} account <span className="num">{currentAccount}</span>
          {longQty > 0 && <> · you hold <span className="num font-semibold">{longQty}</span> shares</>}
          {shortQty > 0 && <> · you are short <span className="num font-semibold">{shortQty}</span> shares</>}
        </p>

        {/* The desk this order goes to. Explicit on the ticket because the
            header no longer carries a switcher — and because the two accounts
            hold different money, so "which broker" is part of the order, not
            a background setting. */}
        <div className="mb-3">
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Send to</div>
          <div className="grid grid-cols-2 gap-2">
            {BROKERS.map((b) => (
              <button
                key={b.id}
                onClick={() => {
                  if (b.id === broker) return;
                  setBroker(b.id);
                  // The two desks keep different hours, and they hold
                  // different amounts of this stock. Closing 41 shares at one
                  // firm is not closing 10 at the other, so the size has to be
                  // re-read rather than carried across.
                  const ext = inExtendedHours(b.id);
                  setAfterHours(ext);
                  // A MARKET order is REJECTED outside regular hours, and the
                  // two desks are not outside them at the same times — at
                  // 05:00 IBKR is in pre-market and E*TRADE has not opened.
                  // So a type that cannot work at the desk just chosen is
                  // moved to one that can; a workable choice is left alone.
                  if (ext && type === "MKT") setType("LMT");
                  const own = ownedByBroker ? (ownedByBroker[b.id] ?? 0) : ownedQtyProp;
                  const closes = own > 0 ? "SELL" : own < 0 ? "BUY" : null;
                  if (closes && side === closes) setQty(Math.abs(own));
                }}
                title={b.name}
                className={`h-9 rounded-lg text-xs font-bold transition ${
                  broker === b.id
                    ? b.id === "ibkr"
                      ? "bg-sky-500/20 text-sky-400 ring-1 ring-sky-500/40"
                      : "bg-violet-500/20 text-violet-400 ring-1 ring-violet-500/40"
                    : "hairline bg-surface-1 text-muted-foreground hover:text-foreground"
                }`}
              >
                {b.short}
              </button>
            ))}
          </div>
          {summary && (
            <div className="mt-1 text-[10px] text-muted-foreground">
              available at {brokerInfo(broker).short}:{" "}
              <span className="num">${(summary.availableFunds ?? 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}</span>
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2 mb-3">
          <button onClick={() => { setSide("BUY"); if (closingSide === "BUY") setQty(closingQty); }} className={`h-9 rounded-lg text-sm font-bold transition ${side === "BUY" ? "bg-bull text-background glow-bull" : "hairline bg-surface-1 text-muted-foreground"}`}>BUY</button>
          <button onClick={() => { setSide("SELL"); if (closingSide === "SELL") setQty(closingQty); }} className={`h-9 rounded-lg text-sm font-bold transition ${side === "SELL" ? "bg-bear text-background glow-bear" : "hairline bg-surface-1 text-muted-foreground"}`}>SELL</button>
        </div>

        <div className="grid grid-cols-2 gap-3 mb-3">
          <label className="block">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Quantity</div>
            <input type="number" min={1} value={qty || ""} onChange={(e) => setQty(Math.floor(+e.target.value))} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm num focus:outline-none" />
          </label>
          <label className="block">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Order Type</div>
            <select value={type} onChange={(e) => { const t = e.target.value as "MKT" | "LMT" | "MIT"; setType(t); if (t === "MIT") setAfterHours(false); }} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm focus:outline-none">
              <option value="MKT">Market</option>
              <option value="LMT">Limit</option>
              <option value="MIT">Touch → Market (MIT)</option>
            </select>
          </label>
        </div>

        {type !== "MKT" && (
          <label className="block mb-3">
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">{type === "MIT" ? "Touch Price" : "Limit Price"}</div>
            <input type="number" min={0} step="0.01" value={price || ""} onChange={(e) => setPrice(+e.target.value)} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm num focus:outline-none" />
          </label>
        )}

        {type === "MIT" && (
          <div className="mb-3 rounded-lg bg-info/10 border border-info/20 px-3 py-2 text-[11px]">
            <span className="font-semibold">MIT:</span> price aa level ne 1 tick pan ade etle turant <span className="font-semibold">MARKET</span> order fire — fill 100% pakku (exact price nahi, market bhaav malse). Regular hours (9:30–16:00 ET) ma j trigger thase; after-hours mate LMT vaparo.
          </div>
        )}

        {type !== "MKT" && (
          <label className="mb-3 flex items-center gap-2 text-[11px] cursor-pointer rounded-lg hairline bg-surface-1 px-3 py-2">
            <input type="checkbox" checked={tif === "GTC"} onChange={(e) => setTif(e.target.checked ? "GTC" : "DAY")} />
            <span>
              <span className="font-semibold">GTC — order expire NAHI thay</span>
              <span className="text-muted-foreground"> — fill na thay tya sudhi roj {brokerInfo(broker).short} par live rahe (logout/app bandh thi farak nathi padto). Off karo to aaje market close par order mari jase.</span>
            </span>
          </label>
        )}

        {/* Extended-hours execution (pre-market / after-hours) */}
        <label className="mb-3 flex items-center gap-2 text-[11px] cursor-pointer rounded-lg hairline bg-surface-1 px-3 py-2">
          <input
            type="checkbox"
            checked={afterHours}
            onChange={(e) => { setAfterHours(e.target.checked); if (e.target.checked) setType("LMT"); }}
          />
          <span>
            <span className="font-semibold">After-hours execution</span>
            <span className="text-muted-foreground"> — {EXTENDED_HINT[broker]}</span>
          </span>
        </label>

        {/* Bracket controls exist for the order that OPENS exposure — a buy, or
            a sell-short — never for a close (its bracket would re-open the
            other way). The default "trail" mode works on both sides: the % is
            a positive distance and both brokers trail in the closing side's
            direction (IBKR TRAIL child side BUY trails above; E*TRADE
            TRAILING_STOP_PRCT on BUY_TO_COVER). */}
        {opening && (
          <>
            <div className="mb-3">
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Stop Loss</div>
              <div className="grid grid-cols-3 gap-1.5 mb-2">
                {([
                  ["trail", "Trailing"],
                  ["fixed", "Fixed"],
                  ["none", "None"],
                ] as const).map(([m, label]) => (
                  <button key={m} onClick={() => setSlMode(m)} className={`h-8 rounded-lg text-xs font-semibold transition ${slMode === m ? "bg-primary/20 text-primary hairline" : "hairline bg-surface-1 text-muted-foreground"}`}>
                    {label}
                  </button>
                ))}
              </div>
              {slMode === "trail" && (
                <div className="flex items-center gap-2">
                  <input type="number" min={0.1} step="0.1" value={trailPct || ""} onChange={(e) => setTrailPct(+e.target.value)} className="w-24 h-9 rounded-lg bg-surface-1 hairline px-3 text-sm num text-bear focus:outline-none" />
                  <span className="text-xs text-muted-foreground">{side === "BUY" ? "% trail — the stop follows the price up and locks in profit" : "% trail — the stop follows the price DOWN and locks in the short's profit"}</span>
                </div>
              )}
              {slMode === "fixed" && (
                <input type="number" min={0} step="0.01" value={fixedStop || ""} onChange={(e) => setFixedStop(+e.target.value)} placeholder={side === "BUY" ? "Stop price (below entry)" : "Stop price (above entry)"} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm num text-bear focus:outline-none" />
              )}
            </div>
            <label className="block mb-3">
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">Take Profit (optional{shortEntry ? ", below entry" : ""})</div>
              <input type="number" min={0} step="0.01" value={tp || ""} onChange={(e) => setTp(+e.target.value)} className="w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm num text-bull focus:outline-none" />
            </label>
          </>
        )}

        <div className="rounded-xl hairline bg-surface-1 p-3 space-y-1.5 text-xs mb-3">
          {est > 0 && <div className="flex justify-between"><span className="text-muted-foreground">Estimated {side === "BUY" ? "cost" : shortEntry ? "short proceeds (margin)" : "proceeds"}</span><span className="num font-semibold">${fmtMoney(est, 0)}</span></div>}
          {riskPct != null && Number.isFinite(riskPct) && riskPct > 0 && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">Risk if stopped out</span>
              <span className={`num font-semibold ${riskPct > 2 ? "text-bear" : "text-muted-foreground"}`}>~{riskPct.toFixed(1)}% of account</span>
            </div>
          )}
        </div>
        </div>

        <div className="shrink-0 hairline-t px-5 pt-3 pb-5">
        {side === "SELL" && longQty === 0 && shortQty === 0 && (
          <div className="mb-3 rounded-lg bg-warn/10 border border-warn/20 px-3 py-2 text-[11px] text-warn flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> Sell short — you hold no {symbol}, so this SELL opens a short position: profit if it is bought back lower, loss if it rises. The stop above protects it.
          </div>
        )}
        {side === "SELL" && longQty > 0 && qty > longQty && (
          <div className="mb-3 rounded-lg bg-warn/10 border border-warn/20 px-3 py-2 text-[11px] text-warn flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> Selling more than the {longQty} you hold shorts the difference.
          </div>
        )}
        {!isPaper && (
          <div className="mb-3 rounded-lg bg-bear/10 border border-bear/20 px-3 py-2 text-[11px] text-bear flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> Live account — this places a real-money order.
          </div>
        )}

        <div className="flex gap-2">
          <button onClick={onClose} className="flex-1 h-10 rounded-lg hairline bg-surface-1 hover:bg-surface-2 text-sm font-semibold">Cancel</button>
          <button
            onClick={() => order.mutate()}
            disabled={order.isPending}
            className={`flex-1 h-10 rounded-lg text-sm font-bold text-background ${side === "BUY" ? "bg-bull glow-bull" : "bg-bear glow-bear"} disabled:opacity-50 inline-flex items-center justify-center gap-2`}
          >
            {order.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : `${shortEntry ? "SELL SHORT" : side} ${qty || ""} ${symbol}`}
          </button>
        </div>
        </div>
      </div>
    </div>
  );
}
