import { Emitter } from "../emitter.ts";
import type { Logger } from "../log.ts";
import { SCOPES, TwitchError, type TwitchApi, type Tokens } from "./api.ts";
import type { TwitchLink, TwitchLinkStore } from "./store.ts";

/** Twitch isn't linked (or the link expired): nothing can be sent. */
export class NotLinkedError extends Error {
  constructor(message = "Twitch isn't linked; link it in the admin page") {
    super(message);
  }
}

/** What the admin page shows. Never contains tokens. `error`: the last problem, safe to show. */
export type TwitchStatus =
  | { state: "unlinked"; error?: string }
  | { state: "linking"; userCode: string; verificationUri: string; expiresAt: number; error?: string }
  | { state: "linked"; login: string; missingScopes?: string[]; error?: string };

export interface TwitchAuthOptions {
  now?: () => number;
  /** How often to validate (Twitch requires it hourly) and check whether to refresh. */
  maintenanceMs?: number;
  /**
   * Refresh at least this often, even when nobody streams: a Public client's refresh token expires 30 days
   * after it's issued, and each refresh issues a new one.
   */
  refreshEveryMs?: number;
  /** Refresh when the access token has less than this left. */
  refreshMarginMs?: number;
  /** Tests only: poll for approval this often instead of Twitch's `interval`. */
  pollMs?: number;
}

interface Pending {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  intervalMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * The Twitch link: device code flow, token refresh and validation. One channel (mine), stored in SQLite.
 * Linking runs entirely on the service (it polls Twitch), so it works the same in Docker on another machine.
 */
export class TwitchAuth extends Emitter<{ link: { linked: boolean } }> {
  private pending: Pending | null = null;
  private error: string | undefined;
  private refreshing: Promise<TwitchLink> | null = null;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly maintenanceMs: number;
  private readonly refreshEveryMs: number;
  private readonly refreshMarginMs: number;
  private readonly pollMs: number | undefined;

  constructor(
    readonly api: TwitchApi,
    private readonly store: TwitchLinkStore,
    private readonly log: Logger,
    opts: TwitchAuthOptions = {},
  ) {
    super();
    this.now = opts.now ?? Date.now;
    this.maintenanceMs = opts.maintenanceMs ?? 60 * 60_000;
    this.refreshEveryMs = opts.refreshEveryMs ?? 24 * 60 * 60_000;
    this.refreshMarginMs = opts.refreshMarginMs ?? 10 * 60_000;
    this.pollMs = opts.pollMs;
  }

  start() {
    if (this.maintenanceTimer) return;
    this.maintenanceTimer = setInterval(() => void this.maintain(), this.maintenanceMs);
    void this.maintain(); // validate at startup
  }

  stop() {
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = null;
    this.cancelPending();
  }

  status(): TwitchStatus {
    const err = this.error ? { error: this.error } : {};
    if (this.pending && this.pending.expiresAt > this.now()) {
      const { userCode, verificationUri, expiresAt } = this.pending;
      return { state: "linking", userCode, verificationUri, expiresAt, ...err };
    }
    const link = this.store.get();
    if (!link) return { state: "unlinked", ...err };
    const missing = SCOPES.split(" ").filter((s) => !link.scopes.includes(s));
    return { state: "linked", login: link.login, ...(missing.length ? { missingScopes: missing } : {}), ...err };
  }

  /** Whether the stored link was granted `scope` (links made before a feature needed it lack it). */
  hasScope(scope: string): boolean {
    return this.store.get()?.scopes.includes(scope) ?? false;
  }

  get linked(): boolean {
    return this.store.get() !== null;
  }

  /** When the stored tokens were issued (ms), or null when not linked. */
  refreshedAt(): number | null {
    return this.store.get()?.refreshedAt ?? null;
  }

  /** Starts the device code flow, or returns the code already waiting for approval. Throws TwitchError. */
  async startLink(): Promise<TwitchStatus> {
    if (this.pending && this.pending.expiresAt > this.now()) return this.status();
    this.cancelPending();
    const dc = await this.api.startDevice();
    this.error = undefined;
    this.pending = {
      deviceCode: dc.device_code,
      userCode: dc.user_code,
      verificationUri: dc.verification_uri,
      expiresAt: this.now() + dc.expires_in * 1000,
      intervalMs: this.pollMs ?? Math.max(5_000, dc.interval * 1000),
      timer: null,
    };
    this.log.info("Twitch linking started; waiting for approval at twitch.tv/activate");
    this.schedulePoll(this.pending);
    return this.status();
  }

  /** Cancels a pending link and forgets the tokens (revoking them first, best effort). */
  async unlink() {
    this.cancelPending();
    this.error = undefined;
    const link = this.store.get();
    if (!link) return;
    this.store.clear();
    this.emit("link", { linked: false });
    try {
      await this.api.revoke(link.accessToken);
    } catch (err) {
      this.log.warn("could not revoke the Twitch token; it expires by itself", { error: String(err) });
    }
    this.log.info("Twitch unlinked", { login: link.login });
  }

  /**
   * Runs a Helix call with a valid token: refreshes first when the token is about to expire, and once more
   * if Twitch answers 401. Throws NotLinkedError or TwitchError.
   */
  async withToken<T>(fn: (token: string, userId: string) => Promise<T>): Promise<T> {
    let link = this.store.get();
    if (!link) throw new NotLinkedError();
    if (link.expiresAt - this.now() < this.refreshMarginMs) link = await this.refresh();
    try {
      return await fn(link.accessToken, link.userId);
    } catch (err) {
      if (!(err instanceof TwitchError) || err.status !== 401) throw err;
      link = await this.refresh();
      return await fn(link.accessToken, link.userId);
    }
  }

  /** Hourly: refresh if due, otherwise validate (as Twitch requires). Errors are recorded, not thrown. */
  async maintain() {
    const link = this.store.get();
    if (!link) return;
    try {
      const now = this.now();
      if (now - link.refreshedAt >= this.refreshEveryMs || link.expiresAt - now < this.refreshMarginMs) {
        await this.refresh();
        return;
      }
      try {
        await this.api.validate(link.accessToken);
        this.error = undefined;
      } catch (err) {
        if (err instanceof TwitchError && err.status === 401) await this.refresh();
        else throw err;
      }
    } catch (err) {
      this.log.warn("Twitch token check failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** One refresh at a time. A rejected refresh token means the link is gone: it's forgotten. */
  private refresh(): Promise<TwitchLink> {
    this.refreshing ??= (async () => {
      const link = this.store.get();
      if (!link) throw new NotLinkedError();
      try {
        const t = await this.api.refresh(link.refreshToken);
        const next = this.withTokens(link, t);
        this.store.save(next);
        this.error = undefined;
        this.log.debug("Twitch token refreshed");
        return next;
      } catch (err) {
        if (err instanceof TwitchError && (err.status === 400 || err.status === 401)) {
          this.store.clear();
          this.emit("link", { linked: false });
          this.error = "the Twitch link expired; link again";
          this.log.warn("Twitch refresh token rejected; link again in the admin page");
          throw new NotLinkedError(this.error);
        }
        this.error = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** Without `scope` in Twitch's answer, a refresh keeps the link's scopes and a new link assumes what it asked for. */
  private withTokens(link: Omit<TwitchLink, "accessToken" | "refreshToken" | "expiresAt" | "refreshedAt" | "scopes"> & { scopes?: string[] }, t: Tokens): TwitchLink {
    const now = this.now();
    return {
      ...link,
      accessToken: t.access_token,
      refreshToken: t.refresh_token,
      expiresAt: now + t.expires_in * 1000,
      refreshedAt: now,
      scopes: t.scope ?? link.scopes ?? SCOPES.split(" "),
    };
  }

  private schedulePoll(p: Pending) {
    p.timer = setTimeout(() => void this.poll(p), p.intervalMs);
  }

  private async poll(p: Pending) {
    if (this.pending !== p) return;
    p.timer = null;
    if (this.now() >= p.expiresAt) {
      this.pending = null;
      this.error = "the link code expired before it was approved; try again";
      return;
    }
    try {
      const t = await this.api.pollDevice(p.deviceCode);
      if (this.pending !== p) return; // cancelled meanwhile
      const user = await this.api.me(t.access_token);
      if (this.pending !== p) return;
      this.pending = null;
      this.store.save(this.withTokens({ userId: user.id, login: user.login, linkedAt: this.now() }, t));
      this.error = undefined;
      this.log.info("Twitch linked", { login: user.login });
      this.emit("link", { linked: true });
    } catch (err) {
      if (this.pending !== p) return;
      if (err instanceof TwitchError) {
        if (err.twitchMessage === "authorization_pending" || err.status === 0 || err.status >= 500) {
          this.schedulePoll(p);
          return;
        }
        if (err.twitchMessage === "slow_down") {
          p.intervalMs += 5_000;
          this.schedulePoll(p);
          return;
        }
      }
      this.pending = null;
      this.error = err instanceof TwitchError && /invalid device code/i.test(err.twitchMessage ?? "")
        ? "the link code expired or was denied; try again"
        : `linking failed: ${err instanceof Error ? err.message : String(err)}`;
      this.log.warn("Twitch linking failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private cancelPending() {
    if (this.pending?.timer) clearTimeout(this.pending.timer);
    this.pending = null;
  }
}
