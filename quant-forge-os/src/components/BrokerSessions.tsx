// Both desks in the header, side by side.
//
// This replaces the broker dropdown and the single session pill that sat next
// to it. That pair answered "which broker am I looking at?" — the wrong
// question for someone with money at both. A switcher means one desk is always
// hidden, and the hidden one is exactly where an expired session goes unnoticed
// until an order fails.
//
// So: one pill per broker, each showing its OWN state, each reconnecting its
// OWN session. Nothing is selected, because nothing needs to be — the pages
// below show both brokers at once, and a new order picks its broker on the
// ticket.

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { BROKERS, type BrokerId } from "@/lib/broker";
import { apiFor } from "@/lib/api/multi-broker";

/** One broker's pill. Polls only its own session, reconnects only its own. */
function SessionPill({ broker, marketOpen }: { broker: BrokerId; marketOpen: boolean }) {
  const info = BROKERS.find((b) => b.id === broker) ?? BROKERS[0];
  const api = apiFor(broker);
  const navigate = useNavigate();
  const [reviving, setReviving] = useState(false);

  const { data: status } = useQuery({
    // Keyed by the broker itself, so the two pills never share a cache entry.
    queryKey: [broker, "auth-status"],
    queryFn: () => api.getAuthStatus(),
    refetchInterval: 60_000,
    retry: false,
  });

  const ok = !!status?.authenticated;

  const reviveOrLogin = async () => {
    if (reviving) return;
    setReviving(true);
    try {
      await api.ensureSession(true);
      const st = await api.getAuthStatus();
      if (st?.authenticated) {
        toast.success(`${info.short} session restored`);
        return;
      }
      // Could not be revived from here — send them where this broker signs in.
      const url = api.GATEWAY_LOGIN_URL;
      if (url.startsWith("/")) navigate({ to: url });
      else window.open(url, "_blank", "noopener");
    } catch {
      const url = api.GATEWAY_LOGIN_URL;
      if (url.startsWith("/")) navigate({ to: url });
      else window.open(url, "_blank", "noopener");
    } finally {
      setReviving(false);
    }
  };

  const tone = broker === "ibkr" ? "sky" : "violet";

  return (
    <button
      onClick={() => (ok ? navigate({ to: "/broker" }) : reviveOrLogin())}
      disabled={reviving}
      title={
        ok
          ? `${info.name} — session active`
          : `${info.name} — session expired, tap to reconnect`
      }
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md px-2 h-9 text-[11px] font-semibold transition disabled:opacity-60",
        ok
          ? tone === "sky"
            ? "bg-sky-500/10 text-sky-400 hover:bg-sky-500/20"
            : "bg-violet-500/10 text-violet-400 hover:bg-violet-500/20"
          : "bg-bear/10 text-bear hover:bg-bear/20",
      )}
    >
      {reviving ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : (
        <span
          className={cn(
            "h-1.5 w-1.5 rounded-full",
            ok ? (tone === "sky" ? "bg-sky-400" : "bg-violet-400") : "bg-bear",
          )}
        />
      )}
      <span>{info.short}</span>
      <span className="hidden lg:inline opacity-70">
        {ok ? (marketOpen ? "Live" : "On") : "Expired"}
      </span>
    </button>
  );
}

/**
 * Every broker's session, always visible.
 *
 * `marketOpen` only changes the word on a connected pill (Live vs On); it is
 * passed in rather than read here so the header keeps one clock.
 */
export function BrokerSessions({ marketOpen = false }: { marketOpen?: boolean }) {
  return (
    <div className="inline-flex items-center gap-1">
      {BROKERS.map((b) => (
        <SessionPill key={b.id} broker={b.id} marketOpen={marketOpen} />
      ))}
    </div>
  );
}
