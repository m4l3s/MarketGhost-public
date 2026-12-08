"""Coordinate Jupiter discovery and Polymarket books for daily brackets and reviewed contracts."""
import asyncio
from contextlib import suppress
from dataclasses import replace
from datetime import timedelta
import logging
import sqlite3

import httpx

from backend.adapters import jupiter
from backend.adapters.phoenix_wire import MARKET as PHOENIX_SOL, market_id as phoenix_id
from backend.adapters.polymarket import Books, now_utc, quote_observation
from backend.core.models import MarketRelationship, SourceHealth

LOG = logging.getLogger(__name__)
DISCOVERY_INTERVAL = timedelta(seconds=45)
CURATED_INTERVAL = timedelta(seconds=90)


class PredictionFeed:
    def __init__(self, registry, limit, ttl, reference, curated=(), *, mirror_jupiter_books=True):
        self.registry = registry
        self.limit = limit
        self.mirror_jupiter_books = mirror_jupiter_books
        self.ttl = ttl
        self.reference = reference
        self.curated = tuple(curated)
        self.reviewed = {}
        self.curated_errors = {}
        self.phoenix_markets = set()
        self.catalog = []
        self.active = []
        self.books = None
        self.stream = None
        self.quotes = {}
        self.quote_attempts = {}
        self.discovered_at = None
        self.last_quote_at = None
        self.error = None
        self.phoenix_listed = False
        self.on_quote = None
        self.on_observation = None
        self.on_disconnect = None

    async def watch(self, selected):
        old_key = {(c.market.id, c.token) for c in self.active}
        new_key = {(c.market.id, c.token) for c in selected}
        self.active = selected
        if old_key != new_key:
            kept = {market_id for market_id, _ in old_key & new_key}
            self.quotes = {k: v for k, v in self.quotes.items() if k in kept}
            self.quote_attempts = {k: v for k, v in self.quote_attempts.items() if k in kept}
        deadlines = {item.token: checked + 2 * CURATED_INTERVAL for item, checked in self.reviewed.values()}
        if self.books:
            self.books.set_candidates(selected, now_utc(), deadlines)
        elif selected:
            self.books = Books(selected, self.ttl, deadlines)
            self.books.on_quote = self.on_quote
            self.books.on_disconnect = self.on_disconnect
        if selected and (not self.stream or self.stream.done()):
            if self.stream:
                await self.stream
            self.stream = asyncio.create_task(self.books.run())

    async def stop_stream(self):
        if self.stream:
            self.stream.cancel()
            with suppress(asyncio.CancelledError):
                await self.stream
            self.stream = None

    async def refresh(self, adapter, now):
        catalog = {c.market.id: c for c in await adapter.discover(now)}
        received = now_utc()
        markets = [c.market.model_copy(update={"rules": c.market.rules.model_copy(update={"known_at": received})})
                   for c in catalog.values() if received < c.market.expires_at]
        markets = await asyncio.to_thread(self.registry.upsert_predictions, markets)
        self.catalog = [replace(catalog[m.id], market=m) for m in markets]
        self.discovered_at = now_utc()
        self.error = None

    async def refresh_curated(self, adapter):
        for review in self.curated:
            key = review.listing_id
            if now_utc() >= review.cutoff:
                self.reviewed.pop(key, None)
                self.curated_errors.pop(key, None)
                continue
            try:
                candidate = await adapter.curated(review)
                if candidate is None:
                    self.reviewed.pop(key, None)
                    self.curated_errors[key] = f"{key} did not match the reviewed open contract"
                    continue
                saved, = await asyncio.to_thread(self.registry.upsert_predictions, [candidate.market])
                self.reviewed[key] = replace(candidate, market=saved), now_utc()
                self.curated_errors.pop(key, None)
            except httpx.HTTPError as exc:
                # A transient request failure gets a bounded lease. Explicit mismatch fails closed.
                if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code in (400, 403, 404, 410):
                    self.reviewed.pop(key, None)
                self.curated_errors[key] = f"{key} revalidation unavailable ({type(exc).__name__})"
            except (ValueError, TypeError, KeyError, OSError, OverflowError, sqlite3.Error) as exc:
                self.reviewed.pop(key, None)
                self.curated_errors[key] = f"{key} revalidation failed ({type(exc).__name__})"

    def selection(self, now):
        reviewed = [item for item, checked in self.reviewed.values()
                    if checked <= now < min(item.market.expires_at, checked + 2 * CURATED_INTERVAL)]
        token_ids = {c.token for c in reviewed}
        market_ids = {c.market.id for c in reviewed}
        daily = [c for c in self.catalog if c.token not in token_ids and c.market.id not in market_ids]
        return [*jupiter.select(daily, now, self.reference(now), self.limit), *reviewed]

    async def run(self):
        async with httpx.AsyncClient(base_url=jupiter.BASE, timeout=8) as http:
            adapter = jupiter.Jupiter(http)
            next_discovery = next_curated = now_utc()
            try:
                while True:
                    now = now_utc()
                    expired = any(c.market.expires_at <= now for c in self.active)
                    if now >= next_discovery or expired:
                        if expired:
                            await self.watch(self.selection(now))
                        try:
                            await self.refresh(adapter, now)
                            next_discovery = now_utc() + DISCOVERY_INTERVAL
                        except (httpx.HTTPError, ValueError, TypeError, KeyError, sqlite3.Error) as exc:
                            self.error = f"Jupiter discovery failed ({type(exc).__name__})"
                            next_discovery = now_utc() + timedelta(seconds=15)
                            LOG.warning("%s: %s", self.error, exc)
                        if self.discovered_at is None or now_utc() - self.discovered_at > 3 * DISCOVERY_INTERVAL:
                            self.catalog = []
                        await self.watch(self.selection(now_utc()))
                    if self.curated and now_utc() >= next_curated:
                        await self.refresh_curated(adapter)
                        next_curated = now_utc() + CURATED_INTERVAL
                        await self.watch(self.selection(now_utc()))
                    elif any(now_utc() >= checked + 2 * CURATED_INTERVAL for _, checked in self.reviewed.values()):
                        self.reviewed = {key: (item, checked) for key, (item, checked) in self.reviewed.items()
                                         if now_utc() < checked + 2 * CURATED_INTERVAL}
                        await self.watch(self.selection(now_utc()))
                    self.phoenix_listed = (await asyncio.to_thread(self.registry.get, PHOENIX_SOL)) is not None
                    for review in self.curated:
                        perp = phoenix_id(review.phoenix_symbol)
                        if perp not in self.phoenix_markets and await asyncio.to_thread(self.registry.get, perp):
                            self.phoenix_markets.add(perp)
                    quote_now = now_utc()
                    quote_watchlist = self.active if self.mirror_jupiter_books else ()
                    needs_quote = [c for c in quote_watchlist if quote_now < c.market.expires_at and
                                   (c.market.id not in self.quote_attempts or
                                    quote_now - self.quote_attempts[c.market.id] >= self.ttl / 2)]
                    if needs_quote:
                        item = min(needs_quote, key=lambda c: self.quote_attempts[c.market.id].timestamp()
                                   if c.market.id in self.quote_attempts else 0)
                        self.quote_attempts[item.market.id] = quote_now
                        try:
                            payload = await adapter.quote(item)
                            received = now_utc()
                            self.quotes[item.market.id] = quote_observation(item.market.id, "jupiter", payload, received)
                            self.last_quote_at = received
                            if self.on_observation:
                                self.on_observation(self.quotes[item.market.id], received)
                        except (httpx.HTTPError, ValueError, TypeError, KeyError, OverflowError) as exc:
                            LOG.info("Jupiter quote unavailable: %s", exc)
                            previous = self.quotes.get(item.market.id)
                            if previous:
                                self.quotes[item.market.id] = previous.model_copy(update={
                                    "quality": "degraded", "quality_reason": "Jupiter quote refresh failed",
                                })
                    await asyncio.sleep(2)
            finally:
                await self.stop_stream()

    def active_at(self, item, now):
        return (now < item.market.expires_at and
                (not self.books or now < self.books.cutoff(item.token, item.market)))

    def latest(self, market_id, now):
        item = next((c for c in self.active if c.market.id == market_id and self.active_at(c, now)), None)
        if not item:
            return []
        result = []
        row = self.quotes.get(market_id)
        if row:
            update = {"assessed_at": now}
            if now - row.ingested_at > self.ttl:
                update.update(quality="stale", quality_reason="Jupiter book exceeded receipt freshness limit")
            result.append(row.model_copy(update=update))
        row = self.books.observation(item.token, now) if self.books else None
        if row:
            result.append(row)
        return result

    def relationships(self, market_id, now):
        edges = []
        daily_valid = (self.phoenix_listed and self.discovered_at is not None
                       and now - self.discovered_at <= 3 * DISCOVERY_INTERVAL)
        configurations = {review.listing_id: review for review in self.curated}
        for item in self.active:
            market = item.market
            rules = market.rules
            if not rules.visible_at(now):
                continue
            listing_id = market.listings[0].instrument_id
            review = configurations.get(listing_id)
            if review:
                perp = phoenix_id(review.phoenix_symbol)
                confirmation = self.books.confirmed.get(item.token) if self.books else None
                checked = self.reviewed.get(listing_id)
                if (market_id not in (perp, market.id) or perp not in self.phoenix_markets
                        or confirmation is None or confirmation > now or checked is None
                        or now >= checked[1] + 2 * CURATED_INTERVAL or now < review.reviewed_at):
                    continue
                id_suffix = f":{perp}"
                edges.append(MarketRelationship(
                    id=f"{market.id}{id_suffix}",
                    version_id=f"{rules.version_id}{id_suffix}:{review.reviewed_at.isoformat()}",
                    market_a=perp, market_b=market.id, relevance=review.relevance, rationale=review.rationale,
                    known_at=review.reviewed_at, effective_from=review.reviewed_at, effective_until=market.expires_at,
                ))
            elif daily_valid and market_id in (PHOENIX_SOL, market.id):
                edges.append(MarketRelationship(
                    id=f"{market.id}:phoenix-sol", version_id=f"{rules.version_id}:phoenix-sol",
                    market_a=PHOENIX_SOL, market_b=market.id, relevance="underlying_exposure",
                    rationale="Phoenix SOL perpetual provides SOL price context. The bracket settles on the Binance SOL/USDT spot close.",
                    known_at=rules.known_at, effective_from=rules.effective_from, effective_until=rules.effective_until,
                ))
        return edges

    def health(self, now):
        active = [c for c in self.active if self.active_at(c, now)]
        fresh = sum(any(o.source == "jupiter" and o.quality == "fresh" for o in self.latest(c.market.id, now))
                    for c in active)
        status = "offline" if self.discovered_at is None and self.error else "degraded"
        expected = {review.listing_id for review in self.curated if now < review.cutoff}
        curated = sum(c.market.listings[0].instrument_id in expected for c in active)
        errors = [*([self.error] if self.error else []),
                  *(reason for key, reason in self.curated_errors.items() if key in expected)]
        metadata_fresh = self.discovered_at is not None and now - self.discovered_at <= 3 * DISCOVERY_INTERVAL
        ready = fresh == len(active) if self.mirror_jupiter_books else metadata_fresh
        if active and ready and curated == len(expected) and not errors:
            status = "healthy"
        detail = f"Verified active brackets {len(active) - curated}. Verified curated contracts {curated}."
        if self.mirror_jupiter_books:
            detail += f" Fresh two-sided books {fresh}."
        else:
            detail += " Live books come from Polymarket."
            if not metadata_fresh:
                detail += " Awaiting fresh SOL bracket discovery."
        if errors:
            detail += " " + ". ".join(errors) + "."
        elif curated < len(expected):
            detail += " Awaiting curated contract verification."
        jupiter_health = SourceHealth(
            source="jupiter", status=status, last_source_at=None,
            last_received_at=max((stamp for stamp in (
                self.discovered_at, self.last_quote_at, *(checked for _, checked in self.reviewed.values()),
            ) if stamp is not None), default=None),
            detail=detail,
        )
        poly_health = self.books.health(now) if self.books else SourceHealth(
            source="polymarket", status="offline", last_source_at=None, last_received_at=None,
            detail="Waiting for a verified SOL bracket",
        )
        return jupiter_health, poly_health
