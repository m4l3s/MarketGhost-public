from datetime import UTC, datetime, timedelta

from fastapi.testclient import TestClient
import pytest

from backend.adapters import phoenix_wire as wire
from backend.api.app import create_app
from backend.settings import Settings
from backend.storage.registry import Registry

PATH = f"/api/v1/markets/{wire.MARKET}/observations/history"
BASELINE = datetime(2026, 11, 1, tzinfo=UTC)


@pytest.fixture
def indexed_history(tmp_path):
    settings = Settings(db_path=tmp_path / "history.db", phoenix_enabled=False, prediction_enabled=False)
    with TestClient(create_app(settings)) as client:
        registry = Registry(settings.db_path)
        registry.upsert(wire.discover([{"symbol": "SOL", "marketStatus": "active", "marketPubkey": "test"}]))
        now = datetime.now(UTC)
        start_ms = int(BASELINE.timestamp()) * 1000
        body = {
            "symbol": "SOL", "timeframe": "1m", "page": {"hasMore": False},
            "bars": [
                {"time": start_ms + offset * 60000, "open": 55, "high": 60, "low": 53,
                 "close": 59, "volumeQuote": 300, "isFinal": True}
                for offset in reversed(range(1005))
            ],
        }
        rows = wire.candles(body, start_ms, start_ms + 1005 * 60000, now)
        registry.save_phoenix_window(rows)
        registry.save_phoenix_window(rows)
        # Insert protected cases into the isolated database. These never come from the live writer.
        with registry.connection() as db:
            target = rows[-1]
            overrides = [
                {"assessed_at": now + timedelta(days=1)},
                {"available_at": now + timedelta(days=1), "ingested_at": now + timedelta(days=1),
                 "assessed_at": now + timedelta(days=1)},
                {"availability": "assumed_historical"},
                {"market_id": "wrong_market"},
            ]
            for i, update in enumerate(overrides, start=1):
                row = target.model_copy(update={"id": f"isolated-{i}", **update})
                db.execute("INSERT INTO phoenix_sol_1m VALUES (?, ?)", (start_ms + (1005 + i) * 60000,
                                                                       row.model_dump_json()))
        yield client, rows, registry


def test_history_order_identity_dedup_limits_and_filters(indexed_history):
    client, rows, _ = indexed_history
    expected = [r.model_dump(mode="json") for r in rows]
    assert client.get(PATH).json() == expected[-300:]
    assert client.get(PATH, params={"limit": 1000}).json() == expected[-1000:]
    query = {"kind": "final_candle", "basis": "trade", "source": "phoenix",
             "start": "2026-11-01T02:04:00+02:00", "end": "2026-11-01T00:07:00Z"}
    filtered = client.get(PATH, params=query)
    assert filtered.status_code == 200 and filtered.json() == expected[4:7]
    older = client.get(PATH, params={"end": expected[-300]["payload"]["start"], "limit": 5})
    assert older.json() == expected[-305:-300]
    assert client.get(PATH, params={"start": "2026-11-01T00:04:00.000001Z",
                                    "end": "2026-11-01T00:05:00.000001Z"}).json() == expected[5:6]
    for params in [{"source": "binance"}, {"basis": "mark"}, {"kind": "orderbook_quote"},
                   {"start": "2099-01-01T00:00:00Z"}]:
        assert client.get(PATH, params=params).json() == []


@pytest.mark.parametrize("params", [
    {"limit": 0}, {"limit": 1001}, {"limit": "three"}, {"start": "2026-12-06T00:00:00"},
    {"end": "2026-12-06"}, {"start": "1796571000"}, {"source": "unknown_source"},
    {"kind": "candle"}, {"basis": "close"},
    {"start": "2026-12-06T11:00:00Z", "end": "2026-12-06T11:00:00Z"},
])
def test_history_rejects_invalid_filters(indexed_history, params):
    client, _, _ = indexed_history
    response = client.get(PATH, params=params)
    assert response.status_code == 422 and response.json()["code"] == "invalid_request"


def test_supported_empty_unknown_and_mode_isolation(indexed_history, scenario):
    live, _, registry = indexed_history
    assert live.get(PATH.replace(wire.MARKET, "phoenix:btc-perp")).status_code == 404
    assert live.get(PATH.replace(wire.MARKET, scenario.markets[0].id)).status_code == 404
    registry.upsert(scenario.markets[1])
    assert live.get(PATH.replace(wire.MARKET, scenario.markets[1].id)).json() == []
    assert live.get(PATH.replace("history", "latest")).json() == []
    with TestClient(create_app(Settings(mode="synthetic_fixture"))) as client:
        assert client.get(PATH).status_code == 404
        path = PATH.replace(wire.MARKET, scenario.markets[0].id)
        response = client.get(path)
        assert response.headers["X-MarketGhost-Mode"] == "synthetic_fixture"
        assert response.json() == [r.model_dump(mode="json") for r in scenario.latest
                                   if r.market_id == scenario.markets[0].id]
        assert client.get(path, params={"kind": "orderbook_quote"}).json() == []
