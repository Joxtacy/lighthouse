import type { Database } from "bun:sqlite";
import type { FinishWhen } from "../timer/timer.ts";
import type { Mode, Profile } from "./profile.ts";

export interface StoredProfile extends Profile {
  createdAt: number;
  updatedAt: number;
  seedName: string | null; // set by the service from RoomInfo, not by the user
}

interface Row {
  slug: string;
  name: string;
  server: string;
  password: string;
  slots: string;
  mode: Mode;
  font_size: number;
  max_entries: number;
  enabled: number;
  created_at: number;
  updated_at: number;
  seed_name: string | null;
  timer_finish_when: FinishWhen;
  timer_color_idle: string;
  timer_color_running: string;
  timer_color_paused: string;
  timer_color_finished: string;
  room_url: string | null;
  progress_color: string;
}

const COLUMNS =
  "slug, name, server, password, slots, mode, font_size, max_entries, enabled, created_at, updated_at, seed_name, " +
  "timer_finish_when, timer_color_idle, timer_color_running, timer_color_paused, timer_color_finished, " +
  "room_url, progress_color";

function fromRow(r: Row): StoredProfile {
  return {
    slug: r.slug,
    name: r.name,
    server: r.server,
    password: r.password,
    slots: JSON.parse(r.slots) as string[],
    mode: r.mode,
    fontSize: r.font_size,
    maxEntries: r.max_entries,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    seedName: r.seed_name,
    timerFinishWhen: r.timer_finish_when,
    timerColors: {
      idle: r.timer_color_idle,
      running: r.timer_color_running,
      paused: r.timer_color_paused,
      finished: r.timer_color_finished,
    },
    roomUrl: r.room_url,
    progressColor: r.progress_color,
  };
}

function params(p: Profile) {
  return {
    slug: p.slug,
    name: p.name,
    server: p.server,
    password: p.password,
    slots: JSON.stringify(p.slots),
    mode: p.mode,
    font_size: p.fontSize,
    max_entries: p.maxEntries,
    enabled: p.enabled ? 1 : 0,
    timer_finish_when: p.timerFinishWhen,
    timer_color_idle: p.timerColors.idle,
    timer_color_running: p.timerColors.running,
    timer_color_paused: p.timerColors.paused,
    timer_color_finished: p.timerColors.finished,
    room_url: p.roomUrl,
    progress_color: p.progressColor,
  };
}

export class SlugTakenError extends Error {}

/** Profiles in SQLite. Plain SQL, prepared once. */
export class ProfileStore {
  private readonly q;

  constructor(
    db: Database,
    private readonly now: () => number = Date.now,
  ) {
    this.q = {
      list: db.query<Row, []>(`SELECT ${COLUMNS} FROM profiles ORDER BY name COLLATE NOCASE, slug`),
      get: db.query<Row, { slug: string }>(`SELECT ${COLUMNS} FROM profiles WHERE slug = $slug`),
      insert: db.query<Row, ReturnType<typeof params> & { now: number }>(
        `INSERT INTO profiles (slug, name, server, password, slots, mode, font_size, max_entries, enabled, created_at, updated_at,
           timer_finish_when, timer_color_idle, timer_color_running, timer_color_paused, timer_color_finished,
           room_url, progress_color)
         VALUES ($slug, $name, $server, $password, $slots, $mode, $font_size, $max_entries, $enabled, $now, $now,
           $timer_finish_when, $timer_color_idle, $timer_color_running, $timer_color_paused, $timer_color_finished,
           $room_url, $progress_color)
         RETURNING ${COLUMNS}`,
      ),
      update: db.query<Row, ReturnType<typeof params> & { now: number }>(
        `UPDATE profiles SET name = $name, server = $server, password = $password, slots = $slots, mode = $mode,
           font_size = $font_size, max_entries = $max_entries, enabled = $enabled, updated_at = $now,
           timer_finish_when = $timer_finish_when, timer_color_idle = $timer_color_idle,
           timer_color_running = $timer_color_running, timer_color_paused = $timer_color_paused,
           timer_color_finished = $timer_color_finished, room_url = $room_url, progress_color = $progress_color
         WHERE slug = $slug
         RETURNING ${COLUMNS}`,
      ),
      delete: db.query<unknown, { slug: string }>(`DELETE FROM profiles WHERE slug = $slug`),
      setSeed: db.query<unknown, { slug: string; seed: string }>(`UPDATE profiles SET seed_name = $seed WHERE slug = $slug`),
    };
  }

  list(): StoredProfile[] {
    return this.q.list.all().map(fromRow);
  }

  get(slug: string): StoredProfile | undefined {
    const row = this.q.get.get({ slug });
    return row ? fromRow(row) : undefined;
  }

  /** Throws SlugTakenError if the slug exists. */
  create(p: Profile): StoredProfile {
    try {
      return fromRow(this.q.insert.get({ ...params(p), now: this.now() })!);
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed: profiles\.slug/.test(err.message)) {
        throw new SlugTakenError(`a profile with slug "${p.slug}" already exists`);
      }
      throw err;
    }
  }

  /** Replaces the profile with this slug. Returns undefined if there is none. */
  update(p: Profile): StoredProfile | undefined {
    const row = this.q.update.get({ ...params(p), now: this.now() });
    return row ? fromRow(row) : undefined;
  }

  /** Records the multiworld seen for the profile. Not a user edit, so updated_at stays. */
  setSeedName(slug: string, seed: string) {
    this.q.setSeed.run({ slug, seed });
  }

  delete(slug: string): boolean {
    return this.q.delete.run({ slug }).changes > 0;
  }
}
