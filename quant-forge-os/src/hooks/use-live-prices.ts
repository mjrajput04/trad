// One "what is this worth right now" for every page that shows a position.
//
// Why this exists: on 23 Dec the Positions page and the Alerts page showed the
// same two holdings, nine seconds apart, with different numbers — NUAI at
// $5.11 / -$1,547 on one and $5.35 / -$184 on the other. Neither page was
// broken; they were asking different sources. The Alerts page had grown the
// careful answer and Positions was still reading the broker's cached mark.
//
// The careful answer, session by session:
//
//  - REGULAR hours: IBKR's snapshot last IS the tradeable truth, and the
//    broker's own portfolio mark is cached for up to a minute behind it.
//  - PRE / POST: IBKR's last-trade goes STALE in the thin extended book — with
//    few prints, an old one stays "last" — so it reads below the price the
//    whole market can see. The consolidated tape tracks that, so it wins here.
//    This is precisely the NUAI gap above: 07:11 ET, pre-market.
//
// Everything falls back across sources so a row always has a number, and a
// price once seen is never dropped: the brokerage session flaps and the
// snapshot 500s for a beat, and without the memory below a card snaps back to
// the stale feed for an interval ("it jumped to old data").

import { useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { getTsQuotes, getTsSymbolQuotes } from "@/lib/api/alerts";
import { getQuotes, type Position } from "@/lib/api/broker";
import { activeBroker } from "@/lib/broker";

export interface LivePrices {
  /** The best current price for a symbol, or undefined if no source has one. */
  livePrice: (symbol: string) => number | undefined;
  /** True while the market is in pre- or post-market. */
  extendedHours: boolean;
  /** "PRE" | "POST" | "REGULAR" | undefined when the feed cannot say. */
  feedSession: string | undefined;
}

/**
 * Live prices for a set of symbols.
 *
 * `scope` only separates this caller's snapshot cache from other pages'. Two
 * pages polling one cache key with different symbol lists overwrite each
 * other's results, so each page passes its own scope and they stay out of each
 * other's way.
 */
export function useLivePrices(symbols: string[], scope: string): LivePrices {
  // The consolidated feed. Carries the session, which is what decides the
  // preference below, and the pre/post price for symbols IBKR has gone quiet on.
  const { data: quotesData } = useQuery({
    queryKey: ["ts-quotes"],
    queryFn: getTsQuotes,
    refetchInterval: 2_000,
  });
  const feedSession = quotesData?.quotes?.find((q) => q.session)?.session;
  const extendedHours = feedSession === "PRE" || feedSession === "POST";
  const quoteBySym = new Map((quotesData?.quotes ?? []).map((q) => [q.symbol, q]));

  // The symbol list travels in a ref rather than the query key. In the key it
  // would start a brand-new query every time the list churned — no data while
  // it loads and the timer restarting from zero.
  const symsRef = useRef<string[]>([]);
  symsRef.current = symbols;
  const { data: ibkrQuotes = [] } = useQuery({
    queryKey: [activeBroker(), "live-quotes", scope],
    queryFn: () => getQuotes(symsRef.current),
    enabled: symbols.length > 0,
    refetchInterval: 3_000,
    // One quick retry: without it a single dropped poll leaves the row on its
    // old price for the whole interval.
    retry: 1,
    retryDelay: 400,
  });

  // Last-known price per symbol, merged and never dropped. See the note above.
  const pxRef = useRef<Map<string, number>>(new Map());
  for (const q of ibkrQuotes) {
    if ((q.last ?? 0) > 0) pxRef.current.set(q.symbol, q.last as number);
  }

  // On-demand consolidated quotes, for symbols the scanner feed does not carry
  // (a held ETF, say). Only worth polling in extended hours — during regular
  // hours IBKR's last trade is the truth and every symbol is already in the
  // call above. If the feed cannot tell us the session, keep it as a fallback.
  const sorted = [...symbols].sort();
  const { data: adhocQuotes } = useQuery({
    queryKey: ["ts-adhoc-quotes", sorted.join(",")],
    queryFn: () => getTsSymbolQuotes(sorted),
    enabled: sorted.length > 0 && (extendedHours || !feedSession),
    refetchInterval: 5_000,
    retry: false,
  });
  const adhocBySym = new Map(
    (adhocQuotes?.quotes ?? []).filter((q) => (q.price ?? 0) > 0).map((q) => [q.symbol, q]),
  );

  const livePrice = (sym: string): number | undefined => {
    const tsq = quoteBySym.get(sym);
    const adhoc = adhocBySym.get(sym);
    const session = tsq?.session ?? adhoc?.session;
    const extended = session === "PRE" || session === "POST";
    const consolidated = tsq?.price ?? adhoc?.price ?? undefined;
    const ibkr = pxRef.current.get(sym);
    return extended ? (consolidated ?? ibkr) : (ibkr ?? consolidated);
  };

  return { livePrice, extendedHours, feedSession };
}

/**
 * A position repriced from `live`, so the price on screen and the P&L beside
 * it always come from the SAME number. A row showing one price and a P&L
 * computed from another is how "$5.11" ended up next to the loss of a $5.38
 * mark.
 *
 * Returns the position untouched when there is no usable price — better the
 * broker's own figure than a fabricated one.
 */
export function repriced<T extends Position>(pos: T, live: number | undefined): T {
  if (!live || live <= 0 || !(pos.entryPrice > 0)) return pos;
  // Signed quantity gets the cash P&L right for a short on its own. The
  // PERCENTAGE does not: a short gains when the price falls, so its sign has
  // to be flipped or a winning short reads as a loss.
  const dir = pos.quantity < 0 ? -1 : 1;
  return {
    ...pos,
    currentPrice: live,
    marketValue: live * pos.quantity,
    pnl: (live - pos.entryPrice) * pos.quantity,
    pnlPct: ((live - pos.entryPrice) / pos.entryPrice) * 100 * dir,
  };
}
