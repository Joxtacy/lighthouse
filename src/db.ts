import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { backupInto, backupName } from "./backup.ts";
import type { Logger } from "./log.ts";

/** Schema changes in order. user_version records how many have been applied. Never edit an applied entry; append. */
const MIGRATIONS = [
  `CREATE TABLE profiles (
     id          INTEGER PRIMARY KEY,
     slug        TEXT    NOT NULL UNIQUE,
     name        TEXT    NOT NULL,
     server      TEXT    NOT NULL,
     password    TEXT    NOT NULL DEFAULT '',   -- plaintext; LAN-only service
     slots       TEXT    NOT NULL,              -- JSON array of slot names
     mode        TEXT    NOT NULL DEFAULT 'all' CHECK (mode IN ('all', 'mine')),
     font_size   INTEGER NOT NULL DEFAULT 18,
     max_entries INTEGER NOT NULL DEFAULT 30,
     enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
     created_at  INTEGER NOT NULL,              -- ms since epoch
     updated_at  INTEGER NOT NULL
   )`,
  `CREATE TABLE events (
     id            INTEGER PRIMARY KEY,
     profile_id    INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
     ts            INTEGER NOT NULL,              -- ms since epoch
     type          TEXT    NOT NULL,              -- PrintJSON type
     involved_slot INTEGER,                       -- my AP slot id, if the event involves one
     key           INTEGER NOT NULL DEFAULT 0 CHECK (key IN (0, 1)),  -- progression received by my slot
     parts         TEXT    NOT NULL               -- JSON: normalised parts [{text, c?}]
   );
   CREATE INDEX events_by_profile ON events (profile_id, id)`,
  // seed_name of the multiworld last seen for the profile; a different one clears its history.
  `ALTER TABLE profiles ADD COLUMN seed_name TEXT`,
  // Run timer: settings on the profile, state in its own tables.
  `ALTER TABLE profiles ADD COLUMN timer_finish_when TEXT NOT NULL DEFAULT 'all'
     CHECK (timer_finish_when IN ('all', 'any', 'everyone'));
   ALTER TABLE profiles ADD COLUMN timer_color_idle     TEXT NOT NULL DEFAULT '#8fa3ad';
   ALTER TABLE profiles ADD COLUMN timer_color_running  TEXT NOT NULL DEFAULT '#8fd694';
   ALTER TABLE profiles ADD COLUMN timer_color_paused   TEXT NOT NULL DEFAULT '#8fa3ad';
   ALTER TABLE profiles ADD COLUMN timer_color_finished TEXT NOT NULL DEFAULT '#8fc9f0';
   CREATE TABLE timers (
     profile_id             INTEGER PRIMARY KEY REFERENCES profiles (id) ON DELETE CASCADE,
     state                  TEXT    NOT NULL CHECK (state IN ('idle', 'running', 'paused', 'finished')),
     started_at             INTEGER,            -- ms since epoch
     paused_at              INTEGER,            -- set while paused
     paused_ms              INTEGER NOT NULL DEFAULT 0,
     finished_at            INTEGER,
     finished_by            TEXT,               -- slot/player whose goal finished it
     team_done_before_start INTEGER NOT NULL DEFAULT 0 CHECK (team_done_before_start IN (0, 1))
   );
   CREATE TABLE timer_goals (
     profile_id   INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
     slot_name    TEXT    NOT NULL,
     at           INTEGER,                      -- null when before_start
     approximate  INTEGER NOT NULL DEFAULT 0 CHECK (approximate IN (0, 1)),
     before_start INTEGER NOT NULL DEFAULT 0 CHECK (before_start IN (0, 1)),
     PRIMARY KEY (profile_id, slot_name)
   )`,
  // Progress overlay: optional WebHost room URL (tracker API, current port) and the bar colour.
  `ALTER TABLE profiles ADD COLUMN room_url TEXT;
   ALTER TABLE profiles ADD COLUMN progress_color TEXT NOT NULL DEFAULT '#7fc1c6'`,
  // Past runs: one row each time a timer finishes; kept after reset. A timer that is finished now
  // becomes the first run, credited to the multiworld last seen.
  `CREATE TABLE timer_runs (
     id          INTEGER PRIMARY KEY,
     profile_id  INTEGER NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
     seed_name   TEXT,                -- the multiworld it was run in
     room_url    TEXT,                -- the profile's room URL at the time
     started_at  INTEGER NOT NULL,    -- ms since epoch
     finished_at INTEGER NOT NULL,
     elapsed_ms  INTEGER NOT NULL,    -- pauses excluded
     finished_by TEXT,                -- whose goal or release finished it; null after a manual finish
     finish_when TEXT    NOT NULL CHECK (finish_when IN ('all', 'any', 'everyone'))
   );
   CREATE INDEX timer_runs_by_profile ON timer_runs (profile_id, finished_at);
   INSERT INTO timer_runs (profile_id, seed_name, room_url, started_at, finished_at, elapsed_ms, finished_by, finish_when)
     SELECT t.profile_id, p.seed_name, p.room_url, t.started_at, t.finished_at,
            MAX(0, t.finished_at - t.started_at - t.paused_ms), t.finished_by, p.timer_finish_when
     FROM timers t JOIN profiles p ON p.id = t.profile_id
     WHERE t.state = 'finished' AND t.started_at IS NOT NULL AND t.finished_at IS NOT NULL`,
  // Twitch category per OBS scene: global settings, the Twitch link (one row at most) and the mapping.
  `CREATE TABLE settings (
     key   TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );
   CREATE TABLE twitch_auth (
     id            INTEGER PRIMARY KEY CHECK (id = 1),
     user_id       TEXT    NOT NULL,
     login         TEXT    NOT NULL,
     access_token  TEXT    NOT NULL,   -- plaintext; LAN-only service
     refresh_token TEXT    NOT NULL,   -- one-time use; a Public client's expires 30 days after issue
     expires_at    INTEGER NOT NULL,   -- access token expiry, ms since epoch
     refreshed_at  INTEGER NOT NULL,   -- when these tokens were issued
     scopes        TEXT    NOT NULL,   -- JSON array
     linked_at     INTEGER NOT NULL
   );
   CREATE TABLE scene_categories (
     scene_name  TEXT PRIMARY KEY,     -- OBS scene name (mapped by name, not uuid)
     game_id     TEXT NOT NULL,        -- Twitch category id
     game_name   TEXT NOT NULL,
     box_art_url TEXT NOT NULL DEFAULT '',
     updated_at  INTEGER NOT NULL
   )`,
  // Category from my slot's game: a scene maps to a fixed category or to "the game of my slot N" (in the
  // active profile); each Archipelago game's Twitch category is remembered. Existing mappings are kept.
  `CREATE TABLE scene_mappings (
     scene_name  TEXT PRIMARY KEY,
     kind        TEXT NOT NULL CHECK (kind IN ('category', 'slot')),
     game_id     TEXT,                 -- kind 'category': the Twitch category
     game_name   TEXT,
     box_art_url TEXT,
     slot        INTEGER,              -- kind 'slot': 1-based slot in the active profile's slot list
     updated_at  INTEGER NOT NULL,
     CHECK ((kind = 'category' AND game_id IS NOT NULL AND game_name IS NOT NULL) OR (kind = 'slot' AND slot >= 1))
   );
   INSERT INTO scene_mappings (scene_name, kind, game_id, game_name, box_art_url, updated_at)
     SELECT scene_name, 'category', game_id, game_name, box_art_url, updated_at FROM scene_categories;
   DROP TABLE scene_categories;
   CREATE TABLE game_categories (
     ap_game     TEXT PRIMARY KEY,     -- Archipelago game name, e.g. "A Link to the Past"
     game_id     TEXT NOT NULL,        -- its Twitch category
     game_name   TEXT NOT NULL,
     box_art_url TEXT NOT NULL DEFAULT '',
     confirmed   INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0, 1)),  -- 0: Twitch's best match, not checked yet
     updated_at  INTEGER NOT NULL
   )`,
];

export interface OpenOptions {
  /** Where to copy an existing database before migrating it (see backup.ts). Unset: no copy. */
  backupDir?: string;
  log?: Logger;
  now?: () => number;
}

/**
 * Opens (creating if needed) the database and applies pending migrations. Use ":memory:" for tests.
 * With `backupDir`, a database with data at an older schema is copied there first; if that fails, it
 * isn't migrated (throws).
 */
export function openDatabase(path: string, opts: OpenOptions = {}): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL"); // safe with WAL; a crash can lose only the last commits
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  const { user_version: version } = db.query("PRAGMA user_version").get() as { user_version: number };
  if (version > MIGRATIONS.length) {
    throw new Error(`database schema version ${version} is newer than this build supports (${MIGRATIONS.length})`);
  }
  if (version > 0 && version < MIGRATIONS.length && opts.backupDir && path !== ":memory:") {
    const file = backupInto(db, opts.backupDir, backupName((opts.now ?? Date.now)(), version));
    opts.log?.info("backup made before migrating", { file: file.name, from: version, to: MIGRATIONS.length });
  }
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
  return db;
}
