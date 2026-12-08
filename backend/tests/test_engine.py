from datetime import UTC, datetime, timedelta
from math import log

from fastapi.testclient import TestClient
import pytest

from backend.adapters.phoenix_wire import MARKET as PHX
from backend.api.app import create_app
from backend.core.engine import Engine
from backend.core.live import LiveIntelligence
from backend.core.models import FinalCandle, Market, MarketObservation, MarketRelationship, OrderbookQuote, PricePoint
from backend.core.opportunities import Assessment
from backend.settings import Settings
from backend.storage.registry import Registry

T = datetime(2026, 12, 6, 20, tzinfo=UTC)
PRED = "prediction:engine-test"
MIN = timedelta(minutes=1)
CONFIG = Settings().load_config()


def fixtures(scenario):
    perp = scenario.markets[0].model_copy(update={"id": PHX})
    pred = scenario.markets[1].model_copy(update={"id": PRED})
    edge = scenario.relationships[0].model_copy(update={"market_a": PHX, "market_b": PRED})
    return {perp.id: perp, pred.id: pred}, edge


def observation(payload, stamp, market, source, *, available=None, historical=False, quality="fresh", suffix=""):
    available = available or stamp
    ingested = available + timedelta(days=30) if historical else available
    return MarketObservation(id=f"{market}/{source}/{stamp.isoformat()}/{suffix}", market_id=market, source=source,
                             source_at=stamp, ingested_at=ingested, available_at=available, assessed_at=available,
                             availability="assumed_historical" if historical else "actual_receipt",
                             quality=quality, quality_reason="fixture quality failure" if quality != "fresh" else None,
                             payload=payload)


def candle(end, close=100, volume=100):
    payload = FinalCandle(kind="final_candle", basis="trade", unit="usd_per_base", start=end-MIN, end=end,
                          open=close, high=close, low=close, close=close, quote_volume=volume,
                          volume_quality="missing" if volume is None else "verified")
    return observation(payload, end, PHX, "phoenix", quality="degraded" if volume is None else "fresh")


def quote(at, midpoint=.50, *, depth=10, spread=.02, source="polymarket", market=PRED, suffix="", **kwargs):
    unit = "probability_0_1" if market == PRED else "usd_per_base"
    payload = OrderbookQuote(kind="orderbook_quote", unit=unit,
                             size_unit="contracts" if market == PRED else "base_asset",
                             bid=midpoint - spread / 2, ask=midpoint + spread / 2,
                             bid_size=depth, ask_size=depth, reported_liquidity_usd=None)
    return observation(payload, at, market, source, suffix=suffix, **kwargs)


def baseline(n=60, last=T, volume=100):
    return [candle(last - MIN * i, volume=volume) for i in reversed(range(n))]


def setup_live(tmp_path, scenario, *, start=T, prior_items=()):
    markets, edge = fixtures(scenario)
    repo = Registry(tmp_path / "test.sqlite3")
    repo.initialize()
    repo.initialize_intelligence()
    for market in markets.values():
        repo.upsert(market)

    def assess(market_id, as_of):
        return Assessment({mid: repo.get(mid) for mid in markets}, [edge], list(prior_items))

    return repo, LiveIntelligence(repo, CONFIG, assess, start)


@pytest.mark.parametrize(("direction", "close"), [("bullish", 101), ("bearish", 99)])
def test_perp_both_directions_on_production_path(tmp_path, scenario, direction, close):
    related = quote(T, market=PRED, depth=2)
    repo, live = setup_live(tmp_path, scenario, prior_items=[related])
    bars = baseline(61)
    live.candles(bars, T, healthy=True)
    assert not repo.alerts(10, 0)
    trigger = candle(T + MIN, close, 500)
    # Production callback accepts the sliding Phoenix window.
    live.candles(bars[1:] + [trigger], T + MIN, healthy=True)
    [alert] = repo.alerts(10, 0)
    assert alert.anomaly.direction == direction
    assert alert.anomaly.z_score == pytest.approx((log(close) - log(100)) / .0001)
    assert alert.anomaly.volume_multiple == 5
    assert alert.anomaly.change == pytest.approx(close - 100)
    assert alert.relationship.market_a == PHX and alert.linked_market_id == PRED
    assert any("depth" in reason for reason in alert.uncertainty)
    assert any(e.observation and e.observation.id == related.id and e.observation.quality == "stale"
               for e in alert.evidence)
    assert repo.alert(alert.id) == alert


@pytest.mark.parametrize(("direction", "midpoint"), [("yes_up", .55), ("yes_down", .45)])
def test_prediction_both_directions_on_production_path(tmp_path, scenario, direction, midpoint):
    related = quote(T + MIN * 5, midpoint=100, market=PHX, source="phoenix")
    repo, live = setup_live(tmp_path, scenario, prior_items=[related])
    assert live.apply(quote(T), T) is None
    later = T + MIN * 5
    assert live.apply(quote(later, midpoint, source="jupiter"), later) is None
    signal = live.apply(quote(later, midpoint), later)
    assert signal.anomaly.direction == direction
    assert signal.anomaly.change == pytest.approx((midpoint - .5) * 100)
    assert signal.anomaly.basis == "midpoint" and signal.anomaly.change_unit == "percentage_points"
    [alert] = repo.alerts(10, 0)
    assert alert.linked_market_id == PHX and alert.rules.settlement_venue == "Binance spot"


@pytest.mark.parametrize("failure", ["warmup", "gap", "missing_volume", "zero_median", "candidate_zero"])
def test_bad_perp_baselines(scenario, failure):
    markets, edge = fixtures(scenario)
    engine = Engine(CONFIG)
    context = lambda *_: Assessment(markets, [edge], [])
    bars = baseline(59 if failure == "warmup" else 60, volume=0 if failure == "zero_median" else 100)
    if failure == "gap":
        bars.pop(30)
    if failure == "missing_volume":
        bars[-2] = candle(T - MIN, volume=None)
    for bar in bars:
        assert engine.apply(bar, T, context) is None
    assert engine.apply(candle(T + MIN, 105, 0 if failure == "candidate_zero" else 900), T + MIN, context) is None


@pytest.mark.parametrize("failure", ["stale", "missing", "wide", "thin", "expired", "late_anchor", "disconnect"])
def test_prediction_quality_gates(scenario, failure):
    markets, edge = fixtures(scenario)
    engine = Engine(CONFIG)
    context = lambda *_: Assessment(markets, [edge], [])
    current = T + 5 * MIN
    origin = quote(T)
    if failure == "late_anchor":
        origin = quote(T, available=T + timedelta(seconds=1))
    engine.apply(origin, origin.assessed_at, context)
    current_row = quote(current, .57, spread=.09 if failure == "wide" else .02, depth=4 if failure == "thin" else 10)
    if failure == "missing":
        partial = current_row.payload.model_dump() | {"ask": None, "ask_size": None}
        current_row = current_row.model_copy(update={"payload": OrderbookQuote.model_validate(partial)})
    if failure == "stale":
        current += timedelta(seconds=31)
    if failure == "expired":
        markets[PRED] = markets[PRED].model_copy(update={"expires_at": current})
    if failure == "disconnect":
        engine.reset(PRED, "polymarket")
    assert engine.apply(current_row, current, context) is None


def test_cooldown_restart_and_stable_duplicate(tmp_path, scenario):
    repo, live = setup_live(tmp_path, scenario)
    origin = quote(T)
    current = T + MIN * 5
    trigger = quote(current, .57)
    live.apply(origin, T)
    first = live.apply(trigger, current)
    assert live.apply(trigger, current) is None
    assert live.apply(quote(current - timedelta(seconds=1), .99), current) is None
    assert not repo.save_detection(first.anomaly, first.alerts, CONFIG.model_dump_json())
    extended = CONFIG.model_copy(update={"prediction": CONFIG.prediction.model_copy(update={"cooldown_seconds": 600})})
    restarted = LiveIntelligence(Registry(repo.path), extended, live.assess, current + timedelta(seconds=3))
    anchor = current + timedelta(seconds=10)
    restarted.apply(quote(anchor, .50), anchor)
    middle = current + 5 * MIN
    restarted.apply(quote(middle, .58), middle)
    next_stamp = anchor + 5 * MIN
    assert restarted.apply(quote(next_stamp, .60), next_stamp) is None
    assert repo.alerts(10, 0) == list(first.alerts)
    # A new qualifying movement at the cooldown boundary is allowed.
    ready = current + 10 * MIN
    new_anomaly = restarted.apply(quote(ready, .67), ready)
    assert new_anomaly and new_anomaly.anomaly.id != first.anomaly.id
    assert len(repo.alerts(10, 0)) == 2


def test_phoenix_reconnect_windows_never_emit_backfill(tmp_path, scenario):
    repo, live = setup_live(tmp_path, scenario)
    bars = baseline(60)
    trigger = candle(T + MIN, 110, 1000)
    live.candles(bars + [trigger], T + MIN, healthy=True)
    live.reset_candles()
    opposite = candle(T + 2 * MIN, 90, 1000)
    live.candles(bars[1:] + [trigger, opposite], T + 2 * MIN, healthy=True)
    assert live.candle_ready and live.seeded == 122
    assert not repo.alerts(10, 0)


def test_historical_samples_are_distinct_and_future_context_cannot_change_alert(scenario):
    markets, edge = fixtures(scenario)
    event = T + 5 * MIN
    earlier_related = quote(T, midpoint=100, market=PHX, source="phoenix")
    future = quote(event + MIN, midpoint=90, market=PHX, source="phoenix")

    def sample(at, value):
        return observation(PricePoint(kind="price_point", basis="historical_probability_sample",
                                      unit="probability_0_1", value=value), at, PRED, "polymarket", historical=True)

    def run(extra):
        engine = Engine(CONFIG)
        context = lambda *_: Assessment(markets, [edge], [earlier_related, *extra])
        assert engine.apply(sample(T, .50), T, context) is None
        assert engine.apply(quote(event, .59), event, context) is None
        assert engine.apply(sample(event + MIN, .95), event, context) is None
        return engine.apply(sample(event, .57), event, context)

    a = run([]).alerts[0]
    b = run([future]).alerts[0]
    assert a == b and a.anomaly.rule_version == "prediction.sample.v1"
    assert a.anomaly.basis == "historical_probability_sample"
    assert any("unknown execution" in reason for reason in a.uncertainty)


def test_expired_link_suppresses_only_the_opportunity(scenario):
    markets, edge = fixtures(scenario)
    markets[PRED] = markets[PRED].model_copy(update={"expires_at": T + MIN})
    engine = Engine(CONFIG)
    context = lambda *_: Assessment(markets, [edge], [])
    for observation in baseline():
        engine.apply(observation, T, context)
    detection = engine.apply(candle(T + MIN, 110, 1000), T + MIN, context)
    assert detection.anomaly.direction == "bullish" and detection.alerts == ()


def test_live_alert_api_survives_restart_and_fixture_isolation(tmp_path, scenario):
    repo, live = setup_live(tmp_path, scenario)
    live.apply(quote(T), T)
    event = T + 5 * MIN
    [alert] = live.apply(quote(event, .58), event).alerts
    with TestClient(create_app(Settings(db_path=repo.path, phoenix_enabled=False, prediction_enabled=False))) as client:
        assert client.get("/api/v1/alerts").json() == [alert.model_dump(mode="json")]
        assert client.get(f"/api/v1/alerts/{alert.id}").json() == alert.model_dump(mode="json")
    with TestClient(create_app(Settings(db_path=repo.path, mode="synthetic_fixture"))) as client:
        assert client.get(f"/api/v1/alerts/{alert.id}").status_code == 404
        assert all(row["id"] != alert.id for row in client.get("/api/v1/alerts").json())


def test_one_alert_per_neighbor_with_overlapping_edges(scenario):
    markets, edge = fixtures(scenario)
    second_edge = edge.model_copy(update={"id": "edge:thematic", "relevance": "thematic"})
    preferred = edge.model_copy(update={"relevance": "underlying_exposure"})
    context = lambda *_: Assessment(markets, [second_edge, preferred], [])
    engine = Engine(CONFIG)
    engine.apply(quote(T), T, context)
    at = T + 5 * MIN
    [alert] = engine.apply(quote(at, .6), at, context).alerts
    assert alert.relationship == preferred


def test_one_sided_interruption_preserves_valid_historical_endpoint(scenario):
    markets, edge = fixtures(scenario)
    engine = Engine(CONFIG)
    context = lambda *_: Assessment(markets, [edge], [])
    engine.apply(quote(T), T, context)
    middle = T + 2 * MIN
    bad = quote(middle, quality="degraded")
    bad = bad.model_copy(update={"payload": bad.payload.model_copy(update={"ask": None, "ask_size": None})})
    assert engine.apply(bad, middle, context) is None
    assert engine.ready_books(middle) == 0
    later = T + 5 * MIN
    result = engine.apply(quote(later, .56), later, context)
    assert result and result.anomaly.direction == "yes_up"
    assert engine.ready_books(later) == 1
    engine.reset(PRED, "polymarket")
    assert engine.ready_books(later) == 0


def test_latest_invalid_anchor_cannot_turn_into_qualified_baseline(scenario):
    markets, edge = fixtures(scenario)
    engine = Engine(CONFIG)
    context = lambda *_: Assessment(markets, [edge], [])
    engine.apply(quote(T - timedelta(seconds=1)), T - timedelta(seconds=1), context)
    engine.apply(quote(T, quality="degraded"), T, context)
    later = T + 5 * MIN
    assert engine.apply(quote(later, .56), later, context) is None
    assert engine.book_readiness(later)[PRED] == "five-minute anchor failed quote quality"
