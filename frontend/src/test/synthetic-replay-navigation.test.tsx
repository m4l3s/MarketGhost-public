import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { relationshipAssumption, watchedMarketIds, type CatalogEntry } from "../api/catalog";
import { mergeCandleHistory, mergeLatestSnapshot, supportsPersistedCandles } from "../api/snapshot";
import type { FinalCandle, Market, MarketObservation, OpportunityAlert, ReplayFrame } from "../api/types";
import { OpportunitySummary } from "../components/AlertDetail";
import { accumulate } from "../replay/accumulate";
import { alertReleaseStep, controlCaseCopy, groupTradeCandles, hypotheticalWatchlistCopy, missingSteps, releasedAlertSteps, seekPlan } from "../replay/navigate";

function candle(start: string, close: number, id = `candle-${start}`): MarketObservation {
  return {
    id,
    market_id: "fiction:alder-perp",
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
      end: new Date(Date.parse(start) + 60_000).toISOString().replace(".000Z", "Z"),
      open: close,
      high: close,
      low: close,
      close,
      quote_volume: 1,
      volume_quality: "verified",
    },
  };
}

function book(id: string): MarketObservation {
  return {
    ...candle("2003-04-17T07:00:00Z", 1, id),
    payload: {
      kind: "orderbook_quote",
      unit: "usd_per_base",
      size_unit: "base_asset",
      bid: 60,
      ask: 84,
      bid_size: 1,
      ask_size: 1,
      reported_liquidity_usd: null,
    },
  };
}

function closes(rows: readonly MarketObservation[]): number[] {
  return rows.flatMap((row) => (row.payload?.kind === "final_candle" ? [row.payload.close] : []));
}

describe("observation history", () => {
  it("loads history oldest first and merges a newer finalized candle", () => {
    const history = [candle("2003-04-17T07:04:00Z", 84), candle("2003-04-17T07:05:00Z", 87)];
    const latest = [candle("2003-04-17T07:05:00Z", 87.35), candle("2003-04-17T07:06:00Z", 91)];
    latest[0].assessed_at = "2003-04-17T07:06:30Z";
    const merged = mergeCandleHistory(history, [], latest);
    expect(closes(merged)).toEqual([84, 87.35, 91]);
    expect(merged.filter((row) => row.payload?.kind === "final_candle").map((row) => row.id)).toEqual([
      "candle-2003-04-17T07:04:00Z",
      "candle-2003-04-17T07:05:00Z",
      "candle-2003-04-17T07:06:00Z",
    ]);
  });

  it("collapses duplicate ids and duplicate bucket starts", () => {
    const start = "2003-04-17T07:05:00Z";
    const older = candle(start, 84, "same-id");
    const revised = candle(start, 87, "same-id");
    revised.assessed_at = "2003-04-17T07:06:00Z";
    const otherId = candle(start, 91, "other-id");
    otherId.assessed_at = "2003-04-17T07:05:30Z";
    const merged = mergeCandleHistory([older, otherId], [], [revised]);
    const candles = merged.filter((row) => row.payload?.kind === "final_candle");
    expect(candles).toHaveLength(1);
    expect(closes(candles)).toEqual([87]);
    expect(candles[0]?.id).toBe("same-id");
  });

  it("keeps a newer live candle when an older history response arrives late", () => {
    const live = candle("2003-04-17T07:06:00Z", 91);
    live.assessed_at = "2003-04-17T07:07:00Z";
    const held = mergeLatestSnapshot([], [live, book("book")]);
    const lateHistory = [candle("2003-04-17T07:04:00Z", 84), candle("2003-04-17T07:05:00Z", 87)];
    const merged = mergeCandleHistory(lateHistory, held, null);
    expect(closes(merged)).toEqual([84, 87, 91]);
    expect(merged.some((row) => row.id === "book")).toBe(true);
    const staleSameBar = candle("2003-04-17T07:06:00Z", 50, "history-copy");
    staleSameBar.assessed_at = "2003-04-17T07:06:01Z";
    const raced = mergeCandleHistory([staleSameBar], held, null);
    expect(closes(raced)).toEqual([91]);
  });

  it("bounds retained candles and does not invent history for other markets", () => {
    const history = Array.from({ length: 1001 }, (_, index) => candle(new Date(Date.UTC(2003, 3, 17, 0, index)).toISOString(), index, `id-${index}`));
    const merged = mergeCandleHistory(history, [], null);
    expect(merged).toHaveLength(1000);
    expect(merged[0]?.id).toBe("id-1");
    expect(merged.at(-1)?.id).toBe("id-1000");
    const phoenix: Market = {
      id: "fiction:alder-perp",
      name: "Alder perpetual",
      kind: "perpetual",
      asset: "SOL",
      status: "open",
      expires_at: null,
      listings: [{ source: "phoenix", instrument_id: "alder", yes_token_id: null, url: null }],
      rules: null,
    };
    const prediction: Market = { ...phoenix, id: "polymarket:event", kind: "prediction", asset: "BTC", listings: [{ source: "polymarket", instrument_id: "e", yes_token_id: null, url: null }] };
    expect(supportsPersistedCandles(phoenix)).toBe(true);
    expect(supportsPersistedCandles(prediction)).toBe(false);
  });

  it("refreshes linked markets and leaves discovered markets cached", () => {
    const linked = { market: { id: "fiction:alder-perp" }, relationships: [{ market_a: "fiction:alder-perp", market_b: "pred" }], latest: [] } as unknown as CatalogEntry;
    const discovered = { market: { id: "pred" }, relationships: [], latest: [] } as unknown as CatalogEntry;
    const other = { market: { id: "other" }, relationships: [], latest: [] } as unknown as CatalogEntry;
    expect(watchedMarketIds([linked, discovered, other], null).sort()).toEqual(["fiction:alder-perp", "pred"]);
    expect(watchedMarketIds([discovered, other], "other")).toEqual(["other"]);
  });
});

function frame(step: number, alert: boolean): ReplayFrame {
  const at = new Date(Date.UTC(2003, 3, 17, 7, 18 + step)).toISOString();
  const alerts: OpportunityAlert[] = alert
    ? [
        {
          id: `alert-${step}`,
          as_of: at,
          anomaly: {
            id: `an-${step}`,
            market_id: "fiction:cobalt-perp",
            source: "phoenix",
            rule_version: "v",
            detected_at: at,
            direction: "bearish",
            interval_seconds: 60,
            change: -2.15,
            change_unit: "return_percent",
            z_score: -6.37,
            volume_multiple: 12.8,
            basis: "trade",
          },
          linked_market_id: "fiction:harbor",
          relationship: {
            version_id: "v",
            known_at: "2003-04-18T09:16:12Z",
            effective_from: "2003-04-17T07:18:00Z",
            effective_until: null,
            id: "simulation:fiction:cobalt-harbor",
            market_a: "fiction:cobalt-perp",
            market_b: "fiction:harbor",
            relevance: "thematic",
            rationale: "Hypothetical configured watchlist.",
          },
          rules: null,
          uncertainty: ["Hypothetical configured watchlist."],
          evidence: [],
        },
      ]
    : [];
  return {
    session: {
      case_id: "fictional-cobalt",
      revision: "rev",
      start_at: "2003-04-17T07:18:00Z",
      step_seconds: 60,
      last_step: 40,
      synthetic: false,
    },
    step,
    as_of: at,
    markets: [],
    observations: [],
    alerts,
  };
}

describe("historical replay navigation", () => {
  it("fills only missing forward steps and seeks backward from a cached later frame", () => {
    const cached = [0, 1, 2, 3, 4, 5];
    expect(missingSteps(cached, 5)).toEqual([]);
    expect(missingSteps([0], 4)).toEqual([1, 2, 3, 4]);
    expect(seekPlan(cached, 5, 2)).toEqual({ cursor: 2, fetch: [] });
    expect(seekPlan([0, 1], 1, 4)).toEqual({ cursor: 4, fetch: [2, 3, 4] });

    const frames = [0, 1, 2, 3, 4, 5].map((step) => frame(step, step === 5));
    const atShock = accumulate(frames, 5);
    expect(atShock?.alerts.map((alert) => alert.id)).toEqual(["alert-5"]);
    const rewound = accumulate(frames, 2);
    expect(rewound?.alerts).toEqual([]);
    expect(rewound?.step).toBe(2);
    expect(releasedAlertSteps(frames, 2)).toEqual([]);
    expect(releasedAlertSteps(frames, 5)).toEqual([5]);
    expect(alertReleaseStep(frames, 5, "alert-5")).toBe(5);
    expect(alertReleaseStep(frames, 2, "alert-5")).toBeNull();
  });

  it("labels a hypothetical watchlist separately from historical evidence", () => {
    expect(hypotheticalWatchlistCopy("Fictional Cobalt — Hypothetical watchlist")).toMatch(/Hypothetical configured watchlist/);
    expect(hypotheticalWatchlistCopy("Fictional Cobalt — Hypothetical watchlist")).toMatch(/not evidence the watchlist existed/);
    expect(hypotheticalWatchlistCopy("Synthetic SOL")).toBeNull();
    expect(controlCaseCopy("btc-control-2026-12-04")).toMatch(/Negative control/);
    expect(controlCaseCopy("btc-control-2026-12-04")).not.toMatch(/no alerts/i);
    expect(controlCaseCopy("fictional-cobalt")).toBeNull();
    const edge = frame(5, true).alerts[0]?.relationship;
    expect(edge).toBeTruthy();
    expect(relationshipAssumption(edge!)).toMatch(/Hypothetical watchlist/);
    expect(relationshipAssumption(edge!)).toMatch(/not contemporaneous evidence/);
    const html = renderToStaticMarkup(<OpportunitySummary alert={frame(5, true).alerts[0]!} markets={[]} />);
    expect(html).toContain("Hypothetical watchlist");
    expect(html).toContain("not a profit estimate");
  });

  it("keeps spot and perpetual candles on separate series", () => {
    const phoenix = candle("2003-04-17T07:25:00Z", 100, "px");
    phoenix.market_id = "fiction:cobalt-perp";
    const spot = candle("2003-04-17T07:10:00Z", 100, "spot");
    spot.market_id = "fiction:cobalt-spot";
    spot.source = "binance";
    spot.payload = { ...(spot.payload as FinalCandle), end: "2003-04-17T07:25:00Z" };
    const groups = groupTradeCandles([phoenix, spot]);
    expect(groups.map((group) => group.key)).toEqual(["fiction:cobalt-perp|phoenix|60", "fiction:cobalt-spot|binance|900"]);
  });
});
