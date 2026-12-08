import asyncio
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime, timedelta
import json

import httpx
import pytest

from backend.adapters import jupiter, polymarket
from backend.adapters.phoenix_wire import MARKET as PHOENIX
from backend.adapters.prediction import PredictionFeed
from backend.storage.registry import Registry

NOW = datetime(2026, 12, 6, 20, tzinfo=UTC)
TTL = timedelta(seconds=30)
RULE = (
    'This market will resolve according to the final "Close" price of the Binance 1 minute candle for SOL/USDT '
    'closing at 12:00 in the ET timezone (noon) on the date specified in the title. '
    f'The resolution source for this market is Binance, specifically {jupiter.BINANCE_URL}. '
    'If the reported value falls exactly between two brackets, then this market will resolve to the higher range bracket.'
)


def event(day, key):
    return dict(eventId=f"POLY-{key}", isActive=True,
                metadata={"slug": f"solana-price-on-december-{day}-2026", "title": f"Solana price on December {day}?"})


def market(parent, key, title="60-70"):
    return dict(provider="polymarket", marketId=f"POLY-{key}", title=title, status="open", result=None,
                rulesPrimary=RULE, rulesSecondary="", openTime=int((NOW - timedelta(days=2)).timestamp()),
                closeTime=int(jupiter.daily(parent).timestamp()), outcomes=["No", "Yes"],
                clobTokenIds=[str(key + 100), str(key)], conditionId=f"0x{key:064x}", pricing={"volume": 900})


def candidate(day=7, key=11):
    parent = event(day, key + 500)
    return jupiter.parse_market(parent, market(parent, key), NOW)


def test_rules_outcome_mapping_expiry_and_exact_brackets():
    parent = event(7, 1000)
    low = jupiter.parse_market(parent, market(parent, 1, "50-60"), NOW)
    high = jupiter.parse_market(parent, market(parent, 2), NOW)
    later = candidate(8)
    assert high.token == "2"
    assert high.volume == 900
    assert high.market.rules.settlement_at == datetime(2026, 12, 7, 17, tzinfo=UTC)
    assert (high.market.rules.lower_inclusive, high.market.rules.upper_exclusive) == (60, 70)
    assert jupiter.select([later, low, high], NOW, 60, 2) == [high, low]
    assert jupiter.select([later, low, high], NOW, 59.999, 1) == [low]
    assert jupiter.select([later, low, high], high.market.expires_at, 60, 1) == [later]
    for update in [{"status": "closed"}, {"provider": "kalshi"}, {"rulesPrimary": "Uses Phoenix"},
                   {"rulesPrimary": RULE.replace("higher range", "lower range")}, {"rulesSecondary": "override"},
                   {"eventId": "POLY-99"}, {"clobTokenIds": ["42", "42"]}]:
        assert jupiter.parse_market(parent, market(parent, 2) | update, NOW) is None


def test_open_ended_brackets_follow_boundary_rule():
    parent = event(7, 1000)
    below = jupiter.parse_market(parent, market(parent, 1, "<60"), NOW)
    middle = jupiter.parse_market(parent, market(parent, 2), NOW)
    above = jupiter.parse_market(parent, market(parent, 3, ">70"), NOW)
    assert below.market.rules.lower_inclusive is None
    assert above.market.rules.upper_exclusive is None
    assert jupiter.select([below, middle, above], NOW, 60, 1) == [middle]
    assert jupiter.select([below, middle, above], NOW, 70, 1) == [above]


def test_discovery_cache_rate_and_retry_after():
    async def check():
        clock, calls = [0.0], []
        first, second, expired = event(7, 1001), event(8, 1002), event(6, 1000)

        async def sleep(delay):
            clock[0] += delay

        def respond(request):
            calls.append((request.url.path, clock[0]))
            if len(calls) == 1:
                return httpx.Response(429, headers={"Retry-After": "5"})
            if request.url.path == "/events/search":
                return httpx.Response(200, json={"data": [second, first, expired]})
            parent = first if request.url.path.endswith("1001") else second
            return httpx.Response(200, json=parent | {"markets": [market(parent, int(parent["eventId"][5:]))]})

        async with httpx.AsyncClient(base_url="https://fixture.invalid", transport=httpx.MockTransport(respond)) as client:
            adapter = jupiter.Jupiter(client, clock=lambda: clock[0], sleep=sleep)
            rows = await adapter.discover(NOW)
            assert [r.event_id for r in rows] == ["POLY-1001", "POLY-1002"]
            assert await adapter.discover(NOW) == rows
            assert calls == [("/events/search", 0), ("/events/search", 5),
                             ("/events/POLY-1001", 7), ("/events/POLY-1002", 9)]
    asyncio.run(check())


def test_alias_persistence_and_bidirectional_rollover(tmp_path):
    async def check():
        path = tmp_path / "registry.db"
        repo = Registry(path)
        repo.initialize()
        old, new = candidate(), candidate(8, 12)
        saved = repo.upsert_predictions([old.market, new.market])
        second_pass = Registry(path).upsert_predictions([jupiter.parse_market(
            event(7, 511), market(event(7, 511), 11), NOW + timedelta(minutes=1),
        ).market])
        assert second_pass[0].rules == saved[0].rules
        assert len(Registry(path).page(10, 0)) == 2
        with repo.connection() as db:
            aliases = db.execute("SELECT source, market_id FROM market_aliases").fetchall()
            assert len(aliases) == 6 and [r[1] for r in aliases].count(old.market.id) == 3
        conflict = new.market.model_copy(update={"id": "wrong-canonical-id"})
        with pytest.raises(ValueError, match="conflicting"):
            repo.upsert_predictions([conflict])
        assert repo.get(conflict.id) is None

        async def idle(_):
            await asyncio.Future()

        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(polymarket.Books, "run", idle)
            feed = PredictionFeed(repo, 1, TTL, lambda _: 61)
            feed.phoenix_listed = True
            feed.discovered_at = NOW
            await feed.watch([old])
            assert feed.relationships(PHOENIX, NOW) == feed.relationships(old.market.id, NOW)
            previous_task = feed.stream
            at_expiry = old.market.expires_at
            assert not feed.relationships(old.market.id, at_expiry)
            assert not feed.latest(old.market.id, at_expiry)
            feed.discovered_at = at_expiry
            await feed.watch(jupiter.select([old, new], at_expiry, 61, 1))
            assert feed.stream is previous_task and not previous_task.cancelled()
            assert list(feed.books.candidates) == [new.token]
            assert feed.relationships(PHOENIX, at_expiry)[0].market_b == new.market.id
            await feed.stop_stream()
    asyncio.run(check())


def test_jupiter_complements_and_missing_side():
    quote = jupiter.quote_from_ladders({"yes_dollars": [["0.12", 33], ["0.825", 10.5], ["0.9", 0]],
                                      "no_dollars": [["0.101", 9.7]]})
    assert (quote.bid, quote.ask, quote.bid_size, quote.ask_size) == (.825, .899, 10.5, 9.7)
    assert quote.reported_liquidity_usd is None
    missing = jupiter.quote_from_ladders({"yes_dollars": [], "no_dollars": [["0.2", 10]]})
    assert (missing.bid, missing.bid_size, missing.ask) == (None, None, .8)


def snapshot(item, at=NOW, **updates):
    msg = dict(event_type="book", market=item.market.listings[1].instrument_id, asset_id=item.token,
               timestamp=str(int(at.timestamp() * 1000)), bids=[{"price": ".4", "size": "7"}],
               asks=[{"price": ".6", "size": "9"}])
    return msg | updates


def test_polymarket_uses_matching_snapshot_and_rejects_stale_updates():
    item = candidate()
    books = polymarket.Books([item], TTL)
    books.connected = True
    books.ingest({"event_type": "last_trade_price", "asset_id": item.token}, NOW)
    books.ingest(snapshot(item, asset_id="wrong"), NOW)
    books.ingest(snapshot(item, market="wrong"), NOW)
    assert books.health(NOW).status == "degraded"
    delta = dict(event_type="price_change", market=item.market.listings[1].instrument_id,
                 timestamp=str(int((NOW + timedelta(seconds=1)).timestamp() * 1000)),
                 price_changes=[{"asset_id": item.token, "side": "SELL", "price": ".6", "size": "0"}])
    books.ingest(delta, NOW + timedelta(seconds=1))
    assert books.observation(item.token, NOW) is None
    books.ingest(snapshot(item), NOW)
    original = books.observation(item.token, NOW)
    assert original.quality == "fresh" and original.payload.ask_size == 9
    books.ingest(snapshot(item), NOW + timedelta(milliseconds=20))
    assert books.observation(item.token, NOW).ingested_at == NOW
    books.ingest(delta, NOW + timedelta(seconds=1))
    books.ingest(snapshot(item), NOW + timedelta(seconds=2))
    latest = books.observation(item.token, NOW + timedelta(seconds=2))
    assert latest.quality == "degraded" and latest.payload.ask is None
    assert books.observation(item.token, NOW + TTL + timedelta(seconds=2)).quality == "stale"


def test_polymarket_reconnect_requires_resnapshot(monkeypatch):
    async def check():
        item = candidate()
        books = polymarket.Books([item], TTL)
        sockets = []

        class WS:
            def __init__(self):
                self.inbox = asyncio.Queue()
                self.sent = []

            async def send(self, value):
                self.sent.append(value)

            async def recv(self):
                item = await self.inbox.get()
                if isinstance(item, Exception):
                    raise item
                return json.dumps(item)

        @asynccontextmanager
        async def connect(*args, **kwargs):
            ws = WS()
            sockets.append(ws)
            yield ws

        async def wait_for(predicate):
            async with asyncio.timeout(4):
                while not predicate():
                    await asyncio.sleep(.005)

        monkeypatch.setattr(polymarket, "connect", connect)
        monkeypatch.setattr(polymarket, "now_utc", lambda: NOW)
        task = asyncio.create_task(books.run())
        try:
            await wait_for(lambda: sockets and sockets[0].sent)
            await sockets[0].inbox.put([snapshot(item)])
            await wait_for(lambda: books.health(NOW).status == "healthy")
            await sockets[0].inbox.put(ConnectionError("offline"))
            await wait_for(lambda: books.health(NOW).status == "offline")
            await wait_for(lambda: len(sockets) == 2 and sockets[1].sent)
            assert books.health(NOW).status == "degraded"
            assert json.loads(sockets[1].sent[0])["assets_ids"] == [item.token]
            await sockets[1].inbox.put([snapshot(item)])
            await wait_for(lambda: books.health(NOW).status == "healthy")
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
    asyncio.run(check())


def test_resnapshot_stale_book_keeps_healthy_token_and_baseline():
    async def check():
        stale, fresh = candidate(key=11), candidate(key=12)
        book_state = polymarket.Books([stale, fresh], TTL)
        book_state.connected = True
        book_state.ingest(snapshot(stale), NOW)
        later = NOW + TTL + timedelta(seconds=1)
        book_state.ingest(snapshot(fresh, at=later), later)
        sent, resets = [], []
        book_state.on_disconnect = resets.append

        class WS:
            async def send(self, value):
                sent.append(json.loads(value))

        await book_state.refresh_stale(WS(), [stale.token, fresh.token], later, 100, {})
        assert resets == []
        assert sent == [{"assets_ids": [stale.token], "operation": op} for op in ("unsubscribe", "subscribe")]
        assert book_state.observation(fresh.token, later).quality == "fresh"
        assert fresh.token in book_state.synced and stale.token not in book_state.synced
    asyncio.run(check())


def test_clock_ahead_update_quarantines_only_affected_token_until_snapshot():
    suspect, other = candidate(key=11), candidate(key=12)
    books = polymarket.Books([suspect, other], TTL)
    books.connected = True
    received = []
    books.on_quote = lambda row, at: received.append(row)
    for item in (suspect, other):
        books.ingest(snapshot(item), NOW)
    delta = {
        "event_type": "price_change", "market": suspect.market.listings[1].instrument_id,
        "timestamp": str(int((NOW + timedelta(milliseconds=450)).timestamp() * 1000)),
        "price_changes": [{"asset_id": suspect.token, "side": "BUY", "price": ".45", "size": "7"}],
    }
    books.ingest(delta, NOW)
    assert books.future_events == 1 and books.max_clock_ahead_ms == pytest.approx(450)
    assert books.observation(suspect.token, NOW).quality == "degraded"
    assert books.observation(other.token, NOW).quality == "fresh"
    later = NOW + timedelta(seconds=1)
    books.ingest(delta, later)
    assert len(received) == 2
    books.ingest(snapshot(suspect, at=later), later)
    assert len(received) == 3 and received[-1].source_at == later
    assert books.health(later).status == "healthy"


def test_quiet_books_keep_socket_until_application_pong_is_missing(monkeypatch):
    async def check():
        books = polymarket.Books([candidate()], timedelta(seconds=.12))
        monkeypatch.setattr(polymarket, "now_utc", lambda: NOW)
        monkeypatch.setattr(polymarket, "PING_SECONDS", .06)
        monkeypatch.setattr(polymarket, "PONG_TIMEOUT_SECONDS", .2)

        class WS:
            reply = True

            def __init__(self):
                self.sent = []
                self.inbox = asyncio.Queue()

            async def send(self, payload):
                self.sent.append(payload)
                if payload == "PING" and self.reply:
                    await self.inbox.put(b"PONG")

            async def recv(self):
                return await self.inbox.get()

        ws = WS()
        task = asyncio.create_task(books.session(ws))
        try:
            async with asyncio.timeout(2):
                while books.pongs < 4:
                    if task.done():
                        await task
                    await asyncio.sleep(.005)
                assert books.health(NOW).status == "degraded"
                frames = [json.loads(frame) for frame in ws.sent if frame != "PING"]
                assert frames[0]["assets_ids"] == [candidate().token]
                assert {frame.get("operation") for frame in frames[1:]} == {"unsubscribe", "subscribe"}
                assert books.resnapshots >= 1
                ws.reply = False
                with pytest.raises(TimeoutError, match="application PONG overdue"):
                    await task
        finally:
            if not task.done():
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task

    asyncio.run(check())


def test_session_holds_clock_ahead_snapshot_and_preserves_receipt(monkeypatch):
    async def check():
        item = candidate()
        books = polymarket.Books([item], TTL)
        current = [NOW]
        target = NOW + timedelta(milliseconds=600)
        monkeypatch.setattr(polymarket, "now_utc", lambda: current[0])
        seen = []
        books.on_quote = lambda row, assessed: seen.append((row, assessed))

        class WS:
            def __init__(self):
                self.inbox = asyncio.Queue()
            async def send(self, payload):
                pass
            async def recv(self):
                return await self.inbox.get()

        ws = WS()
        task = asyncio.create_task(books.session(ws))
        try:
            async with asyncio.timeout(2):
                await ws.inbox.put(json.dumps([snapshot(item, at=target)]))
                while not books.held_events:
                    if task.done():
                        await task
                    await asyncio.sleep(.005)
                assert books.observation(item.token, NOW) is None
                assert not seen
                current[0] = target
                await ws.inbox.put("PONG")
                while not seen:
                    if task.done():
                        await task
                    await asyncio.sleep(.005)
                row, clock = seen[0]
                assert clock == row.source_at == row.available_at == row.assessed_at == target
                assert row.ingested_at == NOW and row.availability == "actual_receipt"
                assert row.quality == "fresh"

                future = target + timedelta(seconds=2)
                await ws.inbox.put(json.dumps(snapshot(item, at=future)))
                while not books.future_events:
                    await asyncio.sleep(.005)
                assert len(seen) == 1
                assert books.observation(item.token, target).quality == "degraded"
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    asyncio.run(check())
