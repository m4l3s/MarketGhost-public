import type { ReactNode } from "react";
import { Logo, Wordmark } from "./Logo";
import { Pill } from "./ui";
import { formatWhen } from "../api/format";
import type { AppHealth } from "../api/types";

export type ViewId = "radar" | "markets" | "replay";

const VIEWS: { id: ViewId; label: string }[] = [
  { id: "radar", label: "Radar" },
  { id: "markets", label: "Markets" },
  { id: "replay", label: "Replay" },
];

export function Shell({
  view,
  onView,
  health,
  warning,
  children,
}: {
  view: ViewId;
  onView: (view: ViewId) => void;
  health: AppHealth | null;
  warning: string | null;
  children: ReactNode;
}) {
  const synthetic = health?.mode === "synthetic_fixture";
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-16 shrink-0 items-center gap-6 border-b border-line/70 bg-ink px-6">
        <div className="flex items-center gap-3">
          <Logo />
          <Wordmark />
        </div>
        <nav className="flex h-10 items-stretch bg-panel p-0.5" aria-label="Primary">
          {VIEWS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`px-4 text-[14px] ${
                view === item.id ? "bg-panel2 text-paper shadow-[inset_0_-2px_0_#7DFFC3]" : "text-mute hover:text-paper"
              }`}
              aria-current={view === item.id ? "page" : undefined}
              onClick={() => onView(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-3">
          {warning ? <span className="max-w-sm truncate text-[12px] text-warn">{warning}</span> : null}
          {health ? (
            <>
              <Pill tone={synthetic ? "warn" : "bull"}>{synthetic ? "Synthetic fixture" : "Live"}</Pill>
              <span className="text-[13px] text-mute">{synthetic ? "Fixture clock" : "Market clock"}</span>
              <time className="font-mono text-[15px] text-paper" dateTime={health.as_of} title={health.as_of}>
                {formatWhen(health.as_of, true)}
              </time>
            </>
          ) : (
            <span className="text-[13px] text-mute">Clock pending</span>
          )}
        </div>
      </header>
      {health ? (
        <div
          className={`shrink-0 px-6 py-2 text-[13px] ${
            synthetic ? "bg-[#2A2116] text-warn" : "bg-panel text-mute"
          }`}
        >
          {synthetic
            ? "Synthetic fixture. Prices, rules, observations, and alerts on this screen are examples, not a live market."
            : "Live feed. Empty markets and pending sources stay visible. This is not a trading instruction."}
        </div>
      ) : null}
      <main className="mx-auto flex min-h-0 w-full max-w-[2400px] flex-1 flex-col">{children}</main>
    </div>
  );
}
