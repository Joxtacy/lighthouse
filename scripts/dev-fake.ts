// Starts a fake Archipelago server that plays a loop of scripted events, and the service pointed at it.
// Open the printed overlay URL in a browser (or OBS) to check the overlay visually.
//
//   bun run dev:fake    PORT=8080 for the service, FAKE_PORT=38290 for the fake server;
//                       an event every 1.8 s, all connections dropped every 40 s
//
// Also a fake OBS (switches the program scene every 12 s) and a fake Twitch, whose "Link Twitch" approves
// by itself after a couple of polls; once linked, its chat says something every 3.5 s (/overlay/chat).
// Real OBS_URL / TWITCH_CLIENT_ID settings are ignored here.
import { loadConfig } from "../src/config.ts";
import { openDatabase } from "../src/db.ts";
import { createLogger, setLogLevel } from "../src/log.ts";
import { startService, stopOnSignals } from "../src/main.ts";
import { startFakeServer } from "../test/fake-ap-server.ts";
import { startFakeWebHost } from "../test/fake-webhost.ts";
import { startFakeObs } from "../test/fake-obs.ts";
import { chatEvent, startFakeTwitch } from "../test/fake-twitch.ts";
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

// Location ids per slot cover the ids the scripted ItemSends use, so the progress overlay moves.
const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);
const LOCATIONS = {
  1: { checked: range(220, 12), missing: [...range(200, 20), ...range(232, 28)] },
  2: { checked: range(410, 6), missing: [...range(400, 10), ...range(416, 24)] },
  3: { checked: range(610, 30), missing: [...range(600, 10), ...range(640, 40)] },
  4: { checked: range(810, 9), missing: [...range(800, 10), ...range(819, 21)] },
};
const fake = startFakeServer({ port, slots: SLOTS, games: GAMES, locations: LOCATIONS });
// A fake WebHost too: the profile uses its room URL, so the port is looked up and progress covers every slot.
const web = startFakeWebHost({
  port: fake.port,
  totals: Object.fromEntries(Object.entries(LOCATIONS).map(([s, l]) => [s, l.checked.length + l.missing.length])),
  checked: Object.fromEntries(Object.entries(LOCATIONS).map(([s, l]) => [s, l.checked])),
});
log.info(`fake Archipelago server on ws://localhost:${fake.port}`);

// In-memory database unless DB_PATH is set explicitly, so dev runs don't touch real profiles.
const db = openDatabase(process.env.DB_PATH ?? ":memory:");
const OBS_SCENES = ["Starting soon", "Hollow Knight", "Peggle Deluxe", "Refunct", "Be right back"];
const obs = startFakeObs({ password: "dev", scenes: OBS_SCENES, current: "Starting soon" });
const twitch = startFakeTwitch({
  pendingPolls: 2,
  categories: [
    { id: "490904", name: "Hollow Knight" },
    { id: "21523", name: "Peggle Deluxe" },
    { id: "21524", name: "Peggle Nights" },
    { id: "493059", name: "Refunct" },
    { id: "509658", name: "Just Chatting" },
    { id: "9435", name: "The Legend of Zelda: A Link to the Past" },
  ],
});
const service = startService({
  db,
  log,
  port: config.port,
  logEvents: config.logEvents,
  adminToken: config.adminToken,
  historySize: config.historySize,
  obs: { url: obs.url, password: "dev" },
  twitch: { clientId: twitch.clientId, endpoints: twitch.endpoints, chat: { eventSubUrl: twitch.eventSubUrl } },
});
try {
  service.profiles.create({ slug: "fake", name: "Fake multiworld", roomUrl: web.roomUrl, slots: ["Jox_Peggle", "Jox_Refunct"] });
} catch {
  // already exists in a persistent DB_PATH
}
log.info(`admin: ${service.url}/`);
log.info(`overlay: ${service.url}/overlay/fake`);
log.info(`chat overlay: ${service.url}/overlay/chat (after Link Twitch)`);

let i = 0;
const tick = setInterval(() => {
  const { cmd: _, ...msg } = packets[i++ % packets.length]!;
  fake.print(msg);
}, 1800);
const kappa = { type: "emote", text: "Kappa", emote: { id: "25", emote_set_id: "0", owner_id: "0", format: ["static"] } };
const CHAT: Parameters<typeof chatEvent>[0][] = [
  { login: "mika", name: "Mika", text: "gl on the seed!", color: "#8FD694" },
  { login: "sora_", name: "Sora_", text: "did you find morph ball yet Kappa", color: "#0000FF", fragments: [{ type: "text", text: "did you find morph ball yet " }, kappa] },
  { login: "nocolour42", text: "first time here, what's archipelago?" },
  { login: "nightbot", text: "!hint Morph Ball" },
  { login: "mika", name: "Mika", text: "@Sora_ it was in a chest", color: "#8FD694", fragments: [{ type: "mention", text: "@Sora_" }, { type: "text", text: " it was in a chest" }], reply: { parent_user_login: "sora_", parent_user_name: "Sora_" } },
  { login: "lurker", name: "Lurker", text: "\u0001ACTION throws confetti\u0001", color: "#FF69B4" },
  { login: "bigfan", name: "BigFan", text: "highlighted with channel points, long enough to wrap onto a second line", color: "#DAA520", messageType: "channel_points_highlighted" },
];
let line = 0;
const chat = setInterval(() => twitch.notify("channel.chat.message", chatEvent(CHAT[line++ % CHAT.length]!)), 3500);
let scene = 0;
const scenes = setInterval(() => obs.switchScene(OBS_SCENES[++scene % OBS_SCENES.length]!), 12_000);
const drops = setInterval(() => {
  log.info("fake server: dropping all connections");
  fake.dropAll();
}, 40_000);

stopOnSignals(
  {
    stop() {
      clearInterval(tick);
      clearInterval(drops);
      clearInterval(scenes);
      clearInterval(chat);
      service.stop();
      fake.stop();
      web.stop();
      obs.stop();
      twitch.stop();
    },
  },
  log,
);
