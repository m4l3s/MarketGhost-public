import type { MarketSnapshot, OpportunityAlert, ReplayFrame } from "../api/types";
import type { MarketObservation } from "../api/types";

export interface ReplayCursor {
  step: number;
  asOf: string;
  markets: MarketSnapshot[];
  observations: MarketObservation[];
  alerts: OpportunityAlert[];
}

/**
 * Fold released frames up to and including `cursor`.
 * Frames with a later step are ignored, so a prefetched future frame
 * cannot appear in the visible state.
 */
export function accumulate(frames: readonly ReplayFrame[], cursor: number): ReplayCursor | null {
  const released = frames
    .filter((frame) => frame.step <= cursor)
    .slice()
    .sort((a, b) => a.step - b.step);
  if (released.length === 0) return null;

  const markets = new Map<string, MarketSnapshot>();
  const observations = new Map<string, MarketObservation>();
  const alerts = new Map<string, OpportunityAlert>();
  let asOf = released[0].as_of;
  let step = released[0].step;

  for (const frame of released) {
    step = frame.step;
    asOf = frame.as_of;
    for (const snapshot of frame.markets) markets.set(snapshot.market.id, snapshot);
    for (const observation of frame.observations) observations.set(observation.id, observation);
    for (const alert of frame.alerts) alerts.set(alert.id, alert);
  }

  return {
    step,
    asOf,
    markets: [...markets.values()],
    observations: [...observations.values()].sort((a, b) => a.available_at.localeCompare(b.available_at) || a.id.localeCompare(b.id)),
    alerts: [...alerts.values()].sort((a, b) => b.as_of.localeCompare(a.as_of) || b.id.localeCompare(a.id)),
  };
}

export function hasFutureMaterial(frames: readonly ReplayFrame[], cursor: number): boolean {
  return frames.some((frame) => frame.step > cursor);
}

/** Button-per-step stays for the short synthetic session. Longer clocks use one scrubber. */
export const REPLAY_STEP_BUTTON_LIMIT = 32;

/** Closed and open observation lists stay bounded during a multi-thousand-row replay. */
export const RELEASED_OBSERVATION_LIMIT = 80;

export function releasedObservationWindow<T>(rows: readonly T[], limit = RELEASED_OBSERVATION_LIMIT): { shown: T[]; hidden: number } {
  if (rows.length <= limit) return { shown: rows.slice(), hidden: 0 };
  return { shown: rows.slice(rows.length - limit), hidden: rows.length - limit };
}
