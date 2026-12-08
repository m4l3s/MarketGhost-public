/** Gaps wider than this are empty time, not a slope and not one compressed bar. */
export const ALIGN_GAP_SECONDS = 900;

export interface PairWindow {
  from: number;
  to: number;
  step: number;
  /** Oldest released point when it is earlier than the event window. */
  earlierFrom: number | null;
}

function finiteSorted(times: readonly number[]): number[] {
  return [...new Set(times.filter((time) => Number.isFinite(time) && time >= 0))].sort((a, b) => a - b);
}

/**
 * Shared UTC window for the primary pair.
 * The event window starts at the first released price candle so an earlier
 * prediction history does not pull that chart's axis backward. It ends at the
 * latest supplied time. Callers pass only observations released at the cursor.
 */
export function pairTimeWindow(
  candleTimes: readonly number[],
  sampleTimes: readonly number[],
  includeEarlier: boolean,
  stepSeconds = 60,
): PairWindow | null {
  const candles = finiteSorted(candleTimes);
  const samples = finiteSorted(sampleTimes);
  const all = finiteSorted([...candles, ...samples]);
  if (all.length < 2) return null;
  const eventFrom = candles[0] ?? samples[0];
  const earliest = all[0];
  const to = all[all.length - 1];
  if (eventFrom == null || earliest == null || to == null || to <= eventFrom) return null;
  const earlierFrom = earliest < eventFrom ? earliest : null;
  const from = includeEarlier && earlierFrom != null ? earlierFrom : eventFrom;
  if (!(to > from)) return null;
  const step = Number.isFinite(stepSeconds) && stepSeconds > 0 ? Math.round(stepSeconds) : 60;
  return { from, to, step, earlierFrom };
}

/**
 * Timestamps that extend a series' time scale to [from, to] without inventing values.
 * Real observations are not returned. A gap above ALIGN_GAP_SECONDS is filled on the
 * shared step so the hole keeps its duration. Shorter spaces stay as drawn segments.
 */
export function coverageStamps(realTimes: readonly number[], from: number, to: number, step: number): number[] {
  if (!(to > from) || !(step > 0)) return [];
  const real = new Set(finiteSorted(realTimes).filter((time) => time >= from && time <= to));
  const anchors = [...real];
  if (!real.has(from)) anchors.push(from);
  if (!real.has(to)) anchors.push(to);
  anchors.sort((a, b) => a - b);
  const stamps = new Set<number>();
  const add = (time: number) => {
    if (time < from || time > to || real.has(time) || stamps.has(time)) return;
    stamps.add(time);
  };
  add(from);
  add(to);
  for (let index = 0; index < anchors.length - 1; index += 1) {
    const start = anchors[index];
    const end = anchors[index + 1];
    if (start == null || end == null || end - start <= ALIGN_GAP_SECONDS) continue;
    const first = Math.floor((start - from) / step) + 1;
    for (let n = first; ; n += 1) {
      const time = from + n * step;
      if (time >= end) break;
      if (time > start) add(time);
    }
  }
  return [...stamps].sort((a, b) => a - b);
}
