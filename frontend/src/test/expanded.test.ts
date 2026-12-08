import { describe, expect, it } from "vitest";
import { marketListLabel, relationshipAssumption } from "../api/catalog";
import { coverageSections } from "../api/coverage";
import { relevanceSummary } from "../api/format";
import { listingQuoteNote } from "../api/presentation";
import { supportsPersistedCandles } from "../api/snapshot";
import type { ContractRules, Market, MarketRelationship, Relevance } from "../api/types";
import { orderReplayCases } from "../replay/cases";

function listing(source: Market["listings"][number]["source"], instrument: string) {
  return { source, instrument_id: instrument, yes_token_id: null, url: null };
}

function price(id: string, name: string, asset: string, source: Market["listings"][number]["source"]): Market {
  return {
    id,
    name,
    kind: "perpetual",
    asset,
    status: "open",
    expires_at: null,
    listings: [listing(source, id)],
    rules: null,
  };
}

function prediction(id: string, name: string, rules: Partial<ContractRules> = {}): Market {
  return {
    id,
    name,
    kind: "prediction",
    asset: "EVENT",
    status: "open",
    expires_at: "2026-12-31T00:00:00Z",
    listings: [listing("jupiter", id), listing("polymarket", id)],
    rules: {
      version_id: "rules",
      known_at: "2026-12-01T00:00:00Z",
      effective_from: "2026-12-01T00:00:00Z",
      effective_until: null,
      text: "Rules",
      source_url: null,
      settlement_venue: null,
      settlement_instrument: null,
      settlement_at: null,
      lower_inclusive: null,
      upper_exclusive: null,
      boundary_unit: null,
      ...rules,
    },
  };
}

function edge(id: string, marketA: string, marketB: string, relevance: Relevance, rationale: string): MarketRelationship {
  return {
    version_id: id,
    known_at: "2026-12-01T00:00:00Z",
    effective_from: "2026-12-01T00:00:00Z",
    effective_until: null,
    id,
    market_a: marketA,
    market_b: marketB,
    relevance,
    rationale,
  };
}

describe("expanded market presentation", () => {
  it("loads persisted candles for every Phoenix perpetual", () => {
    expect(supportsPersistedCandles(price("phoenix:sol-perp", "SOL perpetual", "SOL", "phoenix"))).toBe(true);
    expect(supportsPersistedCandles(price("phoenix:btc-perp", "BTC perpetual", "BTC", "phoenix"))).toBe(true);
    expect(supportsPersistedCandles(price("phoenix:nvda-perp", "NVDA perpetual", "NVDA", "phoenix"))).toBe(true);
    expect(supportsPersistedCandles(price("other:perp", "Other perpetual", "OTHER", "binance"))).toBe(false);
    expect(supportsPersistedCandles(prediction("polymarket:event", "Event · Outcome"))).toBe(false);
  });

  it("keeps a null-bound outcome suffix and still formats numeric brackets", () => {
    const outcome = prediction("polymarket:fomc", "Fed decision in December · 25 bps increase");
    expect(marketListLabel(outcome)).toBe("Fed decision in December · 25 bps increase");
    const bracket = prediction("polymarket:sol-bracket", "SOL above · 50 to 60", {
      lower_inclusive: 50,
      upper_exclusive: 60,
      boundary_unit: "usdt_per_base",
    });
    expect(marketListLabel(bracket)).toBe("SOL above");
  });

  it("groups one price instrument across two thematic edges", () => {
    const btc = price("phoenix:btc-perp", "Phoenix BTC perpetual", "BTC", "phoenix");
    const satoshi = prediction("polymarket:satoshi", "Will Satoshi move any Bitcoin in 2026?");
    const fomc = prediction("polymarket:fomc", "Fed decision in December · 25 bps increase");
    const sections = coverageSections(
      [btc, satoshi, fomc],
      [
        edge("satoshi", btc.id, satoshi.id, "thematic", "Satoshi is contextual."),
        edge("fomc", btc.id, fomc.id, "thematic", "December rate decision context."),
      ],
    );
    expect(sections).toHaveLength(1);
    expect(sections[0]?.anchorId).toBe("phoenix:btc-perp");
    expect(sections[0]?.labels).toEqual(["Bitcoin events", "Macroeconomics"]);
    expect(sections[0]?.edges.map((item) => item.otherId)).toEqual(["polymarket:satoshi", "polymarket:fomc"]);
  });

  it("labels the three production relationship meanings and an unknown edge generically", () => {
    expect(relevanceSummary("underlying_exposure")).toMatch(/Phoenix perpetual price/);
    expect(relevanceSummary("underlying_exposure")).toMatch(/Binance settlement price/);
    expect(relevanceSummary("thematic")).toMatch(/No guaranteed causation/);
    expect(relevanceSummary("partial_rule")).toMatch(/only part of the resolution/);
    expect(relationshipAssumption({ known_at: "2026-12-01T00:00:00Z", effective_from: "2026-12-01T00:00:00Z", relevance: "thematic" })).toMatch(/recorded assumption/);
    const unknown = prediction("polymarket:other", "Uncategorized event");
    const spot = price("venue:other", "Other price", "OTHER", "phoenix");
    const sections = coverageSections([spot, unknown], [edge("other", spot.id, unknown.id, "thematic", "No mapped theme.")]);
    expect(sections[0]?.labels).toEqual(["Connected markets"]);
  });

  it("does not treat a missing Jupiter quote as a released book", () => {
    const contract = prediction("polymarket:event", "Event · Outcome");
    expect(listingQuoteNote(contract, ["polymarket"])).toMatch(/has not released a Jupiter YES quote/);
    expect(listingQuoteNote(contract, ["polymarket"])).not.toMatch(/fail|offline|error/i);
    expect(listingQuoteNote(contract, ["jupiter", "polymarket"])).toBeNull();
    expect(listingQuoteNote(contract, [])).toMatch(/Neither Jupiter nor Polymarket has released a YES quote/);
    expect(listingQuoteNote(price("phoenix:btc-perp", "BTC", "BTC", "phoenix"), [])).toBeNull();
  });

  it("orders the three historical cases without dropping other cases", () => {
    const ordered = orderReplayCases([
      { id: "btc-control-2026-12-04" },
      { id: "synthetic-sol" },
      { id: "nvidia-2026-11-23" },
      { id: "satoshi-2026-12-05" },
    ]);
    expect(ordered.map((item) => item.id)).toEqual([
      "satoshi-2026-12-05",
      "nvidia-2026-11-23",
      "btc-control-2026-12-04",
      "synthetic-sol",
    ]);
  });
});
