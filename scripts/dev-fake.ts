// Starts a fake Archipelago server that plays a loop of scripted events, and the service pointed at it.
// Open the printed overlay URL in a browser (or OBS) to check the overlay visually.
//
//   bun run dev:fake    PORT=8080 for the service, FAKE_PORT=38290 for the fake server;
//                       an event every 1.8 s, all connections dropped every 40 s
import { loadConfig } from "../src/config.ts";
import { openDatabase } from "../src/db.ts";
import { createLogger, setLogLevel } from "../src/log.ts";
import { startService, stopOnSignals } from "../src/main.ts";
import { startFakeServer } from "../test/fake-ap-server.ts";
import { fixture } from "../test/fixtures/load.ts";
import { GAMES, SLOTS } from "../test/fixtures/world.ts";

const port = Number(process.env.FAKE_PORT ?? 38290);
const config = loadConfig();
setLogLevel(config.logLevel);
const log = createLogger();

const SCRIPT = [
  "item-send-progression-to-me", "item-send-others", "item-send-from-me", "item-found-own",
  "item-send-to-me", "chat-other", "chat-command", "item-send-trap-to-me", "hint", "chat-mine", "item-send-to-group",
  "server-chat", "countdown-start", "join", "goal", "item-cheat", "release-other", "collect-mine",
];
const packets = await Promise.all(SCRIPT.map(fixture));

const fake = startFakeServer({ port, slots: SLOTS, games: GAMES });
log.info(`fake Archipelago server on ws://localhost:${fake.port}`);

// In-memory database unless DB_PATH is set explicitly, so dev runs don't touch real profiles.
const db = openDatabase(process.env.DB_PATH ?? ":memory:");
const service = startService({ db, log, port: config.port, logEvents: config.logEvents, adminToken: config.adminToken, historySize: config.historySize });
try {
  service.profiles.create({ slug: "fake", name: "Fake multiworld", server: `localhost:${fake.port}`, slots: ["Jox_Peggle", "Jox_Refunct"] });
} catch {
  // already exists in a persistent DB_PATH
}
log.info(`admin: ${service.url}/`);
log.info(`overlay: ${service.url}/overlay/fake`);

let i = 0;
const tick = setInterval(() => {
  const { cmd: _, ...msg } = packets[i++ % packets.length]!;
  fake.print(msg);
}, 1800);
const drops = setInterval(() => {
  log.info("fake server: dropping all connections");
  fake.dropAll();
}, 40_000);

stopOnSignals(
  {
    stop() {
      clearInterval(tick);
      clearInterval(drops);
      service.stop();
      fake.stop();
    },
  },
  log,
);
