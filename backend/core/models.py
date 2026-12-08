"""MarketGhost v1 wire types. All date-times serialize in UTC."""
from datetime import timedelta, timezone
from typing import Annotated, Literal, Self

from pydantic import (
    AfterValidator, AwareDatetime, BaseModel, ConfigDict, Field, HttpUrl,
    NonNegativeFloat, PositiveFloat, PositiveInt, model_validator,
)

POLYMARKET_CLOCK_HOLD = timedelta(seconds=1)

Time = Annotated[AwareDatetime, AfterValidator(lambda t: t.astimezone(timezone.utc))]
Source = Literal["phoenix", "jupiter", "polymarket", "binance", "yahoo"]
Quality = Literal["fresh", "stale", "missing", "degraded"]
PriceUnit = Literal["usd_per_base", "usdt_per_base", "probability_0_1"]
Mode = Literal["live", "synthetic_fixture"]


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, validate_default=True)


class Version(Model):
    version_id: str
    known_at: Time | None
    effective_from: Time | None
    effective_until: Time | None

    @model_validator(mode="after")
    def ordered_interval(self) -> Self:
        if self.effective_until and self.effective_from and self.effective_until <= self.effective_from:
            raise ValueError("effective interval must be positive")
        return self

    def visible_at(self, clock: Time) -> bool:
        return (self.known_at is not None and self.known_at <= clock
                and self.effective_from is not None and self.effective_from <= clock
                and (self.effective_until is None or clock < self.effective_until))


class ContractRules(Version):
    text: str
    source_url: HttpUrl | None
    settlement_venue: str | None
    settlement_instrument: str | None
    settlement_at: Time | None
    lower_inclusive: float | None
    upper_exclusive: float | None
    boundary_unit: Literal["usd_per_base", "usdt_per_base"] | None

    @model_validator(mode="after")
    def check_bounds(self) -> Self:
        if self.lower_inclusive is not None or self.upper_exclusive is not None:
            if self.boundary_unit is None:
                raise ValueError("a bracket needs a price unit")
        if self.lower_inclusive is not None and self.upper_exclusive is not None:
            if self.lower_inclusive >= self.upper_exclusive:
                raise ValueError("invalid bracket bounds")
        return self


class VenueListing(Model):
    source: Source
    instrument_id: str
    yes_token_id: str | None
    url: HttpUrl | None


class Market(Model):
    id: str
    name: str
    kind: Literal["perpetual", "prediction", "spot", "equity"]
    asset: str
    status: Literal["open", "closed", "unknown"]
    expires_at: Time | None
    listings: Annotated[list[VenueListing], Field(min_length=1)]
    rules: ContractRules | None


class FinalCandle(Model):
    kind: Literal["final_candle"]
    basis: Literal["trade"]
    unit: Literal["usd_per_base", "usdt_per_base"]
    start: Time
    end: Time  # exclusive upper bound
    open: PositiveFloat
    high: PositiveFloat
    low: PositiveFloat
    close: PositiveFloat
    quote_volume: NonNegativeFloat | None  # in the numerator currency of unit
    volume_quality: Literal["verified", "missing", "degraded"]

    @model_validator(mode="after")
    def check_bar(self) -> Self:
        if self.end <= self.start or self.low > min(self.open, self.close) or self.high < max(self.open, self.close):
            raise ValueError("invalid final candle bounds")
        if (self.volume_quality == "missing") != (self.quote_volume is None):
            raise ValueError("missing volume must be null")
        return self


class OrderbookQuote(Model):
    kind: Literal["orderbook_quote"]
    unit: PriceUnit
    size_unit: Literal["base_asset", "contracts"]
    bid: NonNegativeFloat | None
    ask: NonNegativeFloat | None
    bid_size: NonNegativeFloat | None
    ask_size: NonNegativeFloat | None
    reported_liquidity_usd: NonNegativeFloat | None

    @model_validator(mode="after")
    def check_touch(self) -> Self:
        probability = self.unit == "probability_0_1"
        if probability != (self.size_unit == "contracts"):
            raise ValueError("quote and size units disagree")
        for price, size in ((self.bid, self.bid_size), (self.ask, self.ask_size)):
            if price is None and size is not None:
                raise ValueError("size requires a price")
            if probability and price is not None and price > 1:
                raise ValueError("probability must be in [0,1]")
        if self.bid is not None and self.ask is not None and self.bid > self.ask:
            raise ValueError("crossed orderbook")
        return self


class PricePoint(Model):
    kind: Literal["price_point"]
    basis: Literal["trade", "midpoint", "mark", "historical_probability_sample"]
    unit: PriceUnit
    value: NonNegativeFloat

    @model_validator(mode="after")
    def check_unit(self) -> Self:
        if self.unit == "probability_0_1" and self.value > 1:
            raise ValueError("probability must be in [0,1]")
        if self.basis == "historical_probability_sample" and self.unit != "probability_0_1":
            raise ValueError("history sample requires probability units")
        return self


Payload = Annotated[FinalCandle | OrderbookQuote | PricePoint, Field(discriminator="kind")]


class MarketObservation(Model):
    id: str
    market_id: str
    source: Source
    source_at: Time | None
    source_sequence: str | None = None
    source_slot: Annotated[int, Field(ge=0)] | None = None
    ingested_at: Time
    availability: Literal["actual_receipt", "assumed_historical"]
    available_at: Time
    quality: Quality
    assessed_at: Time
    quality_reason: str | None
    payload: Payload | None

    @model_validator(mode="after")
    def check_visibility(self) -> Self:
        if self.availability == "actual_receipt" and self.available_at != self.ingested_at:
            # Preserve the transport receipt while withholding a slightly clock-ahead Polymarket book.
            held_book = (self.source == "polymarket" and isinstance(self.payload, OrderbookQuote)
                         and self.source_at == self.available_at
                         and timedelta(0) < self.available_at - self.ingested_at <= POLYMARKET_CLOCK_HOLD)
            if not held_book:
                raise ValueError("live availability must match receipt or a bounded Polymarket clock hold")
        if self.availability == "assumed_historical" and self.source_at is None:
            raise ValueError("historical availability needs a source clock")
        if self.source_at and self.available_at < self.source_at:
            raise ValueError("availability precedes source")
        if isinstance(self.payload, FinalCandle) and self.available_at < self.payload.end:
            raise ValueError("partial candle")
        if self.assessed_at < self.available_at or (self.payload is None) != (self.quality == "missing"):
            raise ValueError("invalid assessment or missing payload")
        if self.quality != "fresh" and not self.quality_reason:
            raise ValueError("quality limitation needs a reason")
        return self


class MarketRelationship(Version):
    id: str
    market_a: str
    market_b: str
    relevance: Literal["settlement_reference", "underlying_exposure", "partial_rule", "thematic"]
    rationale: str

    @model_validator(mode="after")
    def distinct_markets(self) -> Self:
        if self.market_a == self.market_b:
            raise ValueError("self relationship")
        return self


class SourceHealth(Model):
    source: Source
    status: Literal["not_started", "healthy", "degraded", "offline"]
    last_source_at: Time | None
    last_received_at: Time | None
    detail: str | None


class Anomaly(Model):
    id: str
    market_id: str
    source: Source
    rule_version: str
    detected_at: Time
    direction: Literal["bullish", "bearish", "yes_up", "yes_down"]
    interval_seconds: PositiveInt
    change: float
    change_unit: Literal["return_percent", "percentage_points"]
    z_score: float | None
    volume_multiple: NonNegativeFloat | None
    basis: Literal["trade", "midpoint", "historical_probability_sample"]

    @model_validator(mode="after")
    def check_direction(self) -> Self:
        perp = self.direction in ("bullish", "bearish")
        if perp != (self.change_unit == "return_percent") or perp != (self.basis == "trade"):
            raise ValueError("direction, basis and change unit disagree")
        if self.change == 0 or (self.change > 0) != (self.direction in ("bullish", "yes_up")):
            raise ValueError("change sign disagrees with direction")
        return self


class EvidenceItem(Model):
    label: str
    detail: str
    available_at: Time
    observation: MarketObservation | None


class OpportunityAlert(Model):
    id: str
    as_of: Time
    anomaly: Anomaly
    linked_market_id: str
    relationship: MarketRelationship
    rules: ContractRules | None
    uncertainty: Annotated[list[str], Field(min_length=1)]
    evidence: Annotated[list[EvidenceItem], Field(min_length=1)]

    @model_validator(mode="after")
    def as_of_evidence(self) -> Self:
        if self.anomaly.detected_at > self.as_of or not self.relationship.visible_at(self.as_of):
            raise ValueError("anomaly or relationship unavailable")
        if {self.anomaly.market_id, self.linked_market_id} != {self.relationship.market_a, self.relationship.market_b}:
            raise ValueError("alert endpoints disagree with relationship")
        if self.rules and not self.rules.visible_at(self.as_of):
            raise ValueError("rules unavailable")
        for item in self.evidence:
            if item.available_at > self.as_of or (item.observation and item.observation.assessed_at > item.available_at):
                raise ValueError("evidence unavailable at alert time")
        return self


class ReplayCase(Model):
    id: str
    title: str
    status: Literal["planned", "available"]
    synthetic: bool


class ReplaySession(Model):
    case_id: str
    revision: str
    start_at: Time
    step_seconds: PositiveInt
    last_step: Annotated[int, Field(ge=0)]
    synthetic: bool


class MarketSnapshot(Model):
    known_at: Time
    market: Market

    @model_validator(mode="after")
    def check_rules(self) -> Self:
        if self.market.rules and (self.market.rules.known_at is None or self.market.rules.known_at > self.known_at):
            raise ValueError("market snapshot contains unknown rules")
        return self


class ReplayFrame(Model):
    session: ReplaySession
    step: Annotated[int, Field(ge=0)]
    as_of: Time
    markets: list[MarketSnapshot]
    observations: list[MarketObservation]
    alerts: list[OpportunityAlert]

    @model_validator(mode="after")
    def check_clock(self) -> Self:
        expected = self.session.start_at + timedelta(seconds=self.step * self.session.step_seconds)
        if self.as_of != expected or self.step > self.session.last_step:
            raise ValueError("frame outside session clock")
        if any(m.known_at > self.as_of for m in self.markets):
            raise ValueError("future market metadata in replay frame")
        if any(o.assessed_at > self.as_of for o in self.observations) or any(a.as_of > self.as_of for a in self.alerts):
            raise ValueError("future data in replay frame")
        return self
