import { describe, expect, test } from "bun:test";
import {
  applyAction,
  applyCountdownEnd,
  applyGoal,
  applyTeamDone,
  elapsedMs,
  IDLE,
  TimerConflictError,
  type StartContext,
  type Timer,
} from "../src/timer/timer.ts";

const NONE: StartContext = { goaledSlots: [], teamDone: false };
const SLOTS = ["Jox_Peggle", "Jox_Refunct"];
const start = (at = 1000, ctx = NONE) => applyAction(IDLE, "start", at, ctx);
const goal = (slot: string, at: number, approximate = false) => ({ slot, at, approximate });

describe("elapsed time", () => {
  test("idle is zero; running counts from start", () => {
    expect(elapsedMs(IDLE, 5000)).toBe(0);
    expect(elapsedMs(start(1000), 4500)).toBe(3500);
  });

  test("pauses are excluded, across several pause/resume cycles", () => {
    let t = start(0);
    t = applyAction(t, "pause", 10_000, NONE); // 10 s run
    expect(elapsedMs(t, 99_999)).toBe(10_000); // frozen while paused
    t = applyAction(t, "resume", 15_000, NONE); // 5 s pause
    t = applyAction(t, "pause", 20_000, NONE); // +5 s run
    t = applyAction(t, "resume", 30_000, NONE); // 10 s pause
    expect(t.pausedMs).toBe(15_000);
    expect(elapsedMs(t, 31_000)).toBe(16_000);
  });

  test("frozen at finish", () => {
    let t = start(0);
    t = applyAction(t, "finish", 7_000, NONE);
    expect(t).toMatchObject({ state: "finished", finishedAt: 7_000, finishedBy: null });
    expect(elapsedMs(t, 1_000_000)).toBe(7_000);
  });

  test("finishing while paused keeps the shown time", () => {
    let t = start(0);
    t = applyAction(t, "pause", 10_000, NONE);
    t = applyAction(t, "finish", 25_000, NONE);
    expect(elapsedMs(t, 99_999)).toBe(10_000);
    expect(t).toMatchObject({ state: "finished", finishedAt: 25_000, pausedMs: 15_000, pausedAt: null });
  });
});

describe("actions", () => {
  test("toggle cycles start → pause → resume, and is harmless when finished", () => {
    let t = applyAction(IDLE, "toggle", 0, NONE);
    expect(t.state).toBe("running");
    t = applyAction(t, "toggle", 1000, NONE);
    expect(t.state).toBe("paused");
    t = applyAction(t, "toggle", 2000, NONE);
    expect(t.state).toBe("running");
    t = applyAction(t, "finish", 3000, NONE);
    expect(applyAction(t, "toggle", 4000, NONE)).toBe(t);
  });

  test("repeating an action whose result already holds changes nothing", () => {
    const running = start(0);
    expect(applyAction(running, "start", 50, NONE)).toBe(running);
    expect(applyAction(running, "resume", 50, NONE)).toBe(running);
    const paused = applyAction(running, "pause", 100, NONE);
    expect(applyAction(paused, "pause", 200, NONE)).toBe(paused);
    const finished = applyAction(paused, "finish", 300, NONE);
    expect(applyAction(finished, "finish", 400, NONE)).toBe(finished);
  });

  test("actions that make no sense are conflicts", () => {
    expect(() => applyAction(IDLE, "pause", 0, NONE)).toThrow(TimerConflictError);
    expect(() => applyAction(IDLE, "resume", 0, NONE)).toThrow(TimerConflictError);
    expect(() => applyAction(IDLE, "finish", 0, NONE)).toThrow(TimerConflictError);
    const paused = applyAction(start(0), "pause", 1, NONE);
    expect(() => applyAction(paused, "start", 2, NONE)).toThrow(/reset it first/);
    const finished = applyAction(start(0), "finish", 1, NONE);
    expect(() => applyAction(finished, "start", 2, NONE)).toThrow(TimerConflictError);
    expect(() => applyAction(finished, "pause", 2, NONE)).toThrow(TimerConflictError);
    expect(() => applyAction(finished, "resume", 2, NONE)).toThrow(TimerConflictError);
  });

  test("reset clears everything, including goals", () => {
    let t = start(0);
    t = applyGoal(t, goal("Jox_Peggle", 500), SLOTS, "all");
    expect(t.goals).toHaveLength(1);
    expect(applyAction(t, "reset", 600, NONE)).toEqual(IDLE);
    const finished = applyAction(t, "finish", 700, NONE);
    expect(applyAction(finished, "reset", 800, NONE)).toEqual(IDLE);
  });
});

describe("goals", () => {
  test("all: finishes at the second slot's goal, credited to it", () => {
    let t = start(1000);
    t = applyGoal(t, goal("Jox_Peggle", 5000), SLOTS, "all");
    expect(t.state).toBe("running");
    t = applyGoal(t, goal("Jox_Refunct", 9000), SLOTS, "all");
    expect(t).toMatchObject({ state: "finished", finishedAt: 9000, finishedBy: "Jox_Refunct" });
    expect(elapsedMs(t, 99_999)).toBe(8000);
    expect(t.goals.map((g) => [g.slot, g.at])).toEqual([["Jox_Peggle", 5000], ["Jox_Refunct", 9000]]);
  });

  test("any: the first goal finishes", () => {
    const t = applyGoal(start(1000), goal("Jox_Refunct", 4000), SLOTS, "any");
    expect(t).toMatchObject({ state: "finished", finishedAt: 4000, finishedBy: "Jox_Refunct" });
  });

  test("a goal while paused finishes with the time frozen at the pause", () => {
    let t = start(0);
    t = applyGoal(t, goal("Jox_Peggle", 1000), SLOTS, "all");
    t = applyAction(t, "pause", 2000, NONE);
    t = applyGoal(t, goal("Jox_Refunct", 5000), SLOTS, "all");
    expect(t).toMatchObject({ state: "finished", finishedAt: 5000 });
    expect(elapsedMs(t, 99_999)).toBe(2000);
  });

  test("goals are ignored before start and after finish, and for other slots", () => {
    expect(applyGoal(IDLE, goal("Jox_Peggle", 1), SLOTS, "any")).toBe(IDLE);
    const finished = applyAction(start(0), "finish", 10, NONE);
    expect(applyGoal(finished, goal("Jox_Peggle", 20), SLOTS, "any")).toBe(finished);
    const running = start(0);
    expect(applyGoal(running, goal("Mika", 5), SLOTS, "any")).toBe(running);
  });

  test("a slot's second goal signal is ignored (first one wins)", () => {
    let t = applyGoal(start(0), goal("Jox_Peggle", 100), SLOTS, "all");
    const again = applyGoal(t, goal("Jox_Peggle", 200, true), SLOTS, "all");
    expect(again).toBe(t);
  });

  test("slots already at goal when started count for all, but never finish by themselves", () => {
    let t = start(1000, { goaledSlots: ["Jox_Peggle"], teamDone: false });
    expect(t.goals).toEqual([{ slot: "Jox_Peggle", at: null, approximate: false, beforeStart: true }]);
    // a late status signal for that slot changes nothing
    expect(applyGoal(t, goal("Jox_Peggle", 2000, true), SLOTS, "any")).toBe(t);
    t = applyGoal(t, goal("Jox_Refunct", 3000), SLOTS, "all");
    expect(t).toMatchObject({ state: "finished", finishedAt: 3000, finishedBy: "Jox_Refunct" });
  });

  test("approximate goals are recorded as such", () => {
    const t = applyGoal(start(0), goal("Jox_Peggle", 500, true), SLOTS, "any");
    expect(t.goals[0]).toEqual({ slot: "Jox_Peggle", at: 500, approximate: true, beforeStart: false });
    expect(t.state).toBe("finished");
  });

  test("a goal detected before the recorded start can't produce negative time", () => {
    const t = applyGoal(start(1000), goal("Jox_Peggle", 400, true), SLOTS, "any");
    expect(elapsedMs(t, 5000)).toBe(0);
  });
});

describe("server countdown", () => {
  test("starts an idle timer at the countdown's end, with the usual start context", () => {
    const t = applyCountdownEnd(IDLE, 5000, { goaledSlots: ["Jox_Peggle"], teamDone: false });
    expect(t).toMatchObject({ state: "running", startedAt: 5000 });
    expect(t.goals).toEqual([{ slot: "Jox_Peggle", at: null, approximate: false, beforeStart: true }]);
  });

  test("leaves a running, paused or finished timer alone", () => {
    const running = start(1000);
    const paused = applyAction(running, "pause", 2000, NONE);
    const finished = applyAction(running, "finish", 3000, NONE);
    for (const t of [running, paused, finished]) expect(applyCountdownEnd(t, 9000, NONE)).toBe(t);
  });
});

describe("everyone", () => {
  test("my goals are recorded but only the team-done signal finishes", () => {
    let t = start(0);
    t = applyGoal(t, goal("Jox_Peggle", 100), SLOTS, "everyone");
    t = applyGoal(t, goal("Jox_Refunct", 200), SLOTS, "everyone");
    expect(t.state).toBe("running");
    expect(t.goals).toHaveLength(2);
    t = applyTeamDone(t, { at: 900, lastPlayer: "Mika" }, "everyone");
    expect(t).toMatchObject({ state: "finished", finishedAt: 900, finishedBy: "Mika" });
  });

  test("team-done is ignored for all/any, before start, and when the team was already done at start", () => {
    const running = start(0);
    expect(applyTeamDone(running, { at: 1, lastPlayer: null }, "all")).toBe(running);
    expect(applyTeamDone(IDLE, { at: 1, lastPlayer: null }, "everyone")).toBe(IDLE);
    const alreadyDone: Timer = start(0, { goaledSlots: [], teamDone: true });
    expect(applyTeamDone(alreadyDone, { at: 1, lastPlayer: null }, "everyone")).toBe(alreadyDone);
  });
});
