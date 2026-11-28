import type { Logger } from "../log.ts";
import {
  connectPacket,
  type Connected,
  type ConnectionRefused,
  type DataPackage,
  type PrintJSON,
  type Retrieved,
  type RoomInfo,
  type RoomUpdate,
  type ServerPacket,
} from "./protocol.ts";

export type SlotState =
  | { state: "connecting" }
  | { state: "online"; slot: number; team: number }
  | { state: "offline" } // connection lost or never established; a retry is scheduled
  | { state: "refused"; errors: string[] } // ConnectionRefused; retried slowly
  | { state: "stopped" };

/** Implemented by ProfileSession. */
export interface SlotConnectionHandler {
  /** Called on RoomInfo. Connect is sent once this settles (a rejection is logged, not fatal). */
  prepare(conn: SlotConnection, info: RoomInfo): Promise<void>;
  connected(conn: SlotConnection, pkt: Connected): void;
  roomUpdate(conn: SlotConnection, pkt: RoomUpdate): void;
  print(conn: SlotConnection, pkt: PrintJSON): void;
  retrieved(conn: SlotConnection, pkt: Retrieved): void;
  status(conn: SlotConnection, state: SlotState): void;
}

export interface ConnectionTiming {
  backoffBaseMs: number;
  backoffMaxMs: number;
  refusedRetryMs: number; // after ConnectionRefused: a wrong slot or password won't fix itself quickly
  handshakeTimeoutMs: number; // each wait: socket open, open → RoomInfo, Connect → Connected/Refused
  dataPackageTimeoutMs: number;
}

export const DEFAULT_TIMING: ConnectionTiming = {
  backoffBaseMs: 2_000,
  backoffMaxMs: 60_000,
  refusedRetryMs: 5 * 60_000,
  handshakeTimeoutMs: 20_000,
  dataPackageTimeoutMs: 60_000,
};

/** For an address without a scheme, try wss:// first, then ws:// (archipelago.gg needs wss; many self-hosted servers only speak ws). */
export function candidateUrls(server: string): string[] {
  const s = server.trim();
  return /^wss?:\/\//i.test(s) ? [s] : [`wss://${s}`, `ws://${s}`];
}

/** Where to connect: a fixed address, or one looked up before each attempt (a WebHost room's current port). */
export interface ServerSource {
  address(): string | Promise<string>;
  /** Called when the address couldn't be reached, so a cached lookup can be dropped. */
  invalidate?(): void;
}

export const fixedServer = (server: string): ServerSource => ({ address: () => server });

let nextConnectionId = 1;

/** One WebSocket to one slot, with handshake, scheme fallback and reconnect. */
export class SlotConnection {
  /** Unique per connection object; used as the dedupe source. */
  readonly id = `c${nextConnectionId++}`;
  private urls: string[] = [];
  private connectAttempt = 0; // guards against a stop/start while an address lookup is pending
  private readonly uuid = crypto.randomUUID(); // stable across reconnects, like a real client's cached uuid
  private ws: WebSocket | null = null;
  private goodUrl: number | null = null; // last URL that opened; tried first next time
  private attempt = 0;
  private refused = false;
  private stopped = true;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPackage: {
    resolve: (d: DataPackage["data"]) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private _state: SlotState = { state: "stopped" };

  constructor(
    readonly slotName: string,
    private readonly server: ServerSource,
    private readonly password: string,
    private readonly handler: SlotConnectionHandler,
    private readonly log: Logger,
    private readonly timing: ConnectionTiming = DEFAULT_TIMING,
    private readonly random: () => number = Math.random,
  ) {}

  get state(): SlotState {
    return this._state;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.connectAttempt++;
    this.clearTimers();
    this.failPendingPackage("connection stopped");
    const ws = this.ws;
    this.ws = null; // makes the close handler ignore this socket
    ws?.close();
    this.setState({ state: "stopped" });
  }

  /** Sends packets if the socket is open. Returns false otherwise. */
  send(packets: object[]): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(packets));
    return true;
  }

  /** Sends GetDataPackage on this socket and resolves with the reply. */
  requestDataPackage(games: string[]): Promise<DataPackage["data"]> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("socket not open"));
    if (this.pendingPackage) return Promise.reject(new Error("data package request already pending"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.failPendingPackage("data package timed out"), this.timing.dataPackageTimeoutMs);
      this.pendingPackage = { resolve, reject, timer };
      ws.send(JSON.stringify([{ cmd: "GetDataPackage", games }]));
    });
  }

  private async connect() {
    this.setState({ state: "connecting" });
    const attempt = ++this.connectAttempt;
    let address: string;
    try {
      address = await this.server.address();
    } catch (err) {
      if (this.stopped || attempt !== this.connectAttempt) return;
      this.log.warn("can't look up the server address", { error: err instanceof Error ? err.message : String(err) });
      this.scheduleRetry();
      return;
    }
    if (this.stopped || attempt !== this.connectAttempt) return;
    const urls = candidateUrls(address);
    if (urls.join() !== this.urls.join()) this.goodUrl = null; // a new address: no scheme known to work yet
    this.urls = urls;
    const order = this.goodUrl === null
      ? this.urls.map((_, i) => i)
      : [this.goodUrl, ...this.urls.map((_, i) => i).filter((i) => i !== this.goodUrl)];
    this.open(order, 0);
  }

  private open(order: number[], pos: number) {
    const urlIndex = order[pos]!;
    const url = this.urls[urlIndex]!;
    this.log.debug("opening socket", { url });
    let opened = false;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      // Malformed URL and similar: no close event will follow.
      this.log.warn("cannot open socket", { url, error: String(err) });
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    // A firewall that drops packets would otherwise leave us waiting for the OS TCP timeout (minutes).
    this.armHandshakeTimer(ws, "socket open");

    ws.onopen = () => {
      opened = true;
      this.goodUrl = urlIndex;
      this.armHandshakeTimer(ws, "RoomInfo");
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let packets: ServerPacket[];
      try {
        const text = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
        packets = JSON.parse(text);
      } catch {
        this.log.warn("ignoring unparseable message");
        return;
      }
      if (!Array.isArray(packets)) return;
      for (const pkt of packets) {
        try {
          this.handle(ws, pkt);
        } catch (err) {
          this.log.error("error handling packet", { cmd: pkt?.cmd, error: String(err) });
        }
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return; // stopped, or superseded
      this.ws = null;
      this.clearHandshakeTimer();
      this.failPendingPackage("socket closed");
      if (this.stopped) return;
      if (!opened && pos + 1 < order.length) {
        this.log.debug("socket failed to open, trying next scheme", { url, code: ev.code });
        this.open(order, pos + 1);
        return;
      }
      if (this._state.state === "online") this.log.info("disconnected", { code: ev.code });
      if (!opened) this.server.invalidate?.(); // the room may have moved to another port
      this.scheduleRetry();
    };
  }

  private handle(ws: WebSocket, pkt: ServerPacket) {
    switch (pkt.cmd) {
      case "RoomInfo": {
        const info = pkt as RoomInfo;
        this.clearHandshakeTimer(); // the data package download has its own timeout
        this.handler
          .prepare(this, info)
          .catch((err) => this.log.warn("could not load data package; names may be missing", { error: String(err) }))
          .then(() => {
            if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
            ws.send(JSON.stringify([connectPacket(this.slotName, this.password, this.uuid)]));
            this.armHandshakeTimer(ws, "Connected");
          });
        break;
      }
      case "DataPackage": {
        const p = this.pendingPackage;
        if (!p) break;
        this.pendingPackage = null;
        clearTimeout(p.timer);
        p.resolve((pkt as DataPackage).data);
        break;
      }
      case "Connected": {
        const c = pkt as Connected;
        this.clearHandshakeTimer();
        this.attempt = 0;
        this.refused = false;
        this.handler.connected(this, c);
        this.setState({ state: "online", slot: c.slot, team: c.team });
        break;
      }
      case "ConnectionRefused": {
        const errors = ((pkt as ConnectionRefused).errors ?? []).map(String);
        this.refused = true;
        this.log.warn("connection refused", { errors });
        this.setState({ state: "refused", errors });
        ws.close();
        break;
      }
      case "RoomUpdate":
        this.handler.roomUpdate(this, pkt as RoomUpdate);
        break;
      case "PrintJSON":
        this.handler.print(this, pkt as PrintJSON);
        break;
      case "Retrieved":
        this.handler.retrieved(this, pkt as Retrieved);
        break;
    }
  }

  private scheduleRetry() {
    let delay: number;
    if (this.refused) {
      delay = this.timing.refusedRetryMs; // keep showing "refused" while waiting
    } else {
      this.attempt++;
      const exp = Math.min(this.timing.backoffMaxMs, this.timing.backoffBaseMs * 2 ** (this.attempt - 1));
      delay = Math.round(exp * (0.8 + 0.4 * this.random()));
      this.setState({ state: "offline" });
    }
    this.log.debug("retrying", { inMs: delay });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) this.connect();
    }, delay);
  }

  private setState(s: SlotState) {
    const prev = this._state;
    if (prev.state === s.state && JSON.stringify(prev) === JSON.stringify(s)) return;
    this._state = s;
    this.handler.status(this, s);
  }

  private failPendingPackage(reason: string) {
    const p = this.pendingPackage;
    if (!p) return;
    this.pendingPackage = null;
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }

  /** Closes the socket if the server doesn't answer within the handshake timeout. */
  private armHandshakeTimer(ws: WebSocket, waitingFor: string) {
    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      this.log.warn("handshake timed out", { waitingFor });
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
