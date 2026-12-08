"""Regenerate the frozen frontend handoff from the actual route declarations."""
import json
from pathlib import Path

from fastapi.testclient import TestClient

from backend.api.app import create_app
from backend.settings import ROOT, Settings

# Keys include query parameters and represent actual request targets.
EXAMPLES = (
    "/health", "/markets", "/markets/example:sol-60-70",
    "/markets/example:phoenix-sol/relationships", "/markets/example:sol-60-70/observations/latest",
    "/markets/example:phoenix-sol/observations/latest", "/alerts", "/alerts/example:alert",
    "/markets/example:phoenix-sol/observations/history?kind=final_candle&source=phoenix&basis=trade&limit=300",
    "/markets/example:sol-60-70/observations/history?kind=final_candle",
    "/replay/cases", "/replay/cases/synthetic-sol/session",
    "/replay/cases/synthetic-sol/frames/0?revision=fixture-v1",
    "/replay/cases/synthetic-sol/frames/1?revision=fixture-v1",
    "/markets/unknown", "/replay/cases/btc-control-2026-12-04/session",
    "/replay/cases/synthetic-sol/frames/0?revision=old", "/markets?limit=0",
    "/replay/cases/synthetic-sol/frames/2?revision=fixture-v1",
)


def snapshots():
    app = create_app(Settings(mode="synthetic_fixture"))
    responses = {}
    with TestClient(app) as client:
        for suffix in EXAMPLES:
            path = "/api/v1" + suffix
            response = client.get(path)
            responses[path] = {"status": response.status_code, "body": response.json()}
    return {
        ROOT / "docs/openapi.v1.json": app.openapi(),
        ROOT / "data/fixtures/contract/responses.json": {"mode": "synthetic_fixture", "responses": responses},
    }


def write_json(path: Path, data: dict):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    for path, data in snapshots().items():
        write_json(path, data)
