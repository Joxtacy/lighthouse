import type { Database } from "bun:sqlite";

/** The Twitch link: whose channel, and its tokens. Times are ms since the epoch. */
export interface TwitchLink {
  userId: string;
  login: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshedAt: number;
  scopes: string[];
  linkedAt: number;
}

interface Row {
  user_id: string;
  login: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
  refreshed_at: number;
  scopes: string;
  linked_at: number;
}

/** twitch_auth: at most one row. */
export class TwitchLinkStore {
  private readonly q;

  constructor(db: Database) {
    this.q = {
      get: db.query<Row, []>("SELECT * FROM twitch_auth WHERE id = 1"),
      save: db.query<unknown, Record<string, string | number>>(
        `INSERT INTO twitch_auth (id, user_id, login, access_token, refresh_token, expires_at, refreshed_at, scopes, linked_at)
         VALUES (1, $userId, $login, $access, $refresh, $expires, $refreshed, $scopes, $linked)
         ON CONFLICT (id) DO UPDATE SET user_id = $userId, login = $login, access_token = $access, refresh_token = $refresh,
           expires_at = $expires, refreshed_at = $refreshed, scopes = $scopes, linked_at = $linked`,
      ),
      clear: db.query("DELETE FROM twitch_auth"),
    };
  }

  get(): TwitchLink | null {
    const r = this.q.get.get();
    if (!r) return null;
    return {
      userId: r.user_id,
      login: r.login,
      accessToken: r.access_token,
      refreshToken: r.refresh_token,
      expiresAt: r.expires_at,
      refreshedAt: r.refreshed_at,
      scopes: JSON.parse(r.scopes) as string[],
      linkedAt: r.linked_at,
    };
  }

  save(l: TwitchLink) {
    this.q.save.run({
      userId: l.userId,
      login: l.login,
      access: l.accessToken,
      refresh: l.refreshToken,
      expires: l.expiresAt,
      refreshed: l.refreshedAt,
      scopes: JSON.stringify(l.scopes),
      linked: l.linkedAt,
    });
  }

  clear() {
    this.q.clear.run();
  }
}
