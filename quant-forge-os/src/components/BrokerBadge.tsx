// Which desk a row belongs to.
//
// With one broker on screen a page heading was enough. With both interleaved
// in the same table the answer has to ride on the row itself, so every
// position, order and fill says where it lives and where closing it would act.
//
// The two brokers get different hues rather than the same neutral chip: at a
// glance down a column the eye should separate them without reading.

import { cn } from "@/lib/utils";
import { brokerInfo, type BrokerId } from "@/lib/broker";

const TONE: Record<BrokerId, string> = {
  ibkr: "bg-sky-500/12 text-sky-400 ring-sky-500/25",
  etrade: "bg-violet-500/12 text-violet-400 ring-violet-500/25",
};

export function BrokerBadge({
  broker,
  className,
  title,
}: {
  broker: BrokerId;
  className?: string;
  /** Overrides the default tooltip; pass "" to drop it. */
  title?: string;
}) {
  const info = brokerInfo(broker);
  return (
    <span
      title={title ?? info.name}
      className={cn(
        "inline-flex shrink-0 items-center rounded px-1.5 py-[1px] text-[9.5px] font-semibold uppercase tracking-wide ring-1 ring-inset",
        TONE[broker],
        className,
      )}
    >
      {info.short}
    </span>
  );
}

/**
 * The same tag where a full badge is too loud — a dense table cell, or beside
 * a number that already carries the emphasis.
 */
export function BrokerDot({
  broker,
  className,
}: {
  broker: BrokerId;
  className?: string;
}) {
  const info = brokerInfo(broker);
  return (
    <span
      title={info.name}
      aria-label={info.name}
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        broker === "ibkr" ? "bg-sky-400" : "bg-violet-400",
        className,
      )}
    />
  );
}
