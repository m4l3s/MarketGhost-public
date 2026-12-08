"""Load immutable fixtures and materialize causal replay deltas once per process."""
from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
from itertools import groupby
import json
from pathlib import Path
from typing import Callable

from pydantic import TypeAdapter

from backend.core.engine import CandleScore, Engine
from backend.core.models import MarketObservation, MarketRelationship, MarketSnapshot, ReplayFrame, ReplaySession
from backend.core.opportunities import Assessment, event_time
from backend.replay.clock import clock_at, release_step
from backend.settings import Config, ROOT

FIXTURES = ROOT / "data/fixtures/replay"
REPLAY_VERSION = b"historical-watchlist-v1"
OBSERVATIONS = TypeAdapter(list[MarketObservation])
MARKETS = TypeAdapter(list[MarketSnapshot])
EDGES = TypeAdapter(list[MarketRelationship])


@dataclass(frozen=True)
class HistoricalCase:
    title: str
    session: ReplaySession
    frames: tuple[ReplayFrame, ...]


def materialize(session, snapshots, observations, retrospective, config, *, score=None, simulate=True):
    """Return indexed deltas. Real observation times never snap to a display tick."""
    stop = clock_at(session, session.last_step)
    edges, notes = [], {}
    if simulate:
        for original in retrospective:
            simulated_id = f"simulation:{session.case_id}:{original.id}"
            note = ("Hypothetical configured watchlist. The original relationship was curated on "
                    f"{original.known_at.isoformat()}. Its activation at replay start is a simulation assumption. "
                    "Contemporaneous relationship discovery and rule text are unverified. " + original.rationale)
            # A separate virtual relationship makes simulated activation explicit. Preserve original timestamps.
            edges.append(MarketRelationship(
                id=simulated_id, version_id=f"{simulated_id}:{original.version_id}",
                market_a=original.market_a, market_b=original.market_b, relevance=original.relevance,
                rationale=note, known_at=session.start_at, effective_from=session.start_at, effective_until=None,
            ))
            notes[simulated_id] = note
    engine = Engine(config)
    markets, latest = {}, {}

    def assess(market_id, at):
        related = [edge for edge in edges if market_id in (edge.market_a, edge.market_b) and edge.visible_at(at)]
        return Assessment(markets, related, list(latest.values()), notes)

    observation_frames = [[] for _ in range(session.last_step + 1)]
    market_frames = [[] for _ in observation_frames]
    alert_frames = [[] for _ in observation_frames]
    rows = sorted((r for r in observations if r.assessed_at <= stop), key=lambda r: (r.assessed_at, r.id))
    known = sorted((m for m in snapshots if m.known_at <= stop), key=lambda m: (m.known_at, m.market.id))
    for version in known:
        market_frames[release_step(session, version.known_at)].append(version)
    index = 0
    for at, batch in groupby(rows, key=lambda row: row.assessed_at):
        while index < len(known) and known[index].known_at <= at:
            version = known[index]
            markets[version.market.id] = version.market
            index += 1
        batch = list(batch)
        # A same-time peer is already available at the trigger clock.
        for row in batch:
            payload = row.payload
            duration = payload.end - payload.start if payload.kind == "final_candle" else None
            key = row.market_id, row.source, payload.kind, getattr(payload, "basis", None), duration
            previous = latest.get(key)
            if previous is None or event_time(row) >= event_time(previous):
                latest[key] = row
        for row in batch:
            detection = engine.apply(row, at, assess, emit=at > session.start_at)
            if score and engine.last_candle_score:
                score(row, engine.last_candle_score)
            if detection:
                alert_frames[release_step(session, at)].extend(detection.alerts)
        observation_frames[release_step(session, at)].extend(batch)

    return tuple(ReplayFrame(
        session=session, step=step, as_of=clock_at(session, step), observations=rows,
        markets=market_frames[step], alerts=sorted(alert_frames[step], key=lambda alert: (alert.as_of, alert.id)),
    ) for step, rows in enumerate(observation_frames))


def load_case(case_id: str, config: Config, root: Path = FIXTURES,
              score: Callable[[MarketObservation, CandleScore], None] | None = None) -> HistoricalCase:
    folder = root / case_id
    manifest = (folder / "manifest.json").read_bytes()
    data = json.loads(manifest)
    if data["case_id"] != case_id:
        raise ValueError("Replay fixture case ID mismatch")
    files = {name: (folder / name).read_bytes() for name in ("markets.json", "observations.json")}
    for name, body in files.items():
        if data["file_sha256"][name] != sha256(body).hexdigest():
            raise ValueError(f"Replay fixture hash mismatch for {case_id}/{name}")
    revision = sha256(REPLAY_VERSION + manifest + config.model_dump_json().encode()).hexdigest()[:20]
    start, end = (datetime.fromisoformat(data[field]) for field in ("start_at", "end_at"))
    step = timedelta(seconds=data["step_seconds"])
    if step <= timedelta(0) or end <= start or (end - start) % step or (end - start) // step > 300:
        raise ValueError("Invalid replay clock")
    session = ReplaySession(case_id=case_id, revision=revision, start_at=start, step_seconds=data["step_seconds"],
                            last_step=(end - start) // step, synthetic=False)
    observations = OBSERVATIONS.validate_json(files["observations.json"])
    if (len(observations) != data["observations"] or len(observations) > 2048
            or len({o.id for o in observations}) != len(observations)):
        raise ValueError("Invalid replay observation count or IDs")
    for row in observations:
        if (row.availability != "assumed_historical" or row.payload is None
                or row.payload.kind not in ("final_candle", "price_point") or row.assessed_at > end):
            raise ValueError("Replay fixture contains unsupported observation")
        if (row.payload.kind == "price_point" and row.payload.basis != "historical_probability_sample"
                or row.available_at != event_time(row)):
            raise ValueError("Replay observation availability or price basis mismatch")
    snapshots = MARKETS.validate_json(files["markets.json"])
    edges = EDGES.validate_python(data["retrospective_relationships"])
    return HistoricalCase(data["title"], session, materialize(session, snapshots, observations, edges, config, score=score))
