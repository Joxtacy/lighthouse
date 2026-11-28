import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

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
];

/** Opens (creating if needed) the database and applies pending migrations. Use ":memory:" for tests. */
export function openDatabase(path: string): Database {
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
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
  return db;
}
