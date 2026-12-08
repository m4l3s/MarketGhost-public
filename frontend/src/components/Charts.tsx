import { useLayoutEffect, useRef } from "react";
import {
  ColorType,
  createChart,
  type AutoscaleInfo,
  type IChartApi,
  type ISeriesApi,
  type LineData,
  type UTCTimestamp,
  type WhitespaceData,
} from "lightweight-charts";
import { formatPrice, formatProbability, formatQty, unitLabel } from "../api/format";
import type { FinalCandle, MarketObservation, PricePoint, Source } from "../api/types";
import { ALIGN_GAP_SECONDS, coverageStamps } from "../replay/chartWindow";
import { candleRows, chartSignature, lineRows, type CandleBar, type LineBar } from "./chartData";

interface LinePoint {
  time: number;
  value: number;
}

function mountChart(node: HTMLDivElement, height: number) {
  const chart = createChart(node, {
    width: node.clientWidth,
    height,
    layout: {
      background: { type: ColorType.Solid, color: "#12171F" },
      textColor: "#A7B1C0",
      fontFamily: "IBM Plex Sans, sans-serif",
      fontSize: 11,
    },
    grid: {
      vertLines: { color: "#2A3342" },
      horzLines: { color: "#2A3342" },
    },
    rightPriceScale: { borderColor: "#2A3342" },
    timeScale: { borderColor: "#2A3342", timeVisible: true, secondsVisible: false, shiftVisibleRangeOnNewBar: false },
    localization: {
      timeFormatter: (time: UTCTimestamp | string) => (typeof time === "number" ? `${new Date(time * 1000).toISOString().slice(11, 19)}Z` : String(time)),
    },
    crosshair: {
      vertLine: { color: "#7DFFC3", labelBackgroundColor: "#1A2130" },
      horzLine: { color: "#7DFFC3", labelBackgroundColor: "#1A2130" },
    },
  });
  return chart;
}

function lockTimeScale(chart: IChartApi, lock: boolean) {
  chart.applyOptions({
    handleScroll: !lock,
    handleScale: !lock,
  });
}

function followSeries(chart: IChartApi, rows: { time: number }[], fittedStart: { current: number | null }) {
  if (rows.length === 0) return;
  if (rows[0].time !== fittedStart.current) {
    fittedStart.current = rows[0].time;
    chart.timeScale().fitContent();
    return;
  }
  chart.timeScale().scrollToRealTime();
}

export interface ChartWindow {
  from: number;
  to: number;
  step?: number;
}

function windowKeyOf(align: ChartWindow | null): string {
  if (!align || !(align.to > align.from)) return "";
  return `${align.from}:${align.to}:${align.step ?? 60}`;
}

function coverageTimes(real: readonly number[], align: ChartWindow | null): number[] {
  if (!align || !(align.to > align.from)) return [];
  return coverageStamps(real, align.from, align.to, align.step ?? 60);
}

function appendIndex(previous: readonly { time: number }[] | null, next: readonly { time: number }[]): number | null {
  if (!previous || previous.length === 0 || next.length === 0) return null;
  if (next[0]?.time !== previous[0]?.time) return null;
  if (next.length < previous.length) return null;
  const previousLast = previous[previous.length - 1]?.time ?? 0;
  const nextLast = next[next.length - 1]?.time ?? 0;
  if (nextLast < previousLast) return null;
  const shared = previous.length - 1;
  for (let index = 0; index < shared; index += 1) {
    if (previous[index]?.time !== next[index]?.time) return null;
  }
  for (let index = shared; index < next.length - 1; index += 1) {
    const left = next[index]?.time;
    const right = next[index + 1]?.time;
    if (left == null || right == null || right - left > ALIGN_GAP_SECONDS) return null;
  }
  return shared;
}

interface PaintMemory<T extends { time: number }> {
  prior: T[] | null;
  span: number | null;
  anchor: number | null;
}

function paintGrowing<T extends { time: number }, D>(
  chart: IChartApi,
  series: { setData: (data: D) => void; update: (bar: T) => void },
  memory: PaintMemory<T>,
  next: T[],
  replacement: D,
  align: ChartWindow | null,
  fittedStart: { current: number | null },
) {
  const anchored = align != null && align.to > align.from;
  const sameAnchor = anchored ? memory.anchor === align.from : memory.anchor === null && memory.prior != null;
  const canAppend = sameAnchor ? appendIndex(memory.prior, next) : null;
  if (canAppend == null) {
    series.setData(replacement);
    memory.anchor = anchored ? align.from : null;
    memory.span = anchored ? align.to - align.from : null;
    lockTimeScale(chart, anchored);
    applyWindow(chart, next, fittedStart, align);
  } else {
    for (let index = canAppend; index < next.length; index += 1) series.update(next[index]);
    if (anchored && memory.span != null && memory.span > 0) {
      const to = align.to;
      const from = Math.max(align.from, to - memory.span);
      try {
        chart.timeScale().setVisibleRange({ from: from as UTCTimestamp, to: to as UTCTimestamp });
      } catch {
        chart.timeScale().scrollToRealTime();
      }
    } else {
      chart.timeScale().scrollToRealTime();
    }
  }
  memory.prior = next.slice();
}

function applyWindow(chart: IChartApi, rows: { time: number }[], fittedStart: { current: number | null }, align: ChartWindow | null) {
  if (align && align.to > align.from) {
    try {
      chart.timeScale().setVisibleRange({ from: align.from as UTCTimestamp, to: align.to as UTCTimestamp });
      return;
    } catch {
      followSeries(chart, rows, fittedStart);
      return;
    }
  }
  followSeries(chart, rows, fittedStart);
}

const SAMPLE_GAP_SECONDS = 900;

function withSampleGaps(rows: readonly LineBar[]): (LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>)[] {
  const out: (LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>)[] = [];
  for (const row of rows) {
    const previous = out[out.length - 1];
    if (previous && row.time - previous.time > SAMPLE_GAP_SECONDS) out.push({ time: (previous.time + 1) as UTCTimestamp });
    out.push(row);
  }
  return out;
}

export function CandleChart({ candles, align = null, height = 220 }: { candles: FinalCandle[]; align?: ChartWindow | null; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const fittedStart = useRef<number | null>(null);
  const applied = useRef<string | null>(null);
  const memory = useRef<PaintMemory<CandleBar>>({ prior: null, span: null, anchor: null });
  const alignRef = useRef(align);
  alignRef.current = align;
  const rows = candleRows(candles);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const signature = chartSignature(rows);
  const windowKey = windowKeyOf(align);
  const paintKey = `${signature}|${windowKey}`;

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const chart = mountChart(node, height);
    const series = chart.addCandlestickSeries({
      upColor: "#2BB673",
      downColor: "#C45C5C",
      borderUpColor: "#2BB673",
      borderDownColor: "#C45C5C",
      wickUpColor: "#2BB673",
      wickDownColor: "#C45C5C",
      priceLineVisible: false,
    });
    chartRef.current = chart;
    seriesRef.current = series;
    memory.current = { prior: null, span: null, anchor: null };
    paintGrowing(chart, series, memory.current, rowsRef.current, coveredCandles(rowsRef.current, alignRef.current), alignRef.current, fittedStart);
    applied.current = `${chartSignature(rowsRef.current)}|${windowKeyOf(alignRef.current)}`;
    const observer = new ResizeObserver(() => chart.applyOptions({ width: node.clientWidth }));
    observer.observe(node);
    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      fittedStart.current = null;
      applied.current = null;
      memory.current = { prior: null, span: null, anchor: null };
    };
  }, [height]);

  useLayoutEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series || applied.current === paintKey) return;
    paintGrowing(chart, series, memory.current, rowsRef.current, coveredCandles(rowsRef.current, alignRef.current), alignRef.current, fittedStart);
    applied.current = paintKey;
  }, [paintKey]);

  return <div ref={ref} className="w-full" style={{ height }} />;
}

function boundedCoverage(rows: readonly { time: number }[], align: ChartWindow | null): number[] {
  const last = rows[rows.length - 1]?.time;
  if (!align || last == null) return [];
  return coverageTimes(
    rows.map((row) => row.time),
    align,
  ).filter((time) => time <= last);
}

function coveredCandles(rows: readonly CandleBar[], align: ChartWindow | null): (CandleBar | { time: UTCTimestamp })[] {
  const extra = boundedCoverage(rows, align);
  if (extra.length === 0) return rows.slice();
  return [...rows, ...extra.map((time) => ({ time: time as UTCTimestamp }))].sort((a, b) => a.time - b.time);
}

function probabilityScale(original: () => AutoscaleInfo | null): AutoscaleInfo | null {
  const info = original();
  if (!info) return info;
  const span = info.priceRange.maxValue - info.priceRange.minValue;
  const minSpan = 0.05;
  if (span >= minSpan) return info;
  const mid = (info.priceRange.maxValue + info.priceRange.minValue) / 2;
  return {
    ...info,
    priceRange: {
      minValue: Math.max(0, mid - minSpan / 2),
      maxValue: Math.min(1, mid + minSpan / 2),
    },
  };
}

export function LineChart({
  points,
  color,
  probability = false,
  align = null,
  breakGaps = false,
  height = 220,
}: {
  points: LinePoint[];
  color: string;
  probability?: boolean;
  align?: ChartWindow | null;
  breakGaps?: boolean;
  height?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const fittedStart = useRef<number | null>(null);
  const applied = useRef<string | null>(null);
  const memory = useRef<PaintMemory<LineBar>>({ prior: null, span: null, anchor: null });
  const alignRef = useRef(align);
  const breakRef = useRef(breakGaps);
  alignRef.current = align;
  breakRef.current = breakGaps;
  const rows = lineRows(points);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const signature = chartSignature(rows);
  const windowKey = windowKeyOf(align);
  const paintKey = `${signature}|${windowKey}|${breakGaps ? 1 : 0}`;

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const chart = mountChart(node, height);
    const series = chart.addLineSeries({
      color,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      ...(probability
        ? {
            priceFormat: { type: "custom" as const, minMove: 0.0001, formatter: (price: number) => formatProbability(price) },
            autoscaleInfoProvider: probabilityScale,
          }
        : {}),
    });
    chartRef.current = chart;
    seriesRef.current = series;
    memory.current = { prior: null, span: null, anchor: null };
    paintGrowing(
      chart,
      series,
      memory.current,
      rowsRef.current,
      coveredLines(rowsRef.current, alignRef.current, breakRef.current),
      alignRef.current,
      fittedStart,
    );
    applied.current = `${chartSignature(rowsRef.current)}|${windowKeyOf(alignRef.current)}|${breakRef.current ? 1 : 0}`;
    const observer = new ResizeObserver(() => chart.applyOptions({ width: node.clientWidth }));
    observer.observe(node);
    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      fittedStart.current = null;
      applied.current = null;
      memory.current = { prior: null, span: null, anchor: null };
    };
  }, [color, probability, height]);

  useLayoutEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series || applied.current === paintKey) return;
    paintGrowing(
      chart,
      series,
      memory.current,
      rowsRef.current,
      coveredLines(rowsRef.current, alignRef.current, breakRef.current),
      alignRef.current,
      fittedStart,
    );
    applied.current = paintKey;
  }, [paintKey]);

  return <div ref={ref} className="w-full" style={{ height }} />;
}

function coveredLines(
  rows: readonly LineBar[],
  align: ChartWindow | null,
  breakGaps: boolean,
): (LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>)[] {
  if (align && align.to > align.from) {
    const extra = boundedCoverage(rows, align);
    if (extra.length === 0) return rows.slice();
    return [...rows, ...extra.map((time) => ({ time: time as UTCTimestamp }))].sort((a, b) => a.time - b.time);
  }
  return breakGaps ? withSampleGaps(rows) : rows.slice();
}

export function SingleValue({ kicker, value, note }: { kicker: string; value: string; note?: string }) {
  return (
    <div className="px-4 py-4">
      <div className="text-[11px] uppercase tracking-[0.14em] text-mute">{kicker}</div>
      <div className="mt-2 font-mono text-[32px] leading-none text-paper">{value}</div>
      {note ? <p className="prose-measure mt-2 text-[13px] leading-5 text-mute">{note}</p> : null}
    </div>
  );
}

export function SingleCandleCard({ candle, note }: { candle: FinalCandle; note?: string }) {
  const span = Math.max(candle.high - candle.low, candle.close * 0.002);
  const y = (value: number) => 10 + ((candle.high - value) / span) * 100;
  const rising = candle.close >= candle.open;
  const color = rising ? "#2BB673" : "#C45C5C";
  const bodyTop = Math.min(y(candle.open), y(candle.close));
  const bodyHeight = Math.max(3, Math.abs(y(candle.open) - y(candle.close)));
  return (
    <div className="flex items-center gap-6 px-4 py-4">
      <svg width="56" height="120" viewBox="0 0 56 120" aria-hidden="true">
        <line x1="28" x2="28" y1={y(candle.high)} y2={y(candle.low)} stroke={color} strokeWidth="1.5" />
        <rect x="16" y={bodyTop} width="24" height={bodyHeight} fill={color} />
      </svg>
      <div>
        <div className="text-[11px] uppercase tracking-[0.14em] text-mute">Trade close · one candle</div>
        <div className="mt-2 font-mono text-[32px] leading-none text-paper">{formatPrice(candle.close, candle.unit)}</div>
        <div className="mt-3 grid grid-cols-4 gap-4 font-mono text-[13px] text-paper">
          <span>O {formatPrice(candle.open, candle.unit)}</span>
          <span>H {formatPrice(candle.high, candle.unit)}</span>
          <span>L {formatPrice(candle.low, candle.unit)}</span>
          <span>{candle.quote_volume == null ? "Vol —" : `Vol ${formatQty(candle.quote_volume)}`}</span>
        </div>
        <p className="mt-2 max-w-xl text-[12px] leading-5 text-mute">
          {unitLabel(candle.unit)}. A single bar is not stretched across the panel. {note ?? ""}
        </p>
      </div>
    </div>
  );
}

export function seriesTime(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

export function probabilityPoints(observations: MarketObservation[], basis: PricePoint["basis"]): LinePoint[] {
  const points: LinePoint[] = [];
  for (const observation of observations) {
    const payload = observation.payload;
    if (!payload || payload.kind !== "price_point") continue;
    if (payload.basis !== basis || payload.unit !== "probability_0_1") continue;
    const time = seriesTime(observation.source_at ?? observation.available_at);
    if (!Number.isFinite(time)) continue;
    points.push({ time, value: payload.value });
  }
  return points;
}

export function midpointPoints(observations: MarketObservation[]): LinePoint[] {
  return midpointSeriesBySource(observations).flatMap((series) => series.points);
}

export interface SourcedPoints {
  key: string;
  marketId: string;
  source: Source;
  kind: "price_point" | "orderbook_quote";
  basis: string;
  points: LinePoint[];
}

function readingSeries(
  observations: readonly MarketObservation[],
  accept: (observation: MarketObservation) => { basis: string; value: number } | null,
): SourcedPoints[] {
  const groups = new Map<string, SourcedPoints>();
  for (const observation of observations) {
    const payload = observation.payload;
    if (!payload) continue;
    const accepted = accept(observation);
    if (!accepted) continue;
    const time = seriesTime(observation.source_at ?? observation.available_at);
    if (!Number.isFinite(time)) continue;
    const key = `${observation.market_id}|${observation.source}|${payload.kind}|${accepted.basis}`;
    const series = groups.get(key) ?? {
      key,
      marketId: observation.market_id,
      source: observation.source,
      kind: payload.kind === "orderbook_quote" ? "orderbook_quote" : "price_point",
      basis: accepted.basis,
      points: [],
    };
    series.points.push({ time, value: accepted.value });
    groups.set(key, series);
  }
  return [...groups.values()]
    .map((series) => ({ ...series, points: series.points.slice().sort((a, b) => a.time - b.time) }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function midpointSeriesBySource(observations: MarketObservation[]): SourcedPoints[] {
  return readingSeries(observations, (observation) => {
    const payload = observation.payload;
    if (!payload || payload.kind !== "orderbook_quote") return null;
    if (payload.unit !== "probability_0_1" || payload.bid == null || payload.ask == null) return null;
    return { basis: "midpoint", value: (payload.bid + payload.ask) / 2 };
  });
}

export function probabilitySeriesBySource(observations: MarketObservation[], basis: PricePoint["basis"]): SourcedPoints[] {
  return readingSeries(observations, (observation) => {
    const payload = observation.payload;
    if (!payload || payload.kind !== "price_point") return null;
    if (payload.basis !== basis || payload.unit !== "probability_0_1") return null;
    return { basis, value: payload.value };
  });
}

export function observedProbabilitySpan(points: readonly { value: number }[]): number | null {
  if (points.length < 2) return null;
  const values = points.map((point) => point.value);
  return Math.max(...values) - Math.min(...values);
}
