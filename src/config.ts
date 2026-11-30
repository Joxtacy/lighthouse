import { dirname, join } from "node:path";
import { isLogLevel, type LogLevel } from "./log.ts";

export interface Config {
  port: number;
  logLevel: LogLevel;
  /** Print each feed event to stdout. */
  logEvents: boolean;
  /** SQLite file; created with its directory if missing. */
  dbPath: string;
  /** Events kept per profile (overlay history after a restart or reload). */
  historySize: number;
  /** When set, changes (and reading a profile's password) require `Authorization: Bearer <token>`. */
  adminToken: string | undefined;
  /** obs-websocket v5 address, e.g. ws://192.168.1.20:4455. Unset: no OBS connection. */
  obsUrl: string | undefined;
  obsPassword: string;
  /** Client ID of the Twitch app (client type Public). Unset: no Twitch integration. */
  twitchClientId: string | undefined;
  /** Where daily and pre-migration backups go. Null: backups are off (BACKUP_KEEP=0, or an in-memory database). */
  backupDir: string | null;
  /** Backups kept. */
  backupKeep: number;
}

function int(env: Record<string, string | undefined>, key: string, def: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${key} must be a whole number from ${min} to ${max} (got "${raw}")`);
  return v;
}

/** Accepts host:port too (obs-websocket only speaks plain ws on the LAN unless set up behind a proxy). */
function obsUrl(raw: string | undefined): string | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  const url = /^wss?:\/\//i.test(s) ? s : `ws://${s}`;
  try {
    new URL(url);
  } catch {
    throw new Error(`OBS_URL must be like ws://192.168.1.20:4455 (got "${raw}")`);
  }
  return url;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const logLevel = (env.LOG_LEVEL ?? "info").toLowerCase();
  if (!isLogLevel(logLevel)) throw new Error(`LOG_LEVEL must be one of debug, info, warn, error (got "${env.LOG_LEVEL}")`);
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be a port number (got "${env.PORT}")`);
  const dbPath = env.DB_PATH ?? "data/lighthouse.db";
  const backupKeep = int(env, "BACKUP_KEEP", 14, 0, 1000);
  const backupDir = backupKeep === 0 || dbPath === ":memory:" ? null : env.BACKUP_DIR?.trim() || join(dirname(dbPath), "backups");
  return {
    port,
    logLevel,
    logEvents: !["0", "false", "no"].includes((env.LOG_EVENTS ?? "1").toLowerCase()),
    dbPath,
    adminToken: env.ADMIN_TOKEN?.trim() || undefined,
    historySize: int(env, "HISTORY_SIZE", 200, 50, 5000),
    obsUrl: obsUrl(env.OBS_URL),
    obsPassword: env.OBS_PASSWORD ?? "",
    twitchClientId: env.TWITCH_CLIENT_ID?.trim() || undefined,
    backupDir,
    backupKeep,
  };
}
