import { describe, expect, it } from "vitest";
import { contractTimeLabel, formatAgo, formatClockTime, formatInstant, formatWhen } from "../api/format";
import { coverageStamps, pairTimeWindow } from "../replay/chartWindow";
import { groupAlertsByAnomaly, releasedFrameStamp, releasedTimelineMarks } from "../replay/navigate";
import type { OpportunityAlert } from "../api/types";

describe("shared chart window", () => {
  it("starts at the first candle and keeps an earlier prediction history available", () => {
    const window = pairTimeWindow([11 * 3600 + 35 * 60, 14 * 3600], [7 * 3600, 9 * 3600, 14 * 3600], false, 60);
    expect(window?.from).toBe(11 * 3600 + 35 * 60);
    expect(window?.to).toBe(14 * 3600);
    expect(window?.earlierFrom).toBe(7 * 3600);
    const earlier = pairTimeWindow([11 * 3600 + 35 * 60, 14 * 3600], [7 * 3600, 14 * 3600], true, 60);
    expect(earlier?.from).toBe(7 * 3600);
    expect(earlier?.to).toBe(14 * 3600);
  });

  it("ends at the latest released time and does not invent a later bound", () => {
    const window = pairTimeWindow([100, 400], [250], false, 60);
    expect(window).toEqual({ from: 100, to: 400, step: 60, earlierFrom: null });
  });

  it("fills a long hole on the shared step and leaves a short space untouched", () => {
    expect(coverageStamps([0, 300], 0, 300, 60)).toEqual([]);
    const wide = coverageStamps([0, 1200], 0, 1200, 60);
    expect(wide[0]).toBe(60);
    expect(wide[wide.length - 1]).toBe(1140);
    expect(wide).not.toContain(0);
    expect(wide).not.toContain(1200);
    expect(coverageStamps([100], 0, 2000, 60)).not.toContain(-60);
    expect(coverageStamps([100], 0, 2000, 60).every((time) => time >= 0 && time <= 2000)).toBe(true);
  });
});

describe("released timeline marks", () => {
  const frames = [
    { step: 6, as_of: "2003-04-17T07:24:00Z", alerts: [{ anomaly: { id: "fiction:first-move" } }, { anomaly: { id: "fiction:first-move" } }] },
    { step: 12, as_of: "2003-04-17T07:30:00Z", alerts: [{ anomaly: { id: "a" } }, { anomaly: { id: "b" } }] },
  ];

  it("counts anomalies and hides steps after the cursor", () => {
    expect(releasedTimelineMarks(frames, 6)).toEqual([{ step: 6, asOf: "2003-04-17T07:24:00Z", anomalyCount: 1 }]);
    expect(releasedTimelineMarks(frames, 12)[1]?.anomalyCount).toBe(3);
    expect(releasedTimelineMarks(frames, 0)).toEqual([]);
  });

  it("ignores a cached frame that the cursor has not reached", () => {
    const held = [...frames, { step: 40, as_of: "2003-04-17T07:58:00Z", alerts: [{ anomaly: { id: "fiction:prefetched-move" } }] }];
    expect(releasedTimelineMarks(held, 12)).toEqual(releasedTimelineMarks(frames, 12));
    expect(releasedTimelineMarks(held, 40).at(-1)?.step).toBe(40);
    expect(releasedFrameStamp(held, 12)).toBe(releasedFrameStamp(frames, 12));
    expect(releasedFrameStamp(held, 40)).not.toBe(releasedFrameStamp(held, 12));
  });
});

describe("radar anomaly feed", () => {
  it("keeps one fictional perpetual move with two prediction contracts as one anomaly", () => {
    const anomaly = {
      id: "fiction:alder-move",
      market_id: "fiction:alder-perp",
      source: "phoenix" as const,
      rule_version: "v",
      detected_at: "2003-04-17T07:24:14Z",
      direction: "bearish" as const,
      interval_seconds: 60,
      change: -1.86,
      change_unit: "return_percent" as const,
      z_score: -6.25,
      volume_multiple: 9.5,
      basis: "trade" as const,
    };
    const edge = (id: string, linked: string): OpportunityAlert => ({
      id,
      as_of: anomaly.detected_at,
      anomaly,
      linked_market_id: linked,
      relationship: {
        version_id: "v",
        known_at: null,
        effective_from: null,
        effective_until: null,
        id: `rel-${id}`,
        market_a: anomaly.market_id,
        market_b: linked,
        relevance: "underlying_exposure",
        rationale: "",
      },
      rules: null,
      uncertainty: [],
      evidence: [],
    });
    const names = new Map([
      ["fiction:alder-upper", "Alder index · Upper range"],
      ["fiction:alder-lower", "Alder index · Lower range"],
    ]);
    const groups = groupAlertsByAnomaly(
      [edge("a", "fiction:alder-upper"), edge("b", "fiction:alder-lower")],
      names,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.alerts).toHaveLength(2);
    expect(groups[0]?.relatedNames).toEqual([
      "Alder index · Upper range",
      "Alder index · Lower range",
    ]);
  });
});

describe("contract time label", () => {
  it("prefers settlement and falls back to expiry", () => {
    const market = {
      kind: "prediction",
      expires_at: "2003-04-18T00:00:00Z",
      rules: { settlement_at: "2003-04-17T16:00:00Z" },
    };
    expect(contractTimeLabel(market)).toBe("Settles 17 Apr 2003 · 16:00 UTC");
    expect(contractTimeLabel({ ...market, rules: { settlement_at: null } })).toBe("Expires 18 Apr 2003 · 00:00 UTC");
    expect(contractTimeLabel({ kind: "perpetual", expires_at: null, rules: null })).toBeNull();
  });

  it("formats a product clock and keeps the raw instant", () => {
    expect(formatWhen("2003-04-17T16:35:08Z")).toBe("17 Apr 2003 · 16:35 UTC");
    expect(formatWhen("2003-04-17T16:35:08Z", true)).toBe("17 Apr 2003 · 16:35:08 UTC");
    expect(formatClockTime("2003-04-17T16:35:08Z")).toBe("16:35:08 UTC");
    expect(formatAgo(240)).toBe("4m ago");
    expect(formatInstant("2003-04-17T16:35:08Z")).toBe("2003-04-17T16:35:08Z");
  });
});
