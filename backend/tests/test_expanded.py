from datetime import timedelta

import pytest
from pydantic import ValidationError

from backend.adapters import jupiter, polymarket
from backend.adapters.phoenix_wire import market_id
from backend.adapters.prediction import PredictionFeed
from backend.settings import LivePilot, Settings
from backend.storage.registry import Registry
from backend.tests.test_pilot import curated_event, review
from backend.tests.test_prediction_live import NOW, TTL, candidate, snapshot


@pytest.fixture
def expanded(review):
    settings = Settings(expanded_live=True)
    profile = settings.load_pilot()
    return [entry.model_copy(update={"reviewed_at": review.reviewed_at, "rule_sha256": review.rule_sha256})
            for entry in profile.curated]


def test_expanded_config_extends_pilot_and_enforces_unique_bounded_slots(monkeypatch):
    assert Settings().load_pilot() is None
    pilot = Settings(multi_asset_pilot=True).load_pilot()
    assert pilot.phoenix_symbols == ["SOL", "BTC"] and len(pilot.curated) == 1
    monkeypatch.setenv("MARKETGHOST_EXPANDED_LIVE", "true")
    full = Settings.from_env().load_pilot()
    assert full.phoenix_symbols == ["SOL", "BTC", "NVDA"]
    assert full.curated[:1] == pilot.curated
    assert [(c.listing_id, c.phoenix_symbol, c.relevance) for c in full.curated[1:]] == [
        ("POLY-691340", "NVDA", "partial_rule"), ("POLY-3215008", "BTC", "thematic"),
    ]
    with pytest.raises(ValidationError, match="repeats"):
        LivePilot(phoenix_symbols=full.phoenix_symbols, curated=[*pilot.curated, *pilot.curated])
    with pytest.raises(ValidationError):
        LivePilot(phoenix_symbols=[*full.phoenix_symbols, "ETH"], curated=full.curated)


def test_fomc_outcome_label_and_provider_close_are_verified_separately(expanded):
    _, _, fed = expanded
    event = curated_event(fed)
    market = jupiter.parse_curated(event, fed, NOW).market
    assert market.name.endswith(" · 25 bps increase")
    assert market.expires_at == market.rules.settlement_at == fed.cutoff < fed.listing_close_at
    assert jupiter.parse_curated(event, fed, fed.cutoff) is None
    original, = event["markets"]
    for mismatched in ({"title": "No change"}, {"closeTime": original["closeTime"] + 60}):
        assert jupiter.parse_curated(event | {"markets": [original | mismatched]}, fed, NOW) is None


def test_metadata_only_health_and_distinct_bidirectional_edges(expanded, tmp_path):
    reviews = expanded
    items = [jupiter.parse_curated(curated_event(r), r, NOW) for r in reviews]

    feed = PredictionFeed(Registry(tmp_path / "only-metadata.db"), 2, TTL, lambda _: 61, reviews,
                          mirror_jupiter_books=False)
    daily = candidate()
    feed.active = [daily, *items]
    feed.discovered_at = NOW
    feed.reviewed = {r.listing_id: (item, NOW) for r, item in zip(reviews, items)}
    feed.phoenix_markets = {market_id(symbol) for symbol in ("BTC", "NVDA")}
    feed.books = polymarket.Books(feed.active, TTL)
    feed.books.connected = True
    assert feed.health(NOW)[0].status == "healthy"
    assert feed.health(NOW)[0].last_received_at == NOW
    assert feed.health(NOW + timedelta(minutes=4))[0].status == "degraded"
    assert feed.health(NOW)[1].status == "degraded"
    assert feed.relationships(market_id("BTC"), NOW) == []
    for item, review in zip(items, reviews):
        feed.books.ingest(snapshot(item, NOW), NOW)
        edge, = feed.relationships(item.market.id, NOW)
        assert edge in feed.relationships(market_id(review.phoenix_symbol), NOW)
        assert (edge.relevance, edge.rationale, edge.known_at) == (review.relevance, review.rationale, review.reviewed_at)
        quote, = feed.latest(item.market.id, NOW)
        assert quote.source == "polymarket"
    assert {e.market_b for e in feed.relationships(market_id("BTC"), NOW)} == {items[0].market.id, items[2].market.id}
    assert len(feed.relationships(market_id("NVDA"), NOW)) == 1
