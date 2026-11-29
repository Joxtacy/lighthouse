import { createHash, timingSafeEqual } from "node:crypto";
import type { Logger } from "../log.ts";
import { MODES, ValidationError, type Mode } from "../profiles/profile.ts";
import { NotFoundError, type ProfileService } from "../profiles/service.ts";
import { SlugTakenError } from "../profiles/store.ts";
import { TimerNotFoundError, type TimerService } from "../timer/service.ts";
import { TIMER_ACTIONS, TimerConflictError, type TimerAction } from "../timer/timer.ts";
import { WebHostError } from "../webhost/client.ts";

type Handler = (req: Bun.BunRequest<string>) => Response | Promise<Response>;

const json = (data: unknown, status = 200) => Response.json(data, { status });
const error = (status: number, message: string) => json({ error: message }, status);

class UnauthorizedError extends Error {}

async function body(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new ValidationError("request body must be JSON");
  }
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/** `Authorization: Bearer <token>` check; compares digests so timing doesn't reveal the token. */
export function bearerMatches(req: Request, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  return m !== null && timingSafeEqual(digest(m[1]!.trim()), digest(token));
}

export interface ApiOptions {
  adminToken?: string;
}

/** Profile and control routes for Bun.serve. */
export function profileRoutes(profiles: ProfileService, timers: TimerService, log: Logger, opts: ApiOptions = {}) {
  /**
   * Wraps a handler: optional auth, and mapping of domain errors to HTTP statuses
   * (their messages are safe to return).
   */
  const h = (fn: Handler, { auth = false } = {}): Handler => async (req) => {
    try {
      if (auth && opts.adminToken && !bearerMatches(req, opts.adminToken)) throw new UnauthorizedError();
      return await fn(req);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        return Response.json({ error: "admin token required" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      }
      if (err instanceof ValidationError) return error(400, err.message);
      if (err instanceof NotFoundError || err instanceof TimerNotFoundError) return error(404, err.message);
      if (err instanceof TimerConflictError) return error(409, err.message);
      if (err instanceof WebHostError) return error(502, `room page: ${err.message}`);
      if (err instanceof SlugTakenError) return error(409, err.message);
      log.error("API request failed", { method: req.method, path: new URL(req.url).pathname, error: String(err) });
      return error(500, "internal error");
    }
  };
  const param = (req: Bun.BunRequest<string>, name: string) => (req.params as Record<string, string>)[name]!;
  const authed = { auth: true };

  return {
    "/api/profiles": {
      GET: h(() => json(profiles.list())),
      POST: h(async (req) => json(profiles.create(await body(req)), 201), authed),
    },
    "/api/profiles/:slug": {
      // The edit view's GET returns the password, so it is protected like the changes.
      GET: h((req) => json(profiles.get(param(req, "slug"), true)), authed),
      PUT: h(async (req) => json(profiles.update(param(req, "slug"), await body(req))), authed),
      DELETE: h((req) => {
        profiles.delete(param(req, "slug"));
        return new Response(null, { status: 204 });
      }, authed),
    },
    "/api/profiles/:slug/wake": {
      POST: h(async (req) => {
        await profiles.wakeRoom(param(req, "slug"));
        return json({ ok: true });
      }, authed),
    },
    "/api/profiles/:slug/enable": { POST: h((req) => json(profiles.setEnabled(param(req, "slug"), true)), authed) },
    "/api/profiles/:slug/disable": { POST: h((req) => json(profiles.setEnabled(param(req, "slug"), false)), authed) },
    // For the Stream Deck: curl -fsS -X POST http://host:8080/api/profiles/<slug>/mode/toggle
    "/api/profiles/:slug/mode/:mode": {
      POST: h((req) => {
        const mode = param(req, "mode");
        if (mode !== "toggle" && !MODES.includes(mode as Mode)) throw new ValidationError('mode must be "all", "mine" or "toggle"');
        return json(profiles.setMode(param(req, "slug"), mode as Mode | "toggle"));
      }, authed),
    },
    "/api/profiles/:slug/runs/:id": {
      DELETE: h((req) => {
        const id = Number(param(req, "id"));
        if (!Number.isSafeInteger(id) || id < 1) throw new ValidationError("run id must be a positive whole number");
        timers.deleteRun(param(req, "slug"), id);
        return new Response(null, { status: 204 });
      }, authed),
    },
    // For the Stream Deck: curl -fsS -X POST http://host:8080/api/profiles/<slug>/timer/toggle
    "/api/profiles/:slug/timer/:action": {
      POST: h((req) => {
        const action = param(req, "action");
        if (!TIMER_ACTIONS.includes(action as TimerAction)) {
          throw new ValidationError(`timer action must be one of ${TIMER_ACTIONS.join(", ")}`);
        }
        return json(timers.action(param(req, "slug"), action as TimerAction));
      }, authed),
    },
  };
}
