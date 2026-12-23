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
// price once seen is kept through a gap: the brokerage session flaps and the
// snapshot 500s for a beat, and without the memory below a card snaps back to
// the stale feed for an interval ("it jumped to old data").
//
// Kept through a gap, not for good. A price is only as good as its age, and
// each of these sources keeps answering with an old one after it has stopped
// being asked or stopped being able to answer:
//
//  - the on-demand quote is only polled in extended hours, and a query that is
//    switched off keeps its last answer. Read at 09:29 with "PRE" on it, it
//    went on being treated as the extended-hours price all through the regular
//    session, and outranked IBKR's live last (212 MP: -$96.46 on the page,
//    +$30.74 in fact);
//  - the remembered IBKR last had no age at all, so when the snapshot went
//    quiet for longer than a beat it outranked the consolidated feed that was
//    still moving;
//  - the consolidated feed, when the price server stops answering, kept its
//    last answer, session and all, and the page went on calling it live.

import { useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { getTsQuotes, getTsSymbolQuotes } from "@/lib/api/alerts";
import { getQuotes, type Position } from "@/lib/api/broker";
import { activeBroker } from "@/lib/broker";

/**
 * How long a remembered IBKR last stands in for a snapshot that has stopped
 * answering. Long enough for a session flap (ten polls); short enough that a
 * source which has gone quiet does not go on outranking one that is moving.
 */
const IBKR_LAST_MAX_AGE_MS = 30_000;
/** How old an on-demand quote may be and still be used. It is polled every five seconds. */
const ADHOC_MAX_AGE_MS = 30_000;
/** How old the consolidated feed's answer may be and still be used. It is polled every two seconds. */
const FEED_MAX_AGE_MS = 30_000;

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
  const { data: quotesData, dataUpdatedAt: feedAt } = useQuery({
    queryKey: ["ts-quotes"],
    queryFn: getTsQuotes,
    refetchInterval: 2_000,
  });
  // A feed that has stopped answering still holds its last answer, session
  // and all. Past half a minute it is a feed that cannot say.
  const now = Date.now();
  const feedQuotes = now - feedAt <= FEED_MAX_AGE_MS ? (quotesData?.quotes ?? []) : [];
  const feedSession = feedQuotes.find((q) => q.session)?.session;
  const extendedHours = feedSession === "PRE" || feedSession === "POST";
  const quoteBySym = new Map(feedQuotes.map((q) => [q.symbol, q]));

  // The symbol list travels in a ref rather than the query key. In the key it
  // would start a brand-new query every time the list churned — no data while
  // it loads and the timer restarting from zero.
  const symsRef = useRef<string[]>([]);
  symsRef.current = symbols;
  const { data: ibkrQuotes = [], dataUpdatedAt: ibkrAt } = useQuery({
    queryKey: [activeBroker(), "live-quotes", scope],
    queryFn: () => getQuotes(symsRef.current),
    enabled: symbols.length > 0,
    refetchInterval: 3_000,
    // One quick retry: without it a single dropped poll leaves the row on its
    // old price for the whole interval.
    retry: 1,
    retryDelay: 400,
  });

  // Last-known price per symbol, with the time of the answer it came in. A
  // failed snapshot comes back as an empty list, so nothing here is touched
  // and the price goes on standing in — for half a minute. See the note above.
  const pxRef = useRef<Map<string, { px: number; at: number }>>(new Map());
  for (const q of ibkrQuotes) {
    // E*TRADE hands back a remembered quote when it cannot read a new one,
    // and says when that one was read: the answer's own time would make an
    // old price new again at every poll.
    const at = (q as { readAt?: number }).readAt ?? ibkrAt;
    if ((q.last ?? 0) > 0) pxRef.current.set(q.symbol, { px: q.last as number, at });
  }

  // On-demand consolidated quotes, for symbols the scanner feed does not carry
  // (a held ETF, say). Only worth polling in extended hours — during regular
  // hours IBKR's last trade is the truth and every symbol is already in the
  // call above. If the feed cannot tell us the session, keep it as a fallback.
  const sorted = [...symbols].sort();
  const adhocOn = sorted.length > 0 && (extendedHours || !feedSession);
  const { data: adhocQuotes, dataUpdatedAt: adhocAt } = useQuery({
    queryKey: ["ts-adhoc-quotes", sorted.join(",")],
    queryFn: () => getTsSymbolQuotes(sorted),
    enabled: adhocOn,
    refetchInterval: 5_000,
    retry: false,
  });
  // Only while it is being asked, and only a recent answer: a query that is
  // switched off still holds the last thing it was told.
  const adhocUsable = adhocOn && now - adhocAt <= ADHOC_MAX_AGE_MS;
  const adhocBySym = new Map(
    (adhocUsable ? (adhocQuotes?.quotes ?? []) : []).filter((q) => (q.price ?? 0) > 0).map((q) => [q.symbol, q]),
  );

  const livePrice = (sym: string): number | undefined => {
    const tsq = quoteBySym.get(sym);
    const adhoc = adhocBySym.get(sym);
    const session = tsq?.session ?? adhoc?.session;
    const extended = session === "PRE" || session === "POST";
    const consolidated = tsq?.price ?? adhoc?.price ?? undefined;
    const kept = pxRef.current.get(sym);
    const ibkr = kept && now - kept.at <= IBKR_LAST_MAX_AGE_MS ? kept.px : undefined;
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
