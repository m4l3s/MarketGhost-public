import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { groupCatalog, marketLabels, relationshipAssumption, type CatalogEntry } from "../api/catalog";
import { formatProbability } from "../api/format";
import { marketMatches } from "../api/presentation";
import { mergeLatestSnapshot } from "../api/snapshot";
import type { AnomalyDirection, Market, MarketObservation, OpportunityAlert } from "../api/types";
import { midpointSeriesBySource } from "../components/Charts";
import { OpportunityDossier, OpportunitySummary } from "../components/AlertDetail";

function candle(start: string, close: number): MarketObservation {
  return {
    id: `candle-${start}`,
    market_id: "phoenix:sol-perp",
    source: "phoenix",
    source_at: start,
    ingested_at: start,
    availability: "actual_receipt",
    available_at: start,
    quality: "fresh",
    assessed_at: start,
    quality_reason: null,
    payload: {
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
      volume_quality: "verified",
    },
  };
}

function market(id: string, name: string, kind: Market["kind"], expires: string | null = null): Market {
  const bounds = name.includes("50-60") ? { lower_inclusive: 50, upper_exclusive: 60 } : name.includes("60-70") ? { lower_inclusive: 60, upper_exclusive: 70 } : null;
  return {
    id,
    name,
    kind,
    asset: "SOL",
    status: "open",
    expires_at: expires,
    listings: [{ source: kind === "perpetual" ? "phoenix" : "polymarket", instrument_id: id, yes_token_id: null, url: "https://example.com/market" }],
    rules:
      kind === "prediction"
        ? {
            version_id: "v",
            known_at: "2003-04-12T00:00:00Z",
            effective_from: "2003-04-12T00:00:00Z",
            effective_until: expires,
            text: "Bracket",
            source_url: null,
            settlement_venue: "binance",
            settlement_instrument: "SOLUSDT",
            settlement_at: expires,
            lower_inclusive: bounds?.lower_inclusive ?? null,
            upper_exclusive: bounds?.upper_exclusive ?? null,
            boundary_unit: "usdt_per_base",
          }
        : null,
  };
}

function entry(item: Market, linked: boolean, observations: number | null): CatalogEntry {
  return {
    market: item,
    relationships: linked
      ? [
          {
            version_id: "v",
            known_at: "2003-04-12T00:00:00Z",
            effective_from: "2003-04-12T00:00:00Z",
            effective_until: item.expires_at,
            id: `rel-${item.id}`,
            market_a: "phoenix:sol-perp",
            market_b: item.id,
            relevance: "underlying_exposure",
            rationale: "Linked for the test.",
          },
        ]
      : [],
    latest: observations === null ? null : Array.from({ length: observations }, (_, index) => candle(`2003-04-17T20:0${index}:00Z`, 60)),
  };
}

function alert(direction: AnomalyDirection, uncertainty: string[] = ["Settlement is later."]): OpportunityAlert {
  return {
    id: `alert-${direction}`,
    as_of: "2003-04-17T20:00:00Z",
    anomaly: {
      id: `an-${direction}`,
      market_id: "origin",
      source: direction.startsWith("yes") ? "jupiter" : "phoenix",
      rule_version: "perp.v1",
      detected_at: "2003-04-17T20:00:00Z",
      direction,
      interval_seconds: 60,
      change: direction === "bearish" || direction === "yes_down" ? -2.5 : 2.5,
      change_unit: direction.startsWith("yes") ? "percentage_points" : "return_percent",
      z_score: 4.5,
      volume_multiple: direction.startsWith("yes") ? null : 6,
      basis: direction.startsWith("yes") ? "midpoint" : "trade",
    },
    linked_market_id: "related",
    relationship: {
      version_id: "rel",
      known_at: "2003-04-12T00:00:00Z",
      effective_from: "2003-04-12T00:00:00Z",
      effective_until: null,
      id: "rel",
      market_a: "origin",
      market_b: "related",
      relevance: "thematic",
      rationale: "Recorded theme.",
    },
    rules: null,
    uncertainty,
    evidence: [
      {
        label: "Book",
        detail: "The attached book is stale.",
        available_at: "2003-04-17T19:00:00Z",
        observation: {
          id: "stale-book",
          market_id: "related",
          source: "polymarket",
          source_at: "2003-04-17T19:00:00Z",
          ingested_at: "2003-04-17T19:00:01Z",
          availability: "actual_receipt",
          available_at: "2003-04-17T19:00:01Z",
          quality: "stale",
          assessed_at: "2003-04-17T20:00:00Z",
          quality_reason: "Exceeded freshness",
          payload: null,
        },
      },
      {
        label: "Missing row",
        detail: "The engine did not attach an observation.",
        available_at: "2003-04-17T19:30:00Z",
        observation: null,
      },
    ],
  };
}

describe("live snapshots and catalog", () => {
  it("keeps distinct finalized candles and replaces the same start", () => {
    const first = mergeLatestSnapshot([], [candle("2003-04-17T20:05:00Z", 84.75)]);
    const second = mergeLatestSnapshot(first, [candle("2003-04-17T20:05:00Z", 85.25), candle("2003-04-17T20:06:00Z", 86.50)]);
    const candles = second.filter((row) => row.payload?.kind === "final_candle");
    expect(candles.map((row) => (row.payload?.kind === "final_candle" ? row.payload.close : null))).toEqual([85.25, 86.50]);
  });

  it("labels linked, discovered, and silent markets without calling them monitored", () => {
    const now = "2003-04-17T20:00:00Z";
    const phoenix = entry(market("phoenix:sol-perp", "Phoenix SOL perpetual", "perpetual"), true, 1);
    const linked = entry(market("b", "Synthetic index on April 18? · 60-70", "prediction", "2003-04-18T17:00:00Z"), true, 2);
    const silent = entry(market("c", "Synthetic index on April 19? · 50-60", "prediction", "2003-04-19T17:00:00Z"), false, 0);
    expect(marketLabels(phoenix, now)).toEqual(["Linked"]);
    expect(marketLabels(silent, now)).toEqual(["Discovered", "No observations"]);
    const groups = groupCatalog([silent, linked, phoenix], "50", now, marketMatches);
    expect(groups.map((group) => group.title)).toEqual(["Synthetic index on April 19?"]);
    expect(marketMatches(linked.market, "60")).toBe(true);
    expect(relationshipAssumption({ known_at: null, effective_from: "2003-04-12T00:00:00Z", relevance: "underlying_exposure" })).toMatch(/not usable/);
  });

  it("does not merge YES midpoints from different sources", () => {
    const book = (source: MarketObservation["source"], bid: number, ask: number, at: string): MarketObservation => ({
      ...candle(at, 1),
      id: `${source}-${at}`,
      source,
      payload: {
        kind: "orderbook_quote",
        unit: "probability_0_1",
        size_unit: "contracts",
        bid,
        ask,
        bid_size: 10,
        ask_size: 12,
        reported_liquidity_usd: null,
      },
    });
    const series = midpointSeriesBySource([
      book("jupiter", 0.38, 0.387, "2003-04-17T20:05:00Z"),
      book("polymarket", 0.412, 0.425, "2003-04-17T20:05:10Z"),
    ]);
    expect(series.map((item) => item.source)).toEqual(["jupiter", "polymarket"]);
    expect(series.every((item) => item.points.length === 1)).toBe(true);
    expect(formatProbability(0.38)).toBe("38.00%");
    expect(formatProbability(0.387)).toBe("38.70%");
  });

  it("renders every anomaly direction with uncertainty, stale evidence, and missing rows", () => {
    for (const direction of ["bullish", "bearish", "yes_up", "yes_down"] as const) {
      const html = renderToStaticMarkup(<OpportunitySummary alert={alert(direction)} markets={[]} />);
      expect(html).toContain(direction === "yes_up" ? "YES up" : direction === "yes_down" ? "YES down" : direction === "bullish" ? "Bullish" : "Bearish");
      expect(html).toContain("recorded assumption");
      expect(html).toContain("Settlement is later.");
    }
    const quiet = renderToStaticMarkup(<OpportunitySummary alert={alert("yes_down", [])} markets={[]} />);
    expect(quiet).toContain("No uncertainty lines were attached.");
    const dossier = renderToStaticMarkup(
      <OpportunityDossier alert={alert("yes_down", [])} markets={[]} clock="2003-04-17T20:00:00Z" />,
    );
    expect(dossier).toContain("Stale");
    expect(dossier).toContain("No observation attached");
    expect(dossier).toContain("Contract rules were not attached");
  });
});
