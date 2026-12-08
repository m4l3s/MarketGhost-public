"""Small SQLite foundation for market discovery. Connections stay on the calling thread."""
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from datetime import UTC, datetime, timedelta

from backend.adapters.phoenix_wire import MARKET as PHOENIX_SOL
from backend.core.models import Anomaly, FinalCandle, Market, MarketObservation, OpportunityAlert


class Registry:
    def __init__(self, path: Path):
        self.path = path

    @contextmanager
    def connection(self):
        with closing(sqlite3.connect(self.path, timeout=5)) as db, db:
            yield db

    def initialize(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as db:
            if db.execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal":
                raise RuntimeError("SQLite WAL required")
            db.execute("CREATE TABLE IF NOT EXISTS markets (id TEXT PRIMARY KEY, body TEXT NOT NULL)")

            db.execute("""CREATE TABLE IF NOT EXISTS market_aliases (
                source TEXT NOT NULL, instrument_id TEXT NOT NULL, market_id TEXT NOT NULL REFERENCES markets(id),
                PRIMARY KEY(source, instrument_id)
            )""")
            db.execute("CREATE TABLE IF NOT EXISTS phoenix_sol_1m (start_ms INTEGER PRIMARY KEY, body TEXT NOT NULL)")
            db.execute("""CREATE TABLE IF NOT EXISTS phoenix_market_1m (
                market_id TEXT NOT NULL, start_ms INTEGER NOT NULL, body TEXT NOT NULL,
                PRIMARY KEY(market_id, start_ms)
            ) WITHOUT ROWID""")

    def initialize_intelligence(self) -> None:
        with self.connection() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS anomalies (
                    id TEXT PRIMARY KEY, detected REAL NOT NULL, body TEXT NOT NULL, config TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS recent_anomalies ON anomalies(detected DESC);
                CREATE TABLE IF NOT EXISTS opportunity_alerts (
                    id TEXT PRIMARY KEY, detected REAL NOT NULL, body TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS recent_alerts ON opportunity_alerts(detected DESC, id DESC);
            """)

    def save_detection(self, anomaly: Anomaly, alerts: tuple[OpportunityAlert, ...], config: str) -> bool:
        """Insert an anomaly and its original evidence exactly once in one transaction."""
        with self.connection() as db:
            insert = db.execute("INSERT OR IGNORE INTO anomalies VALUES(?,?,?,?)",
                                (anomaly.id, anomaly.detected_at.timestamp(), anomaly.model_dump_json(), config))
            if not insert.rowcount:
                return False
            db.executemany("INSERT INTO opportunity_alerts VALUES(?,?,?)",
                           [(a.id, a.as_of.timestamp(), a.model_dump_json()) for a in alerts])
            return True

    def prediction_cooldowns(self, cutoff: datetime) -> list[Anomaly]:
        with self.connection() as db:
            rows = db.execute("SELECT body FROM anomalies WHERE detected >= ? ORDER BY detected, id",
                              (cutoff.timestamp(),)).fetchall()
        return [anomaly for (body,) in rows if (anomaly := Anomaly.model_validate_json(body)).basis != "trade"]

    def alerts(self, limit: int, offset: int) -> list[OpportunityAlert]:
        with self.connection() as db:
            rows = db.execute("SELECT body FROM opportunity_alerts ORDER BY detected DESC, id DESC LIMIT ? OFFSET ?",
                              (limit, offset)).fetchall()
        return [OpportunityAlert.model_validate_json(body) for (body,) in rows]

    def alert(self, alert_id: str) -> OpportunityAlert | None:
        with self.connection() as db:
            row = db.execute("SELECT body FROM opportunity_alerts WHERE id=?", (alert_id,)).fetchone()
        return OpportunityAlert.model_validate_json(row[0]) if row else None

    def save_phoenix_window(self, observations: list[MarketObservation]) -> list[MarketObservation]:
        """Preserve the first receipt of each finalized bar across reconnects and restarts."""
        if not observations:
            return []
        market_id = observations[0].market_id
        if any(row.market_id != market_id or row.source != "phoenix"
               or row.availability != "actual_receipt" or not isinstance(row.payload, FinalCandle)
               for row in observations):
            raise ValueError("Expected one Phoenix market's live final candles")
        stamps = [int(row.payload.start.timestamp()) * 1000 for row in observations]
        if any(left >= right for left, right in zip(stamps, stamps[1:])):
            raise ValueError("Expected unique chronological Phoenix candles")
        table, market_filter, market_params = self.phoenix_series(market_id)
        with self.connection() as db:
            # Serialize read/insert across simultaneous writers.
            db.execute("BEGIN IMMEDIATE")
            saved = dict(db.execute(f"SELECT start_ms, body FROM {table} WHERE {market_filter} start_ms BETWEEN ? AND ?",
                                    (*market_params, stamps[0], stamps[-1])))
            canonical = []
            for stamp, row in zip(stamps, observations):
                if stamp in saved:
                    previous = MarketObservation.model_validate_json(saved[stamp])
                    if previous.payload == row.payload:
                        canonical.append(previous)
                        continue
                    # Only enrich a missing volume when the final OHLC agrees.
                    if previous.payload.model_dump(exclude={"quote_volume", "volume_quality"}) != (
                            row.payload.model_dump(exclude={"quote_volume", "volume_quality"})):
                        raise ValueError("Phoenix revised final candle prices")
                    if row.payload.quote_volume is None:
                        canonical.append(previous)
                        continue
                    if previous.payload.quote_volume is not None:
                        raise ValueError("Phoenix revised final candle volume")
                placeholders = "?,?" if not market_params else "?,?,?"
                db.execute(f"INSERT INTO {table} VALUES({placeholders}) ON CONFLICT DO UPDATE SET body=excluded.body",
                           (*market_params, stamp, row.model_dump_json()))
                canonical.append(row)
        return canonical

    @staticmethod
    def phoenix_series(market_id):
        # Leave existing SOL rows and their original receipt timestamps in place.
        if market_id == PHOENIX_SOL:
            return "phoenix_sol_1m", "", ()
        return "phoenix_market_1m", "market_id=? AND", (market_id,)

    def phoenix_history(self, market_id: str, now: datetime, start: datetime | None,
                        end: datetime | None, limit: int) -> list[MarketObservation]:
        epoch = datetime(1970, 1, 1, tzinfo=UTC)
        millisecond = timedelta(milliseconds=1)

        def ceil_ms(clock: datetime) -> int:
            return -((epoch - clock) // millisecond)

        # Each primary key serves the finite range and the reverse scan.
        # Phoenix bars are one minute long, so exclude open buckets before reading JSON.
        lower = ceil_ms(start) if start is not None else -(2 ** 63)
        upper = (now - epoch) // millisecond - 60_000
        if end is not None:
            upper = min(upper, ceil_ms(end) - 1)
        result = []
        seen = set()
        table, market_filter, market_params = self.phoenix_series(market_id)
        with self.connection() as db:
            rows = db.execute(f"SELECT body FROM {table} WHERE {market_filter} start_ms BETWEEN ? AND ? "
                              "ORDER BY start_ms DESC", (*market_params, lower, upper))
            for (body,) in rows:
                row = MarketObservation.model_validate_json(body)
                if (row.id in seen or row.market_id != market_id or row.source != "phoenix"
                        or row.availability != "actual_receipt" or not isinstance(row.payload, FinalCandle)
                        or row.payload.end > now or row.available_at > now or row.assessed_at > now):
                    continue
                result.append(row)
                seen.add(row.id)
                if len(result) == limit:
                    break
        return list(reversed(result))

    def upsert_predictions(self, markets: list[Market]) -> list[Market]:
        saved = []
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            for market in markets:
                previous = db.execute("SELECT body FROM markets WHERE id=?", (market.id,)).fetchone()
                if previous:
                    previous = Market.model_validate_json(previous[0])
                    if previous.rules and previous.rules.version_id == market.rules.version_id:
                        market = market.model_copy(update={"rules": previous.rules})
                db.execute(
                    "INSERT INTO markets(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
                    (market.id, market.model_dump_json()),
                )
                for listing in market.listings:
                    aliases = [listing.instrument_id]
                    if listing.source == "polymarket" and listing.yes_token_id:
                        aliases.append(listing.yes_token_id)
                    for alias in aliases:
                        db.execute("INSERT OR IGNORE INTO market_aliases VALUES(?,?,?)",
                                   (listing.source, alias, market.id))
                        owner = db.execute("SELECT market_id FROM market_aliases WHERE source=? AND instrument_id=?",
                                           (listing.source, alias)).fetchone()[0]
                        if owner != market.id:
                            raise ValueError("Provider alias maps to conflicting canonical markets")
                saved.append(market)
        return saved

    @staticmethod
    def read_market(body: str) -> Market:
        market = Market.model_validate_json(body)
        if market.status == "open" and market.expires_at and market.expires_at <= datetime.now(UTC):
            return market.model_copy(update={"status": "closed"})
        return market

    def upsert(self, market: Market):
        with self.connection() as db:
            db.execute(
                "INSERT INTO markets(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
                (market.id, market.model_dump_json()),
            )

    def get(self, market_id: str) -> Market | None:
        with self.connection() as db:
            row = db.execute("SELECT body FROM markets WHERE id=?", (market_id,)).fetchone()
        return self.read_market(row[0]) if row else None

    def page(self, limit: int, offset: int) -> list[Market]:
        with self.connection() as db:
            rows = db.execute("SELECT body FROM markets ORDER BY id LIMIT ? OFFSET ?", (limit, offset)).fetchall()
        return [self.read_market(row[0]) for row in rows]
