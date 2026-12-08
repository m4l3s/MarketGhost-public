import { useCallback, useEffect, useRef, useState } from "react";
import { asApiError, getHealth, type ApiError } from "./api/client";
import type { AppHealth } from "./api/types";
import { Shell, type ViewId } from "./components/Shell";
import { ErrorCopy, LoadingCopy } from "./components/ui";
import { MarketsView } from "./views/MarketsView";
import { RadarView } from "./views/RadarView";
import { ReplayView } from "./views/ReplayView";

export function App() {
  const [view, setView] = useState<ViewId>("radar");
  const [health, setHealth] = useState<AppHealth | null>(null);
  const [bootError, setBootError] = useState<ApiError | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const healthRef = useRef<AppHealth | null>(null);
  healthRef.current = health;

  const loadHealth = useCallback(async (initial: boolean) => {
    try {
      const next = await getHealth();
      setHealth(next);
      setBootError(null);
      setWarning(null);
    } catch (caught) {
      const failure = asApiError(caught);
      if (initial && !healthRef.current) setBootError(failure);
      else setWarning(`Health ${failure.code}: ${failure.message}`);
    }
  }, []);

  useEffect(() => {
    void loadHealth(true);
  }, [loadHealth]);

  const healthReady = health !== null;
  useEffect(() => {
    if (!healthReady) return;
    const timer = window.setInterval(() => void loadHealth(false), 3000);
    return () => window.clearInterval(timer);
  }, [healthReady, loadHealth]);

  return (
    <Shell view={view} onView={setView} health={health} warning={warning}>
      {!health && !bootError ? <LoadingCopy label="Connecting to the market feed…" /> : null}
      {bootError && !health ? <ErrorCopy error={bootError} onRetry={() => void loadHealth(true)} /> : null}
      {health && view === "radar" ? <RadarView health={health} active={view === "radar"} /> : null}
      {health && view === "markets" ? <MarketsView health={health} /> : null}
      {health && view === "replay" ? <ReplayView /> : null}
    </Shell>
  );
}
