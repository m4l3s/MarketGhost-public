"""Read-only Phoenix perpetual feeds. The asyncio loop owns all in-memory state."""
import asyncio
import json
import logging
import random
import sqlite3
from datetime import UTC, datetime, timedelta
from statistics import median

import httpx
from websockets.asyncio.client import connect

from backend.adapters import phoenix_wire as wire
from backend.core.models import MarketObservation, SourceHealth
from backend.storage.registry import Registry

REST = "https://perp-api.phoenix.trade/v1"
WS = "wss://perp-api.phoenix.trade/v1/ws"
BOOK_TTL = timedelta(seconds=15)
FINAL_TTL = timedelta(seconds=75)
BOOK_TIMEOUT = 30
LOG = logging.getLogger(__name__)


def utcnow():
    return datetime.now(UTC)


class Phoenix:
    def __init__(self, registry: Registry, prior_bars: int, symbol="SOL"):
        self.symbol = symbol
        self.market_id = wire.market_id(symbol)
        self.last_bucket = None
        self.registry = registry
        self.required = prior_bars + 1
        self.window: list[MarketObservation] = []
        self.last_final: MarketObservation | None = None
        self.book: MarketObservation | None = None
        self.mark: MarketObservation | None = None
        self.connection = "not_started"
        self.book_confirmed = False
        self.baseline_issue = "Waiting for final candles"
        self.connection_detail = None
        self.last_update = None
        self.on_observation = None
        self.on_window = None
        self.on_disconnect = None

    def record(self, row):
        if self.last_update is None or row.ingested_at > self.last_update.ingested_at:
            self.last_update = row

    def accept_book(self, row):
        key = (row.source_slot, int(row.source_sequence))
        if self.book:
            previous = (self.book.source_slot, int(self.book.source_sequence))
            if key <= previous:
                return False
            if row.source_at and self.book.source_at and row.source_at < self.book.source_at:
                return False
        self.book = row
        self.book_confirmed = True
        self.record(row)
        if self.on_observation:
            self.on_observation(row, utcnow())
        return True

    def apply_window(self, rows, end):
        self.window = rows
        if rows and (self.last_final is None or rows[-1].payload.end >= self.last_final.payload.end):
            self.last_final = rows[-1]
            self.record(self.last_final)
        expected = end - self.required * wire.MINUTE
        if len(rows) != self.required or any(row.payload.start != expected + i * wire.MINUTE
                                             for i, row in enumerate(rows)):
            self.baseline_issue = f"Incomplete final 1m window ({len(rows)}/{self.required})"
        elif any(row.payload.volume_quality != "verified" for row in rows):
            self.baseline_issue = "Missing or unverified quote volume in the final window"
        elif median(row.payload.quote_volume for row in rows[:-1]) <= 0:
            self.baseline_issue = "Prior median quote volume is zero"
        else:
            self.baseline_issue = None

    def baseline_ready(self, now):
        return (self.connection == "connected" and self.baseline_issue is None
                and bool(self.window) and now - self.window[-1].payload.end <= FINAL_TTL)

    def health(self, now):
        detail = self.connection_detail
        if self.connection != "connected":
            status = self.connection if self.connection in ("not_started", "offline") else "degraded"
        elif not self.book_confirmed or now - (self.book.source_at or self.book.ingested_at) > BOOK_TTL:
            status, detail = "degraded", f"Awaiting a fresh two-sided {self.symbol} book"
        elif self.baseline_issue:
            status, detail = "degraded", self.baseline_issue
        elif not self.baseline_ready(now):
            status, detail = "degraded", "Latest final candle overdue"
        else:
            status, detail = "healthy", f"Connected. {self.required} contiguous final 1m candles and fresh {self.symbol} book."
        last = self.last_update
        return SourceHealth(source="phoenix", status=status, detail=detail,
                            last_received_at=last.ingested_at if last else None,
                            last_source_at=last.source_at if last else None)

    def latest(self, now):
        result = []
        candle = self.last_final
        for row in (self.book, candle, self.mark):
            if row is None:
                continue
            reason = row.quality_reason
            quality = row.quality
            reference = row.source_at or row.ingested_at
            ttl = FINAL_TTL
            if row is self.book:
                ttl = BOOK_TTL
                if not self.book_confirmed:
                    quality, reason = "degraded", "Awaiting a resynchronized book"
            if row is candle:
                reference = row.payload.end
            if self.connection != "connected":
                quality, reason = "degraded", "Phoenix connection unavailable"
            if now - reference > ttl:
                quality, reason = "stale", "Observation exceeded its freshness limit"
            result.append(row.model_copy(update={"quality": quality, "quality_reason": reason,
                                                 "assessed_at": max(now, row.ingested_at)}))
        return result

    async def fetch_window(self, http, end):
        end_ms = int(end.timestamp()) * 1000
        start_ms = end_ms - 60_000 * self.required
        rows = []
        # Phoenix caps each page at 10,000 bars. Use disjoint, half-open ranges.
        for lower in range(start_ms, end_ms, 10_000 * 60_000):
            upper = min(lower + 10_000 * 60_000, end_ms)
            response = await http.get(f"/candles_v2/{self.symbol}", params={
                "timeframe": "1m", "from": lower, "to": upper, "includePartial": "false",
                "limit": (upper - lower) // 60_000,
            })
            received = utcnow()
            response.raise_for_status()
            rows.extend(wire.candles(response.json(), lower, upper, received, self.symbol))
        canonical = await asyncio.to_thread(self.registry.save_phoenix_window, rows)
        self.apply_window(canonical, end)
        if self.on_window:
            now = utcnow()
            self.on_window(canonical, now, healthy=self.baseline_ready(now))

    async def reconcile(self, http, rollover):
        retry = 1
        while True:
            rollover.clear()
            end = utcnow().replace(second=0, microsecond=0)
            try:
                await self.fetch_window(http, end)
                retry = 1
            except (httpx.HTTPError, ValueError, TypeError, KeyError, OSError, OverflowError, sqlite3.Error) as exc:
                if self.on_disconnect:
                    self.on_disconnect()
                self.baseline_issue = f"Final candle reconciliation failed: {str(exc)[:160]}"
                LOG.warning("Phoenix %s: %s", self.symbol, self.baseline_issue)
                await asyncio.sleep(retry)
                retry = min(30, retry * 2)
                continue
            try:
                response = await http.get(f"/market/{self.symbol}/mark-price")
                received = utcnow()
                response.raise_for_status()
                row = wire.mark(response.json(), received, self.symbol)
                if self.mark is None or row.source_slot > self.mark.source_slot:
                    self.mark = row
                    self.record(row)
                    if self.on_observation:
                        self.on_observation(row, utcnow())
            except (httpx.HTTPError, KeyError, TypeError, ValueError) as exc:
                LOG.warning("Phoenix %s optional mark unavailable: %s", self.symbol, exc)
            # The local timer also closes quiet minutes with no WS candle traffic.
            delay = max(1, (end + wire.MINUTE - utcnow()).total_seconds() + 1)
            if self.baseline_issue:
                delay = min(5, delay)
            try:
                await asyncio.wait_for(rollover.wait(), delay)
            except TimeoutError:
                pass

    async def subscribe(self, ws, *, operation="subscribe"):
        for subscription in (
            {"channel": "orderbook", "symbol": self.symbol, "bypassExecutionBand": False},
            {"channel": "candles", "symbol": self.symbol, "timeframe": "1m"},
        ):
            await ws.send(json.dumps({"type": operation, "subscription": subscription}))

    def consume(self, msg, received, rollover):
        if msg.get("symbol") != self.symbol:
            return False
        try:
            if msg.get("channel") == "orderbook":
                row = wire.orderbook(msg, received, self.symbol)
                if received - (row.source_at or received) <= BOOK_TTL:
                    return self.accept_book(row)
            elif msg.get("channel") == "candle" and msg.get("timeframe") == "1m":
                # WS candles are provisional. A new bucket only wakes REST reconciliation.
                bucket = wire.integer(msg["candle"]["time"])
                if bucket % 60 == 0 and bucket <= received.timestamp():
                    if self.last_bucket is not None and bucket > self.last_bucket:
                        rollover.set()
                    self.last_bucket = max(self.last_bucket or 0, bucket)
        except (KeyError, ValueError, TypeError, OverflowError, OSError):
            if msg.get("channel") == "orderbook":
                self.book_confirmed = False
        return False

    async def stream(self, ws, rollover, peers=None):
        targets = peers if peers is not None else {self.symbol: (self, rollover)}
        loop = asyncio.get_running_loop()
        deadlines = dict.fromkeys(targets, loop.time() + BOOK_TIMEOUT)
        while True:
            remaining = min(deadlines.values()) - loop.time()
            try:
                raw = await asyncio.wait_for(ws.recv(), max(.001, remaining))
            except TimeoutError:
                raw = None
            if raw is not None:
                received = utcnow()
                try:
                    msg = json.loads(raw)
                except (json.JSONDecodeError, UnicodeError):
                    msg = None
                symbol = msg.get("symbol") if isinstance(msg, dict) else None
                target = targets.get(symbol) if isinstance(symbol, str) else None
                if target and target[0].connection == "connected" and target[0].consume(msg, received, target[1]):
                    deadlines[target[0].symbol] = loop.time() + BOOK_TIMEOUT
                if peers is None and isinstance(msg, dict) and (msg.get("channel") == "error" or msg.get("type") == "subscriptionError"
                        or (msg.get("channel") == "subscriptionStatus" and msg.get("status") != "subscribed")):
                    raise ValueError("Phoenix rejected a subscription")
            overdue = [symbol for symbol, deadline in deadlines.items() if loop.time() >= deadline]
            if (peers is None and overdue) or (len(overdue) == len(targets) and raw is None):
                raise TimeoutError(f"No advancing fresh Phoenix {self.symbol} book")
            for symbol in overdue:
                feed, _ = targets[symbol]
                if feed.connection == "connected":
                    feed.book_confirmed = False
                    # Resnapshot only the stalled subscription, leaving other symbols untouched.
                    await feed.subscribe(ws, operation="unsubscribe")
                    await feed.subscribe(ws)
                deadlines[symbol] = loop.time() + BOOK_TIMEOUT

    async def register(self, markets):
        market = wire.discover(markets, self.symbol)
        await asyncio.to_thread(self.registry.upsert, market)

    async def reconcile_feed(self, http, ws, rollover):
        while self.connection != "connected":
            await asyncio.sleep(10)
            try:
                response = await http.get("/view/exchange/markets")
                response.raise_for_status()
                await self.register(response.json())
            except (httpx.HTTPError, ValueError, TypeError, KeyError, sqlite3.Error) as exc:
                self.connection_detail = f"Discovery unavailable: {str(exc)[:160]}"
            else:
                await self.start_feed(ws)
        await self.reconcile(http, rollover)

    async def start_feed(self, ws):
        await self.subscribe(ws)
        self.connection = "connected"
        self.mark = None
        self.connection_detail = None
        self.baseline_issue = "Resynchronizing finalized candles"
        self.last_bucket = None

    async def session(self, http, feeds=None):
        response = await http.get("/view/exchange/markets")
        response.raise_for_status()
        markets = response.json()
        targets = {feed.symbol: (feed, asyncio.Event()) for feed in feeds or (self,)}
        async with connect(WS, open_timeout=10, close_timeout=2, ping_interval=15, ping_timeout=10) as ws:
            for feed, _ in targets.values():
                try:
                    await feed.register(markets)
                except (ValueError, TypeError, KeyError, sqlite3.Error) as exc:
                    if not feeds:
                        raise
                    feed.connection_detail = f"Discovery unavailable: {str(exc)[:160]}"
                else:
                    await feed.start_feed(ws)
            async with asyncio.TaskGroup() as tasks:
                for feed, rollover in targets.values():
                    tasks.create_task(feed.reconcile_feed(http, ws, rollover))
                tasks.create_task(self.stream(ws, targets[self.symbol][1], targets if feeds else None))

    async def run(self, feeds=None):
        delay = 1
        instruments = feeds or (self,)
        async with httpx.AsyncClient(base_url=REST, timeout=10) as http:
            while True:
                for feed in instruments:
                    feed.connection = "connecting"
                    feed.baseline_issue = "Resynchronizing finalized candles"
                    feed.connection_detail = f"Discovering {feed.symbol} and subscribing"
                started = asyncio.get_running_loop().time()
                try:
                    if feeds:
                        await self.session(http, feeds)
                    else:
                        await self.session(http)
                except Exception as exc:
                    if isinstance(exc, ExceptionGroup):
                        exc = exc.exceptions[0]
                    for feed in instruments:
                        feed.connection_detail = f"Reconnecting after {type(exc).__name__}: {str(exc)[:160]}"
                    LOG.warning("Phoenix: %s", self.connection_detail)
                finally:
                    for feed in instruments:
                        feed.book_confirmed = False
                        feed.connection = "offline"
                        if feed.on_disconnect:
                            feed.on_disconnect()
                if asyncio.get_running_loop().time() - started >= 60 and self.baseline_issue is None:
                    delay = 1
                await asyncio.sleep(delay + random.uniform(0, delay / 4))
                delay = min(30, delay * 2)
