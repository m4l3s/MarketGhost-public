"""Public Binance SOL/USDT spot context, independent of the Phoenix perpetual."""
import asyncio

import httpx

from backend.adapters.jupiter import BINANCE_URL
from backend.adapters.polymarket import now_utc
from backend.core.models import Market, MarketObservation, OrderbookQuote, SourceHealth, VenueListing

MARKET = Market(id="binance:solusdt-spot", name="Binance SOL/USDT spot", kind="spot", asset="SOL",
                status="open", expires_at=None, rules=None, listings=[
                    VenueListing(source="binance", instrument_id="SOLUSDT", url=BINANCE_URL, yes_token_id=None),
                ])


class BinanceSpot:
    def __init__(self, registry, ttl):
        self.registry = registry
        self.ttl = ttl
        self.row = None
        self.failed = False
        self.on_observation = None

    async def run(self):
        delay = 3
        async with httpx.AsyncClient(base_url="https://api.binance.com", timeout=8) as http:
            while True:
                try:
                    response = await http.get("/api/v3/ticker/bookTicker", params={"symbol": "SOLUSDT"})
                    response.raise_for_status()
                    received = now_utc()
                    data = response.json()
                    if data["symbol"] != "SOLUSDT":
                        raise ValueError("Unexpected Binance spot symbol")
                    quote = OrderbookQuote(
                        kind="orderbook_quote", unit="usdt_per_base", size_unit="base_asset",
                        bid=data["bidPrice"], ask=data["askPrice"], bid_size=data["bidQty"], ask_size=data["askQty"],
                        reported_liquidity_usd=None,
                    )
                    if min(quote.bid, quote.ask, quote.bid_size, quote.ask_size) <= 0:
                        raise ValueError("Invalid Binance spot touch")
                    if self.row is None:
                        await asyncio.to_thread(self.registry.upsert, MARKET)
                    self.row = MarketObservation(
                        id=f"{MARKET.id}:{received.isoformat()}", market_id=MARKET.id, source="binance",
                        source_at=None, ingested_at=received, available_at=received, availability="actual_receipt",
                        assessed_at=received, quality="fresh", quality_reason=None, payload=quote,
                    )
                    self.failed = False
                    if self.on_observation:
                        self.on_observation(self.row, now_utc())
                    delay = 3
                except (httpx.HTTPError, ValueError, TypeError, KeyError):
                    self.failed = True
                    delay = min(60, delay * 2)
                await asyncio.sleep(delay)

    def latest(self, now):
        if self.row is None:
            return []
        quality, reason = "fresh", None
        if now - self.row.ingested_at > self.ttl:
            quality, reason = "stale", "Binance spot quote exceeded freshness limit"
        elif self.failed:
            quality, reason = "degraded", "Binance spot refresh failed"
        return [self.row.model_copy(update={"assessed_at": now, "quality": quality, "quality_reason": reason})]

    def health(self, now):
        status = "degraded" if self.row else "offline"
        if self.latest(now) and self.latest(now)[0].quality == "fresh":
            status = "healthy"
        return SourceHealth(source="binance", status=status, last_source_at=None,
                            last_received_at=self.row.ingested_at if self.row else None,
                            detail="SOL/USDT spot bookTicker, receipt clock")
