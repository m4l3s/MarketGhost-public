import { describe, expect, it } from "vitest";
import { safeHttpUrl } from "../api/format";
import type { FinalCandle, MarketObservation, ReplayFrame } from "../api/types";
import { probabilityPoints } from "../components/Charts";
import { candleRows, lineRows } from "../components/chartData";
import { accumulate, REPLAY_STEP_BUTTON_LIMIT, releasedObservationWindow } from "../replay/accumulate";

function candle(start: string, close: number): FinalCandle {
  return {
    kind: "final_candle",
    basis: "trade",
    unit: "usd_per_base",
    start,
    end: start,
    open: close,
    high: close,
    low: close,
    close,
    quote_volume: null,
    volume_quality: "missing",
  };
}

function observation(id: string, at: string, payload: MarketObservation["payload"]): MarketObservation {
  return {
    id,
    market_id: "m",
    source: "phoenix",
    source_at: at,
    ingested_at: at,
    availability: "assumed_historical",
    available_at: at,
    quality: "fresh",
    assessed_at: at,
    quality_reason: null,
    payload,
  };
}

function frame(step: number, observations: MarketObservation[]): ReplayFrame {
  return {
    session: {
      case_id: "large",
      revision: "r",
      start_at: "2026-01-01T00:00:00Z",
      step_seconds: 60,
      last_step: 4000,
      synthetic: true,
    },
    step,
    as_of: new Date(Date.UTC(2026, 0, 1, 0, step)).toISOString(),
    markets: [],
    observations,
    alerts: [],
  };
}

describe("release readiness", () => {
  it("keeps a multi-thousand replay causal and bounded", () => {
    const frames: ReplayFrame[] = [];
    for (let step = 0; step < 2500; step += 1) {
      const at = new Date(Date.UTC(2026, 0, 1, 0, step)).toISOString();
      frames.push(frame(step, [observation(`obs-${step}`, at, candle(at, 100 + step))]));
    }
    frames.push(frame(4000, [observation("future", "2026-01-04T00:00:00Z", candle("2026-01-04T00:00:00Z", 1))]));
    const started = Date.now();
    const visible = accumulate(frames, 1499);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(visible?.observations).toHaveLength(1500);
    expect(visible?.observations.some((item) => item.id === "future")).toBe(false);
    expect(visible?.observations[0]?.id).toBe("obs-0");
    expect(visible?.observations.at(-1)?.id).toBe("obs-1499");
    const windowed = releasedObservationWindow(visible?.observations ?? []);
    expect(windowed.shown).toHaveLength(80);
    expect(windowed.hidden).toBe(1420);
    expect(windowed.shown[0]?.id).toBe("obs-1420");
    expect(REPLAY_STEP_BUTTON_LIMIT).toBe(32);
  });

  it("prepares large candle and probability series without invalid times", () => {
    const candles: FinalCandle[] = [];
    for (let index = 0; index < 2000; index += 1) {
      candles.push(candle(new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(), index));
    }
    candles.push(candle(candles[10].start, 999));
    candles.push(candle("not-a-time", 1));
    const rows = candleRows(candles);
    expect(rows).toHaveLength(2000);
    expect(rows[0]?.time).toBeLessThan(rows[1]?.time ?? 0);
    expect(rows[10]?.close).toBe(999);
    const points = probabilityPoints(
      [
        observation("null", "2026-01-01T00:00:00Z", null),
        observation("bad", "nope", { kind: "price_point", basis: "historical_probability_sample", unit: "probability_0_1", value: 0.2 }),
        observation("sample", "2026-01-01T00:01:00Z", {
          kind: "price_point",
          basis: "historical_probability_sample",
          unit: "probability_0_1",
          value: 0.4,
        }),
      ],
      "historical_probability_sample",
    );
    expect(lineRows(points)).toEqual([{ time: Math.floor(Date.parse("2026-01-01T00:01:00Z") / 1000), value: 0.4 }]);
  });

  it.each([
    "https://www.phoenix.trade/markets/SOL",
    "https://jup.ag/prediction/example",
    "https://polymarket.com/event/example",
    "https://www.binance.com/en/trade/SOL_USDT",
    "https://finance.yahoo.com/quote/NVDA/",
    "https://www.federalreserve.gov/monetarypolicy.htm",
  ])("keeps the recognized HTTPS destination %s", (url) => {
    expect(safeHttpUrl(url)).toBe(url);
  });

  it.each([
    "http://polymarket.com/event/example",
    "http://127.0.0.1:8000/market",
    "https://polymarket.com.example.org/event/example",
    "https://unrecognized.polymarket.com/event/example",
    "https://user:pass@polymarket.com/event/example",
    "https://@polymarket.com/event/example",
    "https://polymarket.com@unrecognized.example/event/example",
    "https://polymarket.com:8080/event/example",
    "//polymarket.com/event/example",
    "javascript:alert(1)",
    "data:text/html,hi",
    "not a url",
    null,
  ])("rejects the unsafe or unrecognized destination %s", (url) => {
    expect(safeHttpUrl(url)).toBeNull();
  });
});
