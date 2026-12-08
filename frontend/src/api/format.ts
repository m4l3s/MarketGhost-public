import type {
  Anomaly,
  AnomalyBasis,
  AnomalyDirection,
  CashUnit,
  ChangeUnit,
  ContractRules,
  MarketKind,
  ObservationPayload,
  OrderbookQuote,
  PriceBasis,
  PricePoint,
  Quality,
  QuoteUnit,
  Relevance,
  SourceStatus,
  VolumeQuality,
} from "./types";

/** Settlement time when the contract publishes one, otherwise expiry. Price markets stay unlabeled. */
export function contractTimeLabel(
  market: { kind: string; expires_at: string | null; rules: { settlement_at: string | null } | null } | null | undefined,
): string | null {
  if (!market || market.kind !== "prediction") return null;
  if (market.rules?.settlement_at) return `Settles ${formatWhen(market.rules.settlement_at)}`;
  if (market.expires_at) return `Expires ${formatWhen(market.expires_at)}`;
  return null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function utcDate(iso: string): Date | null {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed);
}

/** Exact wire timestamp for technical metadata, tooltips, and expandable details. */
export function formatInstant(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toISOString().replace(".000Z", "Z");
}

/** Product clock: 7 Dec 2026 · 16:35 UTC. Seconds are included for a live or replay clock. */
export function formatWhen(iso: string | null | undefined, withSeconds = false): string {
  if (!iso) return "—";
  const date = utcDate(iso);
  if (!date) return iso;
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");
  const time = withSeconds ? `${hours}:${minutes}:${seconds}` : `${hours}:${minutes}`;
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} · ${time} UTC`;
}

/** Clock time without the date: 16:35:08 UTC. */
export function formatClockTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = utcDate(iso);
  if (!date) return iso;
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");
  return `${hours}:${minutes}:${seconds} UTC`;
}

/** Relative age for a live surface, such as 4m ago. */
export function formatAgo(seconds: number): string {
  if (!Number.isFinite(seconds)) return "—";
  if (seconds < 0) return `${formatDuration(Math.abs(seconds))} ahead`;
  if (seconds < 10) return "just now";
  return `${formatDuration(seconds)} ago`;
}

export function ageSeconds(clockIso: string, earlierIso: string): number {
  return Math.round((Date.parse(clockIso) - Date.parse(earlierIso)) / 1000);
}

export function formatDuration(seconds: number): string {
  const sign = seconds < 0 ? "−" : "";
  const whole = Math.abs(seconds);
  if (whole < 60) return `${sign}${whole}s`;
  const minutes = Math.floor(whole / 60);
  const remain = whole % 60;
  if (minutes < 60) return remain === 0 ? `${sign}${minutes}m` : `${sign}${minutes}m ${remain}s`;
  const hours = Math.floor(minutes / 60);
  const minRemain = minutes % 60;
  return minRemain === 0 ? `${sign}${hours}h` : `${sign}${hours}h ${minRemain}m`;
}

export function formatQty(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

/** Two decimal percentage points so nearby probabilities do not collapse to the same label. */
export function formatProbability(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

export function formatPrice(value: number, unit: QuoteUnit | CashUnit): string {
  if (unit === "probability_0_1") return formatProbability(value);
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

export function unitLabel(unit: QuoteUnit | CashUnit): string {
  if (unit === "probability_0_1") return "YES probability";
  if (unit === "usdt_per_base") return "USDT / base";
  return "USD / base";
}

export function formatChange(change: number, unit: ChangeUnit): string {
  const sign = change > 0 ? "+" : "";
  if (unit === "percentage_points") return `${sign}${change.toFixed(2)} pp`;
  return `${sign}${change.toFixed(2)}%`;
}

export function directionLabel(direction: AnomalyDirection): string {
  switch (direction) {
    case "bullish":
      return "Bullish";
    case "bearish":
      return "Bearish";
    case "yes_up":
      return "YES up";
    case "yes_down":
      return "YES down";
  }
}

export function directionTone(direction: AnomalyDirection): "bull" | "bear" {
  return direction === "bearish" || direction === "yes_down" ? "bear" : "bull";
}

export function basisLabel(basis: AnomalyBasis | PriceBasis): string {
  switch (basis) {
    case "trade":
      return "Trade";
    case "midpoint":
      return "Midpoint";
    case "mark":
      return "Mark";
    case "historical_probability_sample":
      return "Historical probability sample";
  }
}

export function kindLabel(kind: MarketKind): string {
  switch (kind) {
    case "perpetual":
      return "Perpetual";
    case "prediction":
      return "Prediction";
    case "spot":
      return "Spot";
    case "equity":
      return "Equity";
  }
}

export function relevanceLabel(relevance: Relevance): string {
  switch (relevance) {
    case "settlement_reference":
      return "Settlement reference";
    case "underlying_exposure":
      return "Underlying exposure";
    case "partial_rule":
      return "Partial rule";
    case "thematic":
      return "Thematic";
  }
}

/** Compact meaning of a recorded relationship. Presentation only; it does not infer a trade. */
export function relevanceSummary(relevance: Relevance): string {
  switch (relevance) {
    case "underlying_exposure":
      return "Related underlying price exposure. A Phoenix perpetual price is separate from a Binance settlement price.";
    case "settlement_reference":
      return "Settlement reference. This is the venue named for resolution, separate from a perpetual price.";
    case "thematic":
      return "Contextual event relationship. No guaranteed causation or directional prediction.";
    case "partial_rule":
      return "The related asset is only part of the resolution criteria. This price does not by itself settle the contract.";
  }
}

export function qualityLabel(quality: Quality): string {
  switch (quality) {
    case "fresh":
      return "Fresh";
    case "stale":
      return "Stale";
    case "missing":
      return "Missing";
    case "degraded":
      return "Degraded";
  }
}

export function sourceStatusLabel(status: SourceStatus): string {
  switch (status) {
    case "not_started":
      return "Not started";
    case "healthy":
      return "Healthy";
    case "degraded":
      return "Degraded";
    case "offline":
      return "Offline";
  }
}

export function volumeQualityLabel(quality: VolumeQuality): string {
  switch (quality) {
    case "verified":
      return "Verified";
    case "missing":
      return "Missing";
    case "degraded":
      return "Degraded";
  }
}

export interface QuoteReadout {
  bid: string | null;
  ask: string | null;
  bidSize: string | null;
  askSize: string | null;
  midpoint: string | null;
  spread: string | null;
  liquidity: string | null;
}

export function describeQuote(quote: OrderbookQuote): QuoteReadout {
  const sizeUnit = quote.size_unit === "contracts" ? "contracts" : "base";
  const price = (value: number | null) => (value == null ? null : formatPrice(value, quote.unit));
  const size = (value: number | null) => (value == null ? null : `${formatQty(value)} ${sizeUnit}`);
  let midpoint: string | null = null;
  let spread: string | null = null;
  if (quote.bid != null && quote.ask != null) {
    const mid = (quote.bid + quote.ask) / 2;
    const midName = quote.unit === "probability_0_1" ? "YES midpoint" : "Midpoint";
    midpoint = `${formatPrice(mid, quote.unit)} ${midName}`;
    const gap = quote.ask - quote.bid;
    if (quote.unit === "probability_0_1") {
      spread = `${(gap * 100).toFixed(2)} pp`;
    } else if (quote.bid > 0) {
      const bps = (gap / quote.bid) * 10_000;
      spread = `${formatPrice(gap, quote.unit)} · ${bps.toFixed(1)} bp`;
    } else {
      spread = formatPrice(gap, quote.unit);
    }
  }
  return {
    bid: price(quote.bid),
    ask: price(quote.ask),
    bidSize: size(quote.bid_size),
    askSize: size(quote.ask_size),
    midpoint,
    spread,
    liquidity:
      quote.reported_liquidity_usd == null
        ? null
        : `$${formatQty(quote.reported_liquidity_usd)} reported`,
  };
}

export function describePoint(point: PricePoint): string {
  if (point.basis === "historical_probability_sample" && point.unit === "probability_0_1") {
    return `${formatProbability(point.value)} · ${basisLabel(point.basis)}`;
  }
  return `${formatPrice(point.value, point.unit)} · ${basisLabel(point.basis)}`;
}

export function describePayload(payload: ObservationPayload): string {
  if (payload.kind === "final_candle") {
    return `Trade close ${formatPrice(payload.close, payload.unit)}`;
  }
  if (payload.kind === "orderbook_quote") {
    const quote = describeQuote(payload);
    if (quote.bid && quote.ask) return `${quote.bid} bid / ${quote.ask} ask`;
    if (quote.bid) return `${quote.bid} bid`;
    if (quote.ask) return `${quote.ask} ask`;
    return "Quote without a touch";
  }
  return describePoint(payload);
}

export function formatAnomaly(anomaly: Anomaly): string {
  return `${directionLabel(anomaly.direction)} ${formatChange(anomaly.change, anomaly.change_unit)} / ${anomaly.interval_seconds}s`;
}

export function formatBounds(rules: ContractRules): string {
  if (rules.lower_inclusive == null && rules.upper_exclusive == null) return "No numeric bounds";
  const low = rules.lower_inclusive == null ? "−∞" : formatQty(rules.lower_inclusive);
  const high = rules.upper_exclusive == null ? "∞" : formatQty(rules.upper_exclusive);
  const unit = rules.boundary_unit ? ` ${unitLabel(rules.boundary_unit)}` : "";
  return `[${low}, ${high})${unit}`;
}

export function endpointSide(marketA: string, marketB: string, self: string): "A" | "B" | null {
  if (marketA === self) return "A";
  if (marketB === self) return "B";
  return null;
}

const providerLinkHosts = new Set([
  "phoenix.trade", "www.phoenix.trade",
  "jup.ag", "www.jup.ag",
  "polymarket.com", "www.polymarket.com",
  "binance.com", "www.binance.com",
  "finance.yahoo.com",
  "federalreserve.gov", "www.federalreserve.gov",
]);

/** External venue and settlement links from recognized HTTPS hosts. */
export function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const authority = /^https:\/\/([^/?#\\\s]+)(?:[/?#]|$)/i.exec(value)?.[1];
  if (!authority || authority.includes("@")) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || !providerLinkHosts.has(url.hostname)) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export function horizonLabel(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600}h horizon`;
  if (seconds % 60 === 0) return `${seconds / 60}m horizon`;
  return `${seconds}s horizon`;
}
