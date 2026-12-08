import type { Market, MarketRelationship, Relevance } from "./types";

export type EdgeCategory = { id: string; label: string };

export type CoverageEdge = {
  edge: MarketRelationship;
  category: string;
  otherId: string;
  otherName: string;
};

export type CoverageSection = {
  anchorId: string;
  anchorName: string;
  labels: string[];
  edges: CoverageEdge[];
};

type CategoryRule = {
  id: string;
  label: string;
  match: (text: string, relevance: Relevance) => boolean;
};

/** Presentation labels only. Unknown edges fall through to the generic category. */
const CATEGORY_RULES: readonly CategoryRule[] = [
  {
    id: "macro",
    label: "Macroeconomics",
    match: (text) => /\bfomc\b|federal funds|rate decision|fed decision/.test(text),
  },
  {
    id: "bitcoin-events",
    label: "Bitcoin events",
    match: (text, relevance) => relevance === "thematic" && /\bsatoshi\b/.test(text),
  },
  {
    id: "ai",
    label: "AI & technology",
    match: (text) => /\bai bubble\b|\bnvidia\b|\bnvda\b|\bai\b/.test(text),
  },
  {
    id: "crypto-price",
    label: "Crypto price",
    match: (_text, relevance) => relevance === "underlying_exposure" || relevance === "settlement_reference",
  },
];

const CATEGORY_ORDER = ["crypto-price", "bitcoin-events", "macro", "ai", "connected"];

export function edgeCategory(edge: MarketRelationship, markets: ReadonlyMap<string, Market>): EdgeCategory {
  const prediction = predictionEndpoint(edge, markets);
  const text = [prediction?.name, prediction?.asset, edge.rationale].filter(Boolean).join(" ").toLowerCase();
  const rule = CATEGORY_RULES.find((item) => item.match(text, edge.relevance));
  return rule ? { id: rule.id, label: rule.label } : { id: "connected", label: "Connected markets" };
}

/** One section per price instrument. A market with several edges stays one instrument. */
export function coverageSections(markets: readonly Market[], edges: readonly MarketRelationship[]): CoverageSection[] {
  const byId = new Map(markets.map((market) => [market.id, market]));
  const grouped = new Map<string, CoverageEdge[]>();
  for (const edge of edges) {
    const anchor = anchorMarket(edge, byId);
    const otherId = anchor === edge.market_a ? edge.market_b : edge.market_a;
    const row: CoverageEdge = {
      edge,
      category: edgeCategory(edge, byId).label,
      otherId,
      otherName: byId.get(otherId)?.name ?? otherId,
    };
    const current = grouped.get(anchor) ?? [];
    current.push(row);
    grouped.set(anchor, current);
  }
  return [...grouped.entries()]
    .map(([anchorId, rows]) => ({
      anchorId,
      anchorName: byId.get(anchorId)?.name ?? anchorId,
      labels: uniqueLabels(rows),
      edges: rows,
    }))
    .sort((a, b) => categoryRank(a.labels) - categoryRank(b.labels) || a.anchorName.localeCompare(b.anchorName));
}

function predictionEndpoint(edge: MarketRelationship, markets: ReadonlyMap<string, Market>): Market | null {
  const ends = [markets.get(edge.market_a), markets.get(edge.market_b)];
  return ends.find((market) => market?.kind === "prediction") ?? null;
}

function anchorMarket(edge: MarketRelationship, markets: ReadonlyMap<string, Market>): string {
  const ends = [markets.get(edge.market_a), markets.get(edge.market_b)].filter((market): market is Market => Boolean(market));
  const perpetual = ends.find((market) => market.kind === "perpetual");
  if (perpetual) return perpetual.id;
  const price = ends.find((market) => market.kind !== "prediction");
  return price?.id ?? edge.market_a;
}

function uniqueLabels(rows: readonly CoverageEdge[]): string[] {
  const labels: string[] = [];
  for (const row of rows) {
    if (!labels.includes(row.category)) labels.push(row.category);
  }
  return labels.sort((a, b) => categoryRank([a]) - categoryRank([b]) || a.localeCompare(b));
}

function categoryRank(labels: readonly string[]): number {
  const ids = labels.map((label) => CATEGORY_RULES.find((rule) => rule.label === label)?.id ?? "connected");
  const ranks = ids.map((id) => {
    const index = CATEGORY_ORDER.indexOf(id);
    return index === -1 ? CATEGORY_ORDER.length : index;
  });
  return Math.min(...ranks);
}
