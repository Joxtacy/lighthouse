import { loadConfig } from "./config.ts";
import { formatEvent } from "./feed/format.ts";
import { FeedHub } from "./feed/hub.ts";
import { startHttp } from "./http/server.ts";
import { createLogger, setLogLevel, type Logger } from "./log.ts";
import { parseProfile, StaticProfiles, type Profile } from "./profile.ts";
import { SessionManager, type ManagerOptions } from "./session/manager.ts";

export interface ServiceOptions extends Partial<ManagerOptions> {
  port: number;
  log?: Logger;
  logEvents?: boolean;
}

export interface Service {
  manager: SessionManager;
  hub: FeedHub;
  url: string;
  stop(): void;
}

export function startService(profiles: Profile[], opts: ServiceOptions): Service {
  const log = opts.log ?? createLogger();
  const store = new StaticProfiles(profiles);
  const manager = new SessionManager({ ...opts, log });
  const hub = new FeedHub(manager, store);
  if (opts.logEvents ?? true) {
    const colour = process.stdout.isTTY ?? false;
    hub.on("event", ({ slug, event }) => console.log(formatEvent(slug, event, colour)));
  }
  const http = startHttp({ port: opts.port, hub, profiles: store, log });
  for (const p of store.list()) manager.apply(p);
  return {
    manager,
    hub,
    url: `http://localhost:${http.port}`,
    stop() {
      manager.stopAll();
      http.stop(true);
    },
  };
}

export async function loadProfiles(path: string): Promise<Profile[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`profile file not found: ${path} (set DEV_PROFILE)`);
  const json: unknown = await file.json();
  return (Array.isArray(json) ? json : [json]).map(parseProfile);
}

export function stopOnSignals(service: Pick<Service, "stop">, log: Logger) {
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
    const service = startService(profiles, { port: config.port, log, logEvents: config.logEvents });
    for (const p of profiles) log.info(`overlay: ${service.url}/overlay/${p.slug}`);
    stopOnSignals(service, log);
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
