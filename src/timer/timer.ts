// Run timer logic, without I/O. All times are ms since the epoch on the service's clock.
// Every function returns a new Timer (or the same object when nothing changes).

export type TimerState = "idle" | "running" | "paused" | "finished";
export type FinishWhen = "all" | "any" | "everyone";
export const FINISH_WHEN: readonly FinishWhen[] = ["all", "any", "everyone"];
export type TimerAction = "start" | "pause" | "resume" | "toggle" | "reset" | "finish";
export const TIMER_ACTIONS: readonly TimerAction[] = ["start", "pause", "resume", "toggle", "reset", "finish"];

export interface Goal {
  slot: string; // slot name from the profile
  at: number | null; // null when beforeStart
  approximate: boolean; // detected from the status key on reconnect, not from a Goal message
  beforeStart: boolean; // the slot had already reached its goal when the timer started
}

export interface Timer {
  state: TimerState;
  startedAt: number | null;
  pausedAt: number | null; // set while paused
  pausedMs: number; // total of completed pauses
  finishedAt: number | null;
  finishedBy: string | null; // slot (or, for "everyone", player) whose goal finished the timer
  goals: Goal[];
  teamDoneBeforeStart: boolean;
}

export const IDLE: Timer = {
  state: "idle",
  startedAt: null,
  pausedAt: null,
  pausedMs: 0,
  finishedAt: null,
  finishedBy: null,
  goals: [],
  teamDoneBeforeStart: false,
};

/** The action makes no sense in the current state (HTTP 409). */
export class TimerConflictError extends Error {}

/** Elapsed running time at `now`: (end − startedAt) − paused time; frozen once finished. */
export function elapsedMs(t: Timer, now: number): number {
  if (t.startedAt === null) return 0;
  const end = t.state === "finished" ? t.finishedAt! : t.state === "paused" ? t.pausedAt! : now;
  return Math.max(0, end - t.startedAt - t.pausedMs);
}

/** Context for actions: which of my slots were already at goal, and whether the whole team was. */
export interface StartContext {
  goaledSlots: string[];
  teamDone: boolean;
}

/**
 * Applies a manual action. Repeating an action whose result already holds returns `t` unchanged;
 * an action that makes no sense throws TimerConflictError.
 */
export function applyAction(t: Timer, action: TimerAction, now: number, ctx: StartContext): Timer {
  switch (action) {
    case "toggle":
      if (t.state === "idle") return applyAction(t, "start", now, ctx);
      if (t.state === "running") return applyAction(t, "pause", now, ctx);
      if (t.state === "paused") return applyAction(t, "resume", now, ctx);
      return t; // finished: a Stream Deck press is never an error
    case "start":
      if (t.state === "running") return t;
      if (t.state !== "idle") throw new TimerConflictError(`can't start: timer is ${t.state} (reset it first)`);
      return {
        ...IDLE,
        state: "running",
        startedAt: now,
        goals: ctx.goaledSlots.map((slot) => ({ slot, at: null, approximate: false, beforeStart: true })),
        teamDoneBeforeStart: ctx.teamDone,
      };
    case "pause":
      if (t.state === "paused") return t;
      if (t.state !== "running") throw new TimerConflictError(`can't pause: timer is ${t.state}`);
      return { ...t, state: "paused", pausedAt: now };
    case "resume":
      if (t.state === "running") return t;
      if (t.state !== "paused") throw new TimerConflictError(`can't resume: timer is ${t.state}`);
      return { ...t, state: "running", pausedMs: t.pausedMs + Math.max(0, now - t.pausedAt!), pausedAt: null };
    case "finish":
      if (t.state === "finished") return t;
      if (t.state === "idle") throw new TimerConflictError("can't finish: timer hasn't started");
      return finish(t, now, null);
    case "reset":
      return IDLE;
  }
}

/** Ends the timer at `at`. A pause in progress ends first, so the shown time doesn't jump. */
function finish(t: Timer, at: number, by: string | null): Timer {
  let pausedMs = t.pausedMs;
  if (t.state === "paused") pausedMs += Math.max(0, at - t.pausedAt!);
  // A goal detected late can't end the run before it started.
  const finishedAt = Math.max(at, t.startedAt!);
  return { ...t, state: "finished", pausedAt: null, pausedMs, finishedAt, finishedBy: by };
}

const active = (t: Timer) => t.state === "running" || t.state === "paused";

/**
 * One of my slots reached its goal. Records it (once per slot) while the timer is running or paused,
 * and finishes the timer when the profile's condition is met.
 */
export function applyGoal(
  t: Timer,
  goal: { slot: string; at: number; approximate: boolean },
  profileSlots: readonly string[],
  finishWhen: FinishWhen,
): Timer {
  if (!active(t) || !profileSlots.includes(goal.slot)) return t;
  if (t.goals.some((g) => g.slot === goal.slot)) return t;
  const next: Timer = { ...t, goals: [...t.goals, { ...goal, beforeStart: false }] };
  const done = new Set(next.goals.map((g) => g.slot));
  const met =
    finishWhen === "any" ? true : finishWhen === "all" ? profileSlots.every((s) => done.has(s)) : false;
  return met ? finish(next, goal.at, goal.slot) : next;
}

/**
 * The server's `!countdown` reached zero ("[Server]: GO"). Starts an idle timer at that moment; a running,
 * paused or finished timer is left alone, so a stray countdown can't restart a run or wipe a result.
 */
export function applyCountdownEnd(t: Timer, at: number, ctx: StartContext): Timer {
  return t.state === "idle" ? applyAction(t, "start", at, ctx) : t;
}

/** Every player on the team reached their goal ("everyone" condition). */
export function applyTeamDone(
  t: Timer,
  done: { at: number; lastPlayer: string | null },
  finishWhen: FinishWhen,
): Timer {
  if (finishWhen !== "everyone" || !active(t) || t.teamDoneBeforeStart) return t;
  return finish(t, done.at, done.lastPlayer);
}
