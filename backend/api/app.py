import asyncio
from collections import Counter
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timedelta, timezone
from functools import partial
from typing import Annotated

from fastapi import APIRouter, FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import TypeAdapter

from backend.adapters.binance_spot import BinanceSpot, MARKET as BINANCE_SOL
from backend.adapters.phoenix import Phoenix
from backend.adapters.prediction import PredictionFeed
from backend.adapters.phoenix_wire import MARKET as PHOENIX_SOL
from backend.api.types import AppHealth, ErrorResponse, FixtureData, HistoryQuery
from backend.core.models import (
    Market, MarketObservation, MarketRelationship, OpportunityAlert, ReplayCase,
    ReplayFrame, ReplaySession, SourceHealth,
)
from backend.core.live import LiveIntelligence
from backend.core.opportunities import Assessment
from backend.replay.clock import frame_at
from backend.replay.historical import FIXTURES, HistoricalCase, load_case
from backend.settings import ROOT, Settings
from backend.storage.registry import Registry

CASES = [
    ReplayCase(id=case_id, title=title, status="planned", synthetic=False)
    for case_id, title in [
        ("btc-control-2026-12-04", "December 4 BTC control"),
        ("satoshi-2026-12-05", "December 5 BTC / Satoshi"),
        ("nvidia-2026-11-23", "November 23 NVIDIA / Jensen"),
    ]
]
Limit = Annotated[int, Query(ge=1, le=200)]
Offset = Annotated[int, Query(ge=0)]


class APIError(Exception):
    def __init__(self, status: int, code: str, message: str):
        self.status = status
        self.body = ErrorResponse(code=code, message=message)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    registry = Registry(settings.db_path)
    phoenix: dict[str, Phoenix] = {}
    prediction: PredictionFeed | None = None
    binance: BinanceSpot | None = None
    intelligence: LiveIntelligence | None = None
    historical: dict[str, HistoricalCase] = {}
    fixture = None
    if settings.mode == "synthetic_fixture":
        fixture = FixtureData.model_validate_json((ROOT / "data/fixtures/contract/scenario.json").read_bytes())

    def observations(market_id, now):
        if market_id in phoenix:
            return phoenix[market_id].latest(now)
        if binance and market_id == BINANCE_SOL.id:
            return binance.latest(now)
        return prediction.latest(market_id, now) if prediction else []

    def relationships(app, market_id, now):
        configured = [r for r in app.state.relationships
                      if market_id in (r.market_a, r.market_b) and r.visible_at(now)]
        dynamic = prediction.relationships(market_id, now) if prediction else []
        return list({r.id: r for r in [*configured, *dynamic]}.values())

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        nonlocal prediction, binance, intelligence
        workers = []
        app.state.config = settings.load_config()
        if fixture is None:
            pilot = settings.load_pilot()
            curated = pilot.curated if pilot and settings.phoenix_enabled and settings.prediction_enabled else ()
            if curated and app.state.config.watchlist_limit < (
                    len(pilot.phoenix_symbols) + len(curated) + app.state.config.prediction_watchlist_limit + 1):
                raise ValueError("Watchlist limit must accommodate Phoenix, Binance and both prediction slots")
            historical.clear()
            for case in CASES:
                try:
                    (FIXTURES / case.id).lstat()
                except FileNotFoundError:
                    continue
                historical[case.id] = load_case(case.id, app.state.config, FIXTURES)
            registry.initialize()
            registry.initialize_intelligence()
            relation_file = settings.config_path.with_name("relationships.json")
            app.state.relationships = TypeAdapter(list[MarketRelationship]).validate_json(relation_file.read_bytes())
            def assess(origin, now):
                edges = relationships(app, origin, now)
                ids = {origin}
                for edge in edges:
                    ids.update((edge.market_a, edge.market_b))
                if binance:
                    ids.add(BINANCE_SOL.id)
                ids = sorted(ids)
                markets = {key: market for key in ids if (market := registry.get(key)) is not None}
                return Assessment(markets, edges, [row for key in ids for row in observations(key, now)])

            intelligence = LiveIntelligence(registry, app.state.config, assess, datetime.now(timezone.utc))
            if settings.phoenix_enabled:
                for symbol in pilot.phoenix_symbols if pilot else ("SOL",):
                    feed = Phoenix(registry, app.state.config.perp.lookback_bars["1m"], symbol)
                    phoenix[feed.market_id] = feed
                    feed.on_observation = intelligence.apply
                    feed.on_window = partial(intelligence.candles, market_id=feed.market_id)
                    feed.on_disconnect = partial(intelligence.reset_candles, feed.market_id)
                sol = phoenix[PHOENIX_SOL]
                runner = sol.run(tuple(phoenix.values())) if len(phoenix) > 1 else sol.run()
                workers.append(asyncio.create_task(runner, name="phoenix"))
            if settings.prediction_enabled:
                config = app.state.config
                ttl = timedelta(seconds=config.prediction.max_age_seconds)
                limit = min(config.prediction_watchlist_limit,
                            max(0, config.watchlist_limit - len(phoenix) - len(curated) - 1))
                binance = BinanceSpot(registry, ttl)

                def reference(now):
                    for rows in (binance.latest(now), phoenix[PHOENIX_SOL].latest(now) if phoenix else []):
                        for row in rows:
                            if row.quality == "fresh" and row.payload.kind == "orderbook_quote":
                                return (row.payload.bid + row.payload.ask) / 2
                    return None

                prediction = PredictionFeed(registry, limit, ttl, reference, curated,
                                            mirror_jupiter_books=not settings.expanded_live)
                binance.on_observation = intelligence.apply
                prediction.on_observation = intelligence.apply
                prediction.on_quote = intelligence.apply
                prediction.on_disconnect = intelligence.reset_book
                workers.append(asyncio.create_task(binance.run(), name="binance-sol-spot"))
                workers.append(asyncio.create_task(prediction.run(), name="sol-prediction"))
        else:
            app.state.relationships = fixture.relationships
        try:
            yield
        finally:
            for worker in workers:
                worker.cancel()
            for worker in workers:
                with suppress(asyncio.CancelledError):
                    await worker

    app = FastAPI(title="MarketGhost", version="1.0.0", lifespan=lifespan, separate_input_output_schemas=False)
    route = APIRouter(prefix="/api/v1", responses={422: {"model": ErrorResponse}})
    missing = {404: {"model": ErrorResponse}}
    replay_errors = {**missing, 409: {"model": ErrorResponse}}

    @app.exception_handler(APIError)
    async def api_error(request: Request, exc: APIError):
        return JSONResponse(exc.body.model_dump(), status_code=exc.status)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, exc: RequestValidationError):
        return JSONResponse(ErrorResponse(code="invalid_request", message="Invalid path or query parameter.").model_dump(),
                            status_code=422)

    @app.middleware("http")
    async def mode_header(request: Request, call_next):
        response = await call_next(request)
        response.headers["X-MarketGhost-Mode"] = settings.mode
        response.headers["Cache-Control"] = "no-store"
        return response

    def lookup_market(market_id: str) -> Market:
        if fixture:
            market = next((m for m in fixture.markets if m.id == market_id), None)
        else:
            market = registry.get(market_id)
        if market is None:
            raise APIError(404, "not_found", "Unknown market.")
        return market

    @route.get("/health")
    async def health() -> AppHealth:
        if fixture:
            return AppHealth(status="ok", mode=fixture.mode, as_of=fixture.as_of, sources=fixture.sources)
        now = datetime.now(timezone.utc)
        perps = {feed.symbol: feed.health(now) for feed in phoenix.values()}
        if len(perps) == 1:
            phoenix_health = perps["SOL"]
        elif perps:
            latest_feed = max(perps.values(), key=lambda row: row.last_received_at or datetime.min.replace(
                tzinfo=timezone.utc))
            states = {row.status for row in perps.values()}
            status = states.pop() if len(states) == 1 else "degraded"
            details = []
            for feed in phoenix.values():
                state = perps[feed.symbol]
                ready = feed.market_id in intelligence.candle_ends and feed.baseline_ready(now)
                details.append(f"{feed.symbol} {state.status}, baseline {'ready' if ready else 'warming'}"
                               f" ({state.detail})")
            phoenix_health = latest_feed.model_copy(update={"status": status, "detail": ". ".join(details)})
        else:
            phoenix_health = SourceHealth(source="phoenix", status="not_started", last_source_at=None,
                                          last_received_at=None, detail="Phoenix disabled by configuration.")
        sources = [phoenix_health]
        fresh_books = set()
        if prediction and binance:
            jupiter_health, poly_health = prediction.health(now)
            if intelligence and prediction.books:
                states = Counter()
                by_market = {}
                for token, market in prediction.books.candidates.items():
                    if now >= market.expires_at:
                        continue
                    row = prediction.books.observation(token, now)
                    if row and row.quality == "fresh":
                        fresh_books.add(market.id)
                    else:
                        issue = (row.quality_reason or row.quality) if row else "awaiting snapshot"
                        by_market[market.id] = issue
                        states[issue] += 1
                ready = intelligence.engine.book_readiness(now, fresh_books)
                states.update(ready.values())
                states["awaiting detector input"] += len(fresh_books - ready.keys())
                summary = ", ".join(f"{reason}={count}" for reason, count in sorted(states.items()) if count)
                if summary:
                    detail = f"{poly_health.detail} Detector: {summary}."
                    for review in prediction.curated:
                        key = f"polymarket:{review.condition}"
                        state = ready.get(key) or by_market.get(key)
                        if state:
                            detail += f" {review.listing_id} detector={state}."
                    poly_health = poly_health.model_copy(update={"detail": detail})
            sources.extend((jupiter_health, poly_health, binance.health(now)))
        else:
            sources.extend(SourceHealth(source=name, status="not_started", last_source_at=None,
                                        last_received_at=None, detail="Prediction pipeline disabled.")
                           for name in ("jupiter", "polymarket", "binance"))
        if intelligence and (phoenix or prediction):
            sources[0] = sources[0].model_copy(update={
                "detail": f"{sources[0].detail or ''} {intelligence.detail(now, fresh_books)}".strip(),
            })
        return AppHealth(status="ok", mode="live", as_of=now, sources=sources)

    @route.get("/markets")
    def markets(limit: Limit = 50, offset: Offset = 0) -> list[Market]:
        if fixture:
            return sorted(fixture.markets, key=lambda m: m.id)[offset:offset + limit]
        return registry.page(limit, offset)

    @route.get("/markets/{market_id}", responses=missing)
    def market_detail(market_id: str) -> Market:
        return lookup_market(market_id)

    @route.get("/markets/{market_id}/relationships", responses=missing)
    async def neighbors(market_id: str) -> list[MarketRelationship]:
        await asyncio.to_thread(lookup_market, market_id)
        clock = fixture.as_of if fixture else datetime.now(timezone.utc)
        return relationships(app, market_id, clock)

    @route.get("/markets/{market_id}/observations/latest", responses=missing)
    async def latest(market_id: str) -> list[MarketObservation]:
        await asyncio.to_thread(lookup_market, market_id)
        if fixture:
            return [o for o in fixture.latest if o.market_id == market_id]
        return observations(market_id, datetime.now(timezone.utc))

    @route.get("/markets/{market_id}/observations/history", responses=missing)
    def history(market_id: str, query: Annotated[HistoryQuery, Query()]) -> list[MarketObservation]:
        market = lookup_market(market_id)
        if fixture:
            rows = []
            for row in fixture.latest:
                if row.market_id != market_id or row.payload is None or row.assessed_at > fixture.as_of:
                    continue
                payload = row.payload
                stamp = payload.start if payload.kind == "final_candle" else row.source_at or row.ingested_at
                if ((query.kind is None or payload.kind == query.kind)
                        and (query.source is None or row.source == query.source)
                        and (query.basis is None or getattr(payload, "basis", None) == query.basis)
                        and (query.start is None or stamp >= query.start)
                        and (query.end is None or stamp < query.end)):
                    rows.append((stamp, row.id, row))
            rows.sort(key=lambda item: (item[0], item[1]))
            return list({row.id: row for _, _, row in rows}.values())[-query.limit:]
        if (market.kind != "perpetual" or not any(v.source == "phoenix" for v in market.listings)
                or query.kind not in (None, "final_candle")
                or query.source not in (None, "phoenix") or query.basis not in (None, "trade")):
            return []
        return registry.phoenix_history(market_id, datetime.now(timezone.utc), query.start, query.end, query.limit)

    @route.get("/alerts")
    def alerts(limit: Limit = 50, offset: Offset = 0) -> list[OpportunityAlert]:
        if not fixture:
            return registry.alerts(limit, offset)
        rows = sorted(fixture.alerts, key=lambda a: (a.as_of, a.id), reverse=True)
        return rows[offset:offset + limit]

    @route.get("/alerts/{alert_id}", responses=missing)
    def alert_detail(alert_id: str) -> OpportunityAlert:
        alert = next((a for a in fixture.alerts if a.id == alert_id), None) if fixture else registry.alert(alert_id)
        if alert:
            return alert
        raise APIError(404, "not_found", "Unknown alert.")

    @route.get("/replay/cases")
    def cases() -> list[ReplayCase]:
        if fixture:
            return [*CASES, ReplayCase(id=fixture.session.case_id, title="Synthetic SOL contract walkthrough",
                                       status="available", synthetic=True)]
        return [ReplayCase(id=case.id, title=historical[case.id].title, status="available", synthetic=False)
                if case.id in historical else case for case in CASES]

    @route.get("/replay/cases/{case_id}/session", responses=replay_errors)
    def session(case_id: str) -> ReplaySession:
        if fixture and case_id == fixture.session.case_id:
            return fixture.session
        if case_id in historical:
            return historical[case_id].session
        if any(c.id == case_id for c in CASES):
            raise APIError(409, "case_unavailable", "Case has no released replay dataset.")
        raise APIError(404, "not_found", "Unknown replay case.")

    @route.get("/replay/cases/{case_id}/frames/{step}", responses=replay_errors)
    def frame(case_id: str, step: int, revision: str) -> ReplayFrame:
        active = session(case_id)
        if revision != active.revision:
            raise APIError(409, "revision_mismatch", "Refresh the replay session.")
        if not 0 <= step <= active.last_step:
            raise APIError(422, "step_out_of_range", "Step outside the session bounds.")
        if case_id in historical:
            return historical[case_id].frames[step]
        return frame_at(active, step, fixture.replay_observations, fixture.replay_alerts, fixture.replay_markets)

    app.include_router(route)
    return app
