import type { UTCTimestamp } from "lightweight-charts";
import type { FinalCandle } from "../api/types";

export interface CandleBar {
  time: UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface LineBar {
  time: UTCTimestamp;
  value: number;
}

export function candleRows(candles: readonly FinalCandle[]): CandleBar[] {
  const rows = new Map<number, CandleBar>();
  for (const candle of candles) {
    const time = Math.floor(Date.parse(candle.start) / 1000);
    if (!Number.isFinite(time) || time < 0) continue;
    rows.set(time, {
      time: time as UTCTimestamp,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
    });
  }
  return [...rows.values()].sort((a, b) => a.time - b.time);
}

export function lineRows(points: readonly { time: number; value: number }[]): LineBar[] {
  const rows = new Map<number, number>();
  for (const point of points) {
    if (!Number.isFinite(point.time) || point.time < 0 || !Number.isFinite(point.value)) continue;
    rows.set(point.time, point.value);
  }
  return [...rows.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([time, value]) => ({ time: time as UTCTimestamp, value }));
}

/** Cheap identity for in-place chart updates. Covers length, ends, and every value. */
export function chartSignature(rows: readonly { time: number; close?: number; value?: number }[]): string {
  let acc = rows.length;
  for (const row of rows) {
    acc = (acc + row.time + Math.round((row.close ?? row.value ?? 0) * 1000)) % 1000000007;
  }
  const last = rows[rows.length - 1];
  return last ? `${rows.length}:${rows[0].time}:${last.time}:${acc}` : "0";
}
