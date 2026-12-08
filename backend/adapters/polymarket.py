"""Public YES-token snapshots and level updates."""
import asyncio
from collections import deque
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from hashlib import sha256
import json
import logging

from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

from backend.core.models import POLYMARKET_CLOCK_HOLD, MarketObservation, OrderbookQuote, SourceHealth

WS = "wss://ws-subscriptions-clob.polymarket.com/ws/market"
LOG = logging.getLogger(__name__)
PING_SECONDS = 9
PONG_TIMEOUT_SECONDS = 25
MAX_HELD_EVENTS = 4096


def now_utc():
    return datetime.now(UTC)


def quote_observation(market_id, source, quote, received, *, source_at=None, sequence=None, update_id=None, assessed=None):
    missing_side = quote.bid is None or quote.ask is None
    return MarketObservation(
        id=f"{market_id}:{source}:{received.isoformat()}:{update_id or sequence or ''}",
        market_id=market_id, source=source, source_at=source_at, source_sequence=sequence,
        ingested_at=received, available_at=max(received, source_at) if source_at else received,
        availability="actual_receipt", assessed_at=assessed or received,
        payload=quote, quality="degraded" if missing_side else "fresh",
        quality_reason="Only one side or no orders available" if missing_side else None,
    )


def level(row):
    price, size = Decimal(row["price"]), Decimal(row["size"])
    if not price.is_finite() or not size.is_finite() or not 0 <= price <= 1 or size < 0:
        raise ValueError("Invalid CLOB price or size")
    return price, size


class Books:
    def __init__(self, candidates, ttl, verified_until=None):
        self.candidates = {c.token: c.market for c in candidates}
        self.ttl = ttl
        self.verified_until = verified_until or {}
        self.latest = {}
        self.confirmed = {}
        self.selected_at = dict.fromkeys(self.candidates)
        self.synced = {}
        self.connected = False
        self.on_quote = None
        self.on_disconnect = None
        self.future_events = 0
        self.held_events = 0
        self.max_clock_ahead_ms = 0
        self.resnapshots = 0
        self.pongs = 0
        self.last_disconnect = None

    def cutoff(self, token, market):
        return min(market.expires_at, self.verified_until.get(token, market.expires_at))

    def forget(self, token, market):
        self.latest.pop(token, None)
        self.synced.pop(token, None)
        self.confirmed.pop(token, None)
        self.selected_at.pop(token, None)
        if self.on_disconnect:
            self.on_disconnect(market.id)

    def set_candidates(self, candidates, now, verified_until=None):
        selected = {c.token: c.market for c in candidates}
        for token, market in self.candidates.items():
            next_market = selected.get(token)
            if next_market and self.identity(next_market) == self.identity(market) and now < self.cutoff(token, market):
                continue
            self.forget(token, market)
        for token in selected:
            if token not in self.candidates or token not in self.selected_at:
                self.selected_at[token] = now
        self.candidates = selected
        self.verified_until = verified_until or {}

    @staticmethod
    def identity(market):
        return market.id, market.listings[1].instrument_id, market.rules.version_id

    def ingest(self, msg, received, *, assessed=None):
        assessed = assessed or received
        kind = msg.get("event_type")
        if kind == "book":
            changes = [(msg.get("asset_id"), None)]
        elif kind == "price_change":
            grouped = {}
            for change in msg["price_changes"]:
                grouped.setdefault(change.get("asset_id"), []).append(change)
            changes = grouped.items()
        else:
            return
        for token, updates in changes:
            market = self.candidates.get(token)
            if not market or assessed >= self.cutoff(token, market) or msg.get("market") != market.listings[1].instrument_id:
                continue
            selected = self.selected_at.get(token)
            if selected and received < selected:
                continue
            stamp = datetime.fromtimestamp(int(msg["timestamp"]) / 1000, UTC)
            if stamp > assessed or stamp - received > POLYMARKET_CLOCK_HOLD:
                self.future_events += 1
                ahead_ms = (stamp - received).total_seconds() * 1000
                self.max_clock_ahead_ms = max(self.max_clock_ahead_ms, ahead_ms)
                # An ignored delta can make the local depth inconsistent. Require a new snapshot.
                self.synced.pop(token, None)
                continue
            state = self.synced.get(token)
            previous = self.latest.get(token)
            if previous and stamp < previous.source_at:
                continue
            if not state and updates is not None:
                continue
            digest = sha256(json.dumps(updates if updates is not None else msg, sort_keys=True).encode()).hexdigest()
            seen = state[3] if state and stamp == state[0] else set()
            if digest in seen:
                continue
            if updates is None:
                # A repeated snapshot at the same timestamp cannot undo applied changes.
                if seen:
                    continue
                bids = {p: s for p, s in map(level, msg["bids"]) if s}
                asks = {p: s for p, s in map(level, msg["asks"]) if s}
            else:
                bids, asks = state[1].copy(), state[2].copy()
                for row in updates:
                    side = {"BUY": bids, "SELL": asks}[row["side"]]
                    price, size = level(row)
                    if size:
                        side[price] = size
                    else:
                        side.pop(price, None)
            bid, ask = max(bids, default=None), min(asks, default=None)
            quote = OrderbookQuote(kind="orderbook_quote", unit="probability_0_1", size_unit="contracts",
                                   bid=bid, ask=ask, bid_size=bids.get(bid), ask_size=asks.get(ask),
                                   reported_liquidity_usd=None)
            self.synced[token] = stamp, bids, asks, seen | {digest}
            if updates is None:
                self.confirmed.setdefault(token, assessed)
            self.latest[token] = quote_observation(market.id, "polymarket", quote, received,
                                                   source_at=stamp, sequence=msg.get("hash") if updates is None else None,
                                                   update_id=digest[:20], assessed=assessed)
            if self.on_quote:
                self.on_quote(self.observation(token, assessed), assessed)

    def observation(self, token, now):
        row = self.latest.get(token)
        if row is None:
            return None
        reason, quality = row.quality_reason, row.quality
        market = self.candidates[token]
        if now >= market.expires_at:
            quality, reason = "stale", "Prediction contract expired"
        elif now >= self.cutoff(token, market):
            quality, reason = "stale", "Curated contract verification expired"
        elif now - row.source_at > self.ttl:
            quality, reason = "stale", "Polymarket book exceeded freshness limit"
        elif not self.connected or token not in self.synced:
            quality, reason = "degraded", "Awaiting a new Polymarket book snapshot"
        return row.model_copy(update={"assessed_at": now, "quality": quality, "quality_reason": reason})

    def health(self, now):
        active = self.desired(now)
        observations = [self.observation(token, now) for token in active]
        fresh = sum(row is not None and row.quality == "fresh" for row in observations)
        last = max(self.latest.values(), key=lambda row: row.ingested_at, default=None)
        status = "offline"
        detail = "Waiting for Polymarket connection"
        if self.connected:
            status = "healthy" if active and fresh == len(active) else "degraded"
            detail = (f"Connected. Fresh two-sided YES books {fresh}/{len(active)}. "
                      f"Heartbeat replies {self.pongs}. Resnapshot requests {self.resnapshots}. "
                      f"Clock-ahead frames held {self.held_events}.")
        if self.future_events:
            detail += (f" Clock-ahead events discarded {self.future_events}"
                       f" (max {self.max_clock_ahead_ms:.0f} ms).")
        if self.last_disconnect:
            detail += f" Last disconnect: {self.last_disconnect}."
        return SourceHealth(source="polymarket", status=status, detail=detail,
                            last_source_at=last.source_at if last else None,
                            last_received_at=last.ingested_at if last else None)

    async def refresh_stale(self, ws, tokens, now, loop_time, requests):
        stale = [token for token in tokens
                 if (state := self.synced.get(token)) is None or now - state[0] > self.ttl]
        refresh = [token for token in stale
                   if loop_time - requests.get(token, float("-inf")) >= self.ttl.total_seconds()]
        if not refresh:
            return
        for token in refresh:
            self.synced.pop(token, None)
            requests[token] = loop_time
        self.resnapshots += len(refresh)
        # The transport remains live. Retain earlier observations for the detector comparison,
        # but publish no fresh current book for these tokens until a new snapshot arrives.
        await ws.send(json.dumps({"assets_ids": refresh, "operation": "unsubscribe"}))
        await ws.send(json.dumps({"assets_ids": refresh, "operation": "subscribe"}))

    async def update_subscriptions(self, ws, tokens, desired, requests, loop_time):
        removed = sorted(tokens.keys() - desired.keys())
        added = sorted(desired.keys() - tokens.keys())
        changed = sorted(token for token in tokens.keys() & desired.keys() if tokens[token] != desired[token])
        if removed or changed:
            await ws.send(json.dumps({"assets_ids": removed + changed, "operation": "unsubscribe"}))
            for token in removed + changed:
                requests.pop(token, None)
            for token in removed:
                # A listing can expire while its Jupiter refresh is still waiting.
                if token in self.candidates and token in self.selected_at:
                    self.forget(token, self.candidates[token])
        if added or changed:
            await ws.send(json.dumps({"assets_ids": added + changed, "operation": "subscribe"}))
            for token in added + changed:
                requests[token] = loop_time

    def desired(self, now):
        return {token: self.identity(market) for token, market in self.candidates.items()
                if now < self.cutoff(token, market)}

    async def session(self, ws):
        tokens = self.desired(now_utc())
        if not tokens:
            return
        await ws.send(json.dumps({"type": "market", "assets_ids": sorted(tokens), "initial_dump": True}))
        self.connected = True
        started = asyncio.get_running_loop().time()
        last_pong = started
        ping_at = started + PING_SECONDS
        requests = {}
        pending = deque()
        while True:
            loop_time = asyncio.get_running_loop().time()
            now = now_utc()
            desired = self.desired(now)
            if not desired:
                return
            if tokens != desired:
                await self.update_subscriptions(ws, tokens, desired, requests, loop_time)
                tokens = desired
            while pending and pending[0][0] <= now:
                _, message, received = pending.popleft()
                self.ingest(message, received, assessed=now)
            if loop_time - last_pong >= PONG_TIMEOUT_SECONDS:
                raise TimeoutError("Polymarket application PONG overdue")
            if loop_time >= ping_at:
                await ws.send("PING")
                ping_at = loop_time + PING_SECONDS
            if loop_time - started >= self.ttl.total_seconds():
                await self.refresh_stale(ws, tokens, now, loop_time, requests)
            timeout = min(2, max(.001, ping_at - loop_time))
            if pending:
                timeout = min(timeout, max(.001, (pending[0][0] - now).total_seconds()))
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=timeout)
            except TimeoutError:
                continue
            received = now_utc()
            if raw in ("PONG", b"PONG"):
                last_pong = asyncio.get_running_loop().time()
                self.pongs += 1
                continue
            if raw in ("PING", b"PING"):
                await ws.send("PONG")
                continue
            events = json.loads(raw)
            for msg in events if isinstance(events, list) else [events]:
                if not isinstance(msg, dict) or msg.get("event_type") not in ("book", "price_change"):
                    continue
                stamp = datetime.fromtimestamp(int(msg["timestamp"]) / 1000, UTC)
                ready_at = received
                if timedelta(0) < stamp - received <= POLYMARKET_CLOCK_HOLD:
                    ready_at = stamp
                    self.held_events += 1
                # Retain wire order for snapshots and deltas, while processing PONG immediately.
                if len(pending) >= MAX_HELD_EVENTS:
                    raise ValueError("Polymarket clock hold queue exceeded its bound")
                pending.append((ready_at, msg, received))

    async def run(self):
        delay = 1
        while self.desired(now_utc()):
            started = asyncio.get_running_loop().time()
            try:
                async with connect(WS, open_timeout=10, close_timeout=2, ping_interval=None) as ws:
                    await self.session(ws)
                    self.last_disconnect = "watchlist expiry"
            except (WebSocketException, OSError, TimeoutError, TypeError, KeyError, ValueError, InvalidOperation, OverflowError) as exc:
                self.last_disconnect = f"{type(exc).__name__}: {exc}"[:180]
                LOG.info("Resynchronizing Polymarket YES books: %s", self.last_disconnect)
            finally:
                self.connected = False
                self.synced.clear()
                if self.on_disconnect:
                    for market in self.candidates.values():
                        self.on_disconnect(market.id)
            if asyncio.get_running_loop().time() - started >= self.ttl.total_seconds():
                delay = 1
            await asyncio.sleep(delay)
            delay = min(30, 2 * delay)
