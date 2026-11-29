import type { Database } from "bun:sqlite";
import type { FinishWhen } from "./timer.ts";

/** A finished run, kept after the timer is reset. Times are ms since the epoch on the server clock. */
export interface Run {
  id: number;
  seedName: string | null; // the multiworld it was run in (null if the profile never connected)
  roomUrl: string | null; // the profile's room URL at the time
  startedAt: number;
  finishedAt: number;
  elapsedMs: number; // pauses excluded
  finishedBy: string | null; // whose goal or release finished it; null after a manual finish
  finishWhen: FinishWhen; // the profile's finish condition at the time
}

interface RunRow {
  id: number;
  seed_name: string | null;
  room_url: string | null;
  started_at: number;
  finished_at: number;
  elapsed_ms: number;
  finished_by: string | null;
  finish_when: FinishWhen;
}

const PROFILE_ID = "(SELECT id FROM profiles WHERE slug = $slug)";
/** The admin page lists this many; older runs stay in the database. */
export const RUNS_SHOWN = 50;

/** Past runs per profile (timer_runs). */
export class RunStore {
  private readonly q;

  constructor(db: Database) {
    this.q = {
      insert: db.query<unknown, Record<string, string | number | null>>(
        `INSERT INTO timer_runs (profile_id, seed_name, room_url, started_at, finished_at, elapsed_ms, finished_by, finish_when)
         SELECT id, $seed, $room, $started, $finished, $elapsed, $by, $when FROM profiles WHERE slug = $slug`,
      ),
      list: db.query<RunRow, { slug: string; limit: number }>(
        `SELECT id, seed_name, room_url, started_at, finished_at, elapsed_ms, finished_by, finish_when FROM timer_runs
         WHERE profile_id = ${PROFILE_ID} ORDER BY finished_at DESC, id DESC LIMIT $limit`,
      ),
      delete: db.query<unknown, { slug: string; id: number }>(
        `DELETE FROM timer_runs WHERE id = $id AND profile_id = ${PROFILE_ID}`,
      ),
    };
  }

  add(slug: string, run: Omit<Run, "id">) {
    this.q.insert.run({
      slug,
      seed: run.seedName,
      room: run.roomUrl,
      started: run.startedAt,
      finished: run.finishedAt,
      elapsed: run.elapsedMs,
      by: run.finishedBy,
      when: run.finishWhen,
    });
  }

  /** Newest first. */
  list(slug: string, limit = RUNS_SHOWN): Run[] {
    return this.q.list.all({ slug, limit }).map((r) => ({
      id: r.id,
      seedName: r.seed_name,
      roomUrl: r.room_url,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      elapsedMs: r.elapsed_ms,
      finishedBy: r.finished_by,
      finishWhen: r.finish_when,
    }));
  }

  /** False when the profile has no such run. */
  delete(slug: string, id: number): boolean {
    return this.q.delete.run({ slug, id }).changes > 0;
  }
}
