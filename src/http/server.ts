import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { FeedHub, ProfileSource } from "../feed/hub.ts";
import type { Logger } from "../log.ts";
import type { ProfileService } from "../profiles/service.ts";
import type { TimerService } from "../timer/service.ts";
import type { SceneCategoryService } from "../scenes/service.ts";
import type { TwitchAuth } from "../twitch/auth.ts";
import type { ChatService } from "../chat/service.ts";
import { chatRoutes, profileRoutes, sceneRoutes } from "./api.ts";
import { activeSseResponse, chatSseResponse, sseResponse } from "./sse.ts";
import { metricsResponse, type MetricsSource } from "./metrics.ts";
import { ACTIVE_SLUG } from "../profiles/profile.ts";

const PUBLIC_DIR = join(import.meta.dir, "../../public");

/** Explicit allow-list of static files; nothing else under public/ is reachable. */
const STATIC: Record<string, string> = {
  "/static/overlay.css": "overlay.css",
  "/static/overlay.js": "overlay.js",
  "/static/admin.css": "admin.css",
  "/static/admin.js": "admin.js",
  "/static/timer.css": "timer.css",
  "/static/timer.js": "timer.js",
  "/static/progress.css": "progress.css",
  "/static/progress.js": "progress.js",
  "/static/chat.css": "chat.css",
  "/static/chat.js": "chat.js",
  "/static/fonts.css": "fonts.css",
  "/static/fonts/OFL.txt": "fonts/OFL.txt",
  ...Object.fromEntries(
    readdirSync(join(PUBLIC_DIR, "fonts"))
      .filter((f) => f.endsWith(".woff2"))
      .map((f) => [`/static/fonts/${f}`, `fonts/${f}`]),
  ),
};

const NO_CACHE = { "Cache-Control": "no-cache" };

function file(name: string): Response {
  return new Response(Bun.file(join(PUBLIC_DIR, name)), { headers: NO_CACHE });
}

const notFound = () => new Response("Not found", { status: 404 });

export interface HttpDeps {
  port: number;
  hub: FeedHub;
  profiles: ProfileSource;
  service: ProfileService;
  timers: TimerService;
  scenes: SceneCategoryService;
  twitch: TwitchAuth | null;
  chat: ChatService;
  log: Logger;
  adminToken?: string;
  metrics: MetricsSource;
}

export function startHttp({ port, hub, profiles, service, timers, scenes, twitch, chat, log, adminToken, metrics }: HttpDeps) {
  const known = (slug: string) => slug === ACTIVE_SLUG || profiles.get(slug) !== undefined;
  const server = Bun.serve({
    port,
    routes: {
      "/": () => file("admin.html"),
      "/healthz": () => Response.json({ ok: true }),
      "/metrics": () => metricsResponse(metrics),
      // Static routes win over /overlay/:slug, which is why "chat" can't be a profile slug.
      "/overlay/chat": () => file("chat.html"),
      "/api/chat/stream": (req, srv) => chatSseResponse(req, srv, chat),
      // `active` pages and streams follow the active profile, and exist even when none is active.
      "/overlay/:slug": (req) => (known(req.params.slug) ? file("overlay.html") : notFound()),
      "/overlay/:slug/timer": (req) => (known(req.params.slug) ? file("timer.html") : notFound()),
      "/overlay/:slug/progress": (req) => (known(req.params.slug) ? file("progress.html") : notFound()),
      "/api/profiles/:slug/stream": (req, srv) =>
        req.params.slug === ACTIVE_SLUG
          ? activeSseResponse(req, srv, hub, service)
          : profiles.get(req.params.slug)
            ? sseResponse(req, srv, hub, req.params.slug)
            : notFound(),
      ...Object.fromEntries(Object.entries(STATIC).map(([path, name]) => [path, () => file(name)])),
      ...profileRoutes(service, timers, log, { adminToken }),
      ...sceneRoutes(scenes, twitch, log, { adminToken }),
      ...chatRoutes(chat, log, { adminToken }),
    },
    fetch: notFound,
    error(err) {
      log.error("request failed", { error: String(err) });
      return new Response("Internal error", { status: 500 });
    },
  });
  log.info(`HTTP listening on :${server.port}`);
  return server;
}
