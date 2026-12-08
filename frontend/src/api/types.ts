/**
 * TypeScript mirror of the frozen MarketGhost OpenAPI 3.1 schema
 * (docs/openapi.v1.json). Nullable fields stay on the required set.
 * source_sequence and source_slot are published properties and are not
 * in the schema required array, so they stay optional.
 */

export type Source = "phoenix" | "jupiter" | "polymarket" | "binance" | "yahoo";

export type OperatingMode = "live" | "synthetic_fixture";

export type SourceStatus = "not_started" | "healthy" | "degraded" | "offline";

export type MarketKind = "perpetual" | "prediction" | "spot" | "equity";

export type MarketStatus = "open" | "closed" | "unknown";

export type AnomalyDirection = "bullish" | "bearish" | "yes_up" | "yes_down";

export type ChangeUnit = "return_percent" | "percentage_points";

export type AnomalyBasis = "trade" | "midpoint" | "historical_probability_sample";

export type PriceBasis = "trade" | "midpoint" | "mark" | "historical_probability_sample";

export type QuoteUnit = "usd_per_base" | "usdt_per_base" | "probability_0_1";

export type CashUnit = "usd_per_base" | "usdt_per_base";

export type SizeUnit = "base_asset" | "contracts";

export type Quality = "fresh" | "stale" | "missing" | "degraded";

export type Availability = "actual_receipt" | "assumed_historical";

export type VolumeQuality = "verified" | "missing" | "degraded";

export type Relevance = "settlement_reference" | "underlying_exposure" | "partial_rule" | "thematic";

export type ReplayStatus = "planned" | "available";

export type ErrorCode =
  | "not_found"
  | "invalid_request"
  | "case_unavailable"
  | "revision_mismatch"
  | "step_out_of_range";

export interface ErrorResponse {
  code: ErrorCode;
  message: string;
}

export interface SourceHealth {
  source: Source;
  status: SourceStatus;
  last_source_at: string | null;
  last_received_at: string | null;
  detail: string | null;
}

export interface AppHealth {
  status: "ok";
  mode: OperatingMode;
  as_of: string;
  sources: SourceHealth[];
}

export interface VenueListing {
  source: Source;
  instrument_id: string;
  yes_token_id: string | null;
  url: string | null;
}

export interface ContractRules {
  version_id: string;
  known_at: string | null;
  effective_from: string | null;
  effective_until: string | null;
  text: string;
  source_url: string | null;
  settlement_venue: string | null;
  settlement_instrument: string | null;
  settlement_at: string | null;
  lower_inclusive: number | null;
  upper_exclusive: number | null;
  boundary_unit: CashUnit | null;
}

export interface Market {
  id: string;
  name: string;
  kind: MarketKind;
  asset: string;
  status: MarketStatus;
  expires_at: string | null;
  listings: VenueListing[];
  rules: ContractRules | null;
}

export interface FinalCandle {
  kind: "final_candle";
  basis: "trade";
  unit: CashUnit;
  start: string;
  end: string;
  open: number;
  high: number;
  low: number;
  close: number;
  quote_volume: number | null;
  volume_quality: VolumeQuality;
}

export interface OrderbookQuote {
  kind: "orderbook_quote";
  unit: QuoteUnit;
  size_unit: SizeUnit;
  bid: number | null;
  ask: number | null;
  bid_size: number | null;
  ask_size: number | null;
  reported_liquidity_usd: number | null;
}

export interface PricePoint {
  kind: "price_point";
  basis: PriceBasis;
  unit: QuoteUnit;
  value: number;
}

export type ObservationPayload = FinalCandle | OrderbookQuote | PricePoint;

export interface MarketObservation {
  id: string;
  market_id: string;
  source: Source;
  source_at: string | null;
  source_sequence?: string | null;
  source_slot?: number | null;
  ingested_at: string;
  availability: Availability;
  available_at: string;
  quality: Quality;
  assessed_at: string;
  quality_reason: string | null;
  payload: ObservationPayload | null;
}

export interface MarketRelationship {
  version_id: string;
  known_at: string | null;
  effective_from: string | null;
  effective_until: string | null;
  id: string;
  market_a: string;
  market_b: string;
  relevance: Relevance;
  rationale: string;
}

export interface Anomaly {
  id: string;
  market_id: string;
  source: Source;
  rule_version: string;
  detected_at: string;
  direction: AnomalyDirection;
  interval_seconds: number;
  change: number;
  change_unit: ChangeUnit;
  z_score: number | null;
  volume_multiple: number | null;
  basis: AnomalyBasis;
}

export interface EvidenceItem {
  label: string;
  detail: string;
  available_at: string;
  observation: MarketObservation | null;
}

export interface OpportunityAlert {
  id: string;
  as_of: string;
  anomaly: Anomaly;
  linked_market_id: string;
  relationship: MarketRelationship;
  rules: ContractRules | null;
  uncertainty: string[];
  evidence: EvidenceItem[];
}

export interface MarketSnapshot {
  known_at: string;
  market: Market;
}

export interface ReplayCase {
  id: string;
  title: string;
  status: ReplayStatus;
  synthetic: boolean;
}

export interface ReplaySession {
  case_id: string;
  revision: string;
  start_at: string;
  step_seconds: number;
  last_step: number;
  synthetic: boolean;
}

export interface ReplayFrame {
  session: ReplaySession;
  step: number;
  as_of: string;
  markets: MarketSnapshot[];
  observations: MarketObservation[];
  alerts: OpportunityAlert[];
}
