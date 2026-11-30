import type { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "./log.ts";

/**
 * Backups of the SQLite database, made with `VACUUM INTO`: a consistent, compacted copy taken while the
 * service runs (WAL included), restorable by copying it over the database file.
 *
 * Files are `lighthouse-<yyyymmdd>T<hhmmss>Z.db` (UTC), and `lighthouse-<…>Z-pre-v<N>.db` for the copy made
 * before migrating a schema at version N. Names sort by time, and the time in the name is what counts
 * (not the file's mtime, which a copy elsewhere can change).
 */
const NAME = /^lighthouse-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(?:-pre-v\d+)?\.db$/;
const TMP_SUFFIX = ".tmp";

export interface BackupFile {
  name: string;
  path: string;
  /** When it was made, ms since epoch (from the name). */
  at: number;
  bytes: number;
}

export function backupName(at: number, preVersion?: number): string {
  const stamp = new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"); // 20261130T043000Z
  return `lighthouse-${stamp}${preVersion === undefined ? "" : `-pre-v${preVersion}`}.db`;
}

/** Backups in `dir`, newest first. A missing directory has none. */
export function listBackups(dir: string): BackupFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files: BackupFile[] = [];
  for (const name of names) {
    const m = NAME.exec(name);
    if (!m) continue;
    const [, y, mo, d, h, mi, s] = m.map(Number) as number[];
    const path = join(dir, name);
    files.push({ name, path, at: Date.UTC(y!, mo! - 1, d!, h!, mi!, s!), bytes: statSync(path).size });
  }
  return files.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

/**
 * Copies the database to `dir/name`. Written to a temporary name first and renamed, so a half-written
 * file is never taken for a backup. Throws on failure (and leaves no temporary file behind).
 */
export function backupInto(db: Database, dir: string, name: string): BackupFile {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  const tmp = path + TMP_SUFFIX;
  rmSync(tmp, { force: true }); // VACUUM INTO refuses an existing file
  try {
    db.query("VACUUM INTO ?").run(tmp);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return { name, path, at: Date.parse(name.replace(NAME, "$1-$2-$3T$4:$5:$6Z")), bytes: statSync(path).size };
}

export interface BackupOptions {
  dir: string;
  /** Backups kept, newest first; older ones are deleted after each backup. At least 1. */
  keep: number;
  now?: () => number;
  /** How often to check whether a backup is due. */
  checkMs?: number;
  /** A backup is due when the newest is at least this old. */
  everyMs?: number;
}

export interface BackupStats {
  /** The newest backup's time in ms, or null when there are none. */
  newestAt: number | null;
  count: number;
}

const HOUR = 60 * 60_000;

/** Makes a backup when the newest is a day old (checked hourly, and at start), keeping the newest `keep`. */
export class BackupService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly checkMs: number;
  private readonly everyMs: number;

  constructor(
    private readonly db: Database,
    private readonly opts: BackupOptions,
    private readonly log: Logger,
  ) {
    this.now = opts.now ?? Date.now;
    this.checkMs = opts.checkMs ?? HOUR;
    this.everyMs = opts.everyMs ?? 24 * HOUR;
  }

  start() {
    if (this.timer) return;
    this.removeLeftovers();
    this.timer = setInterval(() => this.runIfDue(), this.checkMs);
    this.runIfDue();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  stats(): BackupStats {
    const files = listBackups(this.opts.dir);
    return { newestAt: files[0]?.at ?? null, count: files.length };
  }

  /** Makes a backup if the newest is old enough. Never throws: a failure is logged, and the metrics go stale. */
  runIfDue(): BackupFile | null {
    const newest = listBackups(this.opts.dir)[0];
    if (newest && this.now() - newest.at < this.everyMs) return null;
    try {
      return this.backupNow();
    } catch (err) {
      this.log.error("backup failed", { dir: this.opts.dir, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /** Makes a backup now and prunes old ones. Throws on failure. */
  backupNow(): BackupFile {
    const file = backupInto(this.db, this.opts.dir, backupName(this.now()));
    this.log.info("backup made", { file: file.name, bytes: file.bytes });
    this.prune();
    return file;
  }

  private prune() {
    for (const old of listBackups(this.opts.dir).slice(Math.max(1, this.opts.keep))) {
      try {
        rmSync(old.path);
        this.log.info("old backup deleted", { file: old.name });
      } catch (err) {
        this.log.warn("couldn't delete an old backup", { file: old.name, error: String(err) });
      }
    }
  }

  /** Temporary files from a backup interrupted by a crash or a stop. */
  private removeLeftovers() {
    let names: string[];
    try {
      names = readdirSync(this.opts.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith("lighthouse-") && name.endsWith(TMP_SUFFIX)) rmSync(join(this.opts.dir, name), { force: true });
    }
  }
}
