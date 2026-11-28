import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { setLogLevel } from "../src/log.ts";
import { startService, type Service } from "../src/main.ts";
import { computeProgress } from "../src/progress/service.ts";
import { startFakeServer } from "./fake-ap-server.ts";
import { startFakeWebHost } from "./fake-webhost.ts";
import { GAMES, SLOTS } from "./fixtures/world.ts";
import { FAST_TIMING, openStream, waitFor } from "./helpers.ts";

beforeAll(() => setLogLevel("error"));

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

// Our two slots: 1 has 10 locations (3 checked), 2 has 5 (none checked). Slots 3 and 4 belong to others.
const LOCATIONS = {
  1: { checked: [200, 201, 202], missing: [203, 204, 205, 206, 207, 208, 209] },
  2: { checked: [], missing: [400, 401, 402, 403, 404] },
  3: { checked: [600], missing: [601, 602, 603] },
  4: { checked: [], missing: [800, 801] },
};

function service(opts: { progressCatchUpMs?: number } = {}) {
  const svc = startService({ db: openDatabase(":memory:"), port: 0, timing: FAST_TIMING, logEvents: false, progressPollMs: 100, ...opts });
  cleanups.push(() => svc.stop());
  return svc;
}
const online = (svc: Service, slug = "p") => () => {
  const s = svc.manager.statuses(slug);
  return s.length > 0 && s.every((x) => x.state === "online");
};
const progress = (svc: Service, slug = "p") => svc.progress.view(slug);

describe("computeProgress", () => {
  const base = { slotTotals: new Map<number, number>(), webTotals: null, seed: null, trackerId: null, lastWebError: null, catchUpUntil: 0 };
  test("web totals cover the room; counts are clamped to totals", () => {
    const view = computeProgress({
      ...base,
      checked: new Map([[1, new Set([1, 2, 3])], [3, new Set([9, 8, 7, 6])]]),
      webTotals: new Map([[1, 10], [3, 3]]),
      games: { done: 1, total: 2, team: 0 },
    });
    expect(view).toEqual({ checksDone: 6, checksTotal: 13, gamesDone: 1, gamesTotal: 2, scope: "room" });
  });
  test("own slots only: 'mine' unless they are every player slot", () => {
    const s = { ...base, checked: new Map([[1, new Set([1])]]), slotTotals: new Map([[1, 4]]) };
    expect(computeProgress({ ...s, games: { done: 0, total: 3, team: 0 } }).scope).toBe("mine");
    expect(computeProgress({ ...s, games: { done: 0, total: 1, team: 0 } }).scope).toBe("room");
    expect(computeProgress({ ...base, checked: new Map(), games: { done: 0, total: 3, team: 0 } }).scope).toBeNull();
  });
});

describe("progress without a room URL", () => {
  test("own slots exact from Connected, live checks added once, games finished", async () => {
    const fake = startFakeServer({ slots: SLOTS, games: GAMES, locations: LOCATIONS });
    cleanups.push(() => fake.stop());
    const svc = service();
    svc.profiles.create({ slug: "p", server: fake.address, slots: ["Jox_Peggle", "Jox_Refunct"] });
    await waitFor(online(svc), "online");
    await waitFor(() => progress(svc).checksTotal === 15, "totals from Connected");
    expect(progress(svc)).toEqual({ checksDone: 3, checksTotal: 15, gamesDone: 0, gamesTotal: 4, scope: "mine" });

    fake.check(2, 400, 3); // my slot finds something
    fake.check(1, 200); // already counted
    fake.check(3, 601, 1); // someone else's location: not in scope without a room URL
    await waitFor(() => progress(svc).checksDone === 4, "live check");
    await Bun.sleep(50);
    expect(progress(svc).checksDone).toBe(4);

    fake.goal(3);
    await waitFor(() => progress(svc).gamesDone === 1, "games finished");
  });

  test("solo play: when the profile has every player slot, the scope is the room", async () => {
    const fake = startFakeServer({ slots: SLOTS, games: GAMES, locations: LOCATIONS });
    cleanups.push(() => fake.stop());
    const svc = service();
    svc.profiles.create({ slug: "p", server: fake.address, slots: ["Jox_Peggle", "Jox_Refunct", "Mika", "Sora"] });
    await waitFor(() => progress(svc).checksTotal === 21, "all totals");
    expect(progress(svc)).toMatchObject({ checksDone: 4, scope: "room", gamesTotal: 4 });
  });
});

describe("progress and port lookup with a room URL", () => {
  test("connects via the room's current port; whole-room totals; tracker and live checks merged", async () => {
    const fake = startFakeServer({ slots: SLOTS, games: GAMES, locations: LOCATIONS });
    const web = startFakeWebHost({ port: fake.port, totals: { 1: 10, 2: 5, 3: 4, 4: 2 }, checked: { 3: [600, 601] } });
    cleanups.push(() => fake.stop(), () => web.stop());
    const svc = service();
    // no server address at all: it comes from room_status.last_port
    svc.profiles.create({ slug: "p", roomUrl: web.roomUrl, slots: ["Jox_Peggle", "Jox_Refunct"] });
    await waitFor(online(svc), "online via the looked-up port");
    expect(web.requests).toContain("/api/room_status/R00m-Id_1");

    await waitFor(() => progress(svc).checksTotal === 21, "static totals");
    await waitFor(() => progress(svc).checksDone === 5, "tracker + own checked");
    expect(progress(svc)).toMatchObject({ scope: "room", gamesTotal: 4 });

    fake.check(3, 600); // already in the tracker
    fake.check(4, 800, 1); // new
    await waitFor(() => progress(svc).checksDone === 6, "live check");
    web.setChecked({ 3: [600, 601], 4: [800, 801] }); // the next poll knows one more
    await waitFor(() => progress(svc).checksDone === 7, "polled check");
  });

  test("follows the room to a new port after it restarts", async () => {
    const first = startFakeServer({ slots: SLOTS, games: GAMES });
    const web = startFakeWebHost({ port: first.port, totals: { 1: 1 } });
    cleanups.push(() => web.stop());
    const svc = service();
    svc.profiles.create({ slug: "p", roomUrl: web.roomUrl, slots: ["Jox_Peggle"] });
    await waitFor(online(svc), "online on the first port");

    first.stop(); // the room went to sleep...
    await waitFor(() => !online(svc)(), "offline");
    const second = startFakeServer({ slots: SLOTS, games: GAMES }); // ...and woke up elsewhere
    cleanups.push(() => second.stop());
    web.setPort(second.port);
    await waitFor(online(svc), "online on the new port", 5000);
    expect(second.connectedSlots()).toEqual([1]);
  });

  test("a sleeping room (no port) leaves the slots offline and retrying", async () => {
    const web = startFakeWebHost({ port: null, totals: {} });
    cleanups.push(() => web.stop());
    const svc = service();
    svc.profiles.create({ slug: "p", roomUrl: web.roomUrl, slots: ["Jox_Peggle"] });
    await waitFor(() => svc.manager.statuses("p")[0]?.state === "offline", "offline");
    const before = web.requests.filter((r) => r.startsWith("/api/room_status")).length;
    await waitFor(() => web.requests.filter((r) => r.startsWith("/api/room_status")).length > before, "retried lookup");
  });

  test("wake: requests the room page; refused without a room URL", async () => {
    const web = startFakeWebHost({ port: null, totals: {} });
    cleanups.push(() => web.stop());
    const svc = service();
    svc.profiles.create({ slug: "p", roomUrl: web.roomUrl, slots: ["Jox_Peggle"], enabled: false });
    svc.profiles.create({ slug: "plain", server: "localhost:1", slots: ["x"], enabled: false });
    const res = await fetch(`${svc.url}/api/profiles/p/wake`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(web.requests).toContain("/room/R00m-Id_1");
    const plain = await fetch(`${svc.url}/api/profiles/plain/wake`, { method: "POST" });
    expect(plain.status).toBe(400);
  });
});

describe("progress on the stream", () => {
  test("snapshot and throttled progress messages; a new multiworld starts from zero", async () => {
    const fake = startFakeServer({ slots: SLOTS, games: GAMES, locations: LOCATIONS, seedName: "A" });
    cleanups.push(() => fake.stop());
    const svc = service();
    svc.profiles.create({ slug: "p", server: fake.address, slots: ["Jox_Peggle", "Jox_Refunct"] });
    await waitFor(() => progress(svc).checksTotal === 15, "totals");
    const s = openStream(`${svc.url}/api/profiles/p/stream?events=0`);
    cleanups.push(() => s.close());
    await waitFor(() => s.of("snapshot").length === 1, "snapshot");
    expect(s.of("snapshot")[0]!.progress).toMatchObject({ checksDone: 3, checksTotal: 15 });

    for (const loc of [400, 401, 402, 403, 404]) fake.check(2, loc); // a burst
    await waitFor(() => s.of("progress").at(-1)?.checksDone === 8, "progress message");
    expect(s.of("progress").length).toBeLessThanOrEqual(2); // throttled, not one per check

    fake.setSeedName("B");
    fake.dropAll();
    await waitFor(() => s.of("progress").some((p) => p.checksDone === 3 && p.checksTotal === 15), "reset to the new room's numbers", 4000);
    expect((await fetch(`${svc.url}/overlay/p/progress`)).status).toBe(200);
  });
});

describe("catching up on releases (timer 'everyone')", () => {
  const MINE = ["Jox_Peggle", "Jox_Refunct"];
  const timer = (svc: Service) => svc.timers.view("p");
  async function restartWhileAway(svc: Service, whileAway: () => void) {
    svc.manager.stop("p");
    whileAway();
    svc.manager.apply(svc.profiles.get("p", true) as never);
    await waitFor(online(svc), "back online");
  }

  test("another player's world completed while we were away counts as released (room URL)", async () => {
    const fake = startFakeServer({ slots: SLOTS, games: GAMES, locations: structuredClone(LOCATIONS) });
    const web = startFakeWebHost({ port: fake.port, totals: { 1: 10, 2: 5, 3: 4, 4: 2 } });
    cleanups.push(() => fake.stop(), () => web.stop());
    const svc = service();
    svc.profiles.create({ slug: "p", roomUrl: web.roomUrl, slots: MINE, timerFinishWhen: "everyone" });
    await waitFor(online(svc), "online");
    svc.timers.action("p", "start");
    await restartWhileAway(svc, () => {
      for (const slot of [1, 2, 4]) fake.setStatus(slot, 30);
      web.setChecked({ 3: [600, 601, 602, 603] }); // Mika released; only the tracker shows it
    });
    await waitFor(() => timer(svc).state === "finished", "finished on catch-up");
    expect(progress(svc).gamesDone).toBe(3); // games finished counts goals only
  });

  test("my own slot released while we were away: seen in Connected, no room URL needed", async () => {
    const fake = startFakeServer({ slots: SLOTS, games: GAMES, locations: structuredClone(LOCATIONS) });
    cleanups.push(() => fake.stop());
    const svc = service();
    svc.profiles.create({ slug: "p", server: fake.address, slots: MINE, timerFinishWhen: "everyone" });
    await waitFor(online(svc), "online");
    svc.timers.action("p", "start");
    await restartWhileAway(svc, () => {
      fake.release(2); // nobody connected to see the message
      for (const slot of [1, 3, 4]) fake.setStatus(slot, 30);
    });
    await waitFor(() => timer(svc).state === "finished", "finished on catch-up");
  });

  test("after catch-up, a world completed live isn't finished until its goal", async () => {
    const fake = startFakeServer({ slots: SLOTS, games: GAMES, locations: structuredClone(LOCATIONS) });
    const web = startFakeWebHost({ port: fake.port, totals: { 1: 10, 2: 5, 3: 4, 4: 2 } });
    cleanups.push(() => fake.stop(), () => web.stop());
    const svc = service({ progressCatchUpMs: 0 });
    svc.profiles.create({ slug: "p", roomUrl: web.roomUrl, slots: MINE, timerFinishWhen: "everyone" });
    await waitFor(online(svc), "online");
    svc.timers.action("p", "start");
    for (const slot of [1, 2, 4]) fake.goal(slot);
    web.setChecked({ 3: [600, 601, 602, 603] }); // Mika checked everything but is still playing for the goal
    await waitFor(() => progress(svc).checksDone === 7, "tracker shows Mika complete");
    await Bun.sleep(250); // a few more polls
    expect(timer(svc).state).toBe("running");
    fake.goal(3);
    await waitFor(() => timer(svc).state === "finished", "finished at Mika's goal");
    expect(timer(svc).finishedBy).toBe("Mika");
  });
});
