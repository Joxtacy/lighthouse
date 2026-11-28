import type { FeedHub } from "../feed/hub.ts";
import type { Logger } from "../log.ts";
import type { ProfileStore } from "../profiles/store.ts";
import type { SessionManager } from "../session/manager.ts";
import type { TimerStore } from "./store.ts";
import { applyAction, applyCountdownEnd, applyGoal, applyTeamDone, elapsedMs, type Timer, type TimerAction } from "./timer.ts";

/** A timer as the API and overlays see it. Times are ms since epoch on the server clock. */
export interface TimerView extends Timer {
  serverTime: number; // so clients can correct for clock offset
  elapsedMs: number; // at serverTime
}

export class TimerNotFoundError extends Error {}

/** Applies manual actions and goal signals to each profile's timer, persists it and pushes it to overlays. */
export class TimerService {
  constructor(
    private readonly store: TimerStore,
    private readonly profiles: ProfileStore,
    private readonly manager: SessionManager,
    private readonly hub: FeedHub,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    manager.on("goal", ({ slug, slot, at, approximate }) => {
      const p = this.profiles.get(slug);
      if (!p) return;
      this.update(slug, (t) => applyGoal(t, { slot, at, approximate }, p.slots, p.timerFinishWhen), `goal: ${slot}${approximate ? " (approximate)" : ""}`);
    });
    manager.on("teamDone", ({ slug, at, approximate, lastPlayer }) => {
      const p = this.profiles.get(slug);
      if (!p) return;
      this.update(slug, (t) => applyTeamDone(t, { at, lastPlayer }, p.timerFinishWhen), `all games completed${approximate ? " (approximate)" : ""}`);
    });
    manager.on("countdownEnd", ({ slug, at }) => {
      if (!this.profiles.get(slug)) return;
      this.update(slug, (t) => applyCountdownEnd(t, at, this.manager.goalState(slug)), "start: server countdown");
    });
    hub.setTimerSource((slug) => this.view(slug));
  }

  view(slug: string): TimerView {
    const t = this.store.get(slug);
    const now = this.now();
    return { ...t, serverTime: now, elapsedMs: elapsedMs(t, now) };
  }

  /** Throws TimerNotFoundError, or TimerConflictError for actions that make no sense now. */
  action(slug: string, action: TimerAction): TimerView {
    if (!this.profiles.get(slug)) throw new TimerNotFoundError(`no profile "${slug}"`);
    this.update(slug, (t) => applyAction(t, action, this.now(), this.manager.goalState(slug)), action);
    return this.view(slug);
  }

  private update(slug: string, fn: (t: Timer) => Timer, what: string) {
    const before = this.store.get(slug);
    const after = fn(before);
    if (after === before) return;
    this.store.save(slug, after);
    this.log.info(`timer ${what}`, { slug, state: after.state });
    this.hub.timerChanged(slug, this.view(slug));
  }
}
