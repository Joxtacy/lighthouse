import type { Database } from "bun:sqlite";
import { IDLE, type Goal, type Timer, type TimerState } from "./timer.ts";

interface TimerRow {
  state: TimerState;
  started_at: number | null;
  paused_at: number | null;
  paused_ms: number;
  finished_at: number | null;
  finished_by: string | null;
  team_done_before_start: number;
}

interface GoalRow {
  slot_name: string;
  at: number | null;
  approximate: number;
  before_start: number;
}

const PROFILE_ID = "(SELECT id FROM profiles WHERE slug = $slug)";

/** One timer per profile, stored as timestamps so a running timer survives restarts. */
export class TimerStore {
  private readonly q;
  private readonly saveTx;

  constructor(db: Database) {
    this.q = {
      timer: db.query<TimerRow, { slug: string }>(
        `SELECT state, started_at, paused_at, paused_ms, finished_at, finished_by, team_done_before_start
         FROM timers WHERE profile_id = ${PROFILE_ID}`,
      ),
      goals: db.query<GoalRow, { slug: string }>(
        `SELECT slot_name, at, approximate, before_start FROM timer_goals
         WHERE profile_id = ${PROFILE_ID} ORDER BY before_start DESC, at, slot_name`,
      ),
      upsert: db.query<unknown, Record<string, string | number | null>>(
        `INSERT INTO timers (profile_id, state, started_at, paused_at, paused_ms, finished_at, finished_by, team_done_before_start)
         SELECT id, $state, $started_at, $paused_at, $paused_ms, $finished_at, $finished_by, $team_done_before_start
         FROM profiles WHERE slug = $slug
         ON CONFLICT (profile_id) DO UPDATE SET state = excluded.state, started_at = excluded.started_at,
           paused_at = excluded.paused_at, paused_ms = excluded.paused_ms, finished_at = excluded.finished_at,
           finished_by = excluded.finished_by, team_done_before_start = excluded.team_done_before_start`,
      ),
      clearGoals: db.query<unknown, { slug: string }>(`DELETE FROM timer_goals WHERE profile_id = ${PROFILE_ID}`),
      insertGoal: db.query<unknown, Record<string, string | number | null>>(
        `INSERT INTO timer_goals (profile_id, slot_name, at, approximate, before_start)
         SELECT id, $slot, $at, $approximate, $before_start FROM profiles WHERE slug = $slug`,
      ),
    };
    this.saveTx = db.transaction((slug: string, t: Timer) => {
      this.q.upsert.run({
        slug,
        state: t.state,
        started_at: t.startedAt,
        paused_at: t.pausedAt,
        paused_ms: t.pausedMs,
        finished_at: t.finishedAt,
        finished_by: t.finishedBy,
        team_done_before_start: t.teamDoneBeforeStart ? 1 : 0,
      });
      this.q.clearGoals.run({ slug });
      for (const g of t.goals) {
        this.q.insertGoal.run({ slug, slot: g.slot, at: g.at, approximate: g.approximate ? 1 : 0, before_start: g.beforeStart ? 1 : 0 });
      }
    });
  }

  /** The profile's timer; idle if it was never used. */
  get(slug: string): Timer {
    const r = this.q.timer.get({ slug });
    if (!r) return IDLE;
    const goals: Goal[] = this.q.goals.all({ slug }).map((g) => ({
      slot: g.slot_name,
      at: g.at,
      approximate: g.approximate === 1,
      beforeStart: g.before_start === 1,
    }));
    return {
      state: r.state,
      startedAt: r.started_at,
      pausedAt: r.paused_at,
      pausedMs: r.paused_ms,
      finishedAt: r.finished_at,
      finishedBy: r.finished_by,
      goals,
      teamDoneBeforeStart: r.team_done_before_start === 1,
    };
  }

  save(slug: string, t: Timer) {
    this.saveTx(slug, t);
  }
}
