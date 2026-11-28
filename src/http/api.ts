import { ValidationError } from "../profiles/profile.ts";
import { NotFoundError, type ProfileService } from "../profiles/service.ts";
import { SlugTakenError } from "../profiles/store.ts";
import type { Logger } from "../log.ts";

type Handler = (req: Bun.BunRequest<string>) => Response | Promise<Response>;

const json = (data: unknown, status = 200) => Response.json(data, { status });
const error = (status: number, message: string) => json({ error: message }, status);

async function body(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new ValidationError("request body must be JSON");
  }
}

/** Maps domain errors to HTTP statuses; messages of these errors are safe to return. */
function handle(log: Logger, fn: Handler): Handler {
  return async (req) => {
    try {
      return await fn(req);
    } catch (err) {
      if (err instanceof ValidationError) return error(400, err.message);
      if (err instanceof NotFoundError) return error(404, err.message);
      if (err instanceof SlugTakenError) return error(409, err.message);
      log.error("API request failed", { method: req.method, path: new URL(req.url).pathname, error: String(err) });
      return error(500, "internal error");
    }
  };
}

/** Profile CRUD routes for Bun.serve. */
export function profileRoutes(profiles: ProfileService, log: Logger) {
  const h = (fn: Handler) => handle(log, fn);
  const slug = (req: Bun.BunRequest<string>) => (req.params as Record<string, string>).slug!;
  return {
    "/api/profiles": {
      GET: h(() => json(profiles.list())),
      POST: h(async (req) => json(profiles.create(await body(req)), 201)),
    },
    "/api/profiles/:slug": {
      // The admin edit view needs the password; the list never includes it.
      GET: h((req) => json(profiles.get(slug(req), true))),
      PUT: h(async (req) => json(profiles.update(slug(req), await body(req)))),
      DELETE: h((req) => {
        profiles.delete(slug(req));
        return new Response(null, { status: 204 });
      }),
    },
    "/api/profiles/:slug/enable": { POST: h((req) => json(profiles.setEnabled(slug(req), true))) },
    "/api/profiles/:slug/disable": { POST: h((req) => json(profiles.setEnabled(slug(req), false))) },
  };
}
