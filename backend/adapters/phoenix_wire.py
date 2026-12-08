"""Verified fields from Phoenix perpetual discovery, candles_v2, mark-price and orderbook."""
from datetime import UTC, datetime, timedelta
from math import isfinite

from backend.core.models import FinalCandle, Market, MarketObservation, OrderbookQuote, PricePoint, VenueListing

def market_id(symbol):
    return f"phoenix:{symbol.lower()}-perp"


MARKET = market_id("SOL")
MINUTE = timedelta(minutes=1)


def discover(rows: list[dict], symbol="SOL") -> Market:
    matches = [row for row in rows if row.get("symbol") == symbol]
    if len(matches) != 1 or matches[0]["marketStatus"] != "active" or not matches[0]["marketPubkey"]:
        raise ValueError(f"Active {symbol} perpetual missing or ambiguous in Phoenix market registry")
    listing = VenueListing(source="phoenix", instrument_id=matches[0]["marketPubkey"],
                           url=f"https://www.phoenix.trade/markets/{symbol}", yes_token_id=None)
    return Market(id=market_id(symbol), name=f"Phoenix {symbol} perpetual", kind="perpetual", asset=symbol, status="open",
                  expires_at=None, listings=[listing], rules=None)


def observation(key, payload, received, source_at=None, slot=None, sequence=None, reason=None, *, symbol="SOL"):
    return MarketObservation(id=f"{market_id(symbol)}:{key}", market_id=market_id(symbol), source="phoenix", source_at=source_at,
                             source_slot=slot, source_sequence=sequence, ingested_at=received,
                             availability="actual_receipt", available_at=received, assessed_at=received,
                             quality="degraded" if reason else "fresh", quality_reason=reason, payload=payload)


def integer(value):
    if type(value) is not int or value < 0:
        raise ValueError("Expected a nonnegative integer")
    return value


def number(value):
    if type(value) not in (int, float) or not isfinite(value):
        raise ValueError("Expected a finite Phoenix number")
    return value


def candles(body, start_ms, end_ms, received, symbol="SOL"):
    if body["symbol"] != symbol or body["timeframe"] != "1m" or body["page"]["hasMore"] is not False:
        raise ValueError("Unexpected symbol, timeframe or incomplete Phoenix candle page")
    result = {}
    for row in body["bars"]:
        stamp = integer(row["time"])
        if row.get("isFinal") is not True or not start_ms <= stamp < end_ms:
            continue
        if stamp % 60_000:
            raise ValueError("Unaligned Phoenix candle")
        start = datetime.fromtimestamp(stamp / 1000, UTC)
        if start + MINUTE > received:
            continue
        volume = row.get("volumeQuote")
        payload = FinalCandle(kind="final_candle", basis="trade", unit="usd_per_base", start=start,
                              end=start + MINUTE, open=number(row["open"]), high=number(row["high"]),
                              low=number(row["low"]), close=number(row["close"]),
                              quote_volume=number(volume) if volume is not None else None,
                              volume_quality="missing" if volume is None else "verified")
        if stamp in result and payload != result[stamp].payload:
            raise ValueError("Conflicting final bars in Phoenix response")
        result[stamp] = observation(f"1m:{stamp}", payload, received, source_at=start,
                                    reason="Missing Phoenix volumeQuote" if volume is None else None, symbol=symbol)
    return [result[t] for t in sorted(result)]


def touch(levels, choose):
    prices = {}
    for price, size in levels:
        price, size = number(price), number(size)
        if price <= 0 or size < 0:
            raise ValueError("Invalid Phoenix book level")
        if size:
            if price in prices:
                raise ValueError("Duplicate Phoenix book level")
            prices[price] = size
    if not prices:
        raise ValueError("Phoenix book is one-sided or empty")
    price = choose(prices)
    return price, prices[price]


def orderbook(msg, received, symbol="SOL"):
    if msg["channel"] != "orderbook" or msg["symbol"] != symbol:
        raise ValueError("Unexpected Phoenix book")
    slot, index = integer(msg["slot"]), integer(msg["slotIndex"])
    source_at = datetime.fromtimestamp(integer(msg["timestamp"]), UTC) if msg.get("timestamp") is not None else None
    bid, bid_size = touch(msg["orderbook"]["bids"], max)
    ask, ask_size = touch(msg["orderbook"]["asks"], min)
    payload = OrderbookQuote(kind="orderbook_quote", unit="usd_per_base", size_unit="base_asset",
                             bid=bid, bid_size=bid_size, ask=ask, ask_size=ask_size, reported_liquidity_usd=None)
    return observation(f"book:{slot}:{index}", payload, received, source_at, slot, str(index), symbol=symbol)


def mark(body, received, symbol="SOL"):
    if body["symbol"] != symbol:
        raise ValueError("Unexpected Phoenix mark symbol")
    price = number(body["markPrice"]["price"])
    if price <= 0:
        raise ValueError("Invalid Phoenix mark")
    slot = integer(body["markPrice"]["slot"])
    return observation(f"mark:{slot}", PricePoint(kind="price_point", basis="mark", unit="usd_per_base",
                                                 value=price), received, slot=slot, symbol=symbol)
