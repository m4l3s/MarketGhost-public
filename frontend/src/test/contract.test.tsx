import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { describePoint, describeQuote, endpointSide } from "../api/format";
import { contractRulesVisibility, headlineFromObservations, marketMatches, seriesMode } from "../api/presentation";
import type { MarketObservation } from "../api/types";
import { FILTERED_BODY, MONITORING_BODY, feedState, filterAlerts } from "../api/filters";
import type { OpportunityAlert, OrderbookQuote, ReplayFrame } from "../api/types";
import { EmptyCopy } from "../components/ui";
import { accumulate, hasFutureMaterial } from "../replay/accumulate";

const bundle = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../data/fixtures/contract/responses.json"), "utf8"),
) as {
  responses: Record<string, { status: number; body: unknown }>;
};

function body<T>(path: string): T {
  return bundle.responses[path].body as T;
}

describe("replay accumulation", () => {
  const frame0 = body<ReplayFrame>("/api/v1/replay/cases/synthetic-sol/frames/0?revision=fixture-v1");
  const frame1 = body<ReplayFrame>("/api/v1/replay/cases/synthetic-sol/frames/1?revision=fixture-v1");

  it("keeps step zero free of later candles, books, and alerts", () => {
    const visible = accumulate([frame0, frame1], 0);
    expect(visible?.step).toBe(0);
    expect(visible?.observations.map((item) => item.id)).toEqual(["example:history"]);
    expect(visible?.observations[0].payload?.kind).toBe("price_point");
    expect(visible?.alerts).toEqual([]);
    expect(hasFutureMaterial([frame0, frame1], 0)).toBe(true);
  });

  it("folds the next frame without dropping the earlier market snapshot", () => {
    const visible = accumulate([frame0, frame1], 1);
    expect(visible?.markets.map((item) => item.market.id).sort()).toEqual(["example:phoenix-sol", "example:sol-60-70"]);
    expect(visible?.observations.map((item) => item.id).sort()).toEqual(["example:candle", "example:history", "example:quote"]);
    expect(visible?.alerts.map((item) => item.id)).toEqual(["example:alert"]);
    expect(visible?.observations.find((item) => item.id === "example:history")?.availability).toBe("assumed_historical");
  });
});

describe("quote readout", () => {
  it("requires both sides before reporting a YES midpoint or spread", () => {
    const quote: OrderbookQuote = {
      kind: "orderbook_quote",
      unit: "probability_0_1",
      size_unit: "contracts",
      bid: 0.61,
      ask: 0.64,
      bid_size: 32,
      ask_size: 18,
      reported_liquidity_usd: null,
    };
    const readout = describeQuote(quote);
    expect(readout.spread).toBe("3.00 pp");
    expect(readout.midpoint).toContain("YES midpoint");
    expect(readout.liquidity).toBeNull();
    expect(describeQuote({ ...quote, ask: null }).spread).toBeNull();
    expect(describeQuote({ ...quote, ask: null }).midpoint).toBeNull();
  });

  it("labels a historical sample as a sample", () => {
    expect(
      describePoint({
        kind: "price_point",
        basis: "historical_probability_sample",
        unit: "probability_0_1",
        value: 0.6,
      }),
    ).toBe("60.00% · Historical probability sample");
  });
});

describe("alert feed", () => {
  const alerts = body<OpportunityAlert[]>("/api/v1/alerts");

  it("filters by direction without inventing rows", () => {
    expect(filterAlerts(alerts, { source: "all", marketId: "all", direction: "bearish" })).toHaveLength(0);
    expect(filterAlerts(alerts, { source: "phoenix", marketId: "all", direction: "all" })).toHaveLength(1);
    expect(feedState(false, false, 0, 0)).toBe("monitoring");
    expect(feedState(false, false, 1, 0)).toBe("filtered");
  });

  it("renders the monitoring copy", () => {
    const html = renderToStaticMarkup(<EmptyCopy title="Monitoring" body={MONITORING_BODY} />);
    expect(html).toContain("empty feed is a real state");
    expect(html).not.toContain(FILTERED_BODY);
  });
});

describe("presentation hierarchy", () => {
  it("keeps a single observation compact and omits empty perpetual rules", () => {
    expect(seriesMode(0)).toBe("empty");
    expect(seriesMode(1)).toBe("single");
    expect(seriesMode(2)).toBe("series");
    expect(contractRulesVisibility({ kind: "perpetual", rules: null })).toBe("omit");
    expect(contractRulesVisibility({ kind: "prediction", rules: null })).toBe("unavailable");
    expect(contractRulesVisibility({ kind: "prediction", rules: { version_id: "example" } })).toBe("show");
    expect(marketMatches({ name: "Synthetic SOL perpetual", asset: "SOL", id: "example:phoenix-sol", kind: "perpetual" }, "phoenix")).toBe(true);
    expect(marketMatches({ name: "Synthetic SOL perpetual", asset: "SOL", id: "example:phoenix-sol", kind: "perpetual" }, "nvidia")).toBe(false);
  });

  it("labels a trade close and a historical sample as different readings", () => {
    const candle: MarketObservation = {
      id: "c",
      market_id: "m",
      source: "phoenix",
      source_at: "2026-12-06T12:01:00Z",
      ingested_at: "2026-12-06T12:01:00Z",
      availability: "actual_receipt",
      available_at: "2026-12-06T12:01:00Z",
      quality: "fresh",
      assessed_at: "2026-12-06T12:01:00Z",
      quality_reason: null,
      payload: {
        kind: "final_candle",
        basis: "trade",
        unit: "usd_per_base",
        start: "2026-12-06T12:00:00Z",
        end: "2026-12-06T12:01:00Z",
        open: 60,
        high: 61.4,
        low: 59.9,
        close: 61.2,
        quote_volume: 12000,
        volume_quality: "verified",
      },
    };
    const sample: MarketObservation = {
      ...candle,
      id: "h",
      payload: { kind: "price_point", basis: "historical_probability_sample", unit: "probability_0_1", value: 0.6 },
    };
    expect(headlineFromObservations([candle]).basis).toBe("Trade close");
    expect(headlineFromObservations([candle]).value).toBe("$61.20");
    expect(headlineFromObservations([sample]).basis).toBe("Historical probability sample");
    expect(headlineFromObservations([sample]).value).toBe("60.00%");
  });
});

describe("relationship direction", () => {
  it("reports the opposite endpoint when the same edge is opened from either market", () => {
    expect(endpointSide("example:phoenix-sol", "example:sol-60-70", "example:phoenix-sol")).toBe("A");
    expect(endpointSide("example:phoenix-sol", "example:sol-60-70", "example:sol-60-70")).toBe("B");
  });
});
