import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import type { Snapshot } from "../src/feed/hub.ts";
import { setLogLevel } from "../src/log.ts";
import { startService, type Service } from "../src/main.ts";
import { startFakeServer, type FakeServer } from "./fake-ap-server.ts";
import { GAMES, SLOTS } from "./fixtures/world.ts";
import { FAST_TIMING, openStream, waitFor } from "./helpers.ts";

setLogLevel("error");

let fake: FakeServer;
let service: Service;

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(service.url + path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const profile = (slug: string) => service.profiles.get(slug);
const online = (slug: string) => () => service.manager.statuses(slug).some((s) => s.state === "online");

beforeAll(() => {
  fake = startFakeServer({ slots: SLOTS, games: GAMES });
  service = startService({ db: openDatabase(":memory:"), port: 0, timing: FAST_TIMING, logEvents: false });
});
afterAll(() => {
  service.stop();
  fake.stop();
});

describe("active profile", () => {
  test("the first profile becomes active; later ones don't; `active` is a reserved slug", async () => {
    expect((await call("POST", "/api/profiles", { slug: "solo", server: fake.address, slots: ["Jox_Peggle"] })).body.active).toBe(true);
    expect((await call("POST", "/api/profiles", { slug: "friends", server: fake.address, slots: ["Mika"] })).body.active).toBe(false);
    expect(await call("POST", "/api/profiles", { slug: "active", server: fake.address, slots: ["Sora"] })).toMatchObject({ status: 400 });
    expect((await call("GET", "/api/profiles")).body.map((p: { slug: string; active: boolean }) => [p.slug, p.active])).toEqual([
      ["friends", false],
      ["solo", true],
    ]);
    expect((await call("GET", "/api/profiles/active")).status).toBe(404); // not an alias for CRUD
  });

  test("the active stream follows switches; making a profile active disables the others", async () => {
    await waitFor(online("solo"), "solo online");
    const s = openStream(`${service.url}/api/profiles/active/stream`);
    await waitFor(() => s.of("snapshot").length === 1, "first snapshot");
    expect(s.of("snapshot")[0]!.config.slug).toBe("solo");

    expect(await call("POST", "/api/profiles/friends/activate")).toMatchObject({ status: 200, body: { slug: "friends", active: true, enabled: true } });
    await waitFor(() => s.of("snapshot").length === 2, "snapshot after the switch");
    const snap = s.of("snapshot")[1]!;
    expect(snap.config.slug).toBe("friends");
    expect(snap.slots.map((x) => x.name)).toEqual(["Mika"]);
    expect(profile("solo")).toMatchObject({ enabled: false, active: false });
    await waitFor(online("friends"), "friends online");

    // Only the active profile's messages come through.
    await call("PUT", "/api/profiles/solo", { fontSize: 30 });
    await call("PUT", "/api/profiles/friends", { fontSize: 22 });
    await waitFor(() => s.of("config").length > 0, "config");
    expect(s.of("config").map((c) => c.slug)).toEqual(["friends"]);
    fake.print({ type: "Chat", slot: 3, team: 0, message: "hi", data: [{ text: "Mika: hi" }] });
    await waitFor(() => s.of("event").length === 1, "event from the active profile");
    s.close();
  });

  test("activating the active profile again changes nothing and still answers 200", async () => {
    const before = (await call("GET", "/api/profiles")).body;
    expect((await call("POST", "/api/profiles/friends/activate")).status).toBe(200);
    expect((await call("GET", "/api/profiles")).body.map((p: { enabled: boolean; active: boolean }) => [p.enabled, p.active]))
      .toEqual(before.map((p: { enabled: boolean; active: boolean }) => [p.enabled, p.active]));
    expect((await call("POST", "/api/profiles/nope/activate")).status).toBe(404);
  });

  test("?events=0 leaves out the feed", async () => {
    const s = openStream(`${service.url}/api/profiles/active/stream?events=0`);
    await waitFor(() => s.of("snapshot").length === 1, "snapshot");
    expect(s.of("snapshot")[0]!.events).toEqual([]);
    fake.print({ type: "Chat", slot: 3, team: 0, message: "again", data: [{ text: "Mika: again" }] });
    await Bun.sleep(100);
    expect(s.of("event")).toHaveLength(0);
    s.close();
  });

  test("Stream Deck aliases act on the active profile", async () => {
    expect(await call("POST", "/api/profiles/active/mode/toggle")).toMatchObject({ status: 200, body: { slug: "friends", mode: "mine" } });
    expect(await call("POST", "/api/profiles/active/timer/start")).toMatchObject({ status: 200, body: { state: "running" } });
    expect(service.timers.view("friends").state).toBe("running");
    expect(service.timers.view("solo").state).toBe("idle");
    expect(await call("POST", "/api/profiles/active/wake")).toMatchObject({ status: 400 }); // friends has no room URL
  });

  test("deleting the active profile: empty snapshot, stream stays open, aliases answer 409", async () => {
    const s = openStream(`${service.url}/api/profiles/active/stream`);
    await waitFor(() => s.of("snapshot").length === 1, "snapshot");
    expect((await call("DELETE", "/api/profiles/friends")).status).toBe(204);
    await waitFor(() => s.of("snapshot").length === 2, "empty snapshot");
    const empty: Snapshot = s.of("snapshot")[1]!;
    expect(empty).toMatchObject({ config: { slug: "active" }, slots: [], events: [], timer: null, progress: null });
    expect(await call("POST", "/api/profiles/active/timer/toggle")).toMatchObject({ status: 409, body: { error: expect.stringContaining("no active profile") } });
    for (const page of ["/overlay/active", "/overlay/active/timer", "/overlay/active/progress"]) {
      expect((await fetch(service.url + page)).status).toBe(200);
    }
    // A new active profile shows up on the same stream.
    await call("POST", "/api/profiles/solo/activate");
    await waitFor(() => s.of("snapshot").length === 3, "snapshot after activating again");
    expect(s.of("snapshot")[2]!.config.slug).toBe("solo");
    expect(profile("solo").enabled).toBe(true);
    s.close();
  });

  test("with no profiles at all, the active stream starts empty", async () => {
    const svc = startService({ db: openDatabase(":memory:"), port: 0, logEvents: false });
    try {
      const s = openStream(`${svc.url}/api/profiles/active/stream`);
      await waitFor(() => s.of("snapshot").length === 1, "snapshot");
      expect(s.of("snapshot")[0]!.slots).toEqual([]);
      s.close();
    } finally {
      svc.stop();
    }
  });
});
