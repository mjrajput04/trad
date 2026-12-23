import { useEffect, useState } from "react";

/**
 * The time, read again every `everyMs`.
 *
 * For a page that has to notice time passing while nothing else makes it
 * draw. A read that has stopped arriving does not redraw the page — and that
 * is exactly when the page has to say how old its figures are.
 */
export function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}
