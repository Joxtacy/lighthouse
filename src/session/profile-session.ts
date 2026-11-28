import { GENERIC_GAME, invert, type NameCache } from "../ap/names.ts";
import { ClientStatus, clientStatusKey, type Connected, type PrintJSON, type Retrieved, type RoomInfo, type RoomUpdate } from "../ap/protocol.ts";
import { RoomResolver } from "../webhost/client.ts";
import { parseRoomUrl } from "../profiles/profile.ts";
import {
  DEFAULT_TIMING,
  fixedServer,
  SlotConnection,
  type ConnectionTiming,
  type SlotConnectionHandler,
  type SlotState,
} from "../ap/slot-connection.ts";
import { Emitter } from "../emitter.ts";
import { Deduper, dedupeKey } from "../feed/dedupe.ts";
import { normalise, SHOWN_TYPES, teamDoneNumber, type TimedEvent } from "../feed/normalise.ts";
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

/**
 * `room`: the multiworld's seed_name from RoomInfo, emitted when it differs from the last one seen.
 * `goal`: one of the profile's slots reached its goal (once per slot per session). `approximate` when it
 *   was read from the status key on (re)connect rather than seen as a Goal message, so `at` is when we noticed.
 * `teamDone`: every player slot on our team is finished: reached its goal or released (once per session).
 *   `approximate` when it was only noticed on (re)connect. Released players count because the server's own
 *   "Team #n has completed all of their games!" needs every goal, and a released world has nothing left.
 * `countdownEnd`: a `!countdown` reached zero (the server's "GO"), once per countdown.
 */
export type SessionEvents = {
  event: TimedEvent;
  status: SlotStatus[];
  room: { seedName: string };
  goal: { slot: string; at: number; approximate: boolean };
  teamDone: { at: number; approximate: boolean; lastPlayer: string | null };
  countdownEnd: { at: number };
  /** Checked locations of a slot; `total` when known (Connected gives it for our own slots). */
  locations: { slot: number; checked: number[]; total?: number };
  /** Player slots on our team at goal / all player slots. */
  games: { done: number; total: number; team: number };
};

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
  private readonly goaledSlotIds = new Set<number>(); // any slot on our team known to be at goal
  // Released without a goal: seen live as a Release message, or found complete on catch-up (slotsComplete).
  private readonly releasedSlotIds = new Set<number>();
  private lastFinishPlayer: string | null = null; // whose goal or release came last (live)
  private teamDone = false;
  private lastGames = "";

  constructor(
    readonly profile: Profile,
    private readonly deps: SessionDeps,
  ) {
    super();
    this.now = deps.now ?? Date.now;
    this.deduper = new Deduper(deps.dedupeWindowMs, this.now);
    this.room = new Room(new Set(profile.slots));
    // With a WebHost room URL, look up the room's current port before each attempt (rooms move when they wake up).
    const roomRef = profile.roomUrl ? parseRoomUrl(profile.roomUrl) : null;
    const server = roomRef ? new RoomResolver(roomRef) : fixedServer(profile.server);
    this.conns = profile.slots.map(
      (name) => new SlotConnection(name, server, profile.password, this, deps.log.child(name), deps.timing ?? DEFAULT_TIMING),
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

  connected(conn: SlotConnection, pkt: Connected) {
    this.room.applyConnected(pkt);
    const checked = pkt.checked_locations ?? [];
    this.emit("locations", { slot: pkt.slot, checked, total: checked.length + (pkt.missing_locations?.length ?? 0) });
    this.emitGames();
    // Goals reached while we weren't connected only show up in the status keys (30 = goal).
    const keys = this.room.playerSlotIds().map((id) => clientStatusKey(pkt.team, id));
    if (keys.length) conn.send([{ cmd: "Get", keys }]);
  }

  retrieved(_conn: SlotConnection, pkt: Retrieved) {
    const prefix = `_read_client_status_${this.room.team}_`;
    let sawStatuses = false;
    for (const [key, value] of Object.entries(pkt.keys ?? {})) {
      if (!key.startsWith(prefix)) continue;
      sawStatuses = true;
      if (value === ClientStatus.GOAL) this.goalSeen(Number(key.slice(prefix.length)), true);
    }
    if (sawStatuses) this.checkTeamDone(true);
    this.emitGames();
  }

  private emitGames() {
    const players = this.room.playerSlotIds();
    const games = { done: players.filter((id) => this.goaledSlotIds.has(id)).length, total: players.length, team: this.room.team };
    const key = JSON.stringify(games);
    if (key === this.lastGames) return;
    this.lastGames = key;
    this.emit("games", games);
  }

  /**
   * Player slots with every location checked, found right after a (re)connect (see ProgressService).
   * The protocol can't tell us about a release that happened while we weren't connected, so a complete
   * world counts as released then. Only used for catch-up: a player who checks everything live, before
   * their goal, isn't finished yet.
   */
  slotsComplete(slotIds: number[]) {
    let added = false;
    for (const id of slotIds) {
      if (this.goaledSlotIds.has(id) || this.releasedSlotIds.has(id)) continue;
      this.releasedSlotIds.add(id);
      added = true;
    }
    if (added) this.checkTeamDone(true);
  }

  /** Which of the profile's slots are known to be at goal, and whether the whole team is (for timer start). */
  goalState(): { goaledSlots: string[]; teamDone: boolean } {
    const goaledSlots = this.profile.slots.filter((name) => {
      const id = this.room.slotIdByName(name);
      return id !== null && this.goaledSlotIds.has(id);
    });
    return { goaledSlots, teamDone: this.teamDone };
  }

  private goalSeen(slotId: number, approximate: boolean) {
    if (this.goaledSlotIds.has(slotId)) return;
    this.goaledSlotIds.add(slotId);
    if (!approximate) this.lastFinishPlayer = this.room.playerName(slotId);
    const name = this.room.slotInfo.get(slotId)?.name;
    if (name && this.profile.slots.includes(name)) this.emit("goal", { slot: name, at: this.now(), approximate });
    this.emitGames();
    if (!approximate) this.checkTeamDone(false); // approximate goals come in batches; the caller checks after
  }

  private releaseSeen(slotId: number) {
    if (this.releasedSlotIds.has(slotId) || this.goaledSlotIds.has(slotId)) return; // auto-release after a goal
    this.releasedSlotIds.add(slotId);
    this.lastFinishPlayer = this.room.playerName(slotId);
    this.checkTeamDone(false);
  }

  private checkTeamDone(approximate: boolean) {
    if (this.teamDone) return;
    const players = this.room.playerSlotIds();
    const finished = (id: number) => this.goaledSlotIds.has(id) || this.releasedSlotIds.has(id);
    if (players.length && players.every(finished)) this.markTeamDone(approximate);
  }

  private markTeamDone(approximate: boolean) {
    if (this.teamDone) return;
    this.teamDone = true;
    this.emit("teamDone", { at: this.now(), approximate, lastPlayer: this.lastFinishPlayer });
  }

  roomUpdate(conn: SlotConnection, pkt: RoomUpdate) {
    if (pkt.players) this.room.applyPlayers(pkt.players);
    const s = conn.state;
    if (pkt.checked_locations?.length && s.state === "online") {
      this.emit("locations", { slot: s.slot, checked: pkt.checked_locations });
    }
  }

  print(conn: SlotConnection, pkt: PrintJSON) {
    const doneTeam = teamDoneNumber(pkt);
    if (doneTeam === null && (!pkt.type || !SHOWN_TYPES.has(pkt.type))) return;
    if (!this.deduper.accept(conn.id, dedupeKey(pkt))) return;
    // Timer signals first, so a goal is recorded before its feed entry goes out.
    if (pkt.type === "Goal" && typeof pkt.slot === "number" && (pkt.team ?? this.room.team) === this.room.team) {
      this.goalSeen(pkt.slot, false);
    }
    if (pkt.type === "Release" && typeof pkt.slot === "number" && (pkt.team ?? this.room.team) === this.room.team) {
      this.releaseSeen(pkt.slot);
    }
    if (doneTeam === this.room.team + 1) this.markTeamDone(false);
    // The last message of a countdown is "[Server]: GO" with countdown 0; it goes to every client.
    if (pkt.type === "Countdown" && pkt.countdown === 0) this.emit("countdownEnd", { at: this.now() });
    // Every location check is announced to the whole team as an ItemSend; item.player is the finder.
    if (pkt.type === "ItemSend" && pkt.item && pkt.item.location > 0) {
      this.emit("locations", { slot: pkt.item.player, checked: [pkt.item.location] });
    }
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
