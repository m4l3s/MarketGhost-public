"""Offline Phoenix normalization, readiness, recovery, and persistence tests."""
import asyncio
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime, timedelta
import json

import httpx
import pytest
from pydantic import ValidationError

from backend.adapters import phoenix, phoenix_wire as wire
from backend.storage.registry import Registry

END = datetime(2026, 12, 6, 12, tzinfo=UTC)
MS = int(END.timestamp()) * 1000
RECEIPT = END + timedelta(seconds=2)


def raw_bar(stamp, volume=100):
    return dict(time=stamp, open=50, high=53, low=49, close=52, volume=20,
                volumeQuote=volume, isFinal=True, markClose=47)


def page(rows):
    return dict(symbol="SOL", timeframe="1m", bars=rows, page={"hasMore": False})


def book(slot=10, index=1):
    return dict(channel="orderbook", symbol="SOL", slot=slot, slotIndex=index,
                orderbook={"bids": [[48, 50], [49, 3], [49.5, 0]], "asks": [[52, 3], [51, 4]]})


def ready_window(count=61):
    raw = [raw_bar(MS - i * 60_000) for i in range(1, count + 1)]
    return wire.candles(page(raw), MS - count * 60_000, MS, RECEIPT)


@pytest.fixture
def repo(tmp_path):
    repo = Registry(tmp_path / "local.db")
    repo.initialize()
    return repo


def test_final_trade_candles_sorted_deduplicated_and_clipped():
    rows = [raw_bar(MS - i * 60_000) for i in (1, 2, 2, 3, 4, 5, -1)]
    rows[3]["isFinal"] = False
    rows[4].pop("isFinal")
    result = wire.candles(page(rows), MS - 4 * 60_000, MS + 120_000, RECEIPT)
    assert [r.payload.start for r in result] == [END - 2 * wire.MINUTE, END - wire.MINUTE]
    final = result[-1]
    assert final.source_at == final.payload.start and final.payload.end == END
    assert final.ingested_at == final.available_at == RECEIPT and final.availability == "actual_receipt"
    assert (final.payload.close, final.payload.quote_volume, final.payload.basis) == (52, 100, "trade")


def test_reject_conflicting_final_candles_and_bad_response():
    raw = raw_bar(MS - 60_000)
    for body in (page([raw, raw | {"close": 51}]), page([raw | {"time": MS - 59_999}]),
                 page([raw]) | {"timeframe": "5m"}, page([raw]) | {"page": {"hasMore": True}}):
        with pytest.raises(ValueError):
            wire.candles(body, MS - 60_000, MS, RECEIPT)


def test_detector_baseline_count_contiguity_and_volume(repo):
    feed = phoenix.Phoenix(repo, 60)
    rows = ready_window()
    feed.apply_window(rows, END)
    assert feed.baseline_issue is None and len(feed.window[:-1]) == 60
    feed.apply_window(rows[:15] + rows[16:], END)
    assert "60/61" in feed.baseline_issue
    raw = [raw_bar(MS - i * 60_000, volume=0) for i in range(1, 62)]
    feed.apply_window(wire.candles(page(raw), MS - 61 * 60_000, MS, RECEIPT), END)
    assert "median" in feed.baseline_issue
    raw[0].pop("volumeQuote")
    feed.apply_window(wire.candles(page(raw), MS - 61 * 60_000, MS, RECEIPT), END)
    assert "volume" in feed.baseline_issue
    latest = feed.window[-1]
    assert latest.payload.quote_volume is None and latest.payload.volume_quality == "missing"


def test_registry_restart_and_final_receipt_idempotence(repo):
    market = wire.discover([{"symbol": "BTC"}, {"symbol": "SOL", "marketStatus": "active", "marketPubkey": "sol-id"}])
    repo.upsert(market)
    rows = ready_window()
    repo.save_phoenix_window(rows)
    reopened = Registry(repo.path)
    assert reopened.get(wire.MARKET) == market
    again = wire.candles(page([raw_bar(MS - 60_000)]), MS - 60_000, MS, RECEIPT + wire.MINUTE)
    assert reopened.save_phoenix_window(again) == rows[-1:]
    with reopened.connection() as db:
        assert db.execute("SELECT count(*) FROM phoenix_sol_1m").fetchone()[0] == 61


def test_null_volume_can_be_recovered_without_replacing_verified_data(repo):
    def save(v, t):
        raw = raw_bar(MS - 60_000, volume=v)
        return repo.save_phoenix_window(wire.candles(page([raw]), MS - 60_000, MS, t))[0]
    assert save(None, RECEIPT).quality == "degraded"
    recovered = save(15, RECEIPT + wire.MINUTE)
    assert recovered.payload.quote_volume == 15 and recovered.available_at == RECEIPT + wire.MINUTE
    assert save(None, RECEIPT + 2 * wire.MINUTE) == recovered
    with pytest.raises(ValueError, match="revised"):
        save(16, RECEIPT + 2 * wire.MINUTE)


def test_full_snapshot_correct_units_and_optional_clock():
    row = wire.orderbook(book(), RECEIPT)
    quote = row.payload
    assert (quote.bid, quote.ask, quote.bid_size, quote.ask_size) == (49, 51, 3, 4)
    assert (quote.unit, quote.size_unit) == ("usd_per_base", "base_asset")
    assert row.source_at is None and row.source_slot == 10 and row.source_sequence == "1"
    assert wire.orderbook(book() | {"timestamp": int(END.timestamp())}, RECEIPT).source_at == END
    with pytest.raises(ValidationError, match="precedes source"):
        wire.orderbook(book() | {"timestamp": int(RECEIPT.timestamp() + 1)}, RECEIPT)


@pytest.mark.parametrize("levels", [{"bids": [], "asks": [[51, 1]]},
                                    {"bids": [[52, 1]], "asks": [[51, 1]]},
                                    {"bids": [[49, -1]], "asks": [[51, 1]]}])
def test_invalid_book_rejected(levels):
    with pytest.raises(ValueError):
        wire.orderbook(book() | {"orderbook": levels}, RECEIPT)


def test_health_requires_advancing_book_and_complete_baseline(repo):
    feed = phoenix.Phoenix(repo, 60)
    feed.connection = "connected"
    assert feed.health(RECEIPT).status == "degraded"
    row = wire.orderbook(book(), RECEIPT)
    assert feed.accept_book(row)
    assert feed.health(RECEIPT).status == "degraded"
    feed.apply_window(ready_window(), END)
    assert feed.health(RECEIPT).status == "healthy"
    for old in (book(), book(9, 9), book(10, 0)):
        assert not feed.accept_book(wire.orderbook(old, RECEIPT + timedelta(seconds=12)))
    assert feed.health(RECEIPT).last_received_at == RECEIPT
    later = RECEIPT + timedelta(seconds=16)
    assert feed.health(later).status == "degraded" and feed.latest(later)[0].quality == "stale"
    feed.connection = "offline"
    assert feed.health(later).status == "offline"


def test_subscription_recovery_without_network(monkeypatch, repo):
    """Force a disconnect inside the real worker, then roll the next WS minute."""
    async def exercise():
        wall = [RECEIPT]
        sockets = []
        calls = []
        canonical = httpx.AsyncClient

        def reply(request):
            path = request.url.path
            calls.append(path)
            if path.endswith("/markets"):
                body = [{"symbol": "SOL", "marketStatus": "active", "marketPubkey": "fake-sol"}]
            elif path.endswith("/mark-price"):
                body = {"symbol": "SOL", "markPrice": {"price": 51, "slot": 9}}
            else:
                assert path.endswith("/candles_v2/SOL")
                assert request.url.params["includePartial"] == "false"
                start, end = [int(request.url.params[k]) for k in ("from", "to")]
                body = page([raw_bar(s) for s in range(start, end, 60_000)])
            return httpx.Response(200, json=body)

        class Socket:
            def __init__(self):
                self.queue = asyncio.Queue()
                self.subscriptions = []

            async def send(self, data):
                self.subscriptions.append(json.loads(data)["subscription"])

            async def recv(self):
                message = await self.queue.get()
                if isinstance(message, Exception):
                    raise message
                return json.dumps(message)

        @asynccontextmanager
        async def connect(*args, **kwargs):
            ws = Socket()
            sockets.append(ws)
            yield ws

        async def until(condition):
            async with asyncio.timeout(4):
                while not condition():
                    await asyncio.sleep(.005)

        monkeypatch.setattr(phoenix, "utcnow", lambda: wall[0])
        monkeypatch.setattr(phoenix, "connect", connect)
        monkeypatch.setattr(phoenix.httpx, "AsyncClient", lambda **kw: canonical(transport=httpx.MockTransport(reply), **kw))
        feed = phoenix.Phoenix(repo, 60)
        task = asyncio.create_task(feed.run())
        try:
            await until(lambda: feed.baseline_issue is None)
            await sockets[0].queue.put({"channel": "subscriptionStatus", "status": "subscribed"})
            assert feed.health(wall[0]).status == "degraded"
            await sockets[0].queue.put(book())
            await until(lambda: feed.health(wall[0]).status == "healthy")
            first = feed.window[-1]
            await sockets[0].queue.put(ConnectionError("test interruption"))
            await until(lambda: feed.connection == "offline")
            assert feed.latest(wall[0])[0].quality == "degraded"
            await until(lambda: len(sockets) == 2 and feed.baseline_issue is None)
            assert not feed.book_confirmed and feed.window[-1] == first
            assert sockets[0].subscriptions == sockets[1].subscriptions
            assert {s['channel'] for s in sockets[1].subscriptions} == {"orderbook", "candles"}
            await sockets[1].queue.put(book(12))
            await until(lambda: feed.health(wall[0]).status == "healthy")
            partial = {"channel": "candle", "symbol": "SOL", "timeframe": "1m",
                       "candle": {"time": MS // 1000, "close": 999, "volumeQuote": 888}}
            await sockets[1].queue.put(partial)
            await until(lambda: sockets[1].queue.empty())
            assert feed.window[-1] == first
            wall[0] += wire.MINUTE
            partial["candle"]["time"] += 60
            await sockets[1].queue.put(partial)
            await until(lambda: feed.window[-1].id != first.id)
            assert feed.window[-1].payload.close == 52 and feed.window[-1].payload.quote_volume == 100
            with repo.connection() as db:
                assert db.execute("SELECT count(*) FROM phoenix_sol_1m").fetchone()[0] == 62
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
    asyncio.run(exercise())


def test_silent_socket_watchdog(repo, monkeypatch):
    class SilentSocket:
        async def recv(self):
            await asyncio.Future()

    async def exercise():
        feed = phoenix.Phoenix(repo, 60)
        feed.connection = "connected"
        monkeypatch.setattr(phoenix, "BOOK_TIMEOUT", .02)
        with pytest.raises(TimeoutError, match="No advancing fresh"):
            await feed.stream(SilentSocket(), asyncio.Event())
        assert feed.health(RECEIPT).status == "degraded"
        assert feed.health(RECEIPT).last_received_at is None

    asyncio.run(exercise())


def test_rest_failure_blocks_readiness_while_book_keeps_streaming(repo, monkeypatch):
    async def exercise():
        feed = phoenix.Phoenix(repo, 60)
        feed.connection = "connected"
        feed.apply_window(ready_window(), END)
        feed.accept_book(wire.orderbook(book(), RECEIPT))
        failed = asyncio.Event()
        fetch = feed.fetch_window

        async def once(http, end):
            if not failed.is_set():
                failed.set()
                raise httpx.ReadTimeout("test outage")
            await fetch(http, end)

        monkeypatch.setattr(phoenix, "utcnow", lambda: RECEIPT)
        monkeypatch.setattr(feed, "fetch_window", once)
        raw = [raw_bar(MS - i * 60_000) for i in range(1, 62)]

        def reply(request):
            if request.url.path.endswith("mark-price"):
                return httpx.Response(200, json={"symbol": "SOL", "markPrice": {"price": 50, "slot": 15}})
            return httpx.Response(200, json=page(raw))

        async with httpx.AsyncClient(base_url=phoenix.REST, transport=httpx.MockTransport(reply)) as client:
            task = asyncio.create_task(feed.reconcile(client, asyncio.Event()))
            try:
                async with asyncio.timeout(4):
                    await failed.wait()
                    assert feed.health(RECEIPT).status == "degraded"
                    assert feed.latest(RECEIPT)[0].quality == "fresh"
                    while feed.mark is None:
                        await asyncio.sleep(.005)
                    assert feed.health(RECEIPT).status == "healthy"
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
    asyncio.run(exercise())
