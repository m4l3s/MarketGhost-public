"""Live lifecycle policy around the same reducer used by replay."""
from collections import Counter, deque
from datetime import timedelta
import logging
import sqlite3

from backend.adapters.phoenix_wire import MARKET as PHOENIX_SOL
from backend.core.engine import Engine

LOG = logging.getLogger(__name__)


class LiveIntelligence:
    def __init__(self, registry, config, assess, start):
        self.registry = registry
        self.engine = Engine(config)
        self.assess = assess
        self.config = config.model_dump_json()
        self.processed = Counter()
        self.seeded = 0
        self.persisted_anomalies = 0
        self.candle_ends = {}
        self.pending = deque()
        self.retry_at = start
        cutoff = start - timedelta(seconds=config.prediction.cooldown_seconds)
        for anomaly in registry.prediction_cooldowns(cutoff):
            self.engine.restore_cooldown(anomaly)

    def reset_book(self, market_id):
        self.engine.reset(market_id, "polymarket")

    def apply(self, row, as_of, *, emit=True):
        if emit:
            self.processed[row.source] += 1
        self.seeded += int(not emit)
        detection = self.engine.apply(row, as_of, self.assess, emit=emit)
        if detection:
            self.pending.append(detection)
        if self.pending and as_of >= self.retry_at:
            try:
                while self.pending:
                    item = self.pending[0]
                    self.persisted_anomalies += self.registry.save_detection(item.anomaly, item.alerts, self.config)
                    self.pending.popleft()
            except sqlite3.OperationalError:
                self.retry_at = as_of + timedelta(seconds=5)
                LOG.exception("Could not commit live detections; will retry")
        return detection

    @property
    def candle_ready(self):
        return PHOENIX_SOL in self.candle_ends

    def reset_candles(self, market_id=PHOENIX_SOL):
        self.candle_ends.pop(market_id, None)
        self.engine.reset(market_id, "phoenix")

    def candles(self, rows, as_of, *, healthy, market_id=PHOENIX_SOL):
        if rows:
            market_id = rows[-1].market_id
        if not rows or not healthy:
            self.reset_candles(market_id)
            return
        last = rows[-1].payload
        previous = self.candle_ends.get(market_id)
        if previous is not None and last.end <= previous:
            return
        if last.start == previous:
            self.apply(rows[-1], as_of)
        else:
            # First fetch and reconnect/backfill build state without emitting past events.
            self.reset_candles(market_id)
            for row in rows:
                self.apply(row, as_of, emit=False)
        self.candle_ends[market_id] = last.end

    def detail(self, now, eligible_books=()):
        ready = sum(state == "ready" for state in self.engine.book_readiness(now, eligible_books).values())
        return (f"Engine processed={dict(sorted(self.processed.items()))}, seeded={self.seeded}, "
                f"persisted anomalies={self.persisted_anomalies}, pending detections={len(self.pending)}. "
                f"Perp baseline {'ready' if self.candle_ready else 'warming'}. "
                f"YES baselines ready={ready}.")
