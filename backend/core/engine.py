"""Deterministic reducers. Call with released observations in assessment order."""
from collections import OrderedDict, deque
from dataclasses import dataclass
from datetime import datetime, timedelta
from math import log
from statistics import fmean, median, stdev
from typing import Callable

from backend.core.models import (
    Anomaly, FinalCandle, MarketObservation, OpportunityAlert,
    OrderbookQuote, PricePoint,
)
from backend.core.opportunities import Assessment, identity, market_open, opportunities, quote_issue, visible
from backend.settings import Config

INTERVALS = {60: "1m", 300: "5m", 900: "15m"}
SAMPLE_VERSION = "prediction.sample.v1"
MAX_QUOTES = 8192
UNEVALUATED_EXECUTION = ("CLOB prices-history sample at the recorded second. Not an executable bid, ask, or trade. "
                         "Depth, spread, and liquidity were not in the history response and were not invented.")


@dataclass(frozen=True)
class CandleScore:
    return_percent: float
    z_score: float
    volume_multiple: float
    qualifies: bool


@dataclass(frozen=True)
class Detection:
    anomaly: Anomaly
    alerts: tuple[OpportunityAlert, ...]


class Engine:
    def __init__(self, config: Config):
        self.config = config
        self.clock = None
        self.last_candle_score: CandleScore | None = None
        self.windows = OrderedDict()
        self.cooldowns = OrderedDict()
        self.limit = max(32, config.watchlist_limit * 12)

    def reset(self, market_id, source):
        for key in list(self.windows):
            if key[:2] == (market_id, source):
                del self.windows[key]

    def _window(self, key, max_size):
        if key not in self.windows:
            if len(self.windows) >= self.limit:
                self.windows.popitem(last=False)
            self.windows[key] = deque(maxlen=max_size)
        self.windows.move_to_end(key)
        return self.windows[key]

    def _candle(self, row, at):
        bar = row.payload
        seconds = (bar.end - bar.start).total_seconds()
        interval = INTERVALS.get(seconds)
        if interval is None:
            return None
        spec = self.config.perp
        count = spec.lookback_bars[interval]
        window = self._window((row.market_id, row.source, "trade", interval, bar.unit), count + 1)
        if window and bar.end <= window[-1].payload.end:
            return None
        if window and window[-1].payload.end != bar.start:
            window.clear()
        window.append(row)
        if len(window) < count + 1 or any(o.quality != "fresh" or o.payload.volume_quality != "verified"
                                           for o in window):
            return None
        prior = [o.payload for o in list(window)[:-1]]
        normal_volume = median(b.quote_volume for b in prior)
        if normal_volume <= 0:
            return None
        ratio = bar.quote_volume / normal_volume
        returns = [log(new.close) - log(old.close) for old, new in zip(prior, prior[1:])]
        change = bar.close / prior[-1].close - 1
        z = (log(bar.close) - log(prior[-1].close) - fmean(returns)) / max(stdev(returns), spec.sigma_floor)
        qualifies = abs(z) >= spec.min_abs_z and ratio >= spec.min_volume_multiple and (
            change > 0 and z > 0 or change < 0 and z < 0
        )
        self.last_candle_score = CandleScore(100 * change, z, ratio, qualifies)
        if not qualifies:
            return None
        anomaly = Anomaly(
            id=identity(row.market_id, row.source, spec.version, int(seconds), bar.end.isoformat(), bar.unit),
            market_id=row.market_id, source=row.source, rule_version=spec.version, detected_at=at,
            direction="bullish" if change > 0 else "bearish", interval_seconds=int(seconds),
            change=100 * change, change_unit="return_percent", z_score=z, volume_multiple=ratio, basis="trade",
        )
        return anomaly, window[-2]

    def _probability(self, row, at):
        spec = self.config.prediction
        quote = isinstance(row.payload, OrderbookQuote)
        # Jupiter and Polymarket list the same live contract. Use the CLOB clock for signals.
        if row.source == "jupiter" or row.source_at is None:
            return None
        if not quote and row.availability != "assumed_historical":
            return None
        basis = "midpoint" if quote else "historical_probability_sample"
        version = spec.version if quote else SAMPLE_VERSION
        ttl = timedelta(seconds=spec.max_age_seconds if quote else 90)
        horizon = timedelta(seconds=spec.horizon_seconds)
        stamp = row.source_at
        anchor = stamp - horizon
        window = self._window((row.market_id, row.source, basis), MAX_QUOTES)
        if window and stamp < window[-1].source_at:
            return None
        # The archive marks samples degraded because execution evidence is absent.
        # That limitation stays on the evidence and does not invalidate the recorded sample.
        observed_sample = not quote and row.quality == "degraded" and row.quality_reason == UNEVALUATED_EXECUTION
        timely = at - stamp <= ttl
        usable = (row.quality == "fresh" or observed_sample) and timely
        if not usable and not quote:
            window.clear()
            return None
        if any(o.id == row.id or (o.payload == row.payload and o.quality == row.quality)
               for o in reversed_equal(window, stamp)):
            return None
        while window and window[0].source_at < anchor - ttl:
            window.popleft()
        baseline = self._anchor(window, anchor)
        # A degraded current quote is ineligible but need not erase valid older book observations.
        if not timely and row.quality == "fresh":
            row = row.model_copy(update={"quality": "stale", "quality_reason": "Quote exceeded freshness limit"})
        window.append(row)
        if not usable or baseline is None:
            return None
        if quote:
            if baseline.quality != "fresh" or quote_issue(row.payload, spec) or quote_issue(baseline.payload, spec):
                return None
            change = (row.payload.bid + row.payload.ask - baseline.payload.bid - baseline.payload.ask) * 50
        else:
            change = (row.payload.value - baseline.payload.value) * 100
        if change == 0 or abs(change) + 1e-9 < spec.min_change_pp:
            return None
        direction = "yes_up" if change > 0 else "yes_down"
        anomaly = Anomaly(
            id=identity(row.market_id, row.source, version, spec.horizon_seconds, stamp.isoformat(), direction),
            market_id=row.market_id, source=row.source, rule_version=version, detected_at=at, direction=direction,
            interval_seconds=spec.horizon_seconds, change=change, change_unit="percentage_points", z_score=None,
            volume_multiple=None, basis=basis,
        )
        return anomaly, baseline

    def apply(self, row: MarketObservation, as_of: datetime,
              assess: Callable[[str, datetime], Assessment], *, emit: bool = True) -> Detection | None:
        self.last_candle_score = None
        if not visible(row, as_of) or (self.clock is not None and as_of < self.clock):
            return None
        self.clock = as_of
        payload = row.payload
        if isinstance(payload, FinalCandle):
            result = self._candle(row, as_of)
        elif ((isinstance(payload, OrderbookQuote) and payload.unit == "probability_0_1")
              or isinstance(payload, PricePoint) and payload.basis == "historical_probability_sample"):
            result = self._probability(row, as_of)
        else:
            if row.quality == "missing":
                self.reset(row.market_id, row.source)
            return None
        if not emit or not result:
            return None
        anomaly, baseline = result
        is_perp = anomaly.basis == "trade"
        key = self.cooldown_key(anomaly)
        if not is_perp and key in self.cooldowns:
            elapsed = (as_of - self.cooldowns[key]).total_seconds()
            if elapsed < self.config.prediction.cooldown_seconds:
                return None
        context = assess(row.market_id, as_of)
        origin = context.markets.get(row.market_id)
        eligible_kinds = {"perpetual"} if is_perp else {"prediction"}
        if is_perp and row.availability == "assumed_historical":
            eligible_kinds.add("spot")  # Archived BTC spot control uses the same trade-bar rule.
        if not market_open(origin, as_of) or origin.kind not in eligible_kinds:
            return None
        if not is_perp:
            self.restore_cooldown(anomaly)
        return Detection(anomaly, opportunities(anomaly, origin, row, baseline, context, self.config))

    @staticmethod
    def _anchor(window, target):
        return next((o for o in reversed(window) if o.source_at <= target and o.assessed_at <= target), None)

    def book_readiness(self, now, market_ids=None):
        spec = self.config.prediction
        ttl = timedelta(seconds=spec.max_age_seconds)
        horizon = timedelta(seconds=spec.horizon_seconds)
        states = {}
        for key, window in self.windows.items():
            if key[-1] != "midpoint" or not window or (market_ids is not None and key[0] not in market_ids):
                continue
            row = window[-1]
            anchor = row.source_at - horizon
            baseline = self._anchor(window, anchor)
            if now - row.source_at > ttl:
                state = "current quote stale"
            elif issue := quote_issue(row.payload, spec):
                state = issue
            elif row.quality != "fresh":
                state = "current quote degraded"
            elif baseline is None or anchor - baseline.source_at > ttl:
                state = "fresh five-minute anchor missing"
            elif baseline.quality != "fresh" or quote_issue(baseline.payload, spec):
                state = "five-minute anchor failed quote quality"
            else:
                state = "ready"
            states[key[0]] = state
        return states

    def ready_books(self, now):
        return sum(state == "ready" for state in self.book_readiness(now).values())

    @staticmethod
    def cooldown_key(anomaly):
        return anomaly.market_id, anomaly.source, anomaly.rule_version, anomaly.direction

    def restore_cooldown(self, anomaly):
        key = self.cooldown_key(anomaly)
        if key not in self.cooldowns and len(self.cooldowns) >= self.limit:
            self.cooldowns.popitem(last=False)
        self.cooldowns[key] = anomaly.detected_at
        self.cooldowns.move_to_end(key)


def reversed_equal(window, stamp):
    for row in reversed(window):
        if row.source_at != stamp:
            break
        yield row
