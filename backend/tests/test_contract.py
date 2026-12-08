import json
from datetime import timedelta

import pytest
from pydantic import ValidationError

from backend.api.export import snapshots
from backend.core.models import Anomaly, MarketObservation, OpportunityAlert, OrderbookQuote
from backend.replay.clock import frame_at
from backend.settings import Settings


def test_frozen_handoff_matches_routes():
    for path, actual in snapshots().items():
        assert json.loads(path.read_text()) == actual, path


@pytest.mark.parametrize(("direction", "change", "unit", "basis"), [
    ("bullish", 2, "return_percent", "trade"), ("bearish", -2, "return_percent", "trade"),
    ("yes_up", 5, "percentage_points", "midpoint"),
    ("yes_down", -5, "percentage_points", "historical_probability_sample"),
])
def test_signal_contract(scenario, direction, change, unit, basis):
    raw = scenario.alerts[0].anomaly.model_dump()
    raw.update(direction=direction, change=change, change_unit=unit, basis=basis)
    if basis != "trade":
        raw.update(z_score=None, volume_multiple=None, interval_seconds=300)
    assert Anomaly.model_validate(raw).change == change


@pytest.mark.parametrize("update", [
    {"bid": 1.1}, {"bid": .8}, {"ask": None, "ask_size": 1},
    {"size_unit": "base_asset"}, {"bid": float("nan")},
])
def test_invalid_prediction_quote(scenario, update):
    with pytest.raises(ValidationError):
        OrderbookQuote.model_validate(scenario.latest[0].payload.model_dump() | update)


@pytest.mark.parametrize("field", ["source_at", "ingested_at", "available_at", "assessed_at"])
def test_naive_time_rejected(scenario, field):
    with pytest.raises(ValidationError):
        MarketObservation.model_validate(scenario.latest[0].model_dump() | {field: "2026-12-06T12:00:01"})


def test_assumed_history_and_partial_candle(scenario):
    sample = scenario.replay_observations[0]
    assert sample.ingested_at > sample.available_at == sample.source_at
    raw = scenario.latest[1].model_dump()
    raw["payload"]["end"] += timedelta(seconds=1)
    with pytest.raises(ValidationError, match="partial candle"):
        MarketObservation.model_validate(raw)


def test_unknown_volume_and_missing_observation(scenario):
    raw = scenario.latest[1].model_dump()
    raw["payload"].update(quote_volume=None, volume_quality="missing")
    assert MarketObservation.model_validate(raw).payload.quote_volume is None
    raw.update(payload=None, quality="missing", quality_reason="No data received.")
    assert MarketObservation.model_validate(raw).payload is None


@pytest.mark.parametrize("fault", ["future_evidence", "unknown_relationship", "expired_rules", "evaluation"])
def test_alert_preserves_as_of(scenario, fault):
    raw = scenario.alerts[0].model_dump()
    if fault == "future_evidence":
        raw["evidence"][0]["observation"]["assessed_at"] += timedelta(seconds=1)
    elif fault == "unknown_relationship":
        raw["relationship"]["known_at"] = None
    elif fault == "expired_rules":
        raw["rules"]["effective_until"] = raw["as_of"]
    else:
        raw["after_5m"] = .75
    with pytest.raises(ValidationError):
        OpportunityAlert.model_validate(raw)


def test_deleting_or_modifying_future_preserves_earlier_alert(scenario):
    # A third tick follows the tick containing an actual (synthetic) alert.
    session = scenario.session.model_copy(update={"last_step": 2})
    t = session.start_at + timedelta(seconds=2 * session.step_seconds)
    raw = scenario.latest[0].model_dump()
    raw.update(id="later", source_at=t, ingested_at=t, available_at=t, assessed_at=t)

    def earlier(extra):
        return frame_at(session, 1, scenario.replay_observations + extra,
                        scenario.replay_alerts, scenario.replay_markets).model_dump_json()

    original = earlier([])
    assert scenario.alerts[0].id in original
    assert earlier([MarketObservation.model_validate(raw)]) == original
    raw["payload"]["bid"] = .10
    assert earlier([MarketObservation.model_validate(raw)]) == original


def test_replay_release_and_order(scenario):
    obs = scenario.replay_observations
    alerts = scenario.replay_alerts
    markets = scenario.replay_markets
    first = frame_at(scenario.session, 0, obs, alerts, markets)
    assert [o.id for o in first.observations] == [obs[0].id]
    assert first.alerts == []
    assert len(first.markets) == 2
    last = frame_at(scenario.session, 1, list(reversed(obs)), alerts, markets)
    assert last.observations == obs[1:]
    assert last.alerts == alerts
    assert last.markets == []


def test_rule_defaults_match_research():
    config = Settings().load_config()
    assert config.perp.lookback_bars == {"1m": 60, "5m": 12, "15m": 16}
    assert (config.perp.min_abs_z, config.perp.sigma_floor, config.perp.min_volume_multiple) == (4, .0001, 5)


def test_delayed_metadata_and_delayed_receipt(scenario):
    session = scenario.session
    # An older venue timestamp cannot make the quote visible before local receipt.
    later = scenario.latest[0].model_dump()
    later["source_at"] = session.start_at
    late_quote = MarketObservation.model_validate(later)
    late_metadata = scenario.replay_markets[0].model_copy(update={"known_at": late_quote.available_at})
    early = frame_at(session, 0, [late_quote], [], [late_metadata])
    assert early.observations == early.markets == []
    later_frame = frame_at(session, 1, [late_quote], [], [late_metadata])
    assert later_frame.observations == [late_quote]
    assert later_frame.markets == [late_metadata]
