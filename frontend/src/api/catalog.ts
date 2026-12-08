import { getLatestObservations, getRelationships, listMarkets } from "./client";
import { formatBounds, kindLabel } from "./format";
import type { ContractRules, Market, MarketObservation, MarketRelationship, Relevance } from "./types";

export interface CatalogEntry {
  market: Market;
  relationships: MarketRelationship[];
  /** Null when the latest-observation request failed. Zero means the API returned none. */
  latest: MarketObservation[] | null;
}

export type MarketLabel = "Linked" | "Discovered" | "Expired" | "No observations";

export async function loadCatalog(signal?: AbortSignal, previous: readonly CatalogEntry[] = []): Promise<CatalogEntry[]> {
  const markets = await listMarkets(signal);
  const prior = new Map(previous.map((entry) => [entry.market.id, entry]));
  return Promise.all(
    markets.map(async (market) => {
      const cached = prior.get(market.id) ?? null;
      const relationships = await getRelationships(market.id, signal);
      const refreshLatest = cached == null || cached.latest == null || relationships.length > 0;
      const latest = refreshLatest ? await getLatestObservations(market.id, signal) : cached.latest;
      return { market, relationships, latest };
    }),
  );
}

/** Linked markets, their endpoints, and the market on screen. Discovered rows stay cached. */
export function watchedMarketIds(entries: readonly CatalogEntry[], selectedId: string | null): string[] {
  const known = new Set(entries.map((entry) => entry.market.id));
  const ids = new Set<string>();
  if (selectedId && known.has(selectedId)) ids.add(selectedId);
  for (const entry of entries) {
    if (entry.relationships.length === 0) continue;
    ids.add(entry.market.id);
    for (const edge of entry.relationships) {
      if (known.has(edge.market_a)) ids.add(edge.market_a);
      if (known.has(edge.market_b)) ids.add(edge.market_b);
    }
  }
  return [...ids];
}

export async function refreshLatest(
  entries: readonly CatalogEntry[],
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<CatalogEntry[]> {
  const wanted = new Set(ids);
  if (wanted.size === 0) return entries.slice();
  const updates = new Map<string, MarketObservation[]>();
  await Promise.all(
    [...wanted].map(async (marketId) => {
      updates.set(marketId, await getLatestObservations(marketId, signal));
    }),
  );
  return entries.map((entry) => (updates.has(entry.market.id) ? { ...entry, latest: updates.get(entry.market.id) ?? entry.latest } : entry));
}

export function marketExpired(market: Market, nowIso: string): boolean {
  if (market.status === "closed") return true;
  return market.expires_at != null && market.expires_at <= nowIso;
}

export function marketLabels(entry: CatalogEntry, nowIso: string): MarketLabel[] {
  const expired = marketExpired(entry.market, nowIso);
  const labels: MarketLabel[] = [];
  if (entry.relationships.length > 0) labels.push("Linked");
  else if (!expired) labels.push("Discovered");
  if (expired) labels.push("Expired");
  if (entry.latest && entry.latest.length === 0) labels.push("No observations");
  return labels;
}

export function eventTitle(market: Market): string {
  if (market.kind !== "prediction") return market.name;
  const [event] = market.name.split(" · ");
  return event || market.name;
}

export function bracketText(rules: ContractRules | null): string | null {
  if (!rules) return null;
  if (rules.lower_inclusive == null && rules.upper_exclusive == null) return null;
  return formatBounds(rules);
}

/** Keep an outcome suffix when a prediction has no numeric bracket. Bounded contracts keep the event title and show the bounds separately. */
export function marketListLabel(market: Market): string {
  if (market.kind !== "prediction") return market.name;
  if (bracketText(market.rules)) return eventTitle(market);
  return market.name;
}

export function compareMarkets(a: Market, b: Market): number {
  const rank = (market: Market) => (market.kind === "perpetual" ? 0 : market.kind === "spot" ? 1 : 2);
  const byKind = rank(a) - rank(b);
  if (byKind !== 0) return byKind;
  const lowA = a.rules?.lower_inclusive ?? Number.NEGATIVE_INFINITY;
  const lowB = b.rules?.lower_inclusive ?? Number.NEGATIVE_INFINITY;
  if (lowA !== lowB) return lowA - lowB;
  return a.name.localeCompare(b.name);
}

export interface MarketGroup {
  title: string;
  entries: CatalogEntry[];
}

export function groupCatalog(entries: readonly CatalogEntry[], query: string, nowIso: string, matches: (market: Market, query: string) => boolean): MarketGroup[] {
  const matched = entries.filter((entry) => matches(entry.market, query));
  const linked = matched.filter((entry) => entry.relationships.length > 0).sort((a, b) => compareMarkets(a.market, b.market));
  const rest = matched.filter((entry) => entry.relationships.length === 0);
  const expired = rest.filter((entry) => marketLabels(entry, nowIso).includes("Expired")).sort((a, b) => compareMarkets(a.market, b.market));
  const discovered = rest.filter((entry) => !marketLabels(entry, nowIso).includes("Expired")).sort((a, b) => compareMarkets(a.market, b.market));
  const byEvent = new Map<string, CatalogEntry[]>();
  for (const entry of discovered) {
    const title = entry.market.kind === "prediction" ? eventTitle(entry.market) : kindLabel(entry.market.kind);
    const list = byEvent.get(title) ?? [];
    list.push(entry);
    byEvent.set(title, list);
  }
  const groups: MarketGroup[] = [];
  if (linked.length > 0) groups.push({ title: "Linked", entries: linked });
  for (const [title, items] of byEvent) groups.push({ title, entries: items });
  if (expired.length > 0) groups.push({ title: "Expired", entries: expired });
  return groups;
}

export function uniqueRelationships(entries: readonly CatalogEntry[]): MarketRelationship[] {
  const map = new Map<string, MarketRelationship>();
  for (const entry of entries) {
    for (const edge of entry.relationships) map.set(edge.id, edge);
  }
  return [...map.values()];
}

export function relationshipAssumption(edge: {
  id?: string;
  known_at: string | null;
  effective_from: string | null;
  relevance: Relevance;
}): string | null {
  if (edge.id?.startsWith("simulation:")) {
    return "Hypothetical watchlist. This link was activated for the replay and is not contemporaneous evidence.";
  }
  if (edge.known_at == null || edge.effective_from == null) {
    return "Known time or effective time is missing. This link is not usable as historical evidence.";
  }
  if (edge.relevance === "thematic") {
    return "This is a recorded assumption, not a settlement link.";
  }
  if (edge.relevance === "partial_rule") {
    return "This is a recorded assumption, not a complete settlement link.";
  }
  return null;
}
