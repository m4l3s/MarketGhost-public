from datetime import datetime, timedelta

from backend.core.models import MarketObservation, MarketSnapshot, OpportunityAlert, ReplayFrame, ReplaySession


def clock_at(session: ReplaySession, step: int) -> datetime:
    if not 0 <= step <= session.last_step:
        raise IndexError("step out of range")
    return session.start_at + timedelta(seconds=step * session.step_seconds)


def release_step(session: ReplaySession, timestamp: datetime) -> int:
    tick = timedelta(seconds=session.step_seconds)
    delta = timestamp - session.start_at
    return max(0, (delta + tick - timedelta(microseconds=1)) // tick)


def frame_at(session: ReplaySession, step: int, observations: list[MarketObservation],
             alerts: list[OpportunityAlert], markets: list[MarketSnapshot]) -> ReplayFrame:
    """Release this tick's delta. Callers supply immutable as-of snapshots."""
    clock = clock_at(session, step)

    def released(timestamp):
        return release_step(session, timestamp) == step

    # The assessment itself can carry newer knowledge than the underlying price.
    rows = sorted((o for o in observations if released(o.assessed_at)), key=lambda o: (o.assessed_at, o.id))
    signals = sorted((a for a in alerts if released(a.as_of)), key=lambda a: (a.as_of, a.id))
    metadata = sorted((m for m in markets if released(m.known_at)), key=lambda m: (m.known_at, m.market.id))
    return ReplayFrame(markets=metadata, session=session, step=step, as_of=clock, observations=rows, alerts=signals)
