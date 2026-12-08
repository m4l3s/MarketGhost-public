from fastapi.testclient import TestClient

from backend.api.app import create_app
from backend.settings import Settings
from backend.storage.registry import Registry

BASE = "/api/v1"


def test_default_mode_and_registry_restart(scenario, tmp_path):
    settings = Settings(phoenix_enabled=False, prediction_enabled=False, db_path=tmp_path / "local.sqlite3")
    with TestClient(create_app(settings)) as client:
        assert client.get(BASE + "/alerts").json() == []
        assert client.get(BASE + "/markets").json() == []
        health = client.get(BASE + "/health")
        assert health.headers["X-MarketGhost-Mode"] == "live"
        assert {s["status"] for s in health.json()["sources"]} == {"not_started"}
        repo = Registry(settings.db_path)
        with repo.connection() as db:
            assert db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        repo.upsert(scenario.markets[0])
        repo.upsert(scenario.markets[0])
    with TestClient(create_app(settings)) as client:
        assert len(client.get(BASE + "/markets").json()) == 1
        assert client.get(BASE + "/markets/" + scenario.markets[0].id).json()["id"] == scenario.markets[0].id
        assert client.get(BASE + "/replay/cases/synthetic-sol/session").status_code == 404


def test_fixture_mode_isolated_and_bidirectional(scenario, tmp_path):
    db_path = tmp_path / "must-stay-absent.db"
    with TestClient(create_app(Settings(mode="synthetic_fixture", db_path=db_path))) as client:
        for m in scenario.markets:
            res = client.get(f"{BASE}/markets/{m.id}/relationships")
            assert res.headers["X-MarketGhost-Mode"] == "synthetic_fixture"
            assert res.json() == [scenario.relationships[0].model_dump(mode="json")]
        assert client.get(BASE + "/markets?limit=1&offset=1").json() == [scenario.markets[1].model_dump(mode="json")]
        assert client.get(BASE + "/alerts/example:alert").json()["evidence"]
        assert client.get(BASE + "/markets/no-such/observations/latest").status_code == 404
    assert not db_path.exists()


def test_replay_controls_and_errors():
    prefix = BASE + "/replay/cases/synthetic-sol"
    with TestClient(create_app(Settings(mode="synthetic_fixture"))) as client:
        session = client.get(prefix + "/session").json()
        path = prefix + "/frames/1?revision=" + session["revision"]
        assert client.get(path).json() == client.get(path).json()
        for url, status, code in [
            (BASE + "/markets/unknown", 404, "not_found"),
            (BASE + "/replay/cases/nvidia-2026-11-23/session", 409, "case_unavailable"),
            (prefix + "/frames/0?revision=old", 409, "revision_mismatch"),
            (prefix + "/frames/-1?revision=fixture-v1", 422, "step_out_of_range"),
            (prefix + "/frames/0", 422, "invalid_request"),
            (BASE + "/markets?limit=201", 422, "invalid_request"),
        ]:
            response = client.get(url)
            assert response.status_code == status
            assert response.json()["code"] == code


def test_configured_relationships_load_in_live_mode(scenario, tmp_path):
    from datetime import datetime, timedelta, timezone
    import json

    settings = Settings(phoenix_enabled=False, prediction_enabled=False, db_path=tmp_path / "registry.db", config_path=tmp_path / "defaults.toml")
    settings.config_path.write_bytes(Settings().config_path.read_bytes())
    edge = scenario.relationships[0].model_dump(mode="json")
    effective = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    edge.update(known_at=effective, effective_from=effective, effective_until=None)
    settings.config_path.with_name("relationships.json").write_text(json.dumps([edge]))
    with TestClient(create_app(settings)) as client:
        registry = Registry(settings.db_path)
        for market in scenario.markets:
            registry.upsert(market)
        for market in scenario.markets:
            response = client.get(f"{BASE}/markets/{market.id}/relationships")
            assert [r["version_id"] for r in response.json()] == [edge["version_id"]]
