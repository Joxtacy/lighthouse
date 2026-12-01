// EventSub over WebSocket: Twitch's push channel for chat. Written by hand like the obs-websocket client.
// Reference: dev.twitch.tv/docs/eventsub/handling-websocket-events (read 2026-12-01).
//
// Every message is `{ metadata: { message_id, message_type, message_timestamp, subscription_type? }, payload }`:
//   session_welcome    payload.session { id, keepalive_timeout_seconds }: create subscriptions within 10 s
//                      (Helix, with the session id), or Twitch closes the socket with 4003.
//   session_keepalive  nothing happened; if neither this nor a notification arrives within
//                      keepalive_timeout_seconds, the connection is dead: reconnect and subscribe again.
//   notification       payload { subscription: { type }, event }. Twitch may send a message twice: dedupe by id.
//   session_reconnect  payload.session.reconnect_url: connect there; its welcome carries the subscriptions
//                      over, then close the old socket. Twitch closes the old one 30 s later anyway (4004).
//   revocation         a subscription ended (e.g. authorization revoked).
// The client never sends anything; Bun answers pings itself. Missed messages are not replayed.
import { Emitter } from "../emitter.ts";
import type { Logger } from "../log.ts";

export const EVENTSUB_URL = "wss://eventsub.wss.twitch.tv/ws";

export type EventSubState =
  | { state: "connecting" }
  | { state: "online" }
  | { state: "offline"; error?: string } // a retry is scheduled
  | { state: "stopped" };

export interface EventSubTiming {
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Socket opened → welcome. */
  welcomeTimeoutMs: number;
  /** Added to Twitch's keepalive timeout before giving up on a connection. */
  keepaliveGraceMs: number;
}

export const DEFAULT_EVENTSUB_TIMING: EventSubTiming = { backoffBaseMs: 5_000, backoffMaxMs: 60_000, welcomeTimeoutMs: 15_000, keepaliveGraceMs: 2_000 };

export interface EventSubNotification {
  type: string;
  event: Record<string, unknown>;
  /** message_timestamp, ms since the epoch. */
  at: number;
}

type Events = {
  state: EventSubState;
  notification: EventSubNotification;
  revocation: { type: string; status: string };
};

interface Message {
  metadata: { message_id: string; message_type: string; message_timestamp?: string };
  payload: Record<string, unknown>;
}

const SEEN_MAX = 500;

/**
 * One EventSub connection. `subscribe` creates the subscriptions for a new session (Helix calls); if it
 * throws, the connection is dropped and retried with backoff.
 */
export class EventSubClient extends Emitter<Events> {
  private ws: WebSocket | null = null; // the session in use
  private next: WebSocket | null = null; // the reconnect_url socket, until its welcome
  private stopped = true;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveMs = 10_000;
  private readonly welcomeTimers = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  private readonly seen = new Set<string>();
  private _state: EventSubState = { state: "stopped" };

  constructor(
    readonly url: string,
    private readonly subscribe: (sessionId: string) => Promise<void>,
    private readonly log: Logger,
    private readonly timing: EventSubTiming = DEFAULT_EVENTSUB_TIMING,
    private readonly random: () => number = Math.random,
  ) {
    super();
  }

  get state(): EventSubState {
    return this._state;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.open(this.url, false);
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.clearKeepalive();
    for (const ws of [this.ws, this.next]) if (ws) this.drop(ws);
    this.ws = this.next = null;
    this.setState({ state: "stopped" });
  }

  private open(url: string, reconnecting: boolean) {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      if (reconnecting) return; // keep the old session; Twitch closes it later and we start over
      this.fail(`can't open a socket to Twitch (${String(err)})`);
      return;
    }
    if (reconnecting) {
      if (this.next) this.drop(this.next);
      this.next = ws;
    } else {
      this.ws = ws;
      this.setState({ state: "connecting" });
    }
    this.welcomeTimers.set(ws, setTimeout(() => {
      this.welcomeTimers.delete(ws);
      this.log.warn("Twitch EventSub sent no welcome; reconnecting");
      this.lost(ws, "no welcome from Twitch");
    }, this.timing.welcomeTimeoutMs));

    ws.onmessage = (ev) => {
      if (ws !== this.ws && ws !== this.next) return;
      let msg: Message;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
      } catch {
        this.log.warn("ignoring an unparseable EventSub message");
        return;
      }
      try {
        this.handle(ws, msg);
      } catch (err) {
        this.log.error("error handling an EventSub message", { type: msg?.metadata?.message_type, error: String(err) });
      }
    };
    ws.onclose = (ev) => {
      this.clearWelcome(ws);
      if (ws === this.next) {
        this.next = null;
        this.log.info("EventSub reconnect socket closed before its welcome", { code: ev.code });
        if (!this.ws) this.fail("reconnecting to Twitch failed"); // the old session is gone too
        return;
      }
      if (ws !== this.ws || this.stopped) return; // replaced or stopped
      this.ws = null;
      this.clearKeepalive();
      if (this.next) return; // a reconnect is under way; its welcome takes over
      this.log.info("Twitch EventSub disconnected", { code: ev.code, reason: ev.reason });
      this.fail(ev.code >= 4000 ? `Twitch closed the connection (${ev.code}${ev.reason ? `: ${ev.reason}` : ""})` : "disconnected from Twitch");
    };
  }

  private handle(ws: WebSocket, msg: Message) {
    const type = msg.metadata?.message_type;
    if (type === "session_welcome") {
      this.welcome(ws, msg.payload.session as { id: string; keepalive_timeout_seconds?: number | null });
      return;
    }
    if (ws !== this.ws) return; // the reconnect socket says nothing else before its welcome
    switch (type) {
      case "session_keepalive":
        this.armKeepalive();
        break;
      case "notification": {
        this.armKeepalive();
        const id = msg.metadata.message_id;
        if (this.seen.has(id)) return;
        this.seen.add(id);
        if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value!);
        const sub = msg.payload.subscription as { type: string };
        const at = Date.parse(msg.metadata.message_timestamp ?? "");
        this.emit("notification", { type: sub.type, event: msg.payload.event as Record<string, unknown>, at: Number.isNaN(at) ? Date.now() : at });
        break;
      }
      case "session_reconnect": {
        const url = (msg.payload.session as { reconnect_url?: string }).reconnect_url;
        this.log.info("Twitch EventSub asked to reconnect");
        if (url) this.open(url, true);
        break;
      }
      case "revocation": {
        const sub = msg.payload.subscription as { type: string; status: string };
        this.log.warn("Twitch ended an EventSub subscription", { type: sub.type, status: sub.status });
        this.emit("revocation", { type: sub.type, status: sub.status });
        break;
      }
    }
  }

  private welcome(ws: WebSocket, session: { id: string; keepalive_timeout_seconds?: number | null }) {
    this.clearWelcome(ws);
    this.keepaliveMs = (session.keepalive_timeout_seconds ?? 10) * 1000 + this.timing.keepaliveGraceMs;
    if (ws === this.next) {
      // session_reconnect: the subscriptions came along. Swap, then close the old socket.
      const old = this.ws;
      this.ws = ws;
      this.next = null;
      if (old) this.drop(old);
      this.armKeepalive();
      this.setState({ state: "online" });
      this.log.info("Twitch EventSub reconnected");
      return;
    }
    if (ws !== this.ws) return;
    this.armKeepalive();
    this.subscribe(session.id).then(
      () => {
        if (ws !== this.ws) return;
        this.attempt = 0;
        this.setState({ state: "online" });
        this.log.info("connected to Twitch chat");
      },
      (err) => {
        if (ws !== this.ws) return;
        const error = err instanceof Error ? err.message : String(err);
        this.log.warn("could not subscribe to Twitch chat", { error });
        this.lost(ws, error);
      },
    );
  }

  /** Gives up on a socket that's still open and retries. */
  private lost(ws: WebSocket, error: string) {
    if (ws === this.next) {
      this.next = null;
      this.drop(ws);
      if (!this.ws) this.fail(error); // the old session is gone too
      return;
    }
    if (ws !== this.ws) return;
    this.ws = null;
    this.clearKeepalive();
    this.drop(ws);
    this.fail(error);
  }

  private fail(error: string) {
    if (this.stopped || this.retryTimer) return;
    this.attempt++;
    const exp = Math.min(this.timing.backoffMaxMs, this.timing.backoffBaseMs * 2 ** (this.attempt - 1));
    const delay = Math.round(exp * (0.8 + 0.4 * this.random()));
    this.setState({ state: "offline", error });
    this.log.debug("retrying Twitch EventSub", { inMs: delay });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) this.open(this.url, false);
    }, delay);
  }

  private armKeepalive() {
    this.clearKeepalive();
    const ws = this.ws;
    this.keepaliveTimer = setTimeout(() => {
      this.keepaliveTimer = null;
      if (!ws || ws !== this.ws) return;
      this.log.info("Twitch EventSub went quiet past its keepalive; reconnecting");
      this.lost(ws, "connection to Twitch went quiet");
    }, this.keepaliveMs);
  }

  private clearKeepalive() {
    if (this.keepaliveTimer) clearTimeout(this.keepaliveTimer);
    this.keepaliveTimer = null;
  }

  private clearWelcome(ws: WebSocket) {
    const t = this.welcomeTimers.get(ws);
    if (t) clearTimeout(t);
    this.welcomeTimers.delete(ws);
  }

  /** Closes a socket we're done with; its close event is ignored. */
  private drop(ws: WebSocket) {
    this.clearWelcome(ws);
    ws.onmessage = null;
    ws.onclose = null;
    try {
      ws.close(1000);
    } catch {}
  }

  private setState(s: EventSubState) {
    if (JSON.stringify(this._state) === JSON.stringify(s)) return;
    this._state = s;
    this.emit("state", s);
  }
}
