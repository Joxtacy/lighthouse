// Twitch HTTP calls: OAuth device code flow and the few Helix endpoints we use.
// Reference (read 2026-11-29): dev.twitch.tv/docs/authentication/getting-tokens-oauth (device code grant flow),
// /refresh-tokens, /validate-tokens, and the API reference for Get Users, Search Categories and
// Modify Channel Information; for chat (read 2026-12-01): Create EventSub Subscription, Get Global Chat Badges
// and Get Channel Chat Badges.

const TIMEOUT_MS = 10_000;
/** Reading chat over EventSub. Links made before the chat overlay lack it and need linking again. */
export const CHAT_SCOPE = "user:read:chat";
export const SCOPES = `channel:manage:broadcast ${CHAT_SCOPE}`;

export interface TwitchEndpoints {
  /** https://id.twitch.tv (OAuth) */
  idBase: string;
  /** https://api.twitch.tv (Helix) */
  apiBase: string;
}

export const TWITCH_ENDPOINTS: TwitchEndpoints = { idBase: "https://id.twitch.tv", apiBase: "https://api.twitch.tv" };

/** A Twitch request failed. `status` is the HTTP status (0 for a network error); `message` is safe to show. */
export class TwitchError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Twitch's own `message` field, e.g. "authorization_pending". */
    readonly twitchMessage?: string,
  ) {
    super(message);
  }
}

export interface DeviceCode {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number; // s
  interval: number; // s
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number; // s
  scope?: string[];
}

export interface Category {
  id: string;
  name: string;
  boxArtUrl: string;
}

async function call(url: string, init: RequestInit, what: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new TwitchError(`${what}: can't reach Twitch (${err instanceof Error ? err.message : String(err)})`, 0);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON error page
  }
  if (!res.ok) {
    const msg = (body as { message?: unknown } | null)?.message;
    const twitchMessage = typeof msg === "string" ? msg : undefined;
    throw new TwitchError(`${what}: Twitch answered ${res.status}${twitchMessage ? ` (${twitchMessage})` : ""}`, res.status, twitchMessage);
  }
  return body;
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields),
});

/** Box art URLs from Get Games are templates; search results come sized. Normalise to a small size. */
export function boxArt(url: string): string {
  return url.replace("{width}x{height}", "52x72");
}

/** One badge set from Get Global/Channel Chat Badges. */
export interface BadgeSet {
  set_id: string;
  versions: { id: string; title: string; image_url_1x: string; image_url_2x: string; image_url_4x: string }[];
}

export class TwitchApi {
  constructor(
    readonly clientId: string,
    private readonly endpoints: TwitchEndpoints = TWITCH_ENDPOINTS,
  ) {}

  // ---------- OAuth (id.twitch.tv) ----------

  /** Starts the device code flow. Public clients send no secret. */
  async startDevice(): Promise<DeviceCode> {
    return (await call(`${this.endpoints.idBase}/oauth2/device`, form({ client_id: this.clientId, scopes: SCOPES }), "start linking")) as DeviceCode;
  }

  /** Polls for the tokens. Throws TwitchError with twitchMessage "authorization_pending" until the user approves. */
  async pollDevice(deviceCode: string): Promise<Tokens> {
    return (await call(
      `${this.endpoints.idBase}/oauth2/token`,
      form({ client_id: this.clientId, scopes: SCOPES, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }),
      "linking",
    )) as Tokens;
  }

  /**
   * A Public client refreshes without a secret. Its refresh tokens expire 30 days after they're issued and
   * are one-time use: always store the new one.
   */
  async refresh(refreshToken: string): Promise<Tokens> {
    return (await call(
      `${this.endpoints.idBase}/oauth2/token`,
      form({ client_id: this.clientId, grant_type: "refresh_token", refresh_token: refreshToken }),
      "refreshing the Twitch token",
    )) as Tokens;
  }

  /** Twitch requires apps to validate their tokens (at startup and hourly). Throws TwitchError 401 if invalid. */
  async validate(accessToken: string): Promise<{ login: string; user_id: string; expires_in: number }> {
    return (await call(`${this.endpoints.idBase}/oauth2/validate`, { headers: { Authorization: `OAuth ${accessToken}` } }, "validating the Twitch token")) as {
      login: string;
      user_id: string;
      expires_in: number;
    };
  }

  async revoke(accessToken: string): Promise<void> {
    await call(`${this.endpoints.idBase}/oauth2/revoke`, form({ client_id: this.clientId, token: accessToken }), "unlinking");
  }

  // ---------- Helix (api.twitch.tv) ----------

  private helix(path: string, token: string, init: RequestInit = {}, what: string) {
    return call(`${this.endpoints.apiBase}/helix${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}`, "Client-Id": this.clientId },
    }, what);
  }

  /** The user the token belongs to. */
  async me(token: string): Promise<{ id: string; login: string; display_name: string }> {
    const res = (await this.helix("/users", token, {}, "reading the Twitch user")) as { data: { id: string; login: string; display_name: string }[] };
    const user = res.data[0];
    if (!user) throw new TwitchError("reading the Twitch user: no user in the answer", 200);
    return user;
  }

  async searchCategories(token: string, query: string, first = 10): Promise<Category[]> {
    const qs = new URLSearchParams({ query, first: String(first) });
    const res = (await this.helix(`/search/categories?${qs}`, token, {}, "searching Twitch categories")) as {
      data: { id: string; name: string; box_art_url: string }[];
    };
    return res.data.map((c) => ({ id: c.id, name: c.name, boxArtUrl: boxArt(c.box_art_url) }));
  }

  /** Modify Channel Information: sets the category. Twitch ignores an id it doesn't know (still 204). */
  async setCategory(token: string, broadcasterId: string, gameId: string): Promise<void> {
    await this.helix(`/channels?broadcaster_id=${encodeURIComponent(broadcasterId)}`, token, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ game_id: gameId }),
    }, "changing the Twitch category");
  }

  /** Create EventSub Subscription on a WebSocket session (202 Accepted). */
  async subscribe(token: string, type: string, condition: Record<string, string>, sessionId: string): Promise<void> {
    await this.helix("/eventsub/subscriptions", token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, version: "1", condition, transport: { method: "websocket", session_id: sessionId } }),
    }, `subscribing to ${type}`);
  }

  /** Global chat badges, or a channel's own (subscriber, bits) with `broadcasterId`. No scope needed. */
  async chatBadges(token: string, broadcasterId?: string): Promise<BadgeSet[]> {
    const path = broadcasterId ? `/chat/badges?broadcaster_id=${encodeURIComponent(broadcasterId)}` : "/chat/badges/global";
    const res = (await this.helix(path, token, {}, "reading chat badges")) as { data: BadgeSet[] };
    return res.data;
  }
}
