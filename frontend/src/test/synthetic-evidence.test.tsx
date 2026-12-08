import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { alertMetricCells } from "../api/presentation";
import type { Market, MarketObservation, OpportunityAlert } from "../api/types";
import { probabilitySeriesBySource } from "../components/Charts";
import { OpportunitySummary } from "../components/AlertDetail";
import { defaultReplayFocus, groupAlertsByAnomaly } from "../replay/navigate";

function sample(marketId: string, at: string, value: number): MarketObservation {
  return {
    id: `${marketId}-${at}`,
    market_id: marketId,
    source: "polymarket",
    source_at: at,
    ingested_at: at,
    availability: "assumed_historical",
    available_at: at,
    quality: "degraded",
    assessed_at: at,
    quality_reason: null,
    payload: { kind: "price_point", basis: "historical_probability_sample", unit: "probability_0_1", value },
  };
}

function candle(marketId: string, close: number): MarketObservation {
  return {
    id: `${marketId}-candle`,
    market_id: marketId,
    source: "phoenix",
    source_at: "2003-04-17T07:42:00Z",
    ingested_at: "2003-04-17T07:42:00Z",
    availability: "assumed_historical",
    available_at: "2003-04-17T07:42:00Z",
    quality: "fresh",
    assessed_at: "2003-04-17T07:42:00Z",
    quality_reason: null,
    payload: {
      kind: "final_candle",
      basis: "trade",
      unit: "usd_per_base",
      start: "2003-04-17T07:41:00Z",
      end: "2003-04-17T07:42:00Z",
      open: close,
      high: close,
      low: close,
      close,
      quote_volume: 1,
      volume_quality: "verified",
    },
  };
}

function market(id: string, name: string, kind: Market["kind"], source: Market["listings"][number]["source"]): Market {
  return {
    id,
    name,
    kind,
    asset: "DEMO",
    status: "open",
    expires_at: null,
    listings: [{ source, instrument_id: id, yes_token_id: null, url: null }],
    rules: null,
  };
}

function alert(direction: OpportunityAlert["anomaly"]["direction"], origin: string, related: string): OpportunityAlert {
  const prediction = direction === "yes_down" || direction === "yes_up";
  return {
    id: `alert-${direction}`,
    as_of: "2003-04-17T07:42:00Z",
    anomaly: {
      id: `anomaly-${direction}`,
      market_id: origin,
      source: prediction ? "polymarket" : "phoenix",
      rule_version: "v",
      detected_at: "2003-04-17T07:42:00Z",
      direction,
      interval_seconds: 300,
      change: prediction ? -8.75 : -2.15,
      change_unit: prediction ? "percentage_points" : "return_percent",
      z_score: prediction ? null : -6.37,
      volume_multiple: prediction ? null : 12.8,
      basis: prediction ? "historical_probability_sample" : "trade",
    },
    linked_market_id: related,
    relationship: {
      version_id: "v",
      known_at: "2003-04-18T09:16:12Z",
      effective_from: "2003-04-17T07:18:00Z",
      effective_until: null,
      id: `simulation:fiction:edge:${origin}:${related}`,
      market_a: origin,
      market_b: related,
      relevance: "thematic",
      rationale: "Hypothetical configured watchlist.",
    },
    rules: null,
    uncertainty: ["Hypothetical configured watchlist."],
    evidence: prediction
      ? [
          {
            label: "Origin movement",
            detail: "Sample",
            available_at: "2003-04-17T07:41:37Z",
            observation: sample(origin, "2003-04-17T07:41:37Z", 0.30),
          },
          {
            label: "Comparison observation",
            detail: "Earlier sample",
            available_at: "2003-04-17T07:36:24Z",
            observation: sample(origin, "2003-04-17T07:36:24Z", 0.3875),
          },
          {
            label: "Related market observation",
            detail: "Perpetual candle",
            available_at: "2003-04-17T07:42:00Z",
            observation: candle(related, 271.84),
          },
        ]
      : [
          {
            label: "Origin movement",
            detail: "Trade",
            available_at: "2003-04-17T07:42:00Z",
            observation: candle(origin, 263.41),
          },
          {
            label: "Related market observation",
            detail: "Sample",
            available_at: "2003-04-17T07:40:13Z",
            observation: sample(related, "2003-04-17T07:40:13Z", 0.275),
          },
        ],
  };
}

describe("prediction series identity", () => {
  it("does not merge interleaved contracts that share a provider", () => {
    const observations = [
      sample("fiction:alder", "2003-04-17T07:26:03Z", 0.64),
      sample("fiction:cedar", "2003-04-17T07:26:11Z", 0.25),
      sample("fiction:alder", "2003-04-17T07:31:08Z", 0.615),
      sample("fiction:cedar", "2003-04-17T07:31:17Z", 0.235),
      sample("fiction:birch", "2003-04-17T07:31:29Z", 0.72),
    ];
    const series = probabilitySeriesBySource(observations, "historical_probability_sample");
    expect(series.map((item) => item.marketId)).toEqual([
      "fiction:alder",
      "fiction:birch",
      "fiction:cedar",
    ]);
    expect(series.every((item) => item.source === "polymarket" && item.basis === "historical_probability_sample")).toBe(true);
    expect(series[0]?.points.map((point) => point.value)).toEqual([0.64, 0.615]);
    expect(series[2]?.points.map((point) => point.value)).toEqual([0.25, 0.235]);
    const mixed = series.some((item) => item.points.some((point) => point.value < 0.3) && item.points.some((point) => point.value > 0.4));
    expect(mixed).toBe(false);
  });
});

describe("alert metric attribution", () => {
  const markets = [
    market("fiction:harbor", "Will the Harbor index cross its threshold?", "prediction", "polymarket"),
    market("fiction:cobalt-perp", "Cobalt perpetual", "perpetual", "phoenix"),
  ];

  it("does not label a related perpetual candle as the prediction origin", () => {
    const yesDown = alert("yes_down", "fiction:harbor", "fiction:cobalt-perp");
    const cells = alertMetricCells(yesDown, markets);
    expect(cells.find((cell) => cell.label === "Origin probability")?.value).toBe("30.00%");
    expect(cells.find((cell) => cell.label === "Previous reading")?.value).toBe("38.75%");
    const related = cells.find((cell) => cell.label === "Related price");
    expect(related?.value).toBe("$271.84");
    expect(related?.hint).toBe("Cobalt perpetual");
    expect(cells.some((cell) => cell.hint.toLowerCase().includes("origin candle"))).toBe(false);
    const html = renderToStaticMarkup(<OpportunitySummary alert={yesDown} markets={markets} />);
    expect(html).toContain("$271.84");
    expect(html).toContain("Cobalt perpetual");
    expect(html).not.toContain("Origin candle");
    expect(html).toContain("Hypothetical watchlist");
  });

  it("keeps a perpetual trade close on the origin and the sample on the related contract", () => {
    const bearish = alert("bearish", "fiction:cobalt-perp", "fiction:harbor");
    const cells = alertMetricCells(bearish, markets);
    expect(cells.find((cell) => cell.label === "Trade close")?.value).toBe("$263.41");
    expect(cells.find((cell) => cell.label === "Trade close")?.hint).toMatch(/origin trade/);
    expect(cells.find((cell) => cell.label === "Related probability")?.value).toBe("27.50%");
    expect(cells.find((cell) => cell.label === "Z-score")?.value).toBe("-6.37");
    expect(cells.find((cell) => cell.label === "Volume")?.value).toBe("12.8×");
    const html = renderToStaticMarkup(<OpportunitySummary alert={bearish} markets={markets} />);
    expect(html).toContain("origin trade");
    expect(html).not.toContain("Origin candle");
  });
});

describe("replay focus and alert groups", () => {
  it("groups edges of one anomaly and keeps a second anomaly separate", () => {
    const first = alert("yes_up", "fiction:harbor", "fiction:cobalt-perp");
    const second = { ...first, id: "fiction:second-alert", linked_market_id: "fiction:cobalt-spot",
      relationship: { ...first.relationship, id: "simulation:fiction:second-edge", market_b: "fiction:cobalt-spot" } };
    const other = alert("bearish", "fiction:cobalt-perp", "fiction:harbor");
    other.anomaly = { ...other.anomaly, id: "other-anomaly" };
    const names = new Map([
      ["fiction:cobalt-perp", "Cobalt perpetual"],
      ["fiction:cobalt-spot", "Cobalt spot"],
    ]);
    const groups = groupAlertsByAnomaly([first, second, other], names);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.alerts).toHaveLength(2);
    expect(groups[0]?.relatedNames).toEqual(["Cobalt perpetual", "Cobalt spot"]);
    expect(groups[1]?.anomalyId).toBe("other-anomaly");
  });

  it("prefers Phoenix and the prediction named by a released alert", () => {
    const markets = [
      market("fiction:alder", "Alder index closes above target", "prediction", "polymarket"),
      market("fiction:cedar", "Cedar index closes above target", "prediction", "polymarket"),
      market("fiction:spruce-perp", "Spruce perpetual", "perpetual", "phoenix"),
      market("fiction:spruce-equity", "Spruce equity", "equity", "yahoo"),
    ];
    const quiet = defaultReplayFocus(markets, []);
    expect(quiet.priceId).toBe("fiction:spruce-perp");
    expect(quiet.predictionId).toBe("fiction:alder");
    const linked = alert("bullish", "fiction:spruce-perp", "fiction:cedar");
    expect(defaultReplayFocus(markets, [linked]).predictionId).toBe("fiction:cedar");
  });
});
