from datetime import datetime
from typing import Annotated, Literal, Self

from pydantic import BeforeValidator, Field, model_validator

from backend.core.models import (
    Market, MarketObservation, MarketRelationship, MarketSnapshot, Mode, Model, OpportunityAlert, ReplaySession, Source, SourceHealth, Time,
)


class AppHealth(Model):
    status: Literal["ok"]
    mode: Mode
    as_of: Time
    sources: list[SourceHealth]


class ErrorResponse(Model):
    code: Literal["not_found", "invalid_request", "case_unavailable", "revision_mismatch", "step_out_of_range"]
    message: str


class FixtureData(Model):
    mode: Literal["synthetic_fixture"]
    as_of: Time
    sources: list[SourceHealth]
    markets: list[Market]
    relationships: list[MarketRelationship]
    latest: list[MarketObservation]
    alerts: list[OpportunityAlert]
    session: ReplaySession
    replay_markets: list[MarketSnapshot]
    replay_observations: list[MarketObservation]
    replay_alerts: list[OpportunityAlert]


def iso_query_time(raw):
    try:
        return datetime.fromisoformat(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError("Expected an ISO 8601 date-time with a timezone") from exc


QueryTime = Annotated[Time, BeforeValidator(iso_query_time)]


class HistoryQuery(Model):
    kind: Literal["final_candle", "orderbook_quote", "price_point"] | None = None
    source: Source | None = None
    basis: Literal["trade", "midpoint", "mark", "historical_probability_sample"] | None = None
    start: QueryTime | None = Field(default=None, description="Inclusive series timestamp (bucket start for candles).")
    end: QueryTime | None = Field(default=None, description="Exclusive series timestamp (bucket start for candles).")
    limit: Annotated[int, Field(ge=1, le=1000)] = 300

    @model_validator(mode="after")
    def ordered_window(self) -> Self:
        if self.start is not None and self.end is not None and self.start >= self.end:
            raise ValueError("start must be before end")
        return self
