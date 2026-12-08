PYTHON = .venv/bin/python

.PHONY: install api fixture-api test contract
install:
	python3.13 -m venv .venv
	$(PYTHON) -m pip install -r requirements.lock

api:
	$(PYTHON) -m uvicorn backend.api.app:create_app --factory --host 127.0.0.1 --port 8000

fixture-api:
	MARKETGHOST_MODE=synthetic_fixture $(PYTHON) -m uvicorn backend.api.app:create_app --factory --host 127.0.0.1 --port 8000

test:
	$(PYTHON) -m pytest

contract:
	$(PYTHON) -m backend.api.export
