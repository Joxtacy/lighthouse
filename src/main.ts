import type { Database } from "bun:sqlite";
import { loadConfig } from "./config.ts";
import { openDatabase } from "./db.ts";
import { formatEvent } from "./feed/format.ts";
import { EventStore } from "./feed/event-store.ts";
import { FeedHub } from "./feed/hub.ts";
import { startHttp } from "./http/server.ts";
import { createLogger, setLogLevel, type Logger } from "./log.ts";
import { ProfileService } from "./profiles/service.ts";
import { ProfileStore } from "./profiles/store.ts";
import { SessionManager, type ManagerOptions } from "./session/manager.ts";
import { TimerService } from "./timer/service.ts";
import { ProgressService } from "./progress/service.ts";
import { RunStore } from "./timer/runs.ts";
import { TimerStore } from "./timer/store.ts";

export interface ServiceOptions extends Partial<ManagerOptions> {
  db: Database;
  port: number;
  log?: Logger;
  logEvents?: boolean;
  adminToken?: string;
  historySize?: number;
  progressPollMs?: number; // tests only
  progressCatchUpMs?: number; // tests only
}

export interface Service {
  manager: SessionManager;
  hub: FeedHub;
  profiles: ProfileService;
  timers: TimerService;
  progress: ProgressService;
  url: string;
  stop(): void;
}

export function startService(opts: ServiceOptions): Service {
  const log = opts.log ?? createLogger();
  const store = new ProfileStore(opts.db);
  const manager = new SessionManager({ ...opts, log });
  const hub = new FeedHub(manager, store, new EventStore(opts.db, opts.historySize), log);
  const timers = new TimerService(new TimerStore(opts.db), new RunStore(opts.db), store, manager, hub, log);
  const progress = new ProgressService(store, manager, hub, log, opts.progressPollMs, opts.progressCatchUpMs);
  const profiles = new ProfileService(store, manager, hub, timers, progress, log);
  if (opts.logEvents ?? true) {
    const colour = process.stdout.isTTY ?? false;
    hub.on("event", ({ slug, event }) => console.log(formatEvent(slug, event, colour)));
  }
  const http = startHttp({ port: opts.port, hub, profiles: store, service: profiles, timers, log, adminToken: opts.adminToken });
  log.info(opts.adminToken ? "admin token required for changes" : "no ADMIN_TOKEN set: anyone on the network can change profiles");
  profiles.startAll();
  return {
    manager,
    hub,
    profiles,
    timers,
    progress,
    url: `http://localhost:${http.port}`,
    stop() {
      progress.stop();
      manager.stopAll();
      http.stop(true);
    },
  };
}

export function stopOnSignals(service: Pick<Service, "stop">, log: Logger, db?: Database) {
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      log.info(`received ${sig}, shutting down`);
      service.stop();
      db?.close();
      process.exit(0);
    });
  }
}

if (import.meta.main) {
  const config = loadConfig();
  setLogLevel(config.logLevel);
  const log = createLogger();
  try {
    const db = openDatabase(config.dbPath);
    log.info("database ready", { path: config.dbPath });
    const service = startService({ db, port: config.port, log, logEvents: config.logEvents, adminToken: config.adminToken, historySize: config.historySize });
    log.info(`admin: ${service.url}/`);
    stopOnSignals(service, log, db);
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
