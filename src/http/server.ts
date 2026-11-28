import { join } from "node:path";
import type { FeedHub, ProfileSource } from "../feed/hub.ts";
import type { Logger } from "../log.ts";
import { sseResponse } from "./sse.ts";

const PUBLIC_DIR = join(import.meta.dir, "../../public");

/** Explicit allow-list of static files; nothing else under public/ is reachable. */
const STATIC: Record<string, string> = {
  "/static/overlay.css": "overlay.css",
  "/static/overlay.js": "overlay.js",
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
  log: Logger;
}

export function startHttp({ port, hub, profiles, log }: HttpDeps) {
  const server = Bun.serve({
    port,
    routes: {
      "/healthz": () => Response.json({ ok: true }),
      "/overlay/:slug": (req) => (profiles.get(req.params.slug) ? file("overlay.html") : notFound()),
      "/api/profiles/:slug/stream": (req, srv) =>
        profiles.get(req.params.slug) ? sseResponse(req, srv, hub, req.params.slug) : notFound(),
      ...Object.fromEntries(Object.entries(STATIC).map(([path, name]) => [path, () => file(name)])),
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
