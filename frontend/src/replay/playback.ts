import { asApiError, getReplayFrame, getReplaySession, isAbortError, type ApiError } from "../api/client";
import type { ReplayFrame, ReplaySession } from "../api/types";
import { missingSteps } from "./navigate";

interface PlaybackState {
  session: ReplaySession | null;
  frames: ReplayFrame[];
  cursor: number;
  busy: boolean;
  playing: boolean;
  error: ApiError | null;
}

interface ReplayRequests {
  controller: AbortController;
  prefetching: Set<number>;
  moving: boolean;
  target: number | null;
}

const initial: PlaybackState = { session: null, frames: [], cursor: 0, busy: false, playing: false, error: null };

export class ReplayPlayback {
  private state = initial;
  private listeners = new Set<() => void>();
  private requests: ReplayRequests | null = null;

  snapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<PlaybackState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  abort = () => {
    this.requests?.controller.abort();
    this.requests = null;
  };

  start = async (caseId: string | null) => {
    this.abort();
    this.update({ ...initial, busy: caseId !== null });
    if (caseId === null) return;

    const requests: ReplayRequests = { controller: new AbortController(), prefetching: new Set(), moving: false, target: null };
    this.requests = requests;
    const { signal } = requests.controller;
    try {
      const session = await getReplaySession(caseId, signal);
      if (signal.aborted) return;
      const first = await getReplayFrame(caseId, 0, session.revision, signal);
      if (!signal.aborted) this.update({ session, frames: [first] });
    } catch (caught) {
      if (!signal.aborted && !isAbortError(caught)) this.update({ error: asApiError(caught) });
    } finally {
      if (!signal.aborted) this.update({ busy: false });
    }
  };

  setPlaying = (playing: boolean) => this.update({ playing });

  seek = (target: number) => this.move(target, true);

  advance = () => {
    const { cursor, session } = this.state;
    if (!session || this.requests?.moving) return;
    if (cursor >= session.last_step) {
      this.setPlaying(false);
      return;
    }
    return this.move(cursor + 1, false);
  };

  private merge(added: ReplayFrame[]) {
    if (added.length === 0) return this.state.frames;
    const frames = new Map(this.state.frames.map((frame) => [frame.step, frame]));
    for (const frame of added) if (!frames.has(frame.step)) frames.set(frame.step, frame);
    return [...frames.values()].sort((a, b) => a.step - b.step);
  }

  private frameError(caught: unknown, requests: ReplayRequests, session: ReplaySession, prefetch = false) {
    if (requests.controller.signal.aborted || isAbortError(caught)) return;
    const error = asApiError(caught);
    if (error.code === "revision_mismatch") {
      void this.start(session.case_id);
    } else if (!prefetch) {
      this.update({ error, playing: false });
    }
  }

  private async move(target: number, pause: boolean) {
    const { session } = this.state;
    const requests = this.requests;
    if (!session || !requests) return;
    requests.target = Math.max(0, Math.min(session.last_step, target));
    if (pause) this.update({ playing: false });
    if (requests.moving) {
      if (pause) this.update({ busy: true });
      return;
    }

    requests.moving = true;
    const { signal } = requests.controller;
    try {
      while (requests.target !== null) {
        const next = requests.target;
        requests.target = null;
        const missing = missingSteps(this.state.frames.map((frame) => frame.step), next);
        if (pause && missing.length) this.update({ busy: true });
        const added: ReplayFrame[] = [];
        try {
          for (const step of missing) {
            if (!this.state.frames.some((frame) => frame.step === step)) {
              added.push(await getReplayFrame(session.case_id, step, session.revision, signal));
              if (signal.aborted) return;
            }
            if (requests.target !== null) break;
          }
        } catch (caught) {
          if (signal.aborted) return;
          if (requests.target === null || asApiError(caught).code === "revision_mismatch") throw caught;
        }
        const frames = this.merge(added);
        if (requests.target === null) this.update({ frames, cursor: next, error: null });
        else if (frames !== this.state.frames) this.update({ frames });
      }
    } catch (caught) {
      requests.target = null;
      this.frameError(caught, requests, session);
    } finally {
      requests.moving = false;
      if (!signal.aborted && this.state.busy) this.update({ busy: false });
    }
  }

  prefetch = () => {
    const { session, cursor, frames } = this.state;
    const requests = this.requests;
    if (!session || !requests) return;
    const { signal } = requests.controller;
    for (const step of [cursor + 1, cursor + 2]) {
      if (step > session.last_step || requests.prefetching.has(step) || frames.some((frame) => frame.step === step)) continue;
      requests.prefetching.add(step);
      void getReplayFrame(session.case_id, step, session.revision, signal)
        .then((frame) => {
          if (!signal.aborted && !this.state.frames.some((item) => item.step === step)) {
            this.update({ frames: this.merge([frame]) });
          }
        })
        .catch((caught: unknown) => this.frameError(caught, requests, session, true))
        .finally(() => { requests.prefetching.delete(step); });
    }
  };
}
