import type { ContractRules, Market, MarketKind, MarketObservation, OpportunityAlert } from "./types";
import { basisLabel, describeQuote, formatBounds, formatPrice, formatProbability } from "./format";

export type SeriesMode = "empty" | "single" | "series";

export function seriesMode(count: number): SeriesMode {
  if (count <= 0) return "empty";
  if (count === 1) return "single";
  return "series";
}

export type RulesVisibility = "show" | "unavailable" | "omit";

export function contractRulesVisibility(market: { kind: MarketKind; rules: unknown }): RulesVisibility {
  if (market.rules) return "show";
  if (market.kind === "prediction") return "unavailable";
  return "omit";
}

/** A listed Jupiter venue without a released Jupiter quote is not a provider failure. */
export function listingQuoteNote(market: Market, quotedSources: readonly string[]): string | null {
  if (market.kind !== "prediction") return null;
  const quoted = new Set(quotedSources);
  const listed = new Set(market.listings.map((listing) => listing.source));
  if (!listed.has("jupiter") || quoted.has("jupiter")) return null;
  if (quoted.has("polymarket")) {
    return "Jupiter supplies discovery, rules and the listing link. This profile has not released a Jupiter YES quote, so none is shown. The live YES book is Polymarket.";
  }
  return "Jupiter supplies discovery, rules and the listing link. Neither Jupiter nor Polymarket has released a YES quote, so none is shown.";
}

export interface MarketHeadline {
  basis: string;
  value: string;
  note: string;
}

export function headlineFromObservations(observations: readonly MarketObservation[]): MarketHeadline {
  const candles = observations.flatMap((observation) =>
    observation.payload?.kind === "final_candle" ? [observation.payload] : [],
  );
  const candle = candles.at(-1);
  if (candle) {
    return {
      basis: "Trade close",
      value: formatPrice(candle.close, candle.unit),
      note: "Final trade OHLC. Not a mark, midpoint, or probability sample.",
    };
  }

  const books = observations.flatMap((observation) =>
    observation.payload?.kind === "orderbook_quote" ? [observation.payload] : [],
  );
  const book = books.at(-1);
  if (book && book.bid != null && book.ask != null) {
    const yes = book.unit === "probability_0_1";
    return {
      basis: yes ? "YES midpoint" : "Midpoint",
      value: formatPrice((book.bid + book.ask) / 2, book.unit),
      note: "Average of bid and ask. Not an executable purchase or sale price.",
    };
  }
  if (book) {
    const touch = describeQuote(book);
    return {
      basis: book.unit === "probability_0_1" ? "YES touch" : "Touch",
      value: [touch.bid, touch.ask].filter(Boolean).join(" / ") || "—",
      note: "One side of the book is missing.",
    };
  }

  const points = observations.flatMap((observation) =>
    observation.payload?.kind === "price_point" ? [observation.payload] : [],
  );
  const point = points.at(-1);
  if (point) {
    const sample = point.basis === "historical_probability_sample";
    return {
      basis: basisLabel(point.basis),
      value: formatPrice(point.value, point.unit),
      note: sample ? "Stored sample. It does not establish an executable touch." : "Price point. Not an order-book touch.",
    };
  }

  return {
    basis: "No released value",
    value: "—",
    note: "No latest observation has been released for this market.",
  };
}

export interface MetricCell {
  label: string;
  value: string;
  hint: string;
}

export function isPredictionOrigin(alert: OpportunityAlert, markets: readonly Market[]): boolean {
  const origin = markets.find((market) => market.id === alert.anomaly.market_id);
  if (origin) return origin.kind === "prediction";
  return alert.anomaly.change_unit === "percentage_points" || alert.anomaly.direction === "yes_up" || alert.anomaly.direction === "yes_down";
}

function evidenceOn(alert: OpportunityAlert, marketId: string): MarketObservation[] {
  return alert.evidence.flatMap((item) => (item.observation?.market_id === marketId ? [item.observation] : []));
}

function tradeClose(rows: readonly MarketObservation[]): string | null {
  const candle = rows.find((row) => row.payload?.kind === "final_candle");
  if (!candle || candle.payload?.kind !== "final_candle") return null;
  return formatPrice(candle.payload.close, candle.payload.unit);
}

function probabilitySamples(rows: readonly MarketObservation[]): MarketObservation[] {
  return rows
    .filter((row) => row.payload?.kind === "price_point" && row.payload.unit === "probability_0_1")
    .slice()
    .sort((a, b) => (a.source_at ?? a.available_at).localeCompare(b.source_at ?? b.available_at) || a.id.localeCompare(b.id));
}

function probabilityRead(rows: readonly MarketObservation[]): string | null {
  const latest = probabilitySamples(rows).at(-1);
  if (latest?.payload?.kind === "price_point") return formatProbability(latest.payload.value);
  const book = [...rows].reverse().find((row) => row.payload?.kind === "orderbook_quote" && row.payload.bid != null && row.payload.ask != null);
  if (book?.payload?.kind === "orderbook_quote" && book.payload.bid != null && book.payload.ask != null) {
    return formatProbability((book.payload.bid + book.payload.ask) / 2);
  }
  return null;
}

function previousProbability(rows: readonly MarketObservation[]): string | null {
  const points = probabilitySamples(rows);
  if (points.length < 2) return null;
  const earlier = points[points.length - 2];
  if (earlier?.payload?.kind !== "price_point") return null;
  return formatProbability(earlier.payload.value);
}

/** Metrics stay on the market that produced them. A related candle is never labeled as the origin candle. */
export function alertMetricCells(alert: OpportunityAlert, markets: readonly Market[]): MetricCell[] {
  const originName = markets.find((market) => market.id === alert.anomaly.market_id)?.name ?? alert.anomaly.market_id;
  const relatedName = markets.find((market) => market.id === alert.linked_market_id)?.name ?? alert.linked_market_id;
  const originRows = evidenceOn(alert, alert.anomaly.market_id);
  const relatedRows = evidenceOn(alert, alert.linked_market_id);
  if (isPredictionOrigin(alert, markets)) {
    return [
      {
        label: "Origin probability",
        value: probabilityRead(originRows) ?? "—",
        hint: `${originName.replace(/[.?!]+$/, "")}. Not an executable quote.`,
      },
      {
        label: "Previous reading",
        value: previousProbability(originRows) ?? "—",
        hint: "Earlier sample on the origin contract",
      },
      {
        label: "Related price",
        value: tradeClose(relatedRows) ?? probabilityRead(relatedRows) ?? "—",
        hint: relatedName,
      },
      {
        label: "Z-score",
        value: alert.anomaly.z_score == null ? "—" : alert.anomaly.z_score.toFixed(2),
        hint: alert.anomaly.z_score == null ? "Not attached" : "Origin move",
      },
    ];
  }
  return [
    {
      label: "Z-score",
      value: alert.anomaly.z_score == null ? "—" : alert.anomaly.z_score.toFixed(2),
      hint: "Origin move",
    },
    {
      label: "Volume",
      value: alert.anomaly.volume_multiple == null ? "—" : `${alert.anomaly.volume_multiple.toFixed(1)}×`,
      hint: "Versus prior median",
    },
    {
      label: "Trade close",
      value: tradeClose(originRows) ?? "—",
      hint: tradeClose(originRows) ? `${originName} · origin trade` : "No origin trade candle on this alert",
    },
    {
      label: "Related probability",
      value: probabilityRead(relatedRows) ?? "—",
      hint: relatedName,
    },
  ];
}

export function marketMatches(
  market: { name: string; asset: string; id: string; kind: string; rules?: ContractRules | null },
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const bounds = market.rules ? formatBounds(market.rules) : "";
  return [market.name, market.asset, market.id, market.kind, bounds].some((value) => value.toLowerCase().includes(needle));
}
