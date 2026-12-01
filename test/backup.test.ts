import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackupService, backupInto, backupName, listBackups } from "../src/backup.ts";
import { loadConfig } from "../src/config.ts";
import { openDatabase } from "../src/db.ts";
import { renderMetrics } from "../src/http/metrics.ts";
import { createLogger, type Logger } from "../src/log.ts";
import { startService } from "../src/main.ts";
import { parseProfile } from "../src/profiles/profile.ts";
import { ProfileStore } from "../src/profiles/store.ts";
import { parseMetrics } from "./helpers.ts";

const HOUR = 60 * 60_000;
const T0 = Date.UTC(2026, 10, 30, 4, 30, 0); // 2026-11-30 04:30:00 UTC

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lighthouse-backup-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A logger that remembers errors, for checking a failure was reported. */
function recordingLog() {
  const errors: string[] = [];
  const base = createLogger("test");
  const log: Logger = { ...base, info: () => {}, error: (m) => errors.push(m), child: () => log };
  return { log, errors };
}

const user_version = (db: Database) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;

function dbWithProfile(path: string) {
  const db = openDatabase(path);
  new ProfileStore(db).create(parseProfile({ slug: "solo", name: "Solo", server: "localhost:38281", slots: ["Mika"] }));
  return db;
}

describe("backup files", () => {
  test("names sort by time, with the UTC time in them", () => {
    expect(backupName(T0)).toBe("lighthouse-20261130T043000Z.db");
    expect(backupName(T0 + 1234, 7)).toBe("lighthouse-20261130T043001Z-pre-v7.db");
  });

  test("a backup is a readable copy with the same rows, and lists with its time", () => {
    const db = dbWithProfile(join(dir, "lighthouse.db"));
    const file = backupInto(db, join(dir, "backups"), backupName(T0));
    expect(file.at).toBe(T0);
    expect(file.bytes).toBeGreaterThan(0);
    const copy = new Database(file.path, { readonly: true });
    expect(copy.query("SELECT slug FROM profiles").all()).toEqual([{ slug: "solo" }]);
    expect(user_version(copy)).toBe(user_version(db));
    copy.close();
    expect(listBackups(join(dir, "backups"))).toEqual([file]);
    expect(readdirSync(join(dir, "backups"))).toEqual([file.name]); // no temporary file left
  });

  test("listing ignores other files and temporary ones, newest first; a missing directory has none", () => {
    for (const name of [backupName(T0), backupName(T0 + HOUR, 8), backupName(T0 - HOUR), "notes.txt", backupName(T0 + 2 * HOUR) + ".tmp"]) {
      writeFileSync(join(dir, name), "x");
    }
    expect(listBackups(dir).map((f) => f.at)).toEqual([T0 + HOUR, T0, T0 - HOUR]);
    expect(listBackups(join(dir, "nope"))).toEqual([]);
  });
});

describe("BackupService", () => {
  test("backs up at start, then only when the newest is a day old, keeping the newest `keep`", () => {
    const db = dbWithProfile(join(dir, "lighthouse.db"));
    let now = T0;
    const backups = new BackupService(db, { dir: join(dir, "backups"), keep: 2, now: () => now, checkMs: 60 * HOUR }, recordingLog().log);
    backups.start();
    try {
      expect(backups.stats()).toEqual({ newestAt: T0, count: 1 });

      now = T0 + 23 * HOUR; // not due yet
      expect(backups.runIfDue()).toBeNull();
      expect(backups.stats().count).toBe(1);

      now = T0 + 24 * HOUR;
      expect(backups.runIfDue()?.at).toBe(now);
      now = T0 + 48 * HOUR;
      expect(backups.runIfDue()?.at).toBe(now);
      expect(listBackups(join(dir, "backups")).map((f) => f.at)).toEqual([T0 + 48 * HOUR, T0 + 24 * HOUR]); // pruned to 2
      expect(backups.stats()).toEqual({ newestAt: T0 + 48 * HOUR, count: 2 });
    } finally {
      backups.stop();
    }
  });

  test("a restart within the day makes no new backup", () => {
    const db = dbWithProfile(join(dir, "lighthouse.db"));
    const opts = { dir: join(dir, "backups"), keep: 14, checkMs: 60 * HOUR };
    const first = new BackupService(db, { ...opts, now: () => T0 }, recordingLog().log);
    first.start();
    first.stop();
    const second = new BackupService(db, { ...opts, now: () => T0 + 3 * HOUR }, recordingLog().log);
    second.start();
    second.stop();
    expect(second.stats()).toEqual({ newestAt: T0, count: 1 });
  });

  test("a leftover temporary file is removed at start", () => {
    const db = dbWithProfile(join(dir, "lighthouse.db"));
    const backupsDir = join(dir, "backups");
    backupInto(db, backupsDir, backupName(T0));
    writeFileSync(join(backupsDir, backupName(T0 + HOUR) + ".tmp"), "half a file");
    const backups = new BackupService(db, { dir: backupsDir, keep: 14, now: () => T0 + HOUR }, recordingLog().log);
    backups.start();
    backups.stop();
    expect(readdirSync(backupsDir)).toEqual([backupName(T0)]);
  });

  test("a failure is logged, not thrown, and leaves the stats stale", () => {
    const db = dbWithProfile(join(dir, "lighthouse.db"));
    const blocked = join(dir, "backups");
    writeFileSync(blocked, "a file where the directory should be");
    const { log, errors } = recordingLog();
    const backups = new BackupService(db, { dir: blocked, keep: 14, now: () => T0 }, log);
    expect(backups.runIfDue()).toBeNull();
    expect(errors).toEqual(["backup failed"]);
    expect(backups.stats()).toEqual({ newestAt: null, count: 0 });
  });
});

describe("backup before migrating", () => {
  /** Turns a current database back into a schema-7 one (before "category from my slot's game"). */
  function downgradeToV7(path: string) {
    const db = new Database(path);
    db.exec(`DROP TABLE scene_mappings; DROP TABLE game_categories;
             CREATE TABLE scene_categories (scene_name TEXT PRIMARY KEY, game_id TEXT NOT NULL, game_name TEXT NOT NULL,
               box_art_url TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
             INSERT INTO scene_categories VALUES ('Super Metroid', '1234', 'Super Metroid', '', 1);
             PRAGMA user_version = 7;`);
    db.close();
  }

  test("an older schema is copied first, and the copy still opens at that version", () => {
    const path = join(dir, "lighthouse.db");
    dbWithProfile(path).close();
    downgradeToV7(path);
    const backupsDir = join(dir, "backups");
    const db = openDatabase(path, { backupDir: backupsDir, now: () => T0 });
    expect(user_version(db)).toBeGreaterThan(7);
    expect(readdirSync(backupsDir)).toEqual([backupName(T0, 7)]);
    const copy = new Database(join(backupsDir, backupName(T0, 7)), { readonly: true });
    expect(user_version(copy)).toBe(7);
    expect(copy.query("SELECT scene_name FROM scene_categories").all()).toEqual([{ scene_name: "Super Metroid" }]);
    expect(copy.query("SELECT slug FROM profiles").all()).toEqual([{ slug: "solo" }]);
    copy.close();
  });

  test("a new database, a current one, or no backup dir: no copy", () => {
    const path = join(dir, "lighthouse.db");
    const backupsDir = join(dir, "backups");
    openDatabase(path, { backupDir: backupsDir }).close(); // new
    openDatabase(path, { backupDir: backupsDir }).close(); // current
    expect(existsSync(backupsDir)).toBe(false);
    downgradeToV7(path);
    openDatabase(path).close(); // migrated without a backup dir
    expect(existsSync(backupsDir)).toBe(false);
  });
});

describe("backup config", () => {
  test("defaults to backups/ next to the database, 14 kept", () => {
    expect(loadConfig({})).toMatchObject({ backupDir: join("data", "backups"), backupKeep: 14 });
    expect(loadConfig({ DB_PATH: "/data/lighthouse.db" }).backupDir).toBe("/data/backups");
  });

  test("BACKUP_DIR and BACKUP_KEEP; 0 or an in-memory database turns backups off", () => {
    expect(loadConfig({ BACKUP_DIR: "/backups", BACKUP_KEEP: "3" })).toMatchObject({ backupDir: "/backups", backupKeep: 3 });
    expect(loadConfig({ BACKUP_KEEP: "0" }).backupDir).toBeNull();
    expect(loadConfig({ DB_PATH: ":memory:" }).backupDir).toBeNull();
    expect(() => loadConfig({ BACKUP_KEEP: "-1" })).toThrow("BACKUP_KEEP");
  });
});

describe("metrics", () => {
  test("only what's configured is reported", () => {
    expect(parseMetrics(renderMetrics({ startedAt: 1_700_000_000, obs: null, twitch: null, backups: null, chat: null }))).toEqual({
      process_start_time_seconds: 1_700_000_000,
    });
  });

  test("OBS, the Twitch link and backups", () => {
    const base = { startedAt: 1, obs: () => "online" as const, backups: () => ({ newestAt: T0 + 999, count: 3 }), chat: () => true };
    expect(parseMetrics(renderMetrics({ ...base, twitch: () => ({ refreshedAt: T0 }) }))).toEqual({
      process_start_time_seconds: 1,
      lighthouse_obs_connected: 1,
      lighthouse_twitch_linked: 1,
      lighthouse_twitch_refreshed_timestamp_seconds: T0 / 1000,
      lighthouse_backup_newest_timestamp_seconds: T0 / 1000,
      lighthouse_backup_count: 3,
      lighthouse_chat_connected: 1,
    });
    const down = parseMetrics(
      renderMetrics({ ...base, obs: () => "offline", twitch: () => null, backups: () => ({ newestAt: null, count: 0 }), chat: () => false }),
    );
    expect(down).toMatchObject({ lighthouse_obs_connected: 0, lighthouse_twitch_linked: 0, lighthouse_backup_newest_timestamp_seconds: 0, lighthouse_chat_connected: 0 });
    expect(down).not.toHaveProperty("lighthouse_twitch_refreshed_timestamp_seconds");
  });

  test("GET /metrics on a service with backups on, open without the admin token", async () => {
    const before = Math.floor(Date.now() / 1000);
    const service = startService({
      db: dbWithProfile(join(dir, "lighthouse.db")),
      port: 0,
      logEvents: false,
      adminToken: "secret",
      log: recordingLog().log,
      backup: { dir: join(dir, "backups"), keep: 14 },
    });
    try {
      const res = await fetch(service.url + "/metrics");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toStartWith("text/plain; version=0.0.4");
      const m = parseMetrics(await res.text());
      expect(m.process_start_time_seconds).toBeGreaterThanOrEqual(before);
      expect(m.lighthouse_backup_count).toBe(1); // made at start
      expect(m.lighthouse_backup_newest_timestamp_seconds).toBeGreaterThanOrEqual(before);
      expect(m).not.toHaveProperty("lighthouse_obs_connected");
      expect(m).not.toHaveProperty("lighthouse_twitch_linked");
    } finally {
      service.stop();
    }
  });
});
