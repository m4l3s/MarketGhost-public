import pytest

from backend.api.types import FixtureData
from backend.settings import ROOT


@pytest.fixture
def scenario():
    return FixtureData.model_validate_json((ROOT / "data/fixtures/contract/scenario.json").read_bytes())
