const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

let threshold: number = LEVELS.info;

export function setLogLevel(level: LogLevel) {
  threshold = LEVELS[level];
}

export function isLogLevel(s: string): s is LogLevel {
  return s in LEVELS;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

/** Plain line logger. Callers must never pass passwords; nothing here redacts. */
export function createLogger(scope = ""): Logger {
  const write = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    if (LEVELS[level] < threshold) return;
    const tag = scope ? ` [${scope}]` : "";
    const extra = fields && Object.keys(fields).length ? " " + JSON.stringify(fields) : "";
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)}${tag} ${msg}${extra}`;
    (level === "error" || level === "warn" ? console.error : console.log)(line);
  };
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
    child: (s) => createLogger(scope ? `${scope}/${s}` : s),
  };
}
