// The auto-trader's settings, on the page instead of in a developer's terminal.
//
// The Engine page was built as "one switch": arm it or do not. That left the
// things an owner actually decides — how much per trade, when to take the
// profit, whether it may trade before the bell, and above all whether the
// money is real — reachable only by someone with a shell on the server. Every
// one of them was already an engine setting; this just hands them over.
//
// PRACTICE MODE is the one that matters. A rule that sounds obviously right
// ("take $55, repeat") can be watched on the live market for a week, with the
// same scans, the same picks and the same notifications, before a dollar rides
// on it. The engine guards the switch itself: it cannot be flipped while a
// trade is open, and going from practice to real money turns the auto-trader
// OFF so that real orders always start from a fresh, typed arm.

import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { FlaskConical, Loader2, SlidersHorizontal } from "lucide-react";
import { setEngineAutoSettings, type AutoSettings, type AutoStatus } from "@/lib/api/engine";
import { fmtMoney } from "@/lib/market-data";
import { cn } from "@/lib/utils";

/** The four numbers, with the range the engine itself enforces. */
const FIELDS: {
  key: "autoMaxNotionalUsd" | "autoPaperNotionalUsd" | "autoMinProfitUsd" | "autoMaxSpreadPct";
  label: string;
  hint: (a: AutoStatus) => string;
  min: number;
  max: number;
  step: number;
  read: (a: AutoStatus) => number | undefined;
}[] = [
  {
    key: "autoMaxNotionalUsd", label: "Most per trade ($)", min: 500, max: 200000, step: 500,
    hint: (a) => `A real trade is ${a.fundsPct}% of the desk's free cash, never more than this.`,
    read: (a) => a.maxNotionalUsd,
  },
  {
    key: "autoPaperNotionalUsd", label: "Practice trade size ($)", min: 500, max: 200000, step: 500,
    hint: () => "Practice has no balance to size from, so it uses this (under the cap above).",
    read: (a) => a.paperNotionalUsd,
  },
  {
    key: "autoMinProfitUsd", label: "Take profit from ($)", min: 10, max: 5000, step: 5,
    hint: () => "Once a trade is this far ahead its profit stop goes in, right under the price.",
    read: (a) => a.minProfitUsd,
  },
  {
    key: "autoMaxSpreadPct", label: "Widest bid/ask allowed (%)", min: 0.05, max: 5, step: 0.05,
    hint: () => "Buying costs half the spread at once: 0.2% of $30,000 is $30 before the trade starts.",
    read: (a) => a.maxSpreadPct,
  },
];

export function EngineSettings({ auto }: { auto: AutoStatus }) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ["engine-status"] });
  const save = useMutation({
    mutationFn: (cfg: Partial<AutoSettings>) => setEngineAutoSettings(cfg),
    onSuccess: () => { refresh(); toast.success("Saved"); },
    onError: (e: Error) => toast.error(e.message),
  });

  // An engine from before this card sends no paperNotionalUsd; the practice
  // switch would be refused there, so it is shown but disabled with the reason.
  const supported = auto.paperNotionalUsd != null;
  const paper = !!auto.paper;
  const holding = auto.desks
    ? auto.desks.some((d) => d.position && d.position.status !== "closed")
    : !!auto.position && auto.position.status !== "closed";

  const [draft, setDraft] = useState<Record<string, string>>({});
  // Refill a field from the engine whenever the engine's value changes and the
  // owner is not in the middle of typing a different one.
  const sig = FIELDS.map((f) => f.read(auto)).join("|");
  useEffect(() => { setDraft({}); }, [sig]);

  const setMode = (toPaper: boolean) => {
    if (toPaper === paper) return;
    if (!toPaper && !window.confirm(
      "Switch to REAL money?\n\nThe auto-trader will be turned OFF. Nothing is sent until you arm it again.",
    )) return;
    save.mutate({ autoPaper: toPaper });
  };

  const dirty = FIELDS.filter((f) => draft[f.key] !== undefined && Number(draft[f.key]) !== f.read(auto));
  const invalid = dirty.find((f) => {
    const v = Number(draft[f.key]);
    return !Number.isFinite(v) || v < f.min || v > f.max;
  });
  const saveNumbers = () => {
    const cfg: Partial<AutoSettings> = {};
    for (const f of dirty) cfg[f.key] = Number(draft[f.key]);
    save.mutate(cfg);
  };

  return (
    <section className="rounded-2xl glass p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <SlidersHorizontal className="h-4 w-4 text-primary" /> Settings
        </div>
        {/* Practice / real. Two buttons, not a toggle: the state has to be readable at a glance. */}
        <div className="ml-auto inline-flex rounded-lg hairline bg-surface-1 p-0.5" role="group" aria-label="Money">
          {[
            { id: true, label: "Practice" },
            { id: false, label: "Real money" },
          ].map((m) => (
            <button
              key={m.label}
              type="button"
              aria-pressed={paper === m.id}
              disabled={!supported || holding || save.isPending}
              onClick={() => setMode(m.id)}
              title={!supported ? "The engine on the server is older than this switch" : holding ? "Close the open trade first" : undefined}
              className={cn(
                "px-3 py-1 text-xs font-semibold rounded-md transition disabled:opacity-50",
                paper === m.id
                  ? m.id ? "bg-info/20 text-info" : "bg-bear/20 text-bear"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {paper ? (
        <div className="rounded-xl border border-info/40 bg-info/10 px-3 py-2 text-[11px] text-info flex items-start gap-2">
          <FlaskConical className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>
            <strong>PRACTICE MODE.</strong> Nothing is sent to IBKR or E*TRADE. The scans, the picks,
            the profit stop and the notifications (marked [PAPER]) all run on the live market with{" "}
            ${fmtMoney(auto.paperNotionalUsd ?? 0, 0)} of pretend money per trade.
          </span>
        </div>
      ) : (
        <div className="text-[11px] text-muted-foreground">
          {supported
            ? holding
              ? "A trade is open, so the money cannot be switched until it closes."
              : "Practice runs the same auto-trader on the live market without sending an order — a way to watch a rule for a week before paying for it."
            : "Practice mode needs the newer engine on the server."}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {FIELDS.map((f) => {
          const cur = f.read(auto);
          const val = draft[f.key] ?? (cur == null ? "" : String(cur));
          const bad = draft[f.key] !== undefined && (!Number.isFinite(Number(val)) || Number(val) < f.min || Number(val) > f.max);
          return (
            <label key={f.key} className="block">
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1">{f.label}</div>
              <input
                type="number"
                inputMode="decimal"
                min={f.min}
                max={f.max}
                step={f.step}
                value={val}
                disabled={cur == null}
                onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                className={cn(
                  "w-full h-9 rounded-lg bg-surface-1 hairline px-3 text-sm num focus:outline-none disabled:opacity-50",
                  bad && "border border-bear/60",
                )}
              />
              <div className={cn("mt-1 text-[10px] leading-snug", bad ? "text-bear" : "text-muted-foreground")}>
                {bad ? `Between ${f.min} and ${f.max}` : f.hint(auto)}
              </div>
            </label>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        {([
          ["autoPremarket", "Pre-market", auto.premarket],
          ["autoAfterHours", "After-hours", auto.afterHours],
          ["autoOvernight", "Overnight (IBKR)", auto.overnight],
        ] as const).filter(([, , on]) => on != null).map(([key, label, on]) => (
          <label key={key} className="inline-flex items-center gap-2 text-xs cursor-pointer">
            <input
              type="checkbox"
              checked={!!on}
              disabled={save.isPending}
              onChange={(e) => save.mutate({ [key]: e.target.checked })}
              className="h-4 w-4 accent-[var(--primary)]"
            />
            {label}
          </label>
        ))}
        <span className="text-[10px] text-muted-foreground">
          Regular hours are always on. Outside them quotes are wide, and at E*TRADE the profit stop cannot trigger until 09:30 ET.
        </span>
        <button
          type="button"
          onClick={saveNumbers}
          disabled={!dirty.length || !!invalid || save.isPending}
          className="ml-auto inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-primary/15 text-primary hover:bg-primary/25 text-xs font-semibold transition disabled:opacity-40"
        >
          {save.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Save
        </button>
      </div>
    </section>
  );
}
