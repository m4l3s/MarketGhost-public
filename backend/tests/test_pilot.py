import asyncio
from contextlib import suppress
from datetime import timedelta
from hashlib import sha256
import json

from fastapi.testclient import TestClient
import httpx
import pytest

from backend.adapters import jupiter, phoenix, phoenix_wire as wire, polymarket
from backend.adapters.prediction import PredictionFeed
from backend.api.app import create_app
from backend.core.live import LiveIntelligence
from backend.core.opportunities import Assessment
from backend.settings import Settings
from backend.storage.registry import Registry
from backend.tests.test_engine import baseline, candle, observation, quote
from backend.tests.test_phoenix import END, MS, RECEIPT, book, page, raw_bar, ready_window
from backend.tests.test_prediction_live import NOW, TTL, candidate, snapshot
from backend.tests.test_replay_availability import write_synthetic_bundle

SOL, BTC, NVDA = (wire.market_id(symbol) for symbol in ("SOL", "BTC", "NVDA"))
MIN = timedelta(minutes=1)
RULE_TEXT = "Resolve YES on a qualifying outflow or swap from a reviewed wallet before the contract cutoff."


@pytest.fixture
def review():
    config = Settings(multi_asset_pilot=True).load_pilot()
    assert config.phoenix_symbols == ["SOL", "BTC"]
    review, = config.curated
    return review.model_copy(update={"reviewed_at": NOW - MIN, "rule_sha256": sha256(RULE_TEXT.encode()).hexdigest()})


def curated_event(review):
    return {"eventId": review.event_id, "isActive": True,
            "metadata": {"slug": review.slug, "title": "Satoshi movement (test listing)"},
            "markets": [{"marketId": review.listing_id, "provider": "polymarket", "status": "open", "result": None,
                         "openTime": int((NOW - timedelta(days=1)).timestamp()),
                         "closeTime": int((review.listing_close_at or review.cutoff).timestamp()),
                         "title": review.outcome_title, "conditionId": review.condition,
                         "outcomes": ["No", "Yes"], "clobTokenIds": ["11", review.yes_token],
                         "rulesPrimary": RULE_TEXT, "rulesSecondary": ""}]}


def test_review_identity_rules_outcome_mapping_and_cutoff(review):
    event = curated_event(review)
    item = jupiter.parse_curated(event, review, NOW)
    assert item.token == review.yes_token
    assert item.market.rules.text == RULE_TEXT and item.market.rules.boundary_unit is None
    assert item.market.rules.settlement_at is None and item.market.rules.effective_until == review.cutoff
    assert jupiter.parse_curated(event, review, review.cutoff) is None
    assert jupiter.parse_curated(event, review, review.reviewed_at - MIN) is None
    assert jupiter.parse_curated(event | {"isActive": False}, review, NOW) is None
    assert jupiter.parse_curated(event | {"eventId": "POLY-7"}, review, NOW) is None
    row, = event["markets"]
    for change in ({"marketId": "POLY-7"}, {"conditionId": "0x0"}, {"status": "closed"}, {"result": "Yes"},
                   {"outcomes": ["Yes", "No"]}, {"rulesPrimary": "changed"}, {"rulesSecondary": "changed"},
                   {"closeTime": row["closeTime"] + 60}, {"eventId": "POLY-7"}):
        assert jupiter.parse_curated(event | {"markets": [row | change]}, review, NOW) is None


def test_three_symbol_books_route_and_only_wake_matching_candle_reconciliation(tmp_path, monkeypatch):
    async def check():
        sol, btc, nvda = (phoenix.Phoenix(Registry(tmp_path / "markets.db"), 60, symbol)
                          for symbol in ("SOL", "BTC", "NVDA"))
        sol.connection = btc.connection = nvda.connection = "connected"
        signals = {feed.symbol: (feed, asyncio.Event()) for feed in (sol, btc, nvda)}
        monkeypatch.setattr(phoenix, "utcnow", lambda: RECEIPT)
        frames = [
            book(10), book(20) | {"symbol": "BTC"}, book(30) | {"symbol": "NVDA"},
            book(40) | {"symbol": "ETH"},
            book(50) | {"symbol": ["BTC"]},
            book(21) | {"symbol": "BTC", "orderbook": {"bids": [], "asks": [[51, 5]]}},
            {"channel": "candle", "symbol": "BTC", "timeframe": "1m", "candle": {"time": MS // 1000 - 60}},
            {"channel": "candle", "symbol": "BTC", "timeframe": "1m", "candle": {"time": MS // 1000, "close": 999}},
        ]

        class Socket:
            async def recv(self):
                if frames:
                    return json.dumps(frames.pop(0))
                raise ConnectionError("socket lost")

        with pytest.raises(ConnectionError, match="socket lost"):
            await sol.stream(Socket(), signals["SOL"][1], signals)
        assert sol.book.market_id == SOL and sol.book.source_slot == 10 and sol.book_confirmed
        assert btc.book.market_id == BTC and btc.book.source_slot == 20 and not btc.book_confirmed
        assert nvda.book.market_id == NVDA and nvda.book.source_slot == 30 and nvda.book_confirmed
        assert all(feed.last_final is None for feed in (sol, btc, nvda))
        assert signals["BTC"][1].is_set() and not signals["SOL"][1].is_set() and not signals["NVDA"][1].is_set()
    asyncio.run(check())


def test_silent_btc_resubscribes_without_restarting_sol(tmp_path, monkeypatch):
    async def check():
        repo = Registry(tmp_path / "pilot.db")
        sol, btc = (phoenix.Phoenix(repo, 60, symbol) for symbol in ("SOL", "BTC"))
        sol.connection = btc.connection = "connected"
        signals = {feed.symbol: (feed, asyncio.Event()) for feed in (sol, btc)}
        sol.accept_book(wire.orderbook(book(), RECEIPT))
        btc.accept_book(wire.orderbook(book() | {"symbol": "BTC"}, RECEIPT, "BTC"))
        monkeypatch.setattr(phoenix, "BOOK_TIMEOUT", .04)
        monkeypatch.setattr(phoenix, "utcnow", lambda: RECEIPT)
        resubscribed = asyncio.Event()

        class Socket:
            def __init__(self):
                self.slot = 10
                self.sent = []

            async def send(self, payload):
                self.sent.append(json.loads(payload))
                if len(self.sent) == 4:
                    resubscribed.set()

            async def recv(self):
                await asyncio.sleep(.005)
                self.slot += 1
                if self.sent and len(self.sent) == 4 and not btc.book_confirmed:
                    return json.dumps(book(self.slot) | {"symbol": "BTC"})
                return json.dumps(book(self.slot))

        ws = Socket()
        task = asyncio.create_task(sol.stream(ws, signals["SOL"][1], signals))
        try:
            async with asyncio.timeout(1):
                await resubscribed.wait()
                assert all(frame["subscription"]["symbol"] == "BTC" for frame in ws.sent)
                assert [frame["type"] for frame in ws.sent] == ["unsubscribe"] * 2 + ["subscribe"] * 2
                assert sol.book_confirmed and not btc.book_confirmed
                while not btc.book_confirmed:
                    await asyncio.sleep(.002)
                assert sol.book_confirmed and btc.book.source_slot > 10
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
    asyncio.run(check())


@pytest.mark.parametrize("stalled", ["BTC", "NVDA"])
def test_perp_resync_retains_other_detector_cursors(tmp_path, monkeypatch, stalled):
    async def check():
        repo = Registry(tmp_path / "pilot.db")
        repo.initialize()
        repo.initialize_intelligence()
        live = LiveIntelligence(repo, Settings().load_config(), lambda *_: Assessment({}, [], []), RECEIPT)
        feed = phoenix.Phoenix(repo, 60, stalled)
        feed.connection = "connected"
        monkeypatch.setattr(phoenix, "utcnow", lambda: RECEIPT)
        failed = asyncio.Event()

        def reset():
            live.reset_candles(feed.market_id)
            failed.set()

        feed.on_disconnect = reset
        feed.on_window = live.candles
        parts = [raw_bar(MS - i * 60_000) for i in range(1, 62)]
        prior = {}
        for symbol in ("SOL", "BTC", "NVDA"):
            market = wire.market_id(symbol)
            body = page(parts) | {"symbol": symbol}
            bars = wire.candles(body, MS - 61 * 60_000, MS, RECEIPT, symbol)
            live.candles(bars, RECEIPT, healthy=True)
            if symbol != stalled:
                prior[market] = live.engine.windows[(market, "phoenix", "trade", "1m", "usd_per_base")]

        async with httpx.AsyncClient(base_url="https://test.invalid",
                                     transport=httpx.MockTransport(lambda _: httpx.Response(503))) as http:
            task = asyncio.create_task(feed.reconcile(http, asyncio.Event()))
            try:
                async with asyncio.timeout(1):
                    await failed.wait()
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
        assert live.candle_ends == dict.fromkeys(prior, END)
        repaired = page(parts) | {"symbol": stalled}
        async with httpx.AsyncClient(base_url="https://test.invalid", transport=httpx.MockTransport(
                lambda _: httpx.Response(200, json=repaired))) as http:
            await feed.fetch_window(http, END)
        assert feed.baseline_issue is None
        assert live.candle_ends == {SOL: END, BTC: END, NVDA: END} and live.seeded == 244
        for market, unchanged in prior.items():
            assert live.engine.windows[(market, "phoenix", "trade", "1m", "usd_per_base")] is unchanged
    asyncio.run(check())


def test_legacy_sol_and_new_btc_history_are_disjoint_and_api_compatible(tmp_path, monkeypatch):
    settings = Settings(db_path=tmp_path / "pilot.db", phoenix_enabled=False, prediction_enabled=False)
    repo = Registry(settings.db_path)
    with repo.connection() as db:
        db.execute("CREATE TABLE phoenix_sol_1m (start_ms INTEGER PRIMARY KEY, body TEXT NOT NULL)")
        old, = ready_window(1)
        db.execute("INSERT INTO phoenix_sol_1m VALUES (?, ?)", (MS - 60_000, old.model_dump_json()))

    replay_root = tmp_path / "replay"
    write_synthetic_bundle(replay_root, "satoshi-2026-12-05")
    monkeypatch.setattr("backend.api.app.FIXTURES", replay_root)

    with TestClient(create_app(settings)) as fallback:
        session_path = "/api/v1/replay/cases/satoshi-2026-12-05/session"
        session = fallback.get(session_path).json()
        frames_path = session_path.replace("/session", f"/frames/{session['last_step']}?revision={session['revision']}")
        replay = fallback.get(frames_path).json()

    settings = settings.model_copy(update={"expanded_live": True})
    with TestClient(create_app(settings)) as client:
        for symbol, key in (("SOL", SOL), ("BTC", BTC), ("NVDA", NVDA)):
            repo.upsert(wire.discover([{"symbol": symbol, "marketStatus": "active", "marketPubkey": symbol}], symbol))
            rows = wire.candles(page([raw_bar(MS - 60_000)]) | {"symbol": symbol}, MS - 60_000, MS,
                                RECEIPT + MIN, symbol)
            first = repo.save_phoenix_window(rows)
            assert repo.save_phoenix_window(rows) == first
            response = client.get(f"/api/v1/markets/{key}/observations/history", params={"source": "phoenix", "limit": 1})
            assert response.headers["X-MarketGhost-Mode"] == "live"
            assert response.json() == [first[0].model_dump(mode="json")]
            assert first[0] == (old if key == SOL else rows[0])
            assert repo.phoenix_history(key, RECEIPT - MIN, None, None, 3) == []
        assert client.get(frames_path).json() == replay
        assert client.get(session_path).json() == session
        assert client.get("/openapi.json").json() == create_app(Settings(mode="synthetic_fixture")).openapi()


def test_rollover_changes_only_sol_and_preserves_all_curated_engine_states(tmp_path, monkeypatch, review):
    async def check():
        reviews = [entry.model_copy(update={"reviewed_at": review.reviewed_at, "rule_sha256": review.rule_sha256})
                   for entry in Settings(expanded_live=True).load_pilot().curated]
        items = [jupiter.parse_curated(curated_event(entry), entry, NOW) for entry in reviews]
        item = items[0]
        old, new = candidate(), candidate(8, 12)
        expiry = old.market.expires_at
        present = expiry - TTL / 2
        now = [present - 5 * MIN]
        monkeypatch.setattr(polymarket, "now_utc", lambda: now[0])
        monkeypatch.setattr("backend.adapters.prediction.now_utc", lambda: now[0])
        repo = Registry(tmp_path / "pilot.db")
        repo.initialize()
        repo.initialize_intelligence()
        live = LiveIntelligence(repo, Settings().load_config(), lambda *_: Assessment({}, [], []), now[0])
        feed = PredictionFeed(repo, 1, TTL, lambda _: 61, reviews, mirror_jupiter_books=False)
        feed.on_quote = live.apply
        feed.on_disconnect = live.reset_book
        feed.catalog = [old, new]
        feed.reviewed.update({r.listing_id: (c, now[0]) for r, c in zip(reviews, items)})
        feed.phoenix_markets.add(BTC)

        class Socket:
            def __init__(self):
                self.inbox = asyncio.Queue()
                self.sent = []
            async def send(self, payload):
                self.sent.append(json.loads(payload))
            async def recv(self):
                return await self.inbox.get()

        ws = Socket()
        monkeypatch.setattr(polymarket.Books, "run", lambda self: self.session(ws))
        await feed.watch(feed.selection(now[0]))
        task = feed.stream
        books = feed.books
        try:
            async with asyncio.timeout(2):
                while not ws.sent:
                    await asyncio.sleep(.002)
                assert not feed.relationships(BTC, now[0])
                books.ingest(snapshot(item, now[0], asset_id="wrong"), now[0])
                assert not feed.relationships(BTC, now[0])
                def fresh_frame(target):
                    return snapshot(target, now[0], bids=[{"price": ".49", "size": "10"}],
                                    asks=[{"price": ".51", "size": "10"}])

                for current in items:
                    books.ingest(fresh_frame(current), now[0])
                edge, = feed.relationships(item.market.id, now[0])
                assert edge in feed.relationships(BTC, now[0])
                assert edge.known_at == edge.effective_from == review.reviewed_at
                assert not feed.relationships(BTC, now[0] - MIN)
                for refresh in (present - timedelta(seconds=150), present):
                    now[0] = refresh
                    feed.reviewed.update({r.listing_id: (c, refresh) for r, c in zip(reviews, items)})
                    await feed.watch(feed.selection(now[0]))
                books.ingest(fresh_frame(old), now[0])
                for current in items:
                    books.ingest(fresh_frame(current), now[0])
                prior_books = {c.token: books.latest[c.token] for c in items}
                prior_windows = {c.market.id: live.engine.windows[(c.market.id, "polymarket", "midpoint")] for c in items}
                assert all(live.engine.book_readiness(now[0])[key] == "ready" for key in prior_windows)
                now[0] = expiry
                await feed.watch(feed.selection(now[0]))
                await ws.inbox.put("PONG")
                while len(ws.sent) < 3:
                    await asyncio.sleep(.002)
                assert feed.stream is task
                assert all(books.latest[token] is row for token, row in prior_books.items())
                for key, window in prior_windows.items():
                    assert live.engine.windows[(key, "polymarket", "midpoint")] is window
                    assert live.engine.book_readiness(now[0])[key] == "ready"
                assert (old.market.id, "polymarket", "midpoint") not in live.engine.windows
                assert ws.sent[1:] == [{"operation": "unsubscribe", "assets_ids": [old.token]},
                                       {"operation": "subscribe", "assets_ids": [new.token]}]
        finally:
            await feed.stop_stream()
    asyncio.run(check())


@pytest.mark.parametrize("slot", [0, 1, 2])
def test_curated_alerts_use_point_in_time_evidence_and_market_cooldowns(tmp_path, review, slot):
    original = Settings(expanded_live=True).load_pilot().curated[slot]
    review = original.model_copy(update={"reviewed_at": review.reviewed_at, "rule_sha256": review.rule_sha256})
    perp_id = wire.market_id(review.phoenix_symbol)
    item = jupiter.parse_curated(curated_event(review), review, NOW)
    daily = candidate()
    repo = Registry(tmp_path / "pilot.db")
    repo.initialize()
    repo.initialize_intelligence()
    perp = wire.discover([{"symbol": review.phoenix_symbol, "marketStatus": "active", "marketPubkey": "perp-key"}],
                         review.phoenix_symbol)
    repo.upsert(perp)
    repo.upsert_predictions([item.market, daily.market])
    feed = PredictionFeed(repo, 2, TTL, lambda _: 61, [review])
    feed.active = [item, daily]
    feed.reviewed[review.listing_id] = item, NOW + 4 * MIN
    feed.phoenix_markets.add(perp_id)
    feed.books = polymarket.Books([item, daily], TTL)
    trigger_time = NOW + 5 * MIN

    def yes(at, value, target):
        return observation(quote(at, value).payload, at, target.market.id, "polymarket")

    def perp_bar(row):
        return row.model_copy(update={"id": row.id.replace(SOL, perp_id), "market_id": perp_id})

    related_perp = quote(trigger_time, 90000, source="phoenix", market=perp_id, spread=1)
    future_perp = quote(trigger_time + MIN, 99999, source="phoenix", market=perp_id, spread=1)
    related_yes = yes(trigger_time, .56, item)
    feed.books.connected = True
    feed.books.ingest(snapshot(item, NOW), NOW)

    def assess(origin, at):
        return Assessment({market.id: market for market in (perp, item.market, daily.market)},
                          feed.relationships(origin, at), [related_perp, future_perp, related_yes])

    live = LiveIntelligence(repo, Settings().load_config(), assess, NOW)
    for target in (item, daily):
        assert live.apply(yes(NOW, .49, target), NOW) is None
    live.candles([perp_bar(row) for row in baseline(61, last=trigger_time - MIN)], trigger_time - MIN, healthy=True)
    yes_detection = live.apply(related_yes, trigger_time)
    daily_detection = live.apply(yes(trigger_time, .56, daily), trigger_time)
    assert yes_detection.anomaly.id != daily_detection.anomaly.id
    [yes_alert] = yes_detection.alerts
    assert yes_alert.anomaly.market_id == item.market.id and yes_alert.linked_market_id == perp_id
    assert any(e.observation == related_perp for e in yes_alert.evidence)
    assert not any(e.observation == future_perp for e in yes_alert.evidence)
    trigger = perp_bar(candle(trigger_time, 101, 1000))
    live.candles([trigger], trigger_time, healthy=True)
    perp_alert = next(alert for alert in repo.alerts(10, 0) if alert.anomaly.market_id == perp_id)
    assert perp_alert.linked_market_id == item.market.id and perp_alert.relationship == yes_alert.relationship
    assert any(e.observation == related_yes for e in perp_alert.evidence)
    assert perp_alert.relationship.rationale == review.rationale
    assert perp_alert.relationship.relevance == review.relevance
    assert perp_alert.rules.text == RULE_TEXT
    assert not repo.save_detection(yes_detection.anomaly, yes_detection.alerts, live.config)


def test_curated_verification_expires_even_during_jupiter_backoff(review):
    item = jupiter.parse_curated(curated_event(review), review, NOW)
    daily = candidate()
    deadline = NOW + timedelta(seconds=10)
    books = polymarket.Books([item, daily], TTL, {item.token: deadline})
    books.connected = True
    books.ingest(snapshot(item), NOW)
    books.ingest(snapshot(daily), NOW)
    assert books.observation(item.token, NOW).quality == "fresh"
    assert item.token not in books.desired(deadline)
    assert books.observation(item.token, deadline).quality_reason == "Curated contract verification expired"
    assert books.observation(daily.token, deadline).quality == "fresh"
    previous = books.latest[item.token]
    books.ingest(snapshot(item, deadline), deadline)
    assert books.latest[item.token] is previous


def test_jupiter_health_distinguishes_required_curated_slot_from_cutoff(tmp_path, review):
    feed = PredictionFeed(Registry(tmp_path / "pilot.db"), 2, TTL, lambda _: 61, [review])
    daily = candidate()
    end = NOW + MIN
    review = review.model_copy(update={"cutoff": end})
    feed.curated = (review,)
    feed.active = [daily]
    feed.quotes[daily.market.id] = polymarket.quote_observation(
        daily.market.id, "jupiter", quote(NOW).payload, NOW)
    assert feed.health(NOW)[0].status == "degraded"
    assert "Awaiting curated contract verification" in feed.health(NOW)[0].detail
    feed.curated_errors[review.listing_id] = "Unavailable during refresh"
    feed.quotes[daily.market.id] = polymarket.quote_observation(
        daily.market.id, "jupiter", quote(end).payload, end)
    assert feed.health(end)[0].status == "healthy"
