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
}

function int(env: Record<string, string | undefined>, key: string, def: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${key} must be a whole number from ${min} to ${max} (got "${raw}")`);
  return v;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const logLevel = (env.LOG_LEVEL ?? "info").toLowerCase();
  if (!isLogLevel(logLevel)) throw new Error(`LOG_LEVEL must be one of debug, info, warn, error (got "${env.LOG_LEVEL}")`);
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be a port number (got "${env.PORT}")`);
  return {
    port,
    logLevel,
    logEvents: !["0", "false", "no"].includes((env.LOG_EVENTS ?? "1").toLowerCase()),
    dbPath: env.DB_PATH ?? "data/lighthouse.db",
    adminToken: env.ADMIN_TOKEN?.trim() || undefined,
    historySize: int(env, "HISTORY_SIZE", 200, 50, 5000),
  };
}
