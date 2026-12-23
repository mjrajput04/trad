import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { BellRing, ExternalLink, Loader2 } from "lucide-react";
import { isControlAccount } from "@/lib/app-flags";
import { testEnginePush, type PushTestResult } from "@/lib/api/engine";
import { useAuth } from "@/lib/auth-context";
import { useTrading } from "@/lib/trading-context";
import { getAuthStatus, gatewayLoginUrl } from "@/lib/api/broker";
import { AdminUsers } from "@/components/AdminUsers";
import { NasscordToggle, isNasscordAdmin } from "@/components/MaintenanceGate";
import { TradingControl } from "@/components/TradingControl";
import { brokerInfo } from "@/lib/broker";
import { activeBroker } from "@/lib/broker";

const ADMIN_EMAIL = "nssphx@gmail.com";

export const Route = createFileRoute("/_app/settings")({
  head: () => ({ meta: [{ title: "Settings · NOVA" }, { name: "description", content: "Account, broker connection and trading mode." }] }),
  component: Settings,
});

function Settings() {
  const { user, signOut } = useAuth();
  const { isPaper, setIsPaper, paperConfigured, liveAccount, paperAccount, currentAccount } = useTrading();

  const { data: authStatus } = useQuery({
    queryKey: [activeBroker(), "ibkr-auth"],
    queryFn: getAuthStatus,
    refetchInterval: 30_000,
  });

  return (
    <div className="p-6 max-w-4xl space-y-5">
      <div>
        <h1 className="text-xl font-semibold">Settings</h1>
        <p className="text-sm text-muted-foreground">Account, broker connection and trading mode.</p>
      </div>

      <section className="rounded-2xl glass overflow-hidden">
        <div className="px-5 py-3 hairline-b text-sm font-semibold">Profile</div>
        <Row label="Email" value={user?.email ?? "—"} />
        <Row label="User ID" value={user?.id ? `${user.id.slice(0, 8)}…` : "—"} />
        <div className="px-5 py-3.5 flex justify-end">
          <button onClick={() => signOut()} className="text-[11px] text-bear hover:underline">Sign out</button>
        </div>
      </section>

      <section className="rounded-2xl glass overflow-hidden">
        <div className="px-5 py-3 hairline-b text-sm font-semibold">{brokerInfo().short} Connection</div>
        <Row label="Gateway" value={gatewayLoginUrl()} />
        <Row
          label="Session"
          value={
            authStatus?.authenticated
              ? "Authenticated"
              : authStatus?.connected
                ? "Connected (not authenticated)"
                : "Disconnected"
          }
        />
        <Row label="Active account" value={currentAccount} />
        <div className="px-5 py-3.5 flex justify-end">
          <a href={gatewayLoginUrl()} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-[11px] text-info hover:underline">
            <ExternalLink className="h-3 w-3" /> Open gateway login
          </a>
        </div>
      </section>

      <section className="rounded-2xl glass overflow-hidden">
        <div className="px-5 py-3 hairline-b text-sm font-semibold">Trading Mode</div>
        <Row label="Live account" value={liveAccount} />
        <Row label="Paper account" value={paperConfigured ? paperAccount : "Not configured"} />
        <div className="grid grid-cols-3 px-5 py-3.5 items-center">
          <div className="text-xs text-muted-foreground">Mode</div>
          <div className="col-span-2 flex items-center justify-between">
            <span className="text-sm num">{isPaper ? "Paper" : "Live"}</span>
            <button
              onClick={() => setIsPaper(!isPaper)}
              disabled={!paperConfigured}
              className={`relative h-6 w-11 rounded-full transition disabled:opacity-40 disabled:cursor-not-allowed ${isPaper ? "bg-warn" : "bg-bull"}`}
            >
              <span className="absolute top-0.5 h-5 w-5 rounded-full bg-background transition" style={{ left: isPaper ? 2 : 22 }} />
            </button>
          </div>
        </div>
        <div className="px-5 pb-4 text-[11px] text-muted-foreground">
          {paperConfigured
            ? "The gateway session must be logged into the selected account for its data and orders to work."
            : "Paper mode is disabled — set VITE_IBKR_PAPER_ACCOUNT_ID to your paper account to enable it."}
        </div>
      </section>

      {isControlAccount(user?.email) && <PushTest />}

      {isNasscordAdmin(user?.email) && <TradingControl />}

      {isNasscordAdmin(user?.email) && <NasscordToggle />}

      {user?.email?.toLowerCase() === ADMIN_EMAIL && <AdminUsers adminEmail={ADMIN_EMAIL} />}
    </div>
  );
}

/**
 * Ring the phone from the desktop.
 *
 * Push itself is Android-only here — there is no web-push registration, so
 * this page can never receive a notification. What it CAN do is prove the
 * server half works, which is the half that breaks: the service account, the
 * token lookup, the OAuth exchange and FCM's verdict all live on the box, and
 * the phone's own copy of this button is no use when the complaint is that the
 * phone has gone quiet.
 *
 * Owner-only, because it reaches a real handset.
 */
function PushTest() {
  const [result, setResult] = useState<PushTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const send = useMutation({
    mutationFn: testEnginePush,
    onMutate: () => {
      setResult(null);
      setError(null);
    },
    onSuccess: setResult,
    onError: (e: Error) => setError(e.message),
  });

  const tone = error || (result && !result.ok) ? "text-bear" : result?.ok ? "text-bull" : "";
  const headline = error
    ? error
    : !result
      ? null
      : result.ok
        ? `Sent to ${result.sent} phone${result.sent === 1 ? "" : "s"} — it should arrive in a second or two.`
        : (result.why[0] ?? "Nothing was sent, and the server gave no reason.");

  return (
    <section className="rounded-2xl glass overflow-hidden">
      <div className="px-5 py-3 hairline-b text-sm font-semibold">Notifications</div>
      <div className="px-5 py-4 space-y-3">
        <div className="flex items-start justify-between gap-4">
          <p className="text-[11px] text-muted-foreground leading-relaxed max-w-md">
            Sends one push to the phones signed in to this account, by the same route a real
            alert takes. Notifications are delivered to the Android app only — this page cannot
            receive one, it can only prove the server can send it.
          </p>
          <button
            onClick={() => send.mutate()}
            disabled={send.isPending}
            className="shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[11px] text-info hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {send.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <BellRing className="h-3 w-3" />}
            Send test
          </button>
        </div>

        {headline && (
          <div className={`rounded-lg bg-muted/60 border-l-2 ${result?.ok ? "border-bull" : "border-bear"} px-3 py-2.5 space-y-1`}>
            <p className={`text-[11.5px] leading-relaxed ${tone}`}>{headline}</p>
            {result && result.devices > 0 && (
              <p className="text-[10.5px] num text-muted-foreground">
                {result.devices} phone(s) registered
                {result.dead > 0 && ` · ${result.dead} stale token(s) removed`}
              </p>
            )}
            {/* On a failure the first line is already the headline. */}
            {result?.why.slice(result.ok ? 0 : 1).map((w) => (
              <p key={w} className="text-[11px] text-muted-foreground leading-relaxed">{w}</p>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-3 px-5 py-3.5 items-center hairline-b last:border-0">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="col-span-2 text-sm num break-all">{value}</div>
    </div>
  );
}
