// A fake Twitch: OAuth device code flow, refresh, validate and revoke (id.twitch.tv) plus Get Users,
// Search Categories and Modify Channel Information (api.twitch.tv), on one port. Shapes follow the
// dev.twitch.tv docs. Refresh tokens are one-time use, as for a Public client.
import type { TwitchEndpoints } from "../src/twitch/api.ts";

export interface FakeTwitchOptions {
  clientId?: string;
  /** Polls answered with authorization_pending before the user "approves". */
  pendingPolls?: number;
  /** Access token lifetime in seconds (default 14400, i.e. 4 h). */
  expiresIn?: number;
  categories?: { id: string; name: string }[];
}

const CATEGORIES = [
  { id: "1229", name: "Super Metroid" },
  { id: "9435", name: "The Legend of Zelda: A Link to the Past" },
  { id: "2692", name: "Super Mario 64" },
  { id: "509658", name: "Just Chatting" },
  { id: "490904", name: "Hollow Knight" },
];

export function startFakeTwitch(opts: FakeTwitchOptions = {}) {
  const clientId = opts.clientId ?? "test-client-id";
  const categories = opts.categories ?? CATEGORIES;
  let pendingPolls = opts.pendingPolls ?? 0;
  let expiresIn = opts.expiresIn ?? 14400;
  let n = 0;
  const access = new Set<string>();
  const refresh = new Set<string>();
  const patches: { broadcasterId: string; gameId: string; token: string }[] = [];
  const requests: string[] = [];
  const revoked: string[] = [];
  let deviceCode: string | null = null;
  let failPatches = 0;

  const issue = () => {
    n++;
    const t = { access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: expiresIn, scope: ["channel:manage:broadcast"], token_type: "bearer" };
    access.add(t.access_token);
    refresh.add(t.refresh_token);
    return t;
  };
  const err = (status: number, message: string) => Response.json({ status, message }, { status });
  const bearer = (req: Request) => /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}`);
      const formData = req.method === "POST" && url.pathname.startsWith("/oauth2/") ? new URLSearchParams(await req.text()) : null;
      if (formData && formData.get("client_id") !== clientId) return err(400, "invalid client");

      switch (`${req.method} ${url.pathname}`) {
        case "POST /oauth2/device": {
          deviceCode = `device-${crypto.randomUUID()}`;
          return Response.json({
            device_code: deviceCode,
            user_code: "ABCDEFGH",
            verification_uri: "https://www.twitch.tv/activate?public=true&device-code=ABCDEFGH",
            expires_in: 1800,
            interval: 5,
          });
        }
        case "POST /oauth2/token": {
          const grant = formData!.get("grant_type");
          if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
            if (!deviceCode || formData!.get("device_code") !== deviceCode) return err(400, "invalid device code");
            if (pendingPolls > 0) {
              pendingPolls--;
              return err(400, "authorization_pending");
            }
            deviceCode = null; // one time use
            return Response.json(issue());
          }
          if (grant === "refresh_token") {
            const rt = formData!.get("refresh_token") ?? "";
            if (!refresh.delete(rt)) return err(400, "Invalid refresh token");
            return Response.json(issue());
          }
          return err(400, "unsupported grant");
        }
        case "GET /oauth2/validate": {
          const t = /^OAuth (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
          if (!access.has(t)) return err(401, "invalid access token");
          return Response.json({ client_id: clientId, login: "joxtacy", scopes: ["channel:manage:broadcast"], user_id: "4242", expires_in: 3600 });
        }
        case "POST /oauth2/revoke": {
          const t = formData!.get("token") ?? "";
          revoked.push(t);
          access.delete(t);
          return new Response(null, { status: 200 });
        }
      }

      if (url.pathname.startsWith("/helix/")) {
        if (req.headers.get("client-id") !== clientId) return err(401, "Client-Id header mismatch");
        const token = bearer(req);
        if (!access.has(token)) return err(401, "Invalid OAuth token");
        if (req.method === "GET" && url.pathname === "/helix/users") {
          return Response.json({ data: [{ id: "4242", login: "joxtacy", display_name: "Joxtacy" }] });
        }
        if (req.method === "GET" && url.pathname === "/helix/search/categories") {
          const q = (url.searchParams.get("query") ?? "").toLowerCase();
          const first = Number(url.searchParams.get("first") ?? 20);
          const data = categories
            .filter((c) => c.name.toLowerCase().includes(q))
            .slice(0, first)
            .map((c) => ({ id: c.id, name: c.name, box_art_url: `https://static-cdn.jtvnw.net/ttv-boxart/${c.id}-52x72.jpg` }));
          return Response.json({ data, pagination: {} });
        }
        if (req.method === "PATCH" && url.pathname === "/helix/channels") {
          if (failPatches > 0) {
            failPatches--;
            return err(500, "Internal Server Error");
          }
          const body = (await req.json()) as { game_id: string };
          patches.push({ broadcasterId: url.searchParams.get("broadcaster_id") ?? "", gameId: body.game_id, token });
          return new Response(null, { status: 204 });
        }
      }
      return err(404, "not found");
    },
  });

  const base = `http://localhost:${server.port}`;
  return {
    clientId,
    endpoints: { idBase: base, apiBase: base } satisfies TwitchEndpoints,
    patches,
    requests,
    revoked,
    /** Expire every access token now (Twitch would answer 401). */
    expireAccessTokens() {
      access.clear();
    },
    /** Invalidate every refresh token (e.g. 30 days passed, or the user disconnected the app). */
    expireRefreshTokens() {
      refresh.clear();
    },
    setExpiresIn(s: number) {
      expiresIn = s;
    },
    failNextPatches(count: number) {
      failPatches = count;
    },
    stop() {
      server.stop(true);
    },
  };
}

export type FakeTwitch = ReturnType<typeof startFakeTwitch>;
