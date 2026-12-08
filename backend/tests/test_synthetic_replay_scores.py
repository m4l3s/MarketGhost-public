"""Exercise replay scoring and release boundaries with fictional observations."""
from datetime import UTC, datetime, timedelta

import pytest

from backend.core.models import FinalCandle, Market, MarketRelationship, MarketSnapshot, PricePoint, ReplaySession, VenueListing
from backend.replay.historical import materialize
from backend.settings import Settings
from backend.tests.test_engine import observation

START = datetime(2001, 3, 14, 9, tzinfo=UTC)
MINUTE = timedelta(minutes=1)
PERP = "fiction:alder-perp"
UPPER = "fiction:alder-upper"
LOWER = "fiction:alder-lower"
SESSION = ReplaySession(case_id="fictional-alder", revision="test-v1", start_at=START,
                        step_seconds=60, last_step=4, synthetic=True)
CONFIG = Settings().load_config()


def trade(end, close=200, volume=80):
    payload = FinalCandle(kind="final_candle", basis="trade", unit="usd_per_base",
                          start=end - MINUTE, end=end, open=close, high=close, low=close, close=close,
                          quote_volume=volume, volume_quality="verified")
    return observation(payload, end, PERP, "phoenix", historical=True)


def sample(at, market, probability):
    payload = PricePoint(kind="price_point", basis="historical_probability_sample",
                         unit="probability_0_1", value=probability)
    return observation(payload, at, market, "polymarket", historical=True, quality="degraded")


def replay_context():
    markets = [
        MarketSnapshot(
            known_at=START,
            market=Market(
                id=market, name=name, kind=kind, asset="DEMO", status="open", expires_at=None,
                listings=[VenueListing(source=source, instrument_id=market, yes_token_id=None, url=None)],
                rules=None,
            ),
        )
        for market, name, kind, source in (
            (PERP, "Alder perpetual", "perpetual", "phoenix"),
            (UPPER, "Alder upper range", "prediction", "polymarket"),
            (LOWER, "Alder lower range", "prediction", "polymarket"),
        )
    ]
    edges = [
        MarketRelationship(id=f"fiction:edge:{target}", version_id="fictional-v1", market_a=PERP,
                           market_b=target, relevance="underlying_exposure", rationale="Fictional Alder exposure.",
                           known_at=START + 2 * MINUTE, effective_from=START, effective_until=None)
        for target in (UPPER, LOWER)
    ]
    return markets, edges


@pytest.mark.parametrize(("close", "volume", "expected_z", "expected_multiple", "direction"), [
    (200.06, 560, 2.99955, 7, None),
    (202, 320, 99.50331, 4, None),
    (202, 560, 99.50331, 7, "bullish"),
    (198, 560, -100.50336, 7, "bearish"),
])
def test_replay_trade_score_and_gate_outcomes(close, volume, expected_z, expected_multiple, direction):
    markets, edges = replay_context()
    rows = [trade(START - MINUTE * i) for i in reversed(range(60))]
    trigger = trade(START + MINUTE, close, volume)
    scores = {}

    def record(row, score):
        scores[row.id] = score

    frames = materialize(SESSION, markets, [*rows, trigger], edges, CONFIG, score=record)
    score = scores[trigger.id]
    assert score.return_percent == pytest.approx((close - 200) / 2)
    assert score.z_score == pytest.approx(expected_z, abs=1e-5)
    assert score.volume_multiple == expected_multiple
    assert score.qualifies is (direction is not None)
    assert frames[0].observations == rows
    assert not frames[0].alerts
    assert frames[1].observations == [trigger]

    alerts = frames[1].alerts
    if direction is None:
        assert alerts == []
    else:
        assert {alert.linked_market_id for alert in alerts} == {UPPER, LOWER}
        assert len({alert.id for alert in alerts}) == 2
        assert len({alert.anomaly.id for alert in alerts}) == 1
        assert all(alert.anomaly.direction == direction and alert.as_of == trigger.available_at for alert in alerts)


def test_later_samples_and_curated_edges_do_not_leak_into_earlier_frames():
    markets, edges = replay_context()
    rows = [trade(START - MINUTE * i) for i in reversed(range(60))]
    prior = sample(START + timedelta(seconds=19), UPPER, .32)
    trigger = trade(START + MINUTE, 202, 560)
    future = sample(START + timedelta(seconds=97), UPPER, .48)
    revised_future = sample(future.available_at, UPPER, .91)
    prefix = [*rows, prior, trigger]

    full = materialize(SESSION, markets, [*prefix, future], edges, CONFIG)
    edited = materialize(SESSION, markets, [*prefix, revised_future], edges, CONFIG)
    truncated = materialize(SESSION, markets, prefix, edges, CONFIG)
    strict = materialize(SESSION, markets, [*prefix, future], edges, CONFIG, simulate=False)

    assert full[:2] == edited[:2] == truncated[:2]
    assert full[2].observations == [future]
    assert edited[2].observations == [revised_future]
    assert truncated[2].observations == []
    assert not strict[1].alerts
    assert all(not edge.visible_at(trigger.available_at) for edge in edges)
    [upper_alert] = [alert for alert in full[1].alerts if alert.linked_market_id == UPPER]
    assert any(item.observation == prior for item in upper_alert.evidence)
    assert all(item.available_at <= upper_alert.as_of for item in upper_alert.evidence)
    assert all(item.observation != future for item in upper_alert.evidence)
    assert any(item.label == "Hypothetical watchlist assumption" for item in upper_alert.evidence)
