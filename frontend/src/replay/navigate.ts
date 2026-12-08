import type { FinalCandle, Market, MarketObservation, OpportunityAlert } from "../api/types";

export interface TradeCandleGroup {
  key: string;
  marketId: string;
  source: string;
  intervalSeconds: number;
  candles: FinalCandle[];
}

/** Identity of frames the cursor has released. A cached future frame does not change it. */
export function releasedFrameStamp(frames: readonly { step: number }[], cursor: number): string {
  let count = 0;
  let acc = 0;
  for (const frame of frames) {
    if (frame.step > cursor) continue;
    count += 1;
    acc = (acc + frame.step + 1) % 10000019;
  }
  return `${cursor}:${count}:${acc}`;
}

/** Steps at or below `target` that are not already cached. Forward jumps must fill these before the cursor moves. */
export function missingSteps(cached: readonly number[], target: number): number[] {
  const have = new Set(cached);
  const missing: number[] = [];
  const end = Math.max(0, target);
  for (let step = 0; step <= end; step += 1) {
    if (!have.has(step)) missing.push(step);
  }
  return missing;
}

/** Backward seeks render the cached prefix. Forward seeks name the uncached steps still required. */
export function seekPlan(cached: readonly number[], cursor: number, target: number): { cursor: number; fetch: number[] } {
  const bounded = Math.max(0, target);
  if (bounded <= cursor) return { cursor: bounded, fetch: [] };
  return { cursor: bounded, fetch: missingSteps(cached, bounded) };
}

/** Alert markers and navigation only see steps the cursor has released. Cached future frames stay hidden. */
export function releasedAlertSteps(frames: readonly { step: number; alerts: readonly unknown[] }[], cursor: number): number[] {
  return frames
    .filter((frame) => frame.step <= cursor && frame.alerts.length > 0)
    .map((frame) => frame.step)
    .sort((a, b) => a - b);
}

export interface TimelineMark {
  step: number;
  asOf: string;
  anomalyCount: number;
}

/** One marker per released step. The count is distinct anomalies available at that step. */
export function releasedTimelineMarks(
  frames: readonly { step: number; as_of: string; alerts: readonly { anomaly: { id: string } }[] }[],
  cursor: number,
): TimelineMark[] {
  const seen = new Set<string>();
  const marks: TimelineMark[] = [];
  for (const frame of frames.filter((item) => item.step <= cursor).sort((a, b) => a.step - b.step)) {
    for (const alert of frame.alerts) seen.add(alert.anomaly.id);
    if (frame.alerts.length === 0) continue;
    marks.push({ step: frame.step, asOf: frame.as_of, anomalyCount: seen.size });
  }
  return marks;
}

export function alertReleaseStep(
  frames: readonly { step: number; alerts: readonly { id: string }[] }[],
  cursor: number,
  alertId: string,
): number | null {
  const steps = frames
    .filter((frame) => frame.step <= cursor && frame.alerts.some((alert) => alert.id === alertId))
    .map((frame) => frame.step);
  if (steps.length === 0) return null;
  return Math.min(...steps);
}

export function groupTradeCandles(observations: readonly MarketObservation[]): TradeCandleGroup[] {
  const groups = new Map<string, TradeCandleGroup>();
  for (const row of observations) {
    if (row.payload?.kind !== "final_candle") continue;
    const start = Date.parse(row.payload.start);
    const end = Date.parse(row.payload.end);
    const seconds = Math.round((end - start) / 1000);
    const intervalSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : 60;
    const key = `${row.market_id}|${row.source}|${intervalSeconds}`;
    const group = groups.get(key) ?? { key, marketId: row.market_id, source: row.source, intervalSeconds, candles: [] };
    group.candles.push(row.payload);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export interface AnomalyGroup {
  anomalyId: string;
  alerts: OpportunityAlert[];
  relatedNames: string[];
}

/** One anomaly can fan out across several relationship edges. Distinct anomaly ids stay separate. */
export function groupAlertsByAnomaly(alerts: readonly OpportunityAlert[], names: ReadonlyMap<string, string>): AnomalyGroup[] {
  const groups: AnomalyGroup[] = [];
  const index = new Map<string, AnomalyGroup>();
  for (const alert of alerts) {
    const existing = index.get(alert.anomaly.id);
    const related = names.get(alert.linked_market_id) ?? alert.linked_market_id;
    if (existing) {
      existing.alerts.push(alert);
      if (!existing.relatedNames.includes(related)) existing.relatedNames.push(related);
      continue;
    }
    const created = { anomalyId: alert.anomaly.id, alerts: [alert], relatedNames: [related] };
    index.set(alert.anomaly.id, created);
    groups.push(created);
  }
  return groups;
}

export interface ReplayFocus {
  priceId: string | null;
  predictionId: string | null;
}

/**
 * Primary pair from markets released at this clock.
 * Phoenix perpetual is preferred. The related prediction is the one tied to a
 * released alert when one exists; otherwise the only prediction, or the first
 * released prediction contract. Other venues stay selectable.
 */
export function defaultReplayFocus(markets: readonly Market[], alerts: readonly OpportunityAlert[]): ReplayFocus {
  const phoenix = markets.find((market) => market.kind === "perpetual" && market.listings.some((listing) => listing.source === "phoenix"));
  const price = phoenix ?? markets.find((market) => market.kind === "perpetual") ?? markets.find((market) => market.kind === "spot") ?? null;
  const linked = new Set<string>();
  if (price) {
    for (const alert of alerts) {
      const other = alert.anomaly.market_id === price.id ? alert.linked_market_id : alert.linked_market_id === price.id ? alert.anomaly.market_id : null;
      if (other && markets.some((market) => market.id === other && market.kind === "prediction")) linked.add(other);
    }
  }
  const prediction = markets.find((market) => linked.has(market.id)) ?? markets.find((market) => market.kind === "prediction") ?? null;
  return { priceId: price?.id ?? null, predictionId: prediction?.id ?? null };
}

export function focusedCandleGroup(groups: readonly TradeCandleGroup[], marketId: string | null, intervalSeconds: number | null): TradeCandleGroup | null {
  const matches = groups.filter((group) => group.marketId === marketId);
  if (matches.length === 0) return null;
  if (intervalSeconds != null) {
    const exact = matches.find((group) => group.intervalSeconds === intervalSeconds);
    if (exact) return exact;
  }
  return matches.slice().sort((a, b) => a.intervalSeconds - b.intervalSeconds)[0] ?? null;
}

export function hypotheticalWatchlistCopy(title: string): string | null {
  if (!title.toLowerCase().includes("hypothetical watchlist")) return null;
  return "Hypothetical configured watchlist. These links were activated for the replay and are not evidence the watchlist existed at the time. An alert is an investigation candidate, not a trade, a profit, or a cause.";
}

export function controlCaseCopy(caseId: string): string | null {
  if (caseId !== "btc-control-2026-12-04") return null;
  return "Negative control for the December 5 shock and the later Satoshi reaction. Alerts in this window are separate observations. They do not show that the same reaction happened here.";
}
