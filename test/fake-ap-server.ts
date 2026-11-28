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
              missing_locations: [],
              checked_locations: [],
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
