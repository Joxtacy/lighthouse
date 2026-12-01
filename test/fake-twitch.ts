// A fake Twitch: OAuth device code flow, refresh, validate and revoke (id.twitch.tv) plus Get Users,
// Search Categories, Modify Channel Information, Create EventSub Subscription and chat badges
// (api.twitch.tv), and an EventSub WebSocket at /ws, on one port. Shapes follow the dev.twitch.tv docs.
// Refresh tokens are one-time use, as for a Public client.
import type { ServerWebSocket } from "bun";
import type { TwitchEndpoints } from "../src/twitch/api.ts";

export interface FakeTwitchOptions {
  clientId?: string;
  /** Polls answered with authorization_pending before the user "approves". */
  pendingPolls?: number;
  /** Access token lifetime in seconds (default 14400, i.e. 4 h). */
  expiresIn?: number;
  categories?: { id: string; name: string }[];
  /** EventSub keepalive_timeout_seconds sent in the welcome (default 10, like Twitch). */
  keepaliveSeconds?: number;
}

interface WsData {
  reconnectFrom: string | null;
}

interface Session {
  id: string;
  ws: ServerWebSocket<WsData>;
  subs: Set<string>;
  keepalive: ReturnType<typeof setInterval> | null;
  muted: boolean;
}

/** A channel.chat.message event as Twitch sends it, from the parts a test cares about. */
export function chatEvent(o: {
  id?: string;
  userId?: string;
  login: string;
  name?: string;
  text: string;
  fragments?: { type: string; text: string; emote?: { id: string; emote_set_id: string; owner_id: string; format: string[] } | null; mention?: unknown }[];
  color?: string;
  badges?: { set_id: string; id: string; info: string }[];
  messageType?: string;
  reply?: { parent_user_login: string; parent_user_name: string } | null;
}) {
  return {
    broadcaster_user_id: "4242",
    broadcaster_user_login: "joxtacy",
    broadcaster_user_name: "Joxtacy",
    chatter_user_id: o.userId ?? `id-${o.login}`,
    chatter_user_login: o.login,
    chatter_user_name: o.name ?? o.login,
    message_id: o.id ?? crypto.randomUUID(),
    message: { text: o.text, fragments: o.fragments ?? [{ type: "text", text: o.text, cheermote: null, emote: null, mention: null }] },
    color: o.color ?? "",
    badges: o.badges ?? [],
    message_type: o.messageType ?? "text",
    cheer: null,
    reply: o.reply ? { parent_message_id: "p", parent_message_body: "…", parent_user_id: "pid", thread_message_id: "p", thread_user_id: "pid", thread_user_name: o.reply.parent_user_name, thread_user_login: o.reply.parent_user_login, ...o.reply } : null,
    channel_points_custom_reward_id: null,
    source_broadcaster_user_id: null,
    source_message_id: null,
    source_badges: null,
  };
}

const BADGES = {
  global: [
    { set_id: "moderator", versions: [{ id: "1", title: "Moderator", image_url_1x: "https://badges.test/mod/1", image_url_2x: "https://badges.test/mod/2", image_url_4x: "https://badges.test/mod/4" }] },
    { set_id: "subscriber", versions: [{ id: "0", title: "Subscriber", image_url_1x: "https://badges.test/sub-global/1", image_url_2x: "https://badges.test/sub-global/2", image_url_4x: "https://badges.test/sub-global/4" }] },
  ],
  channel: [
    { set_id: "subscriber", versions: [{ id: "0", title: "Subscriber", image_url_1x: "https://badges.test/sub-jox/1", image_url_2x: "https://badges.test/sub-jox/2", image_url_4x: "https://badges.test/sub-jox/4" }] },
  ],
};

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
  /** Token → its scopes. */
  const access = new Map<string, string[]>();
  const refresh = new Map<string, string[]>();
  let grantScopes: string[] | null = null;
  let deviceScopes: string[] = [];
  const keepaliveSeconds = opts.keepaliveSeconds ?? 10;
  const sessions = new Map<string, Session>();
  let sessionN = 0;
  const subscriptions: { type: string; sessionId: string; condition: Record<string, string> }[] = [];
  const patches: { broadcasterId: string; gameId: string; token: string }[] = [];
  const requests: string[] = [];
  const revoked: string[] = [];
  let deviceCode: string | null = null;
  let failPatches = 0;

  const issue = (scope: string[]) => {
    n++;
    const t = { access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: expiresIn, scope, token_type: "bearer" };
    access.set(t.access_token, scope);
    refresh.set(t.refresh_token, scope);
    return t;
  };
  const envelope = (type: string, payload: unknown, id: string = crypto.randomUUID(), extra: Record<string, string> = {}) =>
    JSON.stringify({ metadata: { message_id: id, message_type: type, message_timestamp: new Date().toISOString(), ...extra }, payload });
  const err = (status: number, message: string) => Response.json({ status, message }, { status });
  const bearer = (req: Request) => /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";

  const server = Bun.serve<WsData, never>({
    port: 0,
    websocket: {
      open(ws) {
        const id = `session-${++sessionN}`;
        const from = ws.data.reconnectFrom ? sessions.get(ws.data.reconnectFrom) : undefined;
        const session: Session = { id, ws, subs: new Set(from?.subs ?? []), keepalive: null, muted: false };
        sessions.set(id, session);
        ws.send(envelope("session_welcome", {
          session: { id, status: "connected", connected_at: new Date().toISOString(), keepalive_timeout_seconds: keepaliveSeconds, reconnect_url: null, recovery_url: null },
        }));
        session.keepalive = setInterval(() => {
          if (!session.muted) ws.send(envelope("session_keepalive", {}));
        }, (keepaliveSeconds * 1000) / 2);
      },
      message() {
        // Twitch ignores anything clients send (and disconnects them for it; not needed here)
      },
      close(ws) {
        for (const [id, s] of sessions) {
          if (s.ws !== ws) continue;
          if (s.keepalive) clearInterval(s.keepalive);
          sessions.delete(id);
        }
      },
    },
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        if (srv.upgrade(req, { data: { reconnectFrom: url.searchParams.get("reconnect") } })) return undefined;
        return err(400, "expected a WebSocket");
      }
      requests.push(`${req.method} ${url.pathname}`);
      const formData = req.method === "POST" && url.pathname.startsWith("/oauth2/") ? new URLSearchParams(await req.text()) : null;
      if (formData && formData.get("client_id") !== clientId) return err(400, "invalid client");

      switch (`${req.method} ${url.pathname}`) {
        case "POST /oauth2/device": {
          deviceCode = `device-${crypto.randomUUID()}`;
          deviceScopes = grantScopes ?? (formData!.get("scopes") ?? "").split(" ").filter(Boolean);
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
            return Response.json(issue(deviceScopes));
          }
          if (grant === "refresh_token") {
            const rt = formData!.get("refresh_token") ?? "";
            const scopes = refresh.get(rt);
            if (!scopes || !refresh.delete(rt)) return err(400, "Invalid refresh token");
            return Response.json(issue(scopes));
          }
          return err(400, "unsupported grant");
        }
        case "GET /oauth2/validate": {
          const t = /^OAuth (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
          if (!access.has(t)) return err(401, "invalid access token");
          return Response.json({ client_id: clientId, login: "joxtacy", scopes: access.get(t), user_id: "4242", expires_in: 3600 });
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
        if (req.method === "POST" && url.pathname === "/helix/eventsub/subscriptions") {
          const b = (await req.json()) as { type: string; version: string; condition: Record<string, string>; transport: { method: string; session_id: string } };
          if (!access.get(token)?.includes("user:read:chat")) return err(403, "subscription missing proper authorization");
          if (b.version !== "1" || b.transport?.method !== "websocket") return err(400, "bad request");
          const session = sessions.get(b.transport.session_id);
          if (!session) return err(400, "websocket transport session does not exist or has already disconnected");
          if (b.condition.user_id !== "4242") return err(403, "user_id must match the token");
          if (session.subs.has(b.type)) return err(409, "subscription already exists");
          session.subs.add(b.type);
          subscriptions.push({ type: b.type, sessionId: session.id, condition: b.condition });
          return Response.json({ data: [{ id: crypto.randomUUID(), status: "enabled", type: b.type, version: "1", condition: b.condition, transport: b.transport, cost: 0 }], total: 1, total_cost: 0, max_total_cost: 10 }, { status: 202 });
        }
        if (req.method === "GET" && url.pathname === "/helix/chat/badges/global") return Response.json({ data: BADGES.global });
        if (req.method === "GET" && url.pathname === "/helix/chat/badges") {
          return Response.json({ data: url.searchParams.get("broadcaster_id") === "4242" ? BADGES.channel : [] });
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
    eventSubUrl: `ws://localhost:${server.port}/ws`,
    patches,
    subscriptions,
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
    /** Links from now on get these scopes instead of the requested ones (e.g. a link made before chat). */
    grantScopes(scopes: string[] | null) {
      grantScopes = scopes;
    },
    /** EventSub sessions ever opened. */
    sessionsOpened() {
      return sessionN;
    },
    /** Open EventSub sessions (muted ones included). */
    sessionCount() {
      return sessions.size;
    },
    /** Sends a notification to every session subscribed to `type`. Returns the message id. */
    notify(type: string, event: unknown, id: string = crypto.randomUUID()) {
      for (const s of sessions.values()) {
        if (s.muted || !s.subs.has(type)) continue;
        s.ws.send(envelope("notification", { subscription: { id: "sub", type, version: "1", status: "enabled" }, event }, id, { subscription_type: type, subscription_version: "1" }));
      }
      return id;
    },
    /** session_reconnect to every session; the new socket keeps the old one's subscriptions. */
    askToReconnect() {
      for (const s of sessions.values()) {
        s.ws.send(envelope("session_reconnect", { session: { id: s.id, status: "reconnecting", keepalive_timeout_seconds: null, reconnect_url: `ws://localhost:${server.port}/ws?reconnect=${s.id}`, connected_at: "" } }));
      }
    },
    /** The connection goes dead without closing: no keepalives, no notifications. */
    muteSessions() {
      for (const s of sessions.values()) s.muted = true;
    },
    revoke(type: string) {
      for (const s of sessions.values()) {
        if (s.subs.delete(type)) s.ws.send(envelope("revocation", { subscription: { id: "sub", type, version: "1", status: "authorization_revoked" } }));
      }
    },
    setExpiresIn(s: number) {
      expiresIn = s;
    },
    failNextPatches(count: number) {
      failPatches = count;
    },
    stop() {
      for (const s of sessions.values()) if (s.keepalive) clearInterval(s.keepalive);
      server.stop(true);
    },
  };
}

export type FakeTwitch = ReturnType<typeof startFakeTwitch>;
