import type { Market, MarketObservation } from "./types";

const MAX_RETAINED_CANDLES = 1000;

interface Stamped {
  row: MarketObservation;
  rank: number;
}

function candleStart(row: MarketObservation): string | null {
  return row.payload?.kind === "final_candle" ? row.payload.start : null;
}

/** Higher rank wins when assessment times tie. A later live row outranks stored history. */
function take(current: Stamped | undefined, row: MarketObservation, rank: number): Stamped {
  if (!current) return { row, rank };
  if (row.assessed_at > current.row.assessed_at) return { row, rank };
  if (row.assessed_at < current.row.assessed_at) return current;
  return rank >= current.rank ? { row, rank } : current;
}

/**
 * Merge persisted candle history with candles already held and a latest snapshot.
 * History is applied first. The same observation id collapses to one row.
 * The same candle bucket start collapses to one bar, keeping the later assessment.
 * A live bar that history does not contain stays. Pass latest as null to keep
 * non-candle rows already held, so a late history page cannot wipe books or marks.
 */
export function mergeCandleHistory(
  history: readonly MarketObservation[],
  retained: readonly MarketObservation[],
  latest: readonly MarketObservation[] | null,
): MarketObservation[] {
  const byId = new Map<string, Stamped>();
  const consider = (row: MarketObservation, rank: number) => {
    if (candleStart(row) == null) return;
    byId.set(row.id, take(byId.get(row.id), row, rank));
  };
  for (const row of history) consider(row, 0);
  for (const row of retained) consider(row, 1);
  if (latest) for (const row of latest) consider(row, 2);

  const byStart = new Map<string, Stamped>();
  for (const stamped of byId.values()) {
    const start = candleStart(stamped.row);
    if (!start) continue;
    byStart.set(start, take(byStart.get(start), stamped.row, stamped.rank));
  }
  let series = [...byStart.values()]
    .map((stamped) => stamped.row)
    .sort((a, b) => {
      const startA = candleStart(a) ?? "";
      const startB = candleStart(b) ?? "";
      return startA.localeCompare(startB) || a.id.localeCompare(b.id);
    });
  if (series.length > MAX_RETAINED_CANDLES) series = series.slice(series.length - MAX_RETAINED_CANDLES);

  const others = (latest ?? retained).filter((row) => candleStart(row) == null);
  return [...series, ...others];
}

/**
 * `/observations/latest` is a snapshot of the newest row of each type.
 * Final candles already seen for this market stay, keyed by bar start, so a
 * newly closed bar appends and a revised current bar replaces the same start.
 */
export function mergeLatestSnapshot(
  retained: readonly MarketObservation[],
  latest: readonly MarketObservation[],
): MarketObservation[] {
  return mergeCandleHistory([], retained, latest);
}

export function finalCandleCount(rows: readonly MarketObservation[]): number {
  return rows.filter((row) => row.payload?.kind === "final_candle").length;
}

/** The v1 store persists finalized one-minute trade candles for every enabled Phoenix perpetual. */
export function supportsPersistedCandles(market: Market): boolean {
  return market.kind === "perpetual" && market.listings.some((listing) => listing.source === "phoenix");
}
