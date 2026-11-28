// Starts a fake Archipelago server that plays a loop of scripted events, and the service pointed at it.
// Milestone 1: events are logged to the console. From milestone 2 the overlay can be checked visually.
//
//   bun run dev:fake            FAKE_PORT=38290, an event every 1.8 s, a dropped connection every 40 s
import { createLogger, isLogLevel, setLogLevel } from "../src/log.ts";
import { startService, stopOnSignals } from "../src/main.ts";
import { parseProfile } from "../src/profile.ts";
import { startFakeServer } from "../test/fake-ap-server.ts";
import { fixture } from "../test/fixtures/load.ts";
import { GAMES, SLOTS } from "../test/fixtures/world.ts";

const port = Number(process.env.FAKE_PORT ?? 38290);
const level = (process.env.LOG_LEVEL ?? "info").toLowerCase();
if (isLogLevel(level)) setLogLevel(level);
const log = createLogger();

const SCRIPT = [
  "item-send-progression-to-me", "item-send-others", "item-send-from-me", "item-found-own",
  "item-send-to-me", "chat-other", "item-send-trap-to-me", "hint", "chat-mine", "item-send-to-group",
  "server-chat", "countdown-start", "join", "goal", "item-cheat", "release-other", "collect-mine",
];
const packets = await Promise.all(SCRIPT.map(fixture));

const fake = startFakeServer({ port, slots: SLOTS, games: GAMES });
log.info(`fake Archipelago server on ws://localhost:${fake.port}`);

const service = startService(
  [parseProfile({ slug: "fake", name: "Fake multiworld", server: `localhost:${fake.port}`, slots: ["Jox_Peggle", "Jox_Refunct"] })],
  { log },
);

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
    manager: service.manager,
    stop() {
      clearInterval(tick);
      clearInterval(drops);
      service.stop();
      fake.stop();
    },
  },
  log,
);
