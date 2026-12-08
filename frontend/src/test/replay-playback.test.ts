import { beforeEach, expect, it, vi } from "vitest";
import { ApiError, getReplayFrame, getReplaySession } from "../api/client";
import type { ReplayFrame, ReplaySession } from "../api/types";
import { accumulate } from "../replay/accumulate";
import { ReplayPlayback } from "../replay/playback";

vi.mock("../api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api/client")>(),
  getReplaySession: vi.fn(),
  getReplayFrame: vi.fn(),
}));

const sessions = vi.mocked(getReplaySession);
const frames = vi.mocked(getReplayFrame);

function session(caseId: string): ReplaySession {
  return { case_id: caseId, revision: caseId, start_at: "2000-01-01T00:00:00Z", step_seconds: 60, last_step: 3, synthetic: true };
}

function frame(caseId: string, step: number): ReplayFrame {
  return { session: session(caseId), step, as_of: "2000-01-01T00:00:00Z", markets: [], observations: [], alerts: [] };
}

// Deliberately resolve even after abort, as an already queued completion could.
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  sessions.mockReset().mockImplementation(async (id) => session(id));
  frames.mockReset().mockImplementation(async (id, step) => frame(id, step));
});

it("keeps the selected case when the previous case session finishes last", async () => {
  const old = deferred<ReplaySession>();
  sessions.mockReturnValueOnce(old.promise);
  const replay = new ReplayPlayback();
  const previous = replay.start("first");
  const signal = sessions.mock.calls[0][1];
  await replay.start("second");
  old.resolve(session("first"));
  await previous;

  expect(signal?.aborted).toBe(true);
  expect(replay.snapshot()).toMatchObject({ session: session("second"), frames: [frame("second", 0)], cursor: 0, busy: false });
  expect(frames.mock.calls.map(([id]) => id)).toEqual(["second"]);
});

it("discards an old frame-zero error and keeps the new start busy", async () => {
  const oldFrame = deferred<ReplayFrame>();
  const newSession = deferred<ReplaySession>();
  frames.mockReturnValueOnce(oldFrame.promise);
  const replay = new ReplayPlayback();
  const first = replay.start("first");
  await Promise.resolve();
  expect(frames).toHaveBeenCalledWith("first", 0, "first", expect.anything());
  sessions.mockReturnValueOnce(newSession.promise);
  const second = replay.start("second");
  oldFrame.reject(new Error("old frame zero"));
  await first;
  expect(replay.snapshot()).toMatchObject({ error: null, busy: true, session: null });
  newSession.resolve(session("second"));
  await second;
  expect(replay.snapshot()).toMatchObject({ error: null, busy: false, session: session("second") });
});

it("invalidates a pending seek and prefetch on restart of the identical revision", async () => {
  const prefetch = deferred<ReplayFrame>();
  const seekFrame = deferred<ReplayFrame>();
  const startup = deferred<ReplaySession>();
  const replay = new ReplayPlayback();
  await replay.start("same");
  frames.mockReturnValueOnce(prefetch.promise);
  replay.prefetch();
  frames.mockReturnValueOnce(seekFrame.promise);
  const seeking = replay.seek(3);
  const oldSignal = frames.mock.calls.at(-1)?.[3];

  sessions.mockReturnValueOnce(startup.promise);
  const restarted = replay.start("same");
  seekFrame.resolve(frame("same", 1));
  prefetch.reject(new ApiError(409, "revision_mismatch", "old prefetch", null));
  await seeking;
  expect(oldSignal?.aborted).toBe(true);
  expect(replay.snapshot()).toMatchObject({ cursor: 0, frames: [], busy: true, error: null });
  startup.resolve(session("same"));
  await restarted;
  expect(sessions).toHaveBeenCalledTimes(2);
  expect(replay.snapshot()).toMatchObject({ cursor: 0, frames: [frame("same", 0)], busy: false, error: null });
});

it("honors a newer backward seek during advance and keeps the prefetched frame hidden", async () => {
  const next = deferred<ReplayFrame>();
  const replay = new ReplayPlayback();
  await replay.start("test");
  replay.setPlaying(true);
  frames.mockReturnValueOnce(next.promise);
  const advancing = replay.advance();
  await replay.seek(0);
  next.resolve(frame("test", 1));
  await advancing;
  const { frames: cached, cursor, busy, playing } = replay.snapshot();
  expect({ cursor, busy, playing }).toEqual({ cursor: 0, busy: false, playing: false });
  expect(cached.map((item) => item.step)).toEqual([0, 1]);
  expect(accumulate(cached, cursor)?.step).toBe(0);
  await replay.advance();
  expect(replay.snapshot().cursor).toBe(1);
});

it("ignores a superseded seek error in the same session", async () => {
  const old = deferred<ReplayFrame>();
  const replay = new ReplayPlayback();
  await replay.start("test");
  frames.mockReturnValueOnce(old.promise);
  const moving = replay.seek(3);
  await replay.seek(0);
  old.reject(new Error("obsolete seek"));
  await moving;
  expect(replay.snapshot()).toMatchObject({ error: null, cursor: 0, busy: false });
});

it("aborts work when selecting a case without an installed bundle", async () => {
  const old = deferred<ReplayFrame>();
  const replay = new ReplayPlayback();
  await replay.start("first");
  frames.mockReturnValueOnce(old.promise);
  const advancing = replay.advance();
  await replay.start(null);
  old.resolve(frame("first", 1));
  await advancing;
  expect(replay.snapshot()).toMatchObject({ session: null, frames: [], cursor: 0, busy: false, error: null });
});
