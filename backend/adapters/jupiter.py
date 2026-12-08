"""Keyless Jupiter Prediction discovery and quote normalization."""
import asyncio
from dataclasses import dataclass
from datetime import UTC, date, datetime
from email.utils import parsedate_to_datetime
from hashlib import sha256
from math import isfinite
import json
import logging
import re
from zoneinfo import ZoneInfo

import httpx

from backend.core.models import ContractRules, Market, OrderbookQuote, VenueListing

BASE = "https://api.jup.ag/prediction/v1"
ET = ZoneInfo("America/New_York")
DAILY = re.compile(r"solana-price-on-([a-z]+)-(\d{1,2})-(\d{4})")
BRACKET = re.compile(r"(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)")
TAIL = re.compile(r"([<>])\s*(\d+(?:\.\d+)?)")
BINANCE_URL = "https://www.binance.com/en/trade/SOL_USDT"
LOG = logging.getLogger(__name__)


@dataclass(frozen=True)
class Candidate:
    market: Market
    event_id: str
    volume: float | None  # raw Jupiter market volume; distinct from USD liquidity

    @property
    def token(self):
        return self.market.listings[1].yes_token_id


def daily(event):
    meta = event["metadata"]
    if event.get("isActive") is not True:
        return None
    match = DAILY.fullmatch(meta["slug"])
    if not match:
        return None
    month, day, year = match.groups()
    calendar_date = date(int(year), datetime.strptime(month, "%B").month, int(day))
    title = f"Solana price on {month} {day}?"
    if meta["title"].casefold() != title.casefold():
        return None
    return datetime(calendar_date.year, calendar_date.month, calendar_date.day, 12, tzinfo=ET).astimezone(UTC)


def parse_market(event, row, now):
    settlement = daily(event)
    bounds = BRACKET.fullmatch(row["title"])
    tail = TAIL.fullmatch(row["title"])
    if not settlement or not (bounds or tail) or row["status"] != "open" or row["result"] is not None:
        return None
    if row["provider"] != "polymarket" or row.get("eventId", event["eventId"]) != event["eventId"]:
        return None
    opens = datetime.fromtimestamp(row["openTime"], UTC)
    expires = min(settlement, datetime.fromtimestamp(row["closeTime"], UTC))
    if not opens <= now < expires:
        return None
    primary = row["rulesPrimary"]
    secondary = row.get("rulesSecondary") or ""
    # Narrowly recognize the verified rule template. Unknown variants stay inactive.
    required = (
        'resolve according to the final "close" price of the binance 1 minute candle for sol/usdt',
        "closing at 12:00 in the et timezone (noon)",
        "date specified in the title",
        "the resolution source for this market is binance",
        BINANCE_URL.lower(),
        "falls exactly between two brackets, then this market will resolve to the higher range bracket",
    )
    if secondary.strip() or not all(part in " ".join(primary.lower().split()) for part in required):
        return None
    outcomes, tokens = row["outcomes"], row["clobTokenIds"]
    if isinstance(tokens, str):
        tokens = json.loads(tokens)
    if (len(outcomes) != 2 or sorted(outcomes) != ["No", "Yes"] or len(tokens) != 2
            or len(set(tokens)) != 2 or any(not isinstance(t, str) or not t.isascii() or not t.isdecimal()
                                            for t in tokens)):
        return None
    condition = row["conditionId"].lower()
    if not re.fullmatch(r"0x[0-9a-f]{64}", condition):
        return None
    if bounds:
        lower, upper = map(float, bounds.groups())
    else:
        direction, price = tail.groups()
        lower, upper = (float(price), None) if direction == ">" else (None, float(price))
    slug = event["metadata"]["slug"]
    jupiter_id = row["marketId"]
    if not re.fullmatch(r"POLY-\d+", jupiter_id) or not re.fullmatch(r"POLY-\d+", event["eventId"]):
        return None
    rule_url = f"https://jup.ag/prediction/{event['eventId']}"
    identity = f"polymarket:{condition}"
    revision = sha256(repr((primary, settlement, expires, lower, upper)).encode()).hexdigest()[:16]
    token = tokens[outcomes.index("Yes")]
    rules = ContractRules(version_id=f"{identity}:rules:{revision}", known_at=now, effective_from=opens,
                          effective_until=expires, text=primary, source_url=rule_url,
                          settlement_venue="Binance spot", settlement_instrument="SOLUSDT", settlement_at=settlement,
                          lower_inclusive=lower, upper_exclusive=upper, boundary_unit="usdt_per_base")
    market = Market(id=identity, name=f"{event['metadata']['title']} · {row['title']}", kind="prediction", asset="SOL",
                    status="open", expires_at=expires, rules=rules, listings=[
                        VenueListing(source="jupiter", instrument_id=jupiter_id, yes_token_id=token, url=rule_url),
                        VenueListing(source="polymarket", instrument_id=condition, yes_token_id=token,
                                     url=f"https://polymarket.com/event/{slug}"),
                    ])
    return Candidate(market, event["eventId"], (row.get("pricing") or {}).get("volume"))


def parse_curated(event, review, now):
    if (event["eventId"] != review.event_id or event.get("isActive") is not True
            or event["metadata"]["slug"] != review.slug or not review.reviewed_at <= now < review.cutoff):
        return None
    matches = [row for row in event["markets"] if row["marketId"] == review.listing_id]
    if len(matches) != 1:
        return None
    row = matches[0]
    opens = datetime.fromtimestamp(row["openTime"], UTC)
    listing_close = datetime.fromtimestamp(row["closeTime"], UTC)
    expires = review.cutoff
    if (row["provider"] != "polymarket" or row.get("eventId", review.event_id) != review.event_id
            or row["status"] != "open" or row["result"] is not None
            or not opens <= now < expires or listing_close != (review.listing_close_at or expires)
            or (review.outcome_title is not None and row["title"] != review.outcome_title)
            or row["conditionId"].lower() != review.condition):
        return None
    outcomes, tokens = row["outcomes"], row["clobTokenIds"]
    if isinstance(tokens, str):
        tokens = json.loads(tokens)
    if (sorted(outcomes) != ["No", "Yes"] or len(tokens) != 2 or len(set(tokens)) != 2
            or any(not isinstance(t, str) or not t.isascii() or not t.isdecimal() for t in tokens)
            or tokens[outcomes.index("Yes")] != review.yes_token):
        return None
    primary = row["rulesPrimary"]
    checksum = sha256(" ".join(primary.split()).encode()).hexdigest()
    if checksum != review.rule_sha256 or (row.get("rulesSecondary") or "").strip():
        return None
    identity = f"polymarket:{review.condition}"
    version = (checksum, opens, expires, review.settlement_venue, review.settlement_instrument)
    if review.settlement_at:
        version += (review.settlement_at, listing_close)
    revision = sha256(repr(version).encode()).hexdigest()[:16]
    rule_url = f"https://jup.ag/prediction/{review.event_id}"
    rules = ContractRules(
        version_id=f"{identity}:rules:{revision}", known_at=now, effective_from=opens, effective_until=expires,
        text=primary, source_url=rule_url, settlement_venue=review.settlement_venue,
        settlement_instrument=review.settlement_instrument, settlement_at=review.settlement_at,
        lower_inclusive=None, upper_exclusive=None, boundary_unit=None,
    )
    title = event["metadata"]["title"]
    if review.outcome_title and review.outcome_title != title:
        title = f"{title} · {review.outcome_title}"
    market = Market(id=identity, name=title, kind="prediction", asset=review.asset, status="open",
                    expires_at=expires, rules=rules, listings=[
                        VenueListing(source="jupiter", instrument_id=review.listing_id,
                                     yes_token_id=review.yes_token, url=rule_url),
                        VenueListing(source="polymarket", instrument_id=review.condition, yes_token_id=review.yes_token,
                                     url=f"https://polymarket.com/event/{review.slug}"),
                    ])
    return Candidate(market, review.event_id, (row.get("pricing") or {}).get("volume"))


def select(catalog, now, reference, limit):
    def rank(candidate):
        low, high = candidate.market.rules.lower_inclusive, candidate.market.rules.upper_exclusive
        lower = low if low is not None else float("-inf")
        upper = high if high is not None else float("inf")
        inside = reference is not None and lower <= reference < upper
        distance = max(lower - reference, reference - upper, 0) if reference is not None else 0
        return candidate.market.expires_at, not inside, distance, lower, candidate.market.id

    chosen, tokens = [], set()
    for candidate in sorted(catalog, key=rank):
        if len(chosen) >= limit:
            break
        if candidate.market.expires_at > now and candidate.token not in tokens:
            chosen.append(candidate)
            tokens.add(candidate.token)
    return chosen


def quote_from_ladders(body, liquidity=None):
    def top(levels):
        valid = []
        for raw_price, raw_size in levels:
            price, size = float(raw_price), float(raw_size)
            if not 0 <= price <= 1 or not isfinite(size) or size < 0:
                raise ValueError("Invalid Jupiter book level")
            if size:
                valid.append((price, size))
        return max(valid, default=(None, None), key=lambda level: level[0])

    bid, bid_size = top(body["yes_dollars"])
    no_bid, ask_size = top(body["no_dollars"])
    ask = round(1 - no_bid, 10) if no_bid is not None else None
    return OrderbookQuote(kind="orderbook_quote", unit="probability_0_1", size_unit="contracts",
                          bid=bid, ask=ask, bid_size=bid_size, ask_size=ask_size, reported_liquidity_usd=liquidity)


class Jupiter:
    def __init__(self, client, *, clock=None, sleep=asyncio.sleep):
        self.client = client
        self.clock = clock
        self.sleep = sleep
        self.lock = asyncio.Lock()
        self.next_request = 0.0
        self.cache = {}

    async def get(self, path, *, params=None, ttl=0):
        clock = self.clock or asyncio.get_running_loop().time
        key = (path, tuple(sorted((params or {}).items())))
        async with self.lock:
            cached = self.cache.get(key)
            if cached and cached[0] > clock():
                return cached[1]
            for attempt in range(3):
                await self.sleep(max(0, self.next_request - clock()))
                self.next_request = clock() + 2
                try:
                    response = await self.client.get(path, params=params)
                    if response.status_code == 429 or response.status_code >= 500:
                        value = response.headers.get("Retry-After", "0")
                        try:
                            retry_after = float(value)
                        except ValueError:
                            try:
                                retry_after = (parsedate_to_datetime(value) - datetime.now(UTC)).total_seconds()
                            except (TypeError, ValueError):
                                retry_after = 0
                        self.next_request = max(self.next_request, clock() + max(retry_after, 2 ** (attempt + 1)))
                    response.raise_for_status()
                except httpx.HTTPStatusError as exc:
                    if attempt == 2 or (exc.response.status_code != 429 and exc.response.status_code < 500):
                        raise
                except httpx.TransportError:
                    self.next_request = max(self.next_request, clock() + 2 ** (attempt + 1))
                    if attempt == 2:
                        raise
                else:
                    body = response.json()
                    self.cache = {k: v for k, v in self.cache.items() if v[0] > clock()}
                    if ttl:
                        self.cache[key] = (clock() + ttl, body)
                    return body

    async def discover(self, now):
        results = await self.get("/events/search", params={"query": "Solana price", "limit": 30}, ttl=30)
        candidates = []
        for stub in results["data"]:
            try:
                settlement = daily(stub)
                if settlement and settlement > now:
                    candidates.append((settlement, stub["eventId"]))
            except (KeyError, TypeError, ValueError):
                continue
        catalog = []
        for _, event_id in sorted(set(candidates))[:3]:
            event = await self.get(f"/events/{event_id}", ttl=30)
            if event["eventId"] != event_id:
                continue
            for row in event["markets"]:
                try:
                    item = parse_market(event, row, now)
                    if item:
                        catalog.append(item)
                except (KeyError, TypeError, ValueError, OSError, OverflowError):
                    LOG.debug("Skipping invalid Jupiter bracket in %s", event_id)
        return catalog

    async def curated(self, review):
        event = await self.get(f"/events/{review.event_id}", ttl=30)
        return parse_curated(event, review, datetime.now(UTC))

    async def quote(self, candidate):
        instrument = candidate.market.listings[0].instrument_id
        book = await self.get(f"/orderbook/{instrument}")
        return quote_from_ladders(book)
