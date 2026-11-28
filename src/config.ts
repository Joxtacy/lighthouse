import { isLogLevel, type LogLevel } from "./log.ts";

export interface Config {
  port: number;
  logLevel: LogLevel;
  /** Print each feed event to stdout. */
  logEvents: boolean;
  /** SQLite file; created with its directory if missing. */
  dbPath: string;
  /** When set, changes (and reading a profile's password) require `Authorization: Bearer <token>`. */
  adminToken: string | undefined;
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
    dbPath: env.DB_PATH ?? "data/ap-feed.db",
    adminToken: env.ADMIN_TOKEN?.trim() || undefined,
  };
}
