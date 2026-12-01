// Twitch chat for the chat overlay: one EventSub connection for my channel, whichever profile is active.
// Messages are kept in memory only (the newest RECENT_MAX), so a reloaded overlay shows recent chat but
// nothing of other people's is written to disk.
import type { Logger } from "../log.ts";
import { ValidationError } from "../profiles/profile.ts";
import type { SettingsStore } from "../settings.ts";
import { CHAT_SCOPE, type BadgeSet } from "../twitch/api.ts";
import type { TwitchAuth } from "../twitch/auth.ts";
import { DEFAULT_EVENTSUB_TIMING, EVENTSUB_URL, EventSubClient, type EventSubNotification, type EventSubTiming } from "../twitch/eventsub.ts";
import { normaliseChat, type Badge, type ChatEvent, type ChatMessage } from "./message.ts";

export const RECENT_MAX = 100;
const SETTINGS_KEY = "chat_overlay";
export const CHAT_OVERLAY_PATH = "/overlay/chat";

/** All version 1, condition { broadcaster_user_id, user_id }, scope user:read:chat. */
export const CHAT_SUBSCRIPTIONS = ["channel.chat.message", "channel.chat.message_delete", "channel.chat.clear_user_messages", "channel.chat.clear"];

export interface ChatSettings {
  fontSize: number;
  maxMessages: number;
  /** Logins whose messages aren't shown, e.g. bots. Lowercase. */
  hideUsers: string[];
  /** Leave out messages starting with "!". */
  hideCommands: boolean;
  /** 0: messages stay until newer ones push them out. */
  fadeAfterSeconds: number;
}

export const CHAT_DEFAULTS: ChatSettings = { fontSize: 18, maxMessages: 30, hideUsers: [], hideCommands: true, fadeAfterSeconds: 0 };

/** Validates a partial update onto `current`. Throws ValidationError. */
export function parseChatSettings(input: unknown, current: ChatSettings = CHAT_DEFAULTS): ChatSettings {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new ValidationError("settings must be an object");
  const o = input as Record<string, unknown>;
  const int = (k: keyof ChatSettings, min: number, max: number) => {
    const v = o[k] ?? current[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ValidationError(`${k} must be a whole number from ${min} to ${max}`);
    return v;
  };
  const hideCommands = o.hideCommands ?? current.hideCommands;
  if (typeof hideCommands !== "boolean") throw new ValidationError("hideCommands must be true or false");
  let hideUsers = current.hideUsers;
  if (o.hideUsers !== undefined) {
    const raw = typeof o.hideUsers === "string" ? o.hideUsers.split(/[\s,]+/) : o.hideUsers;
    if (!Array.isArray(raw) || raw.some((u) => typeof u !== "string")) throw new ValidationError("hideUsers must be a list of Twitch logins");
    hideUsers = [...new Set((raw as string[]).map((u) => u.trim().replace(/^@/, "").toLowerCase()).filter(Boolean))];
    const bad = hideUsers.find((u) => !/^[a-z0-9_]{1,25}$/.test(u));
    if (bad) throw new ValidationError(`"${bad}" isn't a Twitch login`);
    if (hideUsers.length > 100) throw new ValidationError("at most 100 hidden users");
  }
  return {
    fontSize: int("fontSize", 10, 40),
    maxMessages: int("maxMessages", 1, RECENT_MAX),
    hideUsers,
    hideCommands,
    fadeAfterSeconds: int("fadeAfterSeconds", 0, 3600),
  };
}

export type ChatState =
  | { state: "not-configured" } // no TWITCH_CLIENT_ID
  | { state: "unlinked" }
  | { state: "missing-scope" } // linked before the chat overlay: link again
  | { state: "connecting" }
  | { state: "online" }
  | { state: "offline"; error?: string } // retrying
  | { state: "stopped" };

export type ChatStreamMessage =
  | { type: "snapshot"; data: { settings: ChatSettings; messages: ChatMessage[] } }
  | { type: "message"; data: ChatMessage }
  | { type: "delete"; data: { ids: string[] } }
  | { type: "clear"; data: Record<string, never> };

export interface ChatSubscriber {
  send(msg: ChatStreamMessage): void;
  close(): void;
}

export interface ChatView {
  state: ChatState;
  settings: ChatSettings;
  overlayPath: string;
}

export interface ChatOptions {
  eventSubUrl?: string;
  timing?: EventSubTiming;
  /** How often to fetch the badge images again (default daily). */
  badgeRefreshMs?: number;
}

interface Recent {
  msg: ChatMessage;
  userId: string;
}

export class ChatService {
  private client: EventSubClient | null = null;
  private recent: Recent[] = [];
  private readonly subscribers = new Set<ChatSubscriber>();
  private badges = new Map<string, Badge>();
  private badgesAt = 0;
  private offLink: (() => void) | null = null;
  private started = false;

  constructor(
    private readonly twitch: TwitchAuth | null,
    private readonly settingsStore: SettingsStore,
    private readonly log: Logger,
    private readonly opts: ChatOptions = {},
  ) {}

  start() {
    if (this.started || !this.twitch) return;
    this.started = true;
    // Any change of link (a new one, perhaps another account or with the chat scope; or none) starts over.
    this.offLink = this.twitch.on("link", () => {
      this.stopClient();
      this.follow();
    });
    this.follow();
  }

  stop() {
    this.started = false;
    this.offLink?.();
    this.offLink = null;
    this.stopClient();
    for (const sub of this.subscribers) sub.close();
    this.subscribers.clear();
  }

  state(): ChatState {
    if (!this.twitch) return { state: "not-configured" };
    if (!this.twitch.linked) return { state: "unlinked" };
    if (!this.twitch.hasScope(CHAT_SCOPE)) return { state: "missing-scope" };
    return this.client?.state ?? { state: "stopped" };
  }

  settings(): ChatSettings {
    const raw = this.settingsStore.get(SETTINGS_KEY);
    if (!raw) return CHAT_DEFAULTS;
    try {
      return parseChatSettings(JSON.parse(raw));
    } catch {
      return CHAT_DEFAULTS; // written by an older or newer version
    }
  }

  view(): ChatView {
    return { state: this.state(), settings: this.settings(), overlayPath: CHAT_OVERLAY_PATH };
  }

  /** A partial update. Messages from newly hidden users disappear, and overlays get a fresh snapshot. */
  updateSettings(input: unknown): ChatView {
    const next = parseChatSettings(input, this.settings());
    this.settingsStore.set(SETTINGS_KEY, JSON.stringify(next));
    this.recent = this.recent.filter((r) => this.shown(r.msg.login, r.msg.parts.map((p) => p.text).join(""), next));
    this.broadcastSnapshot();
    return this.view();
  }

  /** Empties the overlay (not Twitch chat). */
  clear() {
    this.recent = [];
    this.broadcast({ type: "clear", data: {} });
  }

  subscribe(sub: ChatSubscriber): () => void {
    this.subscribers.add(sub);
    sub.send(this.snapshot());
    return () => this.subscribers.delete(sub);
  }

  /** Tests and the snapshot: the messages kept, oldest first. */
  messages(): ChatMessage[] {
    return this.recent.map((r) => r.msg);
  }

  private follow() {
    const twitch = this.twitch;
    if (!this.started || !twitch || this.client) return;
    if (!twitch.linked) return;
    if (!twitch.hasScope(CHAT_SCOPE)) {
      this.log.info("the Twitch link predates the chat overlay; link again in the admin page to show chat");
      return;
    }
    const client = new EventSubClient(this.opts.eventSubUrl ?? EVENTSUB_URL, (sessionId) => this.subscribeAll(sessionId), this.log, this.opts.timing ?? DEFAULT_EVENTSUB_TIMING);
    client.on("notification", (n) => this.notification(n));
    client.on("revocation", () => {
      // e.g. the authorization was revoked: start over, which finds out whether the link still works
      this.stopClient();
      this.follow();
    });
    this.client = client;
    client.start();
  }

  private stopClient() {
    this.client?.stop();
    this.client = null;
  }

  private async subscribeAll(sessionId: string) {
    const twitch = this.twitch!;
    await twitch.withToken(async (token, userId) => {
      for (const type of CHAT_SUBSCRIPTIONS) {
        await twitch.api.subscribe(token, type, { broadcaster_user_id: userId, user_id: userId }, sessionId);
      }
    });
    if (Date.now() - this.badgesAt >= (this.opts.badgeRefreshMs ?? 24 * 60 * 60_000)) void this.loadBadges();
  }

  /** Global badges, then my channel's (its subscriber and bits badges replace the global ones). */
  private async loadBadges() {
    const twitch = this.twitch!;
    try {
      const sets = await twitch.withToken(async (token, userId) => [
        ...(await twitch.api.chatBadges(token)),
        ...(await twitch.api.chatBadges(token, userId)),
      ]);
      this.badges = badgeMap(sets);
      this.badgesAt = Date.now();
      this.log.debug("chat badges loaded", { count: this.badges.size });
    } catch (err) {
      this.log.warn("could not load chat badges; messages show without them", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private notification(n: EventSubNotification) {
    const e = n.event;
    switch (n.type) {
      case "channel.chat.message": {
        const ev = e as unknown as ChatEvent;
        if (!this.shown(ev.chatter_user_login, ev.message.text, this.settings())) return;
        const msg = normaliseChat(ev, n.at, (set, id) => this.badges.get(`${set}/${id}`));
        this.recent.push({ msg, userId: ev.chatter_user_id });
        if (this.recent.length > RECENT_MAX) this.recent.splice(0, this.recent.length - RECENT_MAX);
        this.broadcast({ type: "message", data: msg });
        break;
      }
      case "channel.chat.message_delete":
        this.remove((r) => r.msg.id === e.message_id);
        break;
      case "channel.chat.clear_user_messages": // a timeout or ban
        this.remove((r) => r.userId === e.target_user_id);
        break;
      case "channel.chat.clear":
        this.clear();
        break;
    }
  }

  private shown(login: string, text: string, s: ChatSettings): boolean {
    if (s.hideUsers.includes(login.toLowerCase())) return false;
    if (s.hideCommands && text.trimStart().startsWith("!")) return false;
    return true;
  }

  private remove(match: (r: Recent) => boolean) {
    const ids = this.recent.filter(match).map((r) => r.msg.id);
    if (!ids.length) return;
    this.recent = this.recent.filter((r) => !match(r));
    this.broadcast({ type: "delete", data: { ids } });
  }

  private snapshot(): ChatStreamMessage {
    return { type: "snapshot", data: { settings: this.settings(), messages: this.messages() } };
  }

  private broadcastSnapshot() {
    const snap = this.snapshot();
    for (const sub of this.subscribers) sub.send(snap);
  }

  private broadcast(msg: ChatStreamMessage) {
    for (const sub of this.subscribers) sub.send(msg);
  }
}

/** Badge images by `<set_id>/<id>`; later sets replace earlier ones. */
export function badgeMap(sets: BadgeSet[]): Map<string, Badge> {
  const map = new Map<string, Badge>();
  for (const set of sets) {
    for (const v of set.versions) map.set(`${set.set_id}/${v.id}`, { url: v.image_url_2x, title: v.title });
  }
  return map;
}
