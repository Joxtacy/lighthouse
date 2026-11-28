import { loadConfig } from "./config.ts";
import { formatEvent } from "./feed/format.ts";
import { createLogger, setLogLevel, type Logger } from "./log.ts";
import { parseProfile, type Profile } from "./profile.ts";
import { SessionManager, type ManagerOptions } from "./session/manager.ts";

export interface Service {
  manager: SessionManager;
  stop(): void;
}

/** Starts sessions for the given profiles and logs their events. Milestone 2 adds the HTTP side. */
export function startService(profiles: Profile[], opts: Partial<ManagerOptions> & { log?: Logger } = {}): Service {
  const log = opts.log ?? createLogger();
  const manager = new SessionManager({ ...opts, log });
  const colour = process.stdout.isTTY ?? false;
  manager.on("event", ({ slug, event }) => console.log(formatEvent(slug, event, colour)));
  for (const p of profiles) manager.apply(p);
  return { manager, stop: () => manager.stopAll() };
}

export async function loadProfiles(path: string): Promise<Profile[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`profile file not found: ${path} (set DEV_PROFILE)`);
  const json: unknown = await file.json();
  return (Array.isArray(json) ? json : [json]).map(parseProfile);
}

export function stopOnSignals(service: Service, log: Logger) {
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      log.info(`received ${sig}, shutting down`);
      service.stop();
      process.exit(0);
    });
  }
}

if (import.meta.main) {
  const config = loadConfig();
  setLogLevel(config.logLevel);
  const log = createLogger();
  try {
    const profiles = await loadProfiles(config.devProfile);
    stopOnSignals(startService(profiles, { log }), log);
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
