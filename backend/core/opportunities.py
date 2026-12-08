"""Build immutable opportunity evidence from the context at detection time."""
from dataclasses import dataclass
from datetime import timedelta
from hashlib import sha256

from backend.core.models import (
    EvidenceItem, FinalCandle, Market, MarketObservation, MarketRelationship, OpportunityAlert, OrderbookQuote,
)

@dataclass(frozen=True)
class Assessment:
    markets: dict[str, Market]
    relationships: list[MarketRelationship]
    observations: list[MarketObservation]
    simulation_notes: dict[str, str] | None = None


def identity(*parts):
    return sha256(repr(parts).encode()).hexdigest()


def event_time(row):
    return row.payload.end if isinstance(row.payload, FinalCandle) else row.source_at or row.available_at


def visible(row, now):
    return row.available_at <= now and row.assessed_at <= now and event_time(row) <= now


def quote_issue(quote, spec):
    if quote.bid is None or quote.ask is None:
        return "one side of the quote is missing"
    if (quote.ask - quote.bid) * 100 > spec.max_spread_cents + 1e-9:
        return "YES spread exceeds the quality gate"
    if min(quote.bid_size or 0, quote.ask_size or 0) < spec.min_touch_contracts:
        return "YES depth at the touch is below the quality gate"
    return None


def market_open(market, now):
    return market is not None and market.status == "open" and (market.expires_at is None or now < market.expires_at)


def describe(row, now, spec):
    payload = row.payload
    age = (now - event_time(row)).total_seconds()
    clock = ("interval close" if isinstance(payload, FinalCandle) else
             "source time" if row.source_at else "receipt/availability time")
    parts = [f"{row.source} · {row.quality} · age {age:.1f}s from {clock}"]
    if row.quality_reason:
        parts.append(row.quality_reason)
    if isinstance(payload, OrderbookQuote):
        parts.append(f"Bid {payload.bid}, ask {payload.ask}, touch sizes {payload.bid_size}/{payload.ask_size} "
                     f"in {payload.size_unit}")
        if payload.bid is not None and payload.ask is not None:
            gap = payload.ask - payload.bid
            if payload.unit == "probability_0_1":
                parts.append(f"YES midpoint {(payload.bid + payload.ask) * 50:.3g}%, "
                             f"spread {gap * 100:.3g}¢ per contract")
            else:
                parts.append(f"Spread {gap:.6g} {payload.unit}")
        if payload.unit == "probability_0_1" and (issue := quote_issue(payload, spec)):
            parts.append(issue)
        if payload.reported_liquidity_usd is None:
            parts.append("Aggregate USD liquidity unavailable")
    elif payload is None:
        parts.append("Observation unavailable")
    return " · ".join(parts)


def latest_visible(rows, now):
    latest = {}
    for row in rows:
        if not visible(row, now):
            continue
        payload = row.payload
        interval = payload.end - payload.start if isinstance(payload, FinalCandle) else None
        key = (row.market_id, row.source, payload.kind if payload else "", getattr(payload, "basis", ""), interval)
        previous = latest.get(key)
        if previous is None or (event_time(row), row.assessed_at, row.id) > (
                event_time(previous), previous.assessed_at, previous.id):
            latest[key] = row
    return sorted(latest.values(), key=lambda row: (row.market_id, row.source, row.id))


def usable_touch(row, spec):
    book = row.payload
    return (row.quality == "fresh" and isinstance(book, OrderbookQuote)
            and all(v is not None for v in (book.bid, book.ask, book.bid_size, book.ask_size))
            and min(book.bid_size, book.ask_size) > 0
            and (book.unit != "probability_0_1" or not quote_issue(book, spec)))


def opportunities(anomaly, origin, trigger, baseline, context, config):
    now = anomaly.detected_at
    horizon = timedelta(seconds=config.prediction.max_age_seconds)
    emitted = []
    available = latest_visible(context.observations, now)

    def evidence_for(label, row):
        ttl = timedelta(seconds=75) if isinstance(row.payload, FinalCandle) else horizon
        if row.quality == "fresh" and now - event_time(row) > ttl:
            row = row.model_copy(update={"quality": "stale", "quality_reason": "Past evidence freshness limit",
                                         "assessed_at": now})
        return EvidenceItem(label=label, detail=describe(row, now, config.prediction),
                            available_at=now, observation=row)

    origin_item = EvidenceItem(label="Origin movement", detail=describe(trigger, now, config.prediction),
                               available_at=now, observation=trigger)
    baseline_item = EvidenceItem(label="Comparison observation",
                                 detail=describe(baseline, now, config.prediction),
                                 available_at=now, observation=baseline)
    relevance = ("settlement_reference", "underlying_exposure", "partial_rule", "thematic")
    linked_ids = set()
    for edge in sorted(context.relationships, key=lambda r: (relevance.index(r.relevance), r.id)):
        if origin.id not in (edge.market_a, edge.market_b) or not edge.visible_at(now):
            continue
        linked_id = edge.market_b if edge.market_a == origin.id else edge.market_a
        linked = context.markets.get(linked_id)
        if linked_id in linked_ids or not market_open(linked, now):
            continue
        linked_ids.add(linked_id)
        prediction = next((m for m in (origin, linked) if m.kind == "prediction"), None)
        rules = prediction.rules if prediction and prediction.rules and prediction.rules.visible_at(now) else None
        evidence = [origin_item, baseline_item]
        limitations = ["Observed movement and relationship support investigation. Execution and any subsequent reaction are uncertain."]
        simulation = (context.simulation_notes or {}).get(edge.id)
        if simulation:
            limitations.append(simulation)
            evidence.append(EvidenceItem(label="Hypothetical watchlist assumption", detail=simulation,
                                         available_at=now, observation=None))
        if anomaly.basis == "historical_probability_sample":
            limitations.append("Historical probability samples have unknown execution quality.")
        related = [row for row in available if row.market_id == linked_id]
        related_items = [evidence_for("Related market observation", row) for row in related]
        evidence.extend(related_items)
        if not any(usable_touch(item.observation, config.prediction) for item in related_items):
            limitations.append("Fresh two-sided related-market depth meeting quality requirements is unavailable.")
        if anomaly.basis == "trade":
            origin_quotes = [evidence_for("Origin market quote", obs) for obs in available
                             if obs.market_id == origin.id and isinstance(obs.payload, OrderbookQuote)]
            evidence.extend(origin_quotes)
            if not any(usable_touch(item.observation, config.prediction) for item in origin_quotes):
                limitations.append("Fresh two-sided depth on the originating venue is unavailable.")
        if prediction:
            if not rules:
                limitations.append("Verified point-in-time contract rules are unavailable.")
            else:
                settlement = rules.settlement_at.isoformat() if rules.settlement_at else "unknown"
                settlement_items = []
                for obs in available:
                    market = context.markets.get(obs.market_id)
                    if (rules.settlement_venue == "Binance spot" and market and market.kind == "spot"
                            and any(l.source == "binance" and l.instrument_id == rules.settlement_instrument
                                    for l in market.listings)
                            and obs.market_id != linked_id):
                        settlement_items.append(evidence_for("Settlement reference observation", obs))
                evidence.extend(settlement_items)
                if (rules.settlement_venue == "Binance spot"
                        and not any(item.observation.quality == "fresh" for item in settlement_items)):
                    limitations.append("A fresh Binance spot settlement reference is unavailable.")
                expiry = prediction.expires_at.isoformat() if prediction.expires_at else "unknown"
                evidence.append(EvidenceItem(label="Contract timing", available_at=now, observation=None,
                                             detail=f"Settlement {settlement}. Trading cutoff {expiry}."))
                limitations.append("The originating move alone does not determine the prediction contract outcome.")
        for market in (origin, linked):
            for listing in market.listings:
                if listing.url:
                    evidence.append(EvidenceItem(label=f"{market.name} venue link", detail=str(listing.url),
                                                 available_at=now, observation=None))
        emitted.append(OpportunityAlert(
            id=identity(anomaly.id, edge.id, linked_id), as_of=now, anomaly=anomaly, linked_market_id=linked_id,
            relationship=edge, rules=rules, uncertainty=limitations, evidence=evidence,
        ))
    return tuple(emitted)
