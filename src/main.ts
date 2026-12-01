import type { Database } from "bun:sqlite";
import { BackupService, type BackupOptions } from "./backup.ts";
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
import { SettingsStore } from "./settings.ts";
import { DEFAULT_OBS_TIMING, ObsClient, type ObsTiming } from "./obs/client.ts";
import { SceneCategoryService, type ActiveGames } from "./scenes/service.ts";
import { SceneStore } from "./scenes/store.ts";
import { TwitchApi, TWITCH_ENDPOINTS, type TwitchEndpoints } from "./twitch/api.ts";
import { TwitchAuth, type TwitchAuthOptions } from "./twitch/auth.ts";
import { TwitchLinkStore } from "./twitch/store.ts";
import { ChatService, type ChatOptions } from "./chat/service.ts";

export interface ServiceOptions extends Partial<ManagerOptions> {
  db: Database;
  port: number;
  log?: Logger;
  logEvents?: boolean;
  adminToken?: string;
  historySize?: number;
  progressPollMs?: number; // tests only
  progressCatchUpMs?: number; // tests only
  /** obs-websocket connection (OBS_URL, OBS_PASSWORD). Without it, scenes can't be followed. */
  obs?: { url: string; password: string; timing?: ObsTiming };
  /** Twitch app (TWITCH_CLIENT_ID). Without it, categories can't be set. */
  twitch?: { clientId: string; endpoints?: TwitchEndpoints; chat?: ChatOptions } & TwitchAuthOptions;
  sceneDebounceMs?: number; // tests only
  /** Daily backups (BACKUP_DIR, BACKUP_KEEP). Without it, none are made. */
  backup?: BackupOptions;
}

export interface Service {
  manager: SessionManager;
  hub: FeedHub;
  profiles: ProfileService;
  timers: TimerService;
  progress: ProgressService;
  scenes: SceneCategoryService;
  chat: ChatService;
  backups: BackupService | null;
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
  const settings = new SettingsStore(opts.db);
  const profiles = new ProfileService(store, manager, hub, timers, progress, settings, log);
  if (opts.logEvents ?? true) {
    const colour = process.stdout.isTTY ?? false;
    hub.on("event", ({ slug, event }) => console.log(formatEvent(slug, event, colour)));
  }
  const obs = opts.obs ? new ObsClient(opts.obs.url, opts.obs.password, log.child("obs"), opts.obs.timing ?? DEFAULT_OBS_TIMING) : null;
  const twitch = opts.twitch
    ? new TwitchAuth(new TwitchApi(opts.twitch.clientId, opts.twitch.endpoints ?? TWITCH_ENDPOINTS), new TwitchLinkStore(opts.db), log.child("twitch"), opts.twitch)
    : null;
  // The active profile's slots and their games, for scenes mapped to "the game of my slot N".
  const activeGames: ActiveGames = {
    slots() {
      const slug = profiles.activeSlug();
      const p = slug ? store.get(slug) : undefined;
      if (!slug || !p) return [];
      return p.slots.map((name, i) => ({ slot: i + 1, name, game: manager.slotGame(slug, name) }));
    },
    onChange(fn) {
      const offActive = profiles.on("active", () => fn());
      const offStatus = manager.on("status", ({ slug }) => {
        if (slug === profiles.activeSlug()) fn();
      });
      return () => (offActive(), offStatus());
    },
  };
  const scenes = new SceneCategoryService(new SceneStore(opts.db), obs, twitch, activeGames, log.child("scenes"), {
    debounceMs: opts.sceneDebounceMs,
  });
  const chat = new ChatService(twitch, settings, log.child("chat"), opts.twitch?.chat);
  const backups = opts.backup ? new BackupService(opts.db, opts.backup, log.child("backup")) : null;
  const startedAt = Math.floor(Date.now() / 1000);
  const http = startHttp({
    port: opts.port,
    hub,
    profiles: store,
    service: profiles,
    timers,
    scenes,
    twitch,
    chat,
    log,
    adminToken: opts.adminToken,
    metrics: {
      startedAt,
      obs: obs ? () => obs.state.state : null,
      twitch: twitch
        ? () => {
            const at = twitch.refreshedAt();
            return at === null ? null : { refreshedAt: at };
          }
        : null,
      backups: backups ? () => backups.stats() : null,
      chat: twitch ? () => chat.state().state === "online" : null,
    },
  });
  log.info(opts.adminToken ? "admin token required for changes" : "no ADMIN_TOKEN set: anyone on the network can change profiles");
  profiles.startAll();
  scenes.start();
  chat.start();
  backups?.start();
  if (!obs) log.info("OBS_URL not set: Twitch category per OBS scene is off");
  if (!twitch) log.info("TWITCH_CLIENT_ID not set: Twitch category per OBS scene and the chat overlay are off");
  return {
    manager,
    hub,
    profiles,
    timers,
    progress,
    scenes,
    chat,
    backups,
    url: `http://localhost:${http.port}`,
    stop() {
      backups?.stop();
      chat.stop();
      scenes.stop();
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
    const db = openDatabase(config.dbPath, { backupDir: config.backupDir ?? undefined, log: log.child("backup") });
    log.info("database ready", { path: config.dbPath });
    if (!config.backupDir) log.info("BACKUP_KEEP is 0: backups are off");
    const service = startService({
      db,
      port: config.port,
      log,
      logEvents: config.logEvents,
      adminToken: config.adminToken,
      historySize: config.historySize,
      obs: config.obsUrl ? { url: config.obsUrl, password: config.obsPassword } : undefined,
      twitch: config.twitchClientId ? { clientId: config.twitchClientId } : undefined,
      backup: config.backupDir ? { dir: config.backupDir, keep: config.backupKeep } : undefined,
    });
    log.info(`admin: ${service.url}/`);
    stopOnSignals(service, log, db);
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
