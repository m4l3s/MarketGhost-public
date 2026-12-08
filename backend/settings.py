import os
import tomllib
from pathlib import Path
from typing import Annotated, Literal

from pydantic import AwareDatetime, Field, PositiveFloat, PositiveInt, model_validator

from backend.core.models import Mode, Model

ROOT = Path(__file__).resolve().parents[1]


class PerpRule(Model):
    version: Literal["perp.v1"]
    lookback_bars: dict[Literal["1m", "5m", "15m"], PositiveInt]
    min_abs_z: PositiveFloat
    sigma_floor: PositiveFloat
    min_volume_multiple: PositiveFloat

    @model_validator(mode="after")
    def validate_baselines(self):
        if set(self.lookback_bars) != {"1m", "5m", "15m"} or min(self.lookback_bars.values()) < 3:
            raise ValueError("each interval needs enough bars for sample deviation")
        return self


class PredictionRule(Model):
    version: Literal["prediction.v1"]
    horizon_seconds: PositiveInt
    min_change_pp: Annotated[float, Field(gt=0, le=100)]
    max_age_seconds: PositiveInt
    max_spread_cents: Annotated[float, Field(gt=0, le=100)]
    min_touch_contracts: PositiveFloat
    cooldown_seconds: PositiveInt


class Config(Model):
    perp: PerpRule
    prediction: PredictionRule
    watchlist_limit: PositiveInt
    prediction_watchlist_limit: PositiveInt = 2


class CuratedContract(Model):
    event_id: Annotated[str, Field(pattern=r"^POLY-[0-9]+$")]
    listing_id: Annotated[str, Field(pattern=r"^POLY-[0-9]+$")]
    slug: Annotated[str, Field(pattern=r"^[a-z0-9-]+$")]
    condition: Annotated[str, Field(pattern=r"^0x[0-9a-f]{64}$")]
    yes_token: Annotated[str, Field(pattern=r"^[0-9]+$")]
    asset: Annotated[str, Field(pattern=r"^[A-Z0-9]+$")]
    phoenix_symbol: Annotated[str, Field(pattern=r"^[A-Z0-9]+$")]
    cutoff: AwareDatetime
    listing_close_at: AwareDatetime | None = None
    settlement_at: AwareDatetime | None = None
    outcome_title: str | None = None
    reviewed_at: AwareDatetime
    rule_sha256: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    settlement_venue: str
    settlement_instrument: str
    relevance: Literal["thematic", "partial_rule"]
    rationale: str

    @model_validator(mode="after")
    def valid_review_window(self):
        if self.reviewed_at >= self.cutoff:
            raise ValueError("Review time must precede the curated contract cutoff")
        if self.listing_close_at and self.cutoff > self.listing_close_at:
            raise ValueError("Monitoring cutoff cannot exceed the verified provider close")
        return self


class LivePilot(Model):
    phoenix_symbols: Annotated[list[Annotated[str, Field(pattern=r"^[A-Z0-9]+$")]], Field(min_length=1, max_length=3)]
    curated: Annotated[list[CuratedContract], Field(max_length=3)]

    @model_validator(mode="after")
    def valid_watchlist(self):
        if "SOL" not in self.phoenix_symbols or len(set(self.phoenix_symbols)) != len(self.phoenix_symbols):
            raise ValueError("Pilot needs SOL and distinct Phoenix symbols")
        if any(item.phoenix_symbol not in self.phoenix_symbols for item in self.curated):
            raise ValueError("Curated relationships require a watched Phoenix instrument")
        for key in ("listing_id", "condition", "yes_token"):
            if len({getattr(item, key) for item in self.curated}) != len(self.curated):
                raise ValueError(f"Curated watchlist repeats {key}")
        return self


class Settings(Model):
    mode: Mode = "live"
    phoenix_enabled: bool = True
    prediction_enabled: bool = True
    multi_asset_pilot: bool = False
    expanded_live: bool = False
    db_path: Path = ROOT / "data/local/marketghost.sqlite3"
    config_path: Path = ROOT / "config/defaults.toml"

    @classmethod
    def from_env(cls):
        env = {
            "phoenix_enabled": "MARKETGHOST_PHOENIX_ENABLED",
            "prediction_enabled": "MARKETGHOST_PREDICTION_ENABLED",
            "mode": "MARKETGHOST_MODE",
            "multi_asset_pilot": "MARKETGHOST_MULTI_ASSET_PILOT",
            "expanded_live": "MARKETGHOST_EXPANDED_LIVE",
            "db_path": "MARKETGHOST_DB",
            "config_path": "MARKETGHOST_CONFIG",
        }
        return cls.model_validate({key: os.environ[var] for key, var in env.items() if var in os.environ})

    def load_config(self) -> Config:
        with self.config_path.open("rb") as stream:
            return Config.model_validate(tomllib.load(stream))

    def load_pilot(self) -> LivePilot | None:
        if not (self.multi_asset_pilot or self.expanded_live):
            return None
        with self.config_path.with_name("live_pilot.toml").open("rb") as stream:
            pilot = LivePilot.model_validate(tomllib.load(stream))
        if not self.expanded_live:
            return pilot
        with self.config_path.with_name("live_expanded.toml").open("rb") as stream:
            expanded = LivePilot.model_validate(tomllib.load(stream))
        return LivePilot(phoenix_symbols=expanded.phoenix_symbols, curated=[*pilot.curated, *expanded.curated])
