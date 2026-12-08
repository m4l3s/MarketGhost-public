import type { AnomalyDirection, OpportunityAlert, Source } from "./types";

export interface AlertFilters {
  source: Source | "all";
  marketId: string | "all";
  direction: AnomalyDirection | "all";
}

export const emptyFilters: AlertFilters = { source: "all", marketId: "all", direction: "all" };

export function filterAlerts(alerts: readonly OpportunityAlert[], filters: AlertFilters): OpportunityAlert[] {
  return alerts.filter((alert) => {
    if (filters.source !== "all" && alert.anomaly.source !== filters.source) return false;
    if (filters.direction !== "all" && alert.anomaly.direction !== filters.direction) return false;
    if (
      filters.marketId !== "all" &&
      alert.anomaly.market_id !== filters.marketId &&
      alert.linked_market_id !== filters.marketId
    ) {
      return false;
    }
    return true;
  });
}

export const MONITORING_TITLE = "Monitoring";

export const MONITORING_BODY =
  "No opportunity alerts on the current page. MarketGhost is watching the connected sources and will list a measured anomaly when one is released. An empty feed is a real state.";

export const FILTERED_TITLE = "No matching alerts";

export const FILTERED_BODY =
  "The current page has alerts, and none of them match this source, market, or direction filter.";

export type FeedState = "loading" | "error" | "monitoring" | "filtered" | "ready";

export function feedState(loading: boolean, failed: boolean, total: number, shown: number): FeedState {
  if (loading && total === 0) return "loading";
  if (failed && total === 0) return "error";
  if (total === 0) return "monitoring";
  if (shown === 0) return "filtered";
  return "ready";
}
