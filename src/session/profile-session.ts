import { GENERIC_GAME, invert, type NameCache } from "../ap/names.ts";
import type { Connected, PrintJSON, RoomInfo, RoomUpdate } from "../ap/protocol.ts";
import {
  DEFAULT_TIMING,
  SlotConnection,
  type ConnectionTiming,
  type SlotConnectionHandler,
  type SlotState,
} from "../ap/slot-connection.ts";
import { Emitter } from "../emitter.ts";
import { Deduper, dedupeKey } from "../feed/dedupe.ts";
import { normalise, SHOWN_TYPES, type TimedEvent } from "../feed/normalise.ts";
import type { Logger } from "../log.ts";
import type { Profile } from "../profiles/profile.ts";
import { Room } from "./room.ts";

/** Per-slot status as shown in the legend and admin UI. Never carries server or password details. */
export interface SlotStatus {
  name: string;
  state: SlotState["state"];
  slot: number | null; // AP slot id, once known
  errors?: string[]; // ConnectionRefused codes, e.g. ["InvalidSlot"]
}

export interface SessionDeps {
  cache: NameCache;
  log: Logger;
  timing?: ConnectionTiming;
  now?: () => number;
  dedupeWindowMs?: number;
}

/** `room`: the multiworld's seed_name from RoomInfo, emitted when it differs from the last one seen. */
type SessionEvents = { event: TimedEvent; status: SlotStatus[]; room: { seedName: string } };

/**
 * Everything for one enabled profile: one connection per slot, the shared Room (slot info and
 * data packages), dedupe and normalisation.
 */
export class ProfileSession extends Emitter<SessionEvents> implements SlotConnectionHandler {
  readonly room: Room;
  private readonly conns: SlotConnection[];
  private readonly deduper: Deduper;
  private readonly now: () => number;
  private inflight: Promise<void> | null = null; // one GetDataPackage at a time per session
  private seedName: string | null = null;

  constructor(
    readonly profile: Profile,
    private readonly deps: SessionDeps,
  ) {
    super();
    this.now = deps.now ?? Date.now;
    this.deduper = new Deduper(deps.dedupeWindowMs, this.now);
    this.room = new Room(new Set(profile.slots));
    this.conns = profile.slots.map(
      (name) =>
        new SlotConnection(name, profile.server, profile.password, this, deps.log.child(name), deps.timing ?? DEFAULT_TIMING),
    );
  }

  start() {
    this.deps.log.info("starting", { slots: this.profile.slots });
    for (const c of this.conns) c.start();
  }

  stop() {
    for (const c of this.conns) c.stop();
    this.deps.log.info("stopped");
  }

  statuses(): SlotStatus[] {
    return this.conns.map((c) => {
      const s = c.state;
      const slot = s.state === "online" ? s.slot : this.room.slotIdByName(c.slotName);
      return { name: c.slotName, state: s.state, slot, ...(s.state === "refused" ? { errors: s.errors } : {}) };
    });
  }

  // ---------- SlotConnectionHandler ----------

  async prepare(conn: SlotConnection, info: RoomInfo): Promise<void> {
    // Runs synchronously up to the first await, so listeners see the seed before Connect is sent
    // and therefore before any event from this room.
    if (info.seed_name && info.seed_name !== this.seedName) {
      this.seedName = info.seed_name;
      this.emit("room", { seedName: info.seed_name });
    }
    // Several connections may get RoomInfo at once; only one fetches, the others wait for it.
    // Bounded so a server that never returns some game can't loop us.
    for (let i = 0; i < 3; i++) {
      if (this.inflight) await this.inflight.catch(() => {});
      const missing = this.missingGames(info);
      if (!missing.length) return;
      if (this.inflight) continue;
      this.inflight = this.fetchGames(conn, missing).finally(() => {
        this.inflight = null;
      });
      await this.inflight;
      return;
    }
  }

  connected(_conn: SlotConnection, pkt: Connected) {
    this.room.applyConnected(pkt);
  }

  roomUpdate(_conn: SlotConnection, pkt: RoomUpdate) {
    if (pkt.players) this.room.applyPlayers(pkt.players);
  }

  print(conn: SlotConnection, pkt: PrintJSON) {
    if (!pkt.type || !SHOWN_TYPES.has(pkt.type)) return;
    if (!this.deduper.accept(conn.id, dedupeKey(pkt))) return;
    const body = normalise(pkt, this.room);
    if (!body) return;
    this.emit("event", { ts: this.now(), ...body });
  }

  status(conn: SlotConnection, state: SlotState) {
    this.deps.log.info(`${conn.slotName}: ${state.state}`, state.state === "refused" ? { errors: state.errors } : undefined);
    this.emit("status", this.statuses());
  }

  // ---------- data packages ----------

  /** Games whose names we don't have for this room's checksums. Fills from the shared cache where possible. */
  private missingGames(info: RoomInfo): string[] {
    const wanted = new Set([...(info.games ?? []), GENERIC_GAME]);
    const missing: string[] = [];
    for (const game of wanted) {
      const checksum = info.datapackage_checksums?.[game];
      const have = this.room.games.get(game);
      if (have && (!checksum || have.checksum === checksum)) continue;
      const cached = this.deps.cache.get(game, checksum);
      if (cached) {
        this.room.games.set(game, cached);
        continue;
      }
      missing.push(game);
    }
    return missing;
  }

  private async fetchGames(conn: SlotConnection, games: string[]) {
    const data = await conn.requestDataPackage(games);
    const got = Object.entries(data.games ?? {});
    for (const [game, gameData] of got) {
      const names = invert(gameData);
      this.room.games.set(game, names);
      this.deps.cache.put(game, names);
    }
    this.deps.log.info("loaded data package", { games: got.map(([g]) => g) });
  }
}
