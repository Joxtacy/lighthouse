import { isLogLevel, type LogLevel } from "./log.ts";

export interface Config {
  logLevel: LogLevel;
  /** Milestone 1 only: path to a JSON file with one profile or an array of profiles. Replaced by SQLite in milestone 3. */
  devProfile: string;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const logLevel = (env.LOG_LEVEL ?? "info").toLowerCase();
  if (!isLogLevel(logLevel)) throw new Error(`LOG_LEVEL must be one of debug, info, warn, error (got "${env.LOG_LEVEL}")`);
  return { logLevel, devProfile: env.DEV_PROFILE ?? "profile.dev.json" };
}
