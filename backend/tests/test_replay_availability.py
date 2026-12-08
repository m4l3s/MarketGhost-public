from hashlib import sha256
import json

from fastapi.testclient import TestClient
import pytest

from backend.api.app import CASES, create_app
from backend.settings import Settings

BASE = "/api/v1/replay/cases"


@pytest.fixture
def replay_root(monkeypatch, tmp_path):
    root = tmp_path / "replay"
    monkeypatch.setattr("backend.api.app.FIXTURES", root)
    return root


@pytest.fixture
def offline_settings(tmp_path):
    return Settings(db_path=tmp_path / "state.sqlite3", phoenix_enabled=False, prediction_enabled=False)


def write_synthetic_bundle(root, case_id):
    folder = root / case_id
    folder.mkdir(parents=True)
    sample = {
        "id": "synthetic-sample", "market_id": "synthetic:example", "source": "polymarket",
        "source_at": "2000-01-01T00:00:41Z", "available_at": "2000-01-01T00:00:41Z",
        "assessed_at": "2000-01-01T00:00:41Z", "ingested_at": "2000-01-02T00:00:00Z",
        "availability": "assumed_historical", "quality": "degraded", "quality_reason": "Synthetic sample",
        "payload": {"kind": "price_point", "basis": "historical_probability_sample",
                    "unit": "probability_0_1", "value": 0.42},
    }
    files = {"markets.json": b"[]", "observations.json": json.dumps([sample]).encode()}
    for name, body in files.items():
        (folder / name).write_bytes(body)
    manifest = {
        "case_id": case_id, "title": "Synthetic test bundle",
        "start_at": "2000-01-01T00:00:00+00:00", "end_at": "2000-01-01T00:01:00+00:00",
        "step_seconds": 60, "retrospective_relationships": [], "observations": 1,
        "file_sha256": {name: sha256(body).hexdigest() for name, body in files.items()},
    }
    (folder / "manifest.json").write_text(json.dumps(manifest))
    return folder


def test_all_bundles_present_and_synthetic_sample_released_after_event(replay_root, offline_settings):
    for case in CASES:
        write_synthetic_bundle(replay_root, case.id)
    with TestClient(create_app(offline_settings)) as client:
        assert [(row["id"], row["status"]) for row in client.get(BASE).json()] == [
            (case.id, "available") for case in CASES
        ]
        for case in CASES:
            base = f"{BASE}/{case.id}"
            session = client.get(f"{base}/session").json()
            query = {"revision": session["revision"]}
            first = client.get(f"{base}/frames/0", params=query).json()
            later = client.get(f"{base}/frames/1", params=query).json()
            assert first["observations"] == []
            assert [row["id"] for row in later["observations"]] == ["synthetic-sample"]
            assert first["alerts"] == later["alerts"] == []
            assert client.get(f"{base}/frames/0", params=query).json() == first


@pytest.mark.parametrize("has_installed_bundle", [False, True])
def test_live_startup_with_absent_bundles(replay_root, offline_settings, has_installed_bundle):
    if has_installed_bundle:
        write_synthetic_bundle(replay_root, CASES[0].id)
    with TestClient(create_app(offline_settings)) as client:
        assert {row["status"] for row in client.get("/api/v1/health").json()["sources"]} == {"not_started"}
        for index, (row, case) in enumerate(zip(client.get(BASE).json(), CASES, strict=True)):
            assert row["id"] == case.id
            if index == 0 and has_installed_bundle:
                assert row["status"] == "available"
                continue
            assert row["status"] == "planned"
            for suffix in ("/session", "/frames/0?revision=test"):
                response = client.get(f"{BASE}/{case.id}{suffix}")
                assert (response.status_code, response.json()["code"]) == (409, "case_unavailable")
        assert client.get(f"{BASE}/unknown/session").status_code == 404


@pytest.mark.parametrize(("problem", "error", "message"), [
    ("missing manifest", FileNotFoundError, "manifest.json"),
    ("missing observations", FileNotFoundError, "observations.json"),
    ("hash mismatch", ValueError, "Replay fixture hash mismatch"),
])
def test_present_bundle_requires_integrity(replay_root, offline_settings, problem, error, message):
    folder = write_synthetic_bundle(replay_root, CASES[0].id)
    if problem == "missing manifest":
        (folder / "manifest.json").unlink()
    elif problem == "missing observations":
        (folder / "observations.json").unlink()
    else:
        (folder / "observations.json").write_bytes(b"[]")
    with pytest.raises(error, match=message):
        with TestClient(create_app(offline_settings)):
            pytest.fail("Invalid replay bundle allowed startup")


def test_synthetic_only_startup(replay_root, offline_settings):
    settings = offline_settings.model_copy(update={"mode": "synthetic_fixture"})
    with TestClient(create_app(settings)) as client:
        cases = client.get(BASE).json()
        assert [(case["id"], case["status"]) for case in cases] == [
            *((case.id, "planned") for case in CASES), ("synthetic-sol", "available")
        ]
        session = client.get(f"{BASE}/synthetic-sol/session").json()
        assert session["synthetic"]
        assert client.get(f"{BASE}/synthetic-sol/frames/1", params={"revision": session["revision"]}).status_code == 200
    assert not settings.db_path.exists()
