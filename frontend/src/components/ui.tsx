import { useState, type ReactNode } from "react";
import type { ApiError } from "../api/client";
import { sourceStatusLabel } from "../api/format";
import type { Quality, SourceHealth, SourceStatus } from "../api/types";

export function Panel({
  title,
  aside,
  children,
  className = "",
}: {
  title?: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`border border-line bg-panel ${className}`}>
      {title ? (
        <header className="flex items-center justify-between gap-3 border-b border-line px-3 py-1.5">
          <h2 className="text-2xs font-medium uppercase tracking-[0.14em] text-mute">{title}</h2>
          {aside}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export function Field({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-[12px] text-mute">{label}</div>
      <div className={`mt-0.5 break-words text-paper ${mono ? "font-mono text-[13px]" : "text-[15px]"}`}>{value}</div>
    </div>
  );
}

export function Pill({
  children,
  tone = "mute",
}: {
  children: ReactNode;
  tone?: "mute" | "mint" | "bull" | "bear" | "warn";
}) {
  const tones = {
    mute: "border-line text-mute",
    mint: "border-mint/40 text-mint",
    bull: "border-bull/40 text-bull",
    bear: "border-bear/50 text-bear",
    warn: "border-warn/50 text-warn",
  };
  return (
    <span className={`inline-flex items-center border px-1.5 py-0.5 text-[11px] capitalize tracking-wide ${tones[tone]}`}>
      {children}
    </span>
  );
}

export function statusTone(status: SourceStatus | Quality): "mute" | "mint" | "bull" | "bear" | "warn" {
  if (status === "healthy" || status === "fresh") return "bull";
  if (status === "degraded" || status === "stale") return "warn";
  if (status === "offline" || status === "missing") return "bear";
  return "mute";
}

export function Metric({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 px-1 py-1">
      <div className="text-[12px] text-mute">{label}</div>
      <div className="mt-1 whitespace-nowrap font-mono text-[20px] leading-none text-paper">{value}</div>
      {hint ? <div className="mt-1.5 text-[12px] leading-4 text-mute">{hint}</div> : null}
    </div>
  );
}

export function Disclosure({ title, children, lazy = false }: { title: string; children: ReactNode; lazy?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="border-b border-line last:border-b-0" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer list-none px-5 py-3 text-[14px] text-mute hover:bg-panel2 hover:text-paper [&::-webkit-details-marker]:hidden">
        <span className="mr-2 font-mono text-mute">{open ? "–" : "+"}</span>
        {title}
      </summary>
      {lazy && !open ? null : <div className="border-t border-line">{children}</div>}
    </details>
  );
}

export function SourceStrip({ sources }: { sources: SourceHealth[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-4 py-2">
      {sources.map((source) => {
        const tone = statusTone(source.status);
        const dot = tone === "bull" ? "bg-bull" : tone === "warn" ? "bg-warn" : tone === "bear" ? "bg-bear" : "bg-mute";
        return (
          <span key={source.source} className="inline-flex items-center gap-1.5" title={source.detail ?? undefined}>
            <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
            <span className="text-[13px] capitalize text-paper">{source.source}</span>
            <span className={`text-[12px] ${tone === "warn" ? "text-warn" : tone === "bear" ? "text-bear" : tone === "bull" ? "text-bull" : "text-mute"}`}>
              {sourceStatusLabel(source.status)}
            </span>
          </span>
        );
      })}
    </div>
  );
}

export function EmptyCopy({ title, body }: { title: string; body: string }) {
  return (
    <div className="px-5 py-8">
      <div className="text-[15px] font-medium text-paper">{title}</div>
      <p className="prose-measure mt-1.5 text-[14.5px] leading-6 text-mute">{body}</p>
    </div>
  );
}

export function LoadingCopy({ label }: { label: string }) {
  return <div className="px-3 py-4 font-mono text-2xs text-mute">{label}</div>;
}

export function ErrorCopy({ error, onRetry }: { error: ApiError; onRetry?: () => void }) {
  return (
    <div className="px-3 py-4">
      <div className="text-[15px] text-warn">Request failed</div>
      <p className="mt-1 font-mono text-2xs text-mute">
        {error.status || "—"} · {error.code}
      </p>
      <p className="mt-1 text-[14.5px] text-paper">{error.message}</p>
      {onRetry ? (
        <button type="button" className="mt-2 border border-line px-2 py-1 text-2xs uppercase tracking-[0.08em]" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  );
}
