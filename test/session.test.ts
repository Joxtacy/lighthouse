import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { NameCache } from "../src/ap/names.ts";
import type { ConnectionTiming } from "../src/ap/slot-connection.ts";
import type { TimedEvent } from "../src/feed/normalise.ts";
import { createLogger, setLogLevel } from "../src/log.ts";
import { parseProfile } from "../src/profiles/profile.ts";
import { ProfileSession, type SlotStatus } from "../src/session/profile-session.ts";
import { SessionManager } from "../src/session/manager.ts";
import { startFakeServer, type FakeServer } from "./fake-ap-server.ts";
import { fixture } from "./fixtures/load.ts";
import { GAMES, SLOTS } from "./fixtures/world.ts";

const TIMING: ConnectionTiming = {
  backoffBaseMs: 20,
  backoffMaxMs: 100,
  refusedRetryMs: 150,
  handshakeTimeoutMs: 1000,
  dataPackageTimeoutMs: 1000,
};

beforeAll(() => setLogLevel("error"));

async function waitFor(cond: () => boolean, what: string, timeoutMs = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function fake(password?: string): FakeServer {
  const s = startFakeServer({ slots: SLOTS, games: GAMES, password });
  cleanups.push(() => s.stop());
  return s;
}

function session(server: FakeServer, slots: string[], extra: Record<string, unknown> = {}, cache = new NameCache()) {
  const profile = parseProfile({ slug: "test", server: server.address, slots, ...extra });
  const s = new ProfileSession(profile, { cache, log: createLogger("test"), timing: TIMING });
  const events: TimedEvent[] = [];
  const statuses: SlotStatus[][] = [];
  s.on("event", (e) => events.push(e));
  s.on("status", (st) => statuses.push(st));
  cleanups.push(() => s.stop());
  s.start();
  const allOnline = () => s.statuses().every((x) => x.state === "online");
  return { s, events, statuses, allOnline };
}

const dataPackageRequests = (server: FakeServer) => server.received.filter((p) => p.cmd === "GetDataPackage");

describe("ProfileSession against the fake server", () => {
  test("connects two slots via wss → ws fallback and fetches the data package once", async () => {
    const server = fake();
    const { s, allOnline } = session(server, ["Jox_Peggle", "Jox_Refunct"]);
    await waitFor(allOnline, "both slots online");

    expect(s.statuses()).toEqual([
      { name: "Jox_Peggle", state: "online", slot: 1 },
      { name: "Jox_Refunct", state: "online", slot: 2 },
    ]);
    expect(dataPackageRequests(server)).toHaveLength(1);
    expect(dataPackageRequests(server)[0]!.games).toEqual(Object.keys(GAMES));

    const connects = server.received.filter((p) => p.cmd === "Connect");
    expect(connects.map((c) => c.name).sort()).toEqual(["Jox_Peggle", "Jox_Refunct"]);
    expect(connects[0]).toMatchObject({ game: "", tags: ["TextOnly"], items_handling: 0, slot_data: false });
  });

  test("no slot sends Connect before the shared data package has arrived", async () => {
    const server = startFakeServer({ slots: SLOTS, games: GAMES, dataPackageDelayMs: 150 });
    cleanups.push(() => server.stop());
    const { allOnline } = session(server, ["Jox_Peggle", "Jox_Refunct"]);
    await waitFor(allOnline, "both slots online");
    const t = server.timeline;
    expect(t.filter((x) => x === "recv:GetDataPackage")).toHaveLength(1);
    expect(t.indexOf("sent:DataPackage")).toBeLessThan(t.indexOf("recv:Connect"));
    expect(t.filter((x) => x === "recv:Connect")).toHaveLength(2);
  });

  test("an event delivered to both slots is emitted once, with resolved names", async () => {
    const server = fake();
    const { events, allOnline } = session(server, ["Jox_Peggle", "Jox_Refunct"]);
    await waitFor(allOnline, "both slots online");

    const { cmd: _, ...msg } = await fixture("item-send-progression-to-me");
    server.print(msg);
    await waitFor(() => events.length >= 1, "an event");
    await Bun.sleep(50); // give the duplicate time to arrive
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "ItemSend", involvedSlot: 1, key: true });
    expect(events[0]!.parts.map((p) => p.text).join("")).toBe(
      "Mika sent Magic Power: Superguide to Jox_Peggle (Desert Palace - Big Chest)",
    );
  });

  test("a repeated chat line on the same slot is kept; hidden types are dropped", async () => {
    const server = fake();
    const { events, allOnline } = session(server, ["Jox_Peggle", "Jox_Refunct"]);
    await waitFor(allOnline, "both slots online");

    const { cmd: _c, ...chat } = await fixture("chat-other");
    const { cmd: _j, ...join } = await fixture("join");
    server.print(join);
    server.print(chat);
    server.print(chat);
    await waitFor(() => events.length >= 2, "two chat events");
    await Bun.sleep(50);
    expect(events.map((e) => e.type)).toEqual(["Chat", "Chat"]);
  });

  test("an event sent to only one of my slots still arrives", async () => {
    const server = fake();
    const { events, allOnline } = session(server, ["Jox_Peggle", "Jox_Refunct"]);
    await waitFor(allOnline, "both slots online");
    const { cmd: _, ...msg } = await fixture("item-send-to-me");
    server.print(msg, [2]);
    await waitFor(() => events.length === 1, "the event");
    expect(events[0]!.involvedSlot).toBe(2);
  });

  test("reconnects after the server drops, without refetching names", async () => {
    const server = fake();
    const { s, events, statuses, allOnline } = session(server, ["Jox_Peggle", "Jox_Refunct"]);
    await waitFor(allOnline, "both slots online");

    server.dropAll();
    await waitFor(() => statuses.some((st) => st.some((x) => x.state === "offline")), "an offline status");
    await waitFor(allOnline, "both slots back online");
    expect(server.connectedSlots().sort()).toEqual([1, 2]);
    expect(dataPackageRequests(server)).toHaveLength(1);

    const { cmd: _, ...msg } = await fixture("item-send-to-me");
    server.print(msg);
    await waitFor(() => events.length === 1, "an event after reconnect");
    expect(events[0]!.parts[2]).toEqual({ text: "Ledge Grab", c: "slateblue" });
    expect(s.statuses().map((x) => x.state)).toEqual(["online", "online"]);
  });

  test("a wrong slot name is refused without leaking details, the other slot works", async () => {
    const server = fake();
    const { s } = session(server, ["Jox_Peggle", "Jox_Pegle"]);
    await waitFor(() => s.statuses()[1]!.state === "refused", "refused status");
    await waitFor(() => s.statuses()[0]!.state === "online", "the good slot online");
    expect(s.statuses()[1]).toEqual({ name: "Jox_Pegle", state: "refused", slot: null, errors: ["InvalidSlot"] });
  });

  test("a wrong password is refused and retried slowly", async () => {
    const server = fake("hunter2");
    const { s, statuses } = session(server, ["Jox_Peggle"], { password: "wrong" });
    await waitFor(() => s.statuses()[0]!.state === "refused", "refused status");
    expect(s.statuses()[0]!.errors).toEqual(["InvalidPassword"]);
    expect(JSON.stringify(statuses)).not.toContain("wrong");
    expect(JSON.stringify(statuses)).not.toContain(server.address);
    // retried after refusedRetryMs
    await waitFor(() => server.received.filter((p) => p.cmd === "Connect").length >= 2, "a retry", 1000);
  });

  test("a correct password connects", async () => {
    const server = fake("hunter2");
    const { allOnline } = session(server, ["Jox_Peggle"], { password: "hunter2" });
    await waitFor(allOnline, "online");
  });

  test("a second session reuses cached data packages by checksum", async () => {
    const server = fake();
    const cache = new NameCache();
    const first = session(server, ["Jox_Peggle"], {}, cache);
    await waitFor(first.allOnline, "first online");
    first.s.stop();

    const second = session(server, ["Jox_Refunct"], {}, cache);
    await waitFor(second.allOnline, "second online");
    expect(dataPackageRequests(server)).toHaveLength(1);

    const { cmd: _, ...msg } = await fixture("item-send-to-me");
    server.print(msg);
    await waitFor(() => second.events.length === 1, "an event");
    expect(second.events[0]!.parts[2]!.text).toBe("Ledge Grab");
  });

  test("a server that accepts TCP but never answers times out and falls back to ws://", async () => {
    // Both schemes go to a TCP listener that never replies, so each attempt must hit the timeout.
    const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    cleanups.push(() => silent.stop(true));
    const profile = parseProfile({ slug: "silent", server: `127.0.0.1:${silent.port}`, slots: ["Jox_Peggle"] });
    const s = new ProfileSession(profile, {
      cache: new NameCache(),
      log: createLogger("test"),
      timing: { ...TIMING, handshakeTimeoutMs: 150 },
    });
    cleanups.push(() => s.stop());
    const start = Date.now();
    s.start();
    // wss times out (150 ms), then ws times out (150 ms), then the slot is offline and retrying
    await waitFor(() => s.statuses()[0]!.state === "offline", "offline after timeouts", 2000);
    expect(Date.now() - start).toBeGreaterThanOrEqual(250);
  });

  test("keeps retrying while the server is down", async () => {
    const server = fake();
    const port = server.port;
    server.stop();
    const profile = parseProfile({ slug: "down", server: `ws://localhost:${port}`, slots: ["Jox_Peggle"] });
    const s = new ProfileSession(profile, { cache: new NameCache(), log: createLogger("test"), timing: TIMING });
    cleanups.push(() => s.stop());
    s.start();
    await waitFor(() => s.statuses()[0]!.state === "offline", "offline");

    const revived = startFakeServer({ port, slots: SLOTS, games: GAMES });
    cleanups.push(() => revived.stop());
    await waitFor(() => s.statuses()[0]!.state === "online", "online after the server comes back");
  });
});

describe("SessionManager", () => {
  test("starts enabled profiles, restarts on slot changes, stops when disabled", async () => {
    const server = fake();
    const m = new SessionManager({ log: createLogger("test"), timing: TIMING });
    cleanups.push(() => m.stopAll());
    const base = { slug: "p", server: server.address, slots: ["Jox_Peggle"] };

    m.apply(parseProfile(base));
    await waitFor(() => m.statuses("p")[0]?.state === "online", "online");

    m.apply(parseProfile({ ...base, mode: "mine", fontSize: 22 })); // display-only change: no reconnect
    expect(server.received.filter((p) => p.cmd === "Connect")).toHaveLength(1);

    m.apply(parseProfile({ ...base, slots: ["Jox_Peggle", "Jox_Refunct"] }));
    await waitFor(() => m.statuses("p").length === 2 && m.statuses("p").every((x) => x.state === "online"), "both online");

    m.apply(parseProfile({ ...base, enabled: false }));
    expect(m.statuses("p")).toEqual([]);
    await waitFor(() => server.connectedSlots().length === 0, "sockets closed");
  });
});
