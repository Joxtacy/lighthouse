// obs-websocket v5 client: just enough to follow the program scene.
// Reference: obs-websocket docs/generated/protocol.md (master, read 2026-11-29). Checked live against
// OBS 33.0.3 / obs-websocket 5.7.6.
//
// Messages are `{ op, d }` JSON text frames (subprotocol obswebsocket.json):
//   server → Hello (op 0) { obsWebSocketVersion, rpcVersion, authentication?: { challenge, salt } }
//   client → Identify (op 1) { rpcVersion: 1, authentication?, eventSubscriptions }
//   server → Identified (op 2) { negotiatedRpcVersion }
//   server → Event (op 5) { eventType, eventIntent, eventData }
//   client → Request (op 6) { requestType, requestId, requestData? }
//   server → RequestResponse (op 7) { requestType, requestId, requestStatus: { result, code, comment? }, responseData? }
// Nothing but a single Identify may be sent before Identified. This client never changes anything in OBS.
import { createHash } from "node:crypto";
import { Emitter } from "../emitter.ts";
import type { Logger } from "../log.ts";

const SUBPROTOCOL = "obswebsocket.json";
const RPC_VERSION = 1;
/** EventSubscription::Scenes (1 << 2): program/preview scene changes, scene list, renames. Nothing high-volume. */
const SUBSCRIBE_SCENES = 1 << 2;

/** WebSocketCloseCode values the client acts on. */
const CLOSE_AUTH_FAILED = 4009;
const CLOSE_UNSUPPORTED_RPC = 4010;
/** "The client must not automatically reconnect": e.g. kicked from OBS's WebSocket settings. */
const CLOSE_SESSION_INVALIDATED = 4011;

export type ObsState =
  | { state: "connecting" }
  | { state: "online"; obsVersion: string; wsVersion: string }
  | { state: "offline" } // OBS not running or unreachable; a retry is scheduled
  | { state: "auth-failed" } // wrong or missing OBS_PASSWORD; retried slowly
  | { state: "kicked" } // session invalidated by OBS; no automatic reconnect
  | { state: "stopped" };

export interface ObsTiming {
  backoffBaseMs: number;
  backoffMaxMs: number;
  authRetryMs: number; // a wrong password won't fix itself quickly
  handshakeTimeoutMs: number; // socket open → Identified
  requestTimeoutMs: number;
}

export const DEFAULT_OBS_TIMING: ObsTiming = {
  backoffBaseMs: 5_000,
  backoffMaxMs: 60_000,
  authRetryMs: 5 * 60_000,
  handshakeTimeoutMs: 10_000,
  requestTimeoutMs: 10_000,
};

/**
 * `scenes`: the scene list (top of OBS's Scenes dock first) and the program scene, after each connect and
 *   whenever the list changes.
 * `programScene`: the scene on program. `initial` for the one found on (re)connect.
 * `sceneRenamed`: a scene was renamed while connected.
 */
type ObsEvents = {
  state: ObsState;
  scenes: { scenes: string[]; current: string | null };
  programScene: { sceneName: string; initial: boolean };
  sceneRenamed: { oldName: string; newName: string };
};

interface Message {
  op: number;
  d: Record<string, unknown>;
}

interface SceneEntry {
  sceneName: string;
  sceneIndex: number;
}

/** Identify's `authentication`: base64(sha256(base64(sha256(password + salt)) + challenge)). */
export function authString(password: string, salt: string, challenge: string): string {
  const secret = createHash("sha256").update(password + salt).digest("base64");
  return createHash("sha256").update(secret + challenge).digest("base64");
}

/**
 * OBS lists scenes with sceneIndex 0 at the bottom of the Scenes dock. Sort so the top one comes first,
 * as the user sees them.
 */
export function sceneNamesInDockOrder(scenes: SceneEntry[]): string[] {
  return [...scenes].sort((a, b) => b.sceneIndex - a.sceneIndex).map((s) => s.sceneName);
}

/** One connection to OBS, with reconnect. OBS not running is a normal state: it retries quietly. */
export class ObsClient extends Emitter<ObsEvents> {
  private ws: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private authFailed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private nextRequestId = 1;
  private readonly pending = new Map<string, { resolve: (d: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private _state: ObsState = { state: "stopped" };
  private _scenes: string[] = [];
  private _current: string | null = null;
  private loggedUnreachable = false;

  constructor(
    readonly url: string,
    private readonly password: string,
    private readonly log: Logger,
    private readonly timing: ObsTiming = DEFAULT_OBS_TIMING,
    private readonly random: () => number = Math.random,
  ) {
    super();
  }

  get state(): ObsState {
    return this._state;
  }

  /** Scene names, top of the Scenes dock first. Empty until connected; kept (stale) while disconnected. */
  get scenes(): string[] {
    return this._scenes;
  }

  /** The program scene while connected, otherwise null. */
  get currentScene(): string | null {
    return this._state.state === "online" ? this._current : null;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    this.closeSocket();
    this.setState({ state: "stopped" });
  }

  private connect() {
    this.setState({ state: "connecting" });
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url, SUBPROTOCOL);
    } catch (err) {
      this.log.warn("cannot open a socket to OBS", { error: String(err) });
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    this.armHandshakeTimer(ws);

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let msg: Message;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
      } catch {
        this.log.warn("ignoring an unparseable message from OBS");
        return;
      }
      try {
        this.handle(ws, msg);
      } catch (err) {
        this.log.error("error handling a message from OBS", { op: msg?.op, error: String(err) });
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return; // stopped or superseded
      this.ws = null;
      this.clearHandshakeTimer();
      this.failPending("connection to OBS closed");
      if (this.stopped) return;
      if (ev.code === CLOSE_AUTH_FAILED) {
        this.authFailed = true;
        this.log.warn("OBS rejected the password (check OBS_PASSWORD)");
        this.setState({ state: "auth-failed" });
      } else if (ev.code === CLOSE_SESSION_INVALIDATED) {
        this.log.warn("OBS ended the session (kicked from its WebSocket settings?); not reconnecting until the service restarts");
        this.setState({ state: "kicked" });
        return;
      } else if (ev.code === CLOSE_UNSUPPORTED_RPC) {
        this.log.warn("OBS doesn't support obs-websocket RPC version 1");
      } else if (this._state.state === "online") {
        this.log.info("disconnected from OBS", { code: ev.code });
      }
      this.scheduleRetry();
    };
  }

  private handle(ws: WebSocket, msg: Message) {
    switch (msg.op) {
      case 0: {
        // Hello
        const auth = msg.d.authentication as { challenge: string; salt: string } | undefined;
        if (auth && !this.password) {
          this.log.warn("OBS requires a password; set OBS_PASSWORD");
          this.authFailed = true;
          this.setState({ state: "auth-failed" });
          this.closeSocket();
          this.scheduleRetry();
          return;
        }
        this.helloVersions = { obsVersion: String(msg.d.obsStudioVersion ?? "?"), wsVersion: String(msg.d.obsWebSocketVersion ?? "?") };
        ws.send(JSON.stringify({
          op: 1,
          d: {
            rpcVersion: RPC_VERSION,
            eventSubscriptions: SUBSCRIBE_SCENES,
            ...(auth ? { authentication: authString(this.password, auth.salt, auth.challenge) } : {}),
          },
        }));
        break;
      }
      case 2: {
        // Identified
        this.clearHandshakeTimer();
        this.attempt = 0;
        this.authFailed = false;
        this.loggedUnreachable = false;
        this.setState({ state: "online", ...this.helloVersions });
        this.log.info("connected to OBS", this.helloVersions);
        this.loadScenes(true);
        break;
      }
      case 5:
        this.event(String(msg.d.eventType), (msg.d.eventData ?? {}) as Record<string, unknown>);
        break;
      case 7: {
        const id = String(msg.d.requestId);
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        const status = msg.d.requestStatus as { result: boolean; code: number; comment?: string } | undefined;
        if (status?.result) p.resolve((msg.d.responseData ?? {}) as Record<string, unknown>);
        else p.reject(new Error(`OBS request ${String(msg.d.requestType)} failed: ${status?.code} ${status?.comment ?? ""}`.trim()));
        break;
      }
    }
  }

  private helloVersions = { obsVersion: "?", wsVersion: "?" };

  private event(type: string, data: Record<string, unknown>) {
    switch (type) {
      case "CurrentProgramSceneChanged": {
        const name = String(data.sceneName);
        this._current = name;
        this.emit("programScene", { sceneName: name, initial: false });
        break;
      }
      case "SceneNameChanged": {
        const oldName = String(data.oldSceneName);
        const newName = String(data.sceneName);
        this._scenes = this._scenes.map((s) => (s === oldName ? newName : s));
        if (this._current === oldName) this._current = newName;
        this.emit("sceneRenamed", { oldName, newName });
        this.emit("scenes", { scenes: this._scenes, current: this._current });
        break;
      }
      case "SceneListChanged":
        if (Array.isArray(data.scenes)) {
          this._scenes = sceneNamesInDockOrder(data.scenes as SceneEntry[]);
          this.emit("scenes", { scenes: this._scenes, current: this._current });
        }
        break;
    }
  }

  /** GetSceneList: the list and the program scene. On (re)connect the program scene counts as a scene change. */
  private async loadScenes(initial: boolean) {
    try {
      const res = await this.request("GetSceneList");
      this._scenes = sceneNamesInDockOrder((res.scenes ?? []) as SceneEntry[]);
      const current = typeof res.currentProgramSceneName === "string" ? res.currentProgramSceneName : null;
      this._current = current;
      this.emit("scenes", { scenes: this._scenes, current });
      if (initial && current !== null) this.emit("programScene", { sceneName: current, initial: true });
    } catch (err) {
      this.log.warn("could not read OBS's scene list", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private request(requestType: string, requestData?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("not connected to OBS"));
    const requestId = String(this.nextRequestId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`OBS request ${requestType} timed out`));
      }, this.timing.requestTimeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, ...(requestData ? { requestData } : {}) } }));
    });
  }

  private scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    let delay: number;
    if (this.authFailed) {
      delay = this.timing.authRetryMs; // keep showing "auth-failed" while waiting
    } else {
      this.attempt++;
      const exp = Math.min(this.timing.backoffMaxMs, this.timing.backoffBaseMs * 2 ** (this.attempt - 1));
      delay = Math.round(exp * (0.8 + 0.4 * this.random()));
      if (!this.loggedUnreachable && this._state.state !== "online") {
        this.log.info("OBS not reachable; retrying quietly until it is", { url: this.url });
        this.loggedUnreachable = true;
      }
      this.setState({ state: "offline" });
    }
    this.log.debug("retrying OBS", { inMs: delay });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) this.connect();
    }, delay);
  }

  private setState(s: ObsState) {
    if (JSON.stringify(this._state) === JSON.stringify(s)) return;
    this._state = s;
    this.emit("state", s);
  }

  private closeSocket() {
    const ws = this.ws;
    this.ws = null; // makes the close handler ignore this socket
    this.clearHandshakeTimer();
    this.failPending("connection to OBS closed");
    ws?.close();
  }

  private failPending(reason: string) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  /** Closes the socket if OBS doesn't complete the handshake in time (e.g. a firewall dropping packets). */
  private armHandshakeTimer(ws: WebSocket) {
    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      this.log.debug("OBS handshake timed out");
      ws.close();
    }, this.timing.handshakeTimeoutMs);
  }

  private clearHandshakeTimer() {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
  }

  private clearTimers() {
    this.clearHandshakeTimer();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}
