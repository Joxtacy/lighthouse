// Records raw packets from a real Archipelago room for use as test fixtures.
// Connects as a TextOnly client (it can't check locations or receive items) and appends every
// PrintJSON, plus the Connected packet for slot context, to a JSONL file until stopped with Ctrl+C.
//
//   bun run capture <server> <slot> [--password <pw>] [--out <file>] [--say <text>]...
//
// --say sends a chat line once connected; "!countdown 3" there triggers Countdown messages.
// Server and password are not written to the file.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { connectPacket } from "../src/ap/protocol.ts";
import { candidateUrls } from "../src/ap/slot-connection.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    password: { type: "string", default: "" },
    out: { type: "string" },
    say: { type: "string", multiple: true, default: [] },
  },
});
const [server, slot] = positionals;
if (!server || !slot) {
  console.error("usage: bun run capture <server> <slot> [--password <pw>] [--out <file>] [--say <text>]...");
  process.exit(2);
}
const out = values.out ?? `captures/${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
mkdirSync(dirname(out), { recursive: true });
const file = Bun.file(out).writer();
const record = (pkt: object) => {
  file.write(JSON.stringify({ receivedAt: Date.now(), ...pkt }) + "\n");
  file.flush();
};

let printed = 0;
let current: WebSocket | null = null;
process.on("SIGINT", () => current?.close());

function open(urls: string[]) {
  const [url, ...rest] = urls;
  const ws = new WebSocket(url!);
  current = ws;
  let opened = false;
  ws.onopen = () => (opened = true);
  ws.onclose = () => {
    if (!opened && rest.length) return open(rest);
    console.error(opened ? "disconnected" : "could not connect");
    file.end();
    process.exit(opened ? 0 : 1);
  };
  ws.onmessage = (ev) => {
    for (const pkt of JSON.parse(String(ev.data))) {
      switch (pkt.cmd) {
        case "RoomInfo":
          ws.send(JSON.stringify([connectPacket(slot!, values.password!, crypto.randomUUID())]));
          break;
        case "ConnectionRefused":
          console.error("connection refused:", pkt.errors);
          break;
        case "Connected": {
          const { cmd, team, slot: id, players, slot_info } = pkt;
          record({ cmd, team, slot: id, players, slot_info });
          console.error(`connected as slot ${id}; writing to ${out} (Ctrl+C to stop)`);
          for (const text of values.say!) ws.send(JSON.stringify([{ cmd: "Say", text }]));
          break;
        }
        case "PrintJSON":
          record(pkt);
          console.error(`#${++printed} ${pkt.type ?? "(no type)"}: ${pkt.data.map((p: { text?: string }) => p.text ?? "").join("")}`);
          break;
      }
    }
  };
}
open(candidateUrls(server));
