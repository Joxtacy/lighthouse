// A fake Archipelago server: performs the handshake (RoomInfo → GetDataPackage → Connect →
// Connected/ConnectionRefused) and sends PrintJSON packets on demand. Used by the integration
// tests and by `bun run dev:fake`. Plain ws:// only.
import type { ServerWebSocket } from "bun";
import type { GameData, NetworkSlot, PrintJSON } from "../src/ap/protocol.ts";

export interface FakeServerOptions {
  port?: number; // 0 (default) picks a free port
  password?: string;
  slots: Record<number, NetworkSlot>;
  games: Record<string, GameData>;
  dataPackageDelayMs?: number; // simulate a slow download of a large data package
  seedName?: string; // default "fake-seed"
  /** Per-slot location lists sent in Connected (default: none). */
  locations?: Record<number, { checked: number[]; missing: number[] }>;
}

interface ClientData {
  slot: number | null;
}

export interface FakeServer {
  readonly port: number;
  /** host:port with no scheme, so clients exercise the wss → ws fallback. */
  readonly address: string;
  /** Every packet received from clients, in order. */
  readonly received: { cmd: string; [k: string]: unknown }[];
  /** "recv:<cmd>" / "sent:<cmd>" for handshake packets, in order. */
  readonly timeline: string[];
  /** Sends a PrintJSON to every authenticated client, or only to the given slots. */
  print(msg: Omit<PrintJSON, "cmd">, toSlots?: number[]): void;
  /**
   * A slot reaches its goal, as MultiServer.update_client_status does it: status 30, a Goal message to
   * every client, then (if every player slot is now at goal) the untyped "Team #1 has completed…" message.
   */
  goal(slot: number): void;
  /**
   * `!release` without a goal, as MultiServer.release_player does it: the Release message to every client,
   * then the slot's remaining locations are checked (one ItemSend each). The status doesn't change.
   */
  release(slot: number): void;
  /** `finder` checks `location`, holding an item for `receiver`: the ItemSend every client sees. */
  check(finder: number, location: number, receiver?: number): void;
  /** Sets a slot's ClientStatus silently (e.g. a goal reached while our service was down). */
  setStatus(slot: number, status: number): void;
  /** Changes the seed_name sent in RoomInfo from now on (a new multiworld on the same address). */
  setSeedName(seed: string): void;
  /** Closes every client socket from the server side. */
  dropAll(): void;
  /** Slot ids of authenticated clients. */
  connectedSlots(): number[];
  stop(): void;
}

export function startFakeServer(opts: FakeServerOptions): FakeServer {
  const clients = new Set<ServerWebSocket<ClientData>>();
  const received: FakeServer["received"] = [];
  const timeline: string[] = [];
  let seedName = opts.seedName ?? "fake-seed";
  const statuses = new Map<number, number>(); // slot -> ClientStatus (0 when absent)
  const playerSlots = () => Object.entries(opts.slots).filter(([, s]) => (s.type ?? 1) & 1).map(([id]) => Number(id));
  const broadcastAll = (packet: object) => {
    for (const ws of clients) if (ws.data.slot !== null) send(ws, packet);
  };
  const send = (ws: ServerWebSocket<ClientData>, ...packets: object[]) => ws.send(JSON.stringify(packets));
  const slotByName = (name: unknown) =>
    Object.entries(opts.slots).find(([, s]) => s.name === name && s.type !== 2)?.[0];

  const server = Bun.serve({
    port: opts.port ?? 0,
    fetch(req, srv) {
      if (srv.upgrade(req, { data: { slot: null } })) return;
      return new Response("fake Archipelago server: connect with a WebSocket", { status: 426 });
    },
    websocket: {
      data: {} as ClientData,
      open(ws) {
        clients.add(ws);
        send(ws, {
          cmd: "RoomInfo",
          version: { major: 0, minor: 6, build: 8, class: "Version" },
          generator_version: { major: 0, minor: 6, build: 8, class: "Version" },
          tags: ["AP"],
          password: Boolean(opts.password),
          games: Object.keys(opts.games),
          datapackage_checksums: Object.fromEntries(Object.entries(opts.games).map(([g, d]) => [g, d.checksum])),
          seed_name: seedName,
          time: Date.now() / 1000,
        });
      },
      message(ws, raw) {
        let packets: { cmd: string; [k: string]: unknown }[];
        try {
          packets = JSON.parse(String(raw));
        } catch {
          return;
        }
        for (const pkt of packets) {
          received.push(pkt);
          timeline.push(`recv:${pkt.cmd}`);
          if (pkt.cmd === "GetDataPackage") {
            const wanted = (pkt.games as string[] | undefined) ?? Object.keys(opts.games);
            const games = Object.fromEntries(wanted.filter((g) => g in opts.games).map((g) => [g, opts.games[g]]));
            const reply = () => {
              timeline.push("sent:DataPackage");
              send(ws, { cmd: "DataPackage", data: { games } });
            };
            if (opts.dataPackageDelayMs) setTimeout(reply, opts.dataPackageDelayMs);
            else reply();
          } else if (pkt.cmd === "Get") {
            // Only the read-only client status keys are modelled.
            const keys = Object.fromEntries(
              ((pkt.keys as string[] | undefined) ?? []).map((k) => {
                const m = /^_read_client_status_0_(\d+)$/.exec(k);
                return [k, m ? (statuses.get(Number(m[1])) ?? 0) : null];
              }),
            );
            send(ws, { cmd: "Retrieved", keys });
          } else if (pkt.cmd === "Connect") {
            const errors: string[] = [];
            const id = slotByName(pkt.name);
            if (!id) errors.push("InvalidSlot");
            if (opts.password && pkt.password !== opts.password) errors.push("InvalidPassword");
            if (errors.length) {
              send(ws, { cmd: "ConnectionRefused", errors });
              continue;
            }
            ws.data.slot = Number(id);
            send(ws, {
              cmd: "Connected",
              team: 0,
              slot: Number(id),
              players: Object.entries(opts.slots)
                .filter(([, s]) => s.type !== 2)
                .map(([sid, s]) => ({ team: 0, slot: Number(sid), alias: s.name, name: s.name, class: "NetworkPlayer" })),
              missing_locations: opts.locations?.[Number(id)]?.missing ?? [],
              checked_locations: opts.locations?.[Number(id)]?.checked ?? [],
              slot_info: opts.slots,
              hint_points: 0,
            });
          }
        }
      },
      close(ws) {
        clients.delete(ws);
      },
    },
  });

  return {
    port: server.port!,
    address: `localhost:${server.port}`,
    received,
    timeline,
    print(msg, toSlots) {
      for (const ws of clients) {
        if (ws.data.slot === null) continue;
        if (toSlots && !toSlots.includes(ws.data.slot)) continue;
        send(ws, { cmd: "PrintJSON", ...msg });
      }
    },
    goal(slot) {
      if (statuses.get(slot) === 30) return; // a goal can't be repeated
      statuses.set(slot, 30);
      const name = opts.slots[slot]!.name;
      broadcastAll({ cmd: "PrintJSON", type: "Goal", team: 0, slot, data: [{ text: `${name} (Team #1) has completed their goal.` }] });
      if (playerSlots().every((id) => statuses.get(id) === 30)) {
        broadcastAll({ cmd: "PrintJSON", data: [{ text: "Team #1 has completed all of their games! Congratulations!" }] });
      }
    },
    release(slot) {
      const name = opts.slots[slot]!.name;
      broadcastAll({ cmd: "PrintJSON", type: "Release", team: 0, slot, data: [{ text: `${name} (Team #1) has released all remaining items from their world.` }] });
      const locs = opts.locations?.[slot];
      if (!locs) return;
      for (const location of locs.missing) this.check(slot, location);
      locs.checked.push(...locs.missing.splice(0));
    },
    check(finder, location, receiver = finder) {
      const item = { item: 1, location, player: finder, flags: 0, class: "NetworkItem" };
      const data =
        finder === receiver
          ? [{ type: "player_id", text: String(finder) }, { text: " found their " }, { type: "item_id", text: "1", player: receiver, flags: 0 }, { text: " (" }, { type: "location_id", text: String(location), player: finder }, { text: ")" }]
          : [{ type: "player_id", text: String(finder) }, { text: " sent " }, { type: "item_id", text: "1", player: receiver, flags: 0 }, { text: " to " }, { type: "player_id", text: String(receiver) }, { text: " (" }, { type: "location_id", text: String(location), player: finder }, { text: ")" }];
      broadcastAll({ cmd: "PrintJSON", type: "ItemSend", receiving: receiver, item, data });
    },
    setStatus(slot, status) {
      statuses.set(slot, status);
    },
    setSeedName(seed) {
      seedName = seed;
    },
    dropAll() {
      for (const ws of clients) ws.close(1001, "going away");
    },
    connectedSlots() {
      return [...clients].map((ws) => ws.data.slot).filter((s): s is number => s !== null);
    },
    stop() {
      server.stop(true);
    },
  };
}
