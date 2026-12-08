import type {
  AppHealth,
  ErrorCode,
  ErrorResponse,
  Market,
  MarketObservation,
  MarketRelationship,
  OpportunityAlert,
  ReplayCase,
  ReplayFrame,
  ReplaySession,
} from "./types";

const ERROR_CODES: readonly ErrorCode[] = [
  "not_found",
  "invalid_request",
  "case_unavailable",
  "revision_mismatch",
  "step_out_of_range",
];

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | "transport";
  readonly mode: string | null;

  constructor(status: number, code: ErrorCode | "transport", message: string, mode: string | null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.mode = mode;
  }
}

export function asApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof Error) return new ApiError(0, "transport", error.message, null);
  return new ApiError(0, "transport", "Request failed.", null);
}

function isErrorBody(value: unknown): value is ErrorResponse {
  if (typeof value !== "object" || value === null) return false;
  const body = value as { code?: unknown; message?: unknown };
  return (
    typeof body.code === "string" &&
    typeof body.message === "string" &&
    ERROR_CODES.includes(body.code as ErrorCode)
  );
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { headers: { Accept: "application/json" }, signal });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw asApiError(error);
  }
  const mode = response.headers.get("X-MarketGhost-Mode");
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    if (isErrorBody(body)) throw new ApiError(response.status, body.code, body.message, mode);
    throw new ApiError(response.status, "transport", response.statusText || "Request failed.", mode);
  }
  return body as T;
}

function id(value: string): string {
  return encodeURIComponent(value);
}

export function getHealth(signal?: AbortSignal): Promise<AppHealth> {
  return apiGet("/api/v1/health", signal);
}

export function getMarkets(limit = 200, offset = 0, signal?: AbortSignal): Promise<Market[]> {
  return apiGet(`/api/v1/markets?limit=${limit}&offset=${offset}`, signal);
}

export async function listMarkets(signal?: AbortSignal): Promise<Market[]> {
  const pageSize = 200;
  const markets: Market[] = [];
  let offset = 0;
  for (;;) {
    const page = await getMarkets(pageSize, offset, signal);
    markets.push(...page);
    if (page.length < pageSize) return markets;
    offset += page.length;
  }
}

export function getMarket(marketId: string, signal?: AbortSignal): Promise<Market> {
  return apiGet(`/api/v1/markets/${id(marketId)}`, signal);
}

export function getRelationships(marketId: string, signal?: AbortSignal): Promise<MarketRelationship[]> {
  return apiGet(`/api/v1/markets/${id(marketId)}/relationships`, signal);
}

export function getLatestObservations(marketId: string, signal?: AbortSignal): Promise<MarketObservation[]> {
  return apiGet(`/api/v1/markets/${id(marketId)}/observations/latest`, signal);
}

export interface ObservationHistoryQuery {
  kind?: "final_candle" | "orderbook_quote" | "price_point";
  source?: "phoenix" | "jupiter" | "polymarket" | "binance" | "yahoo";
  basis?: "trade" | "midpoint" | "mark" | "historical_probability_sample";
  start?: string;
  end?: string;
  limit?: number;
}

export function getObservationHistory(
  marketId: string,
  query: ObservationHistoryQuery = {},
  signal?: AbortSignal,
): Promise<MarketObservation[]> {
  const params = new URLSearchParams();
  if (query.kind) params.set("kind", query.kind);
  if (query.source) params.set("source", query.source);
  if (query.basis) params.set("basis", query.basis);
  if (query.start) params.set("start", query.start);
  if (query.end) params.set("end", query.end);
  if (query.limit != null) params.set("limit", String(query.limit));
  const suffix = params.toString();
  return apiGet(`/api/v1/markets/${id(marketId)}/observations/history${suffix ? `?${suffix}` : ""}`, signal);
}

export function getAlerts(limit = 50, offset = 0, signal?: AbortSignal): Promise<OpportunityAlert[]> {
  return apiGet(`/api/v1/alerts?limit=${limit}&offset=${offset}`, signal);
}

export function getAlert(alertId: string, signal?: AbortSignal): Promise<OpportunityAlert> {
  return apiGet(`/api/v1/alerts/${id(alertId)}`, signal);
}

export function getReplayCases(signal?: AbortSignal): Promise<ReplayCase[]> {
  return apiGet("/api/v1/replay/cases", signal);
}

export function getReplaySession(caseId: string, signal?: AbortSignal): Promise<ReplaySession> {
  return apiGet(`/api/v1/replay/cases/${id(caseId)}/session`, signal);
}

export function getReplayFrame(caseId: string, step: number, revision: string, signal?: AbortSignal): Promise<ReplayFrame> {
  const query = new URLSearchParams({ revision });
  return apiGet(`/api/v1/replay/cases/${id(caseId)}/frames/${step}?${query.toString()}`, signal);
}
