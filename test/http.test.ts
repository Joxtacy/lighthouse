import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ConnectionTiming } from "../src/ap/slot-connection.ts";
import type { FeedMessage, Snapshot } from "../src/feed/hub.ts";
import { setLogLevel } from "../src/log.ts";
import { startService, type Service } from "../src/main.ts";
import { openDatabase } from "../src/db.ts";
import { startFakeServer, type FakeServer } from "./fake-ap-server.ts";
import { fixture } from "./fixtures/load.ts";
import { GAMES, SLOTS } from "./fixtures/world.ts";

const TIMING: ConnectionTiming = {
  backoffBaseMs: 20,
  backoffMaxMs: 100,
  refusedRetryMs: 5000,
  handshakeTimeoutMs: 1000,
  dataPackageTimeoutMs: 1000,
};
const PASSWORD = "hunter2-secret";

let fake: FakeServer;
let service: Service;

async function waitFor(cond: () => boolean, what: string, timeoutMs = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** Minimal SSE reader over fetch: collects messages and raw text. */
function openStream(path: string) {
  const ac = new AbortController();
  const messages: FeedMessage[] = [];
  let raw = "";
  const done = (async () => {
    const res = await fetch(service.url + path, { signal: ac.signal });
    expect(res.headers.get("content-type")).toStartWith("text/event-stream");
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body!) {
      const text = decoder.decode(chunk, { stream: true });
      raw += text;
      buf += text;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const type = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (type && data) messages.push({ type, data: JSON.parse(data) } as FeedMessage);
      }
    }
  })().catch(() => {});
  return { messages, raw: () => raw, close: () => (ac.abort(), done) };
}

beforeAll(async () => {
  setLogLevel("error");
  fake = startFakeServer({ slots: SLOTS, games: GAMES, password: PASSWORD });
  service = startService({ db: openDatabase(":memory:"), port: 0, timing: TIMING, logEvents: false });
  service.profiles.create({ slug: "main", name: "Main", server: fake.address, password: PASSWORD, slots: ["Jox_Peggle", "Jox_Refunct"], mode: "mine", fontSize: 22 });
  service.profiles.create({ slug: "typo", server: fake.address, password: PASSWORD, slots: ["Jox_Pegle"] });
  service.profiles.create({ slug: "off", server: fake.address, slots: ["Jox_Peggle"], enabled: false });
  await waitFor(() => service.manager.statuses("main").every((s) => s.state === "online") && service.manager.statuses("main").length === 2, "main online");
});

afterAll(() => {
  service.stop();
  fake.stop();
});

describe("SSE stream", () => {
  test("starts with a snapshot: overlay config, legend with colours and ids, no secrets", async () => {
    const s = openStream("/api/profiles/main/stream");
    await waitFor(() => s.messages.length >= 1, "snapshot");
    const first = s.messages[0]!;
    expect(first.type).toBe("snapshot");
    const snap = first.data as Snapshot;
    expect(snap.config).toMatchObject({ slug: "main", name: "Main", mode: "mine", fontSize: 22, maxEntries: 30 });
    expect(snap.slots).toEqual([
      { name: "Jox_Peggle", state: "online", slot: 1, color: "#e2cd96" },
      { name: "Jox_Refunct", state: "online", slot: 2, color: "#7fc1c6" },
    ]);
    expect(s.raw()).not.toContain(PASSWORD);
    expect(s.raw()).not.toContain(fake.address);
    await s.close();
  });

  test("live events arrive once, and a new subscriber gets them in its snapshot", async () => {
    const s = openStream("/api/profiles/main/stream");
    await waitFor(() => s.messages.length >= 1, "snapshot");
    const { cmd: _, ...msg } = await fixture("item-send-progression-to-me");
    fake.print(msg); // delivered to both slots
    await waitFor(() => s.messages.some((m) => m.type === "event"), "event");
    await Bun.sleep(50);
    const events = s.messages.filter((m) => m.type === "event");
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({ type: "ItemSend", involvedSlot: 1, key: true });
    await s.close();

    const later = openStream("/api/profiles/main/stream");
    await waitFor(() => later.messages.length >= 1, "snapshot");
    const snap = later.messages[0]!.data as Snapshot;
    expect(snap.events.at(-1)).toEqual(events[0]!.data as Snapshot["events"][number]);
    await later.close();
  });

  test("status messages follow disconnects and reconnects", async () => {
    const s = openStream("/api/profiles/main/stream");
    await waitFor(() => s.messages.length >= 1, "snapshot");
    fake.dropAll();
    const statuses = () => s.messages.filter((m) => m.type === "status").map((m) => (m.data as { slots: Snapshot["slots"] }).slots);
    await waitFor(() => statuses().some((sl) => sl.some((x) => x.state === "offline")), "offline status");
    await waitFor(() => statuses().at(-1)?.every((x) => x.state === "online") ?? false, "online again");
    await s.close();
  });

  test("a refused slot shows only the error code", async () => {
    await waitFor(() => service.manager.statuses("typo")[0]?.state === "refused", "refused");
    const s = openStream("/api/profiles/typo/stream");
    await waitFor(() => s.messages.length >= 1, "snapshot");
    expect((s.messages[0]!.data as Snapshot).slots).toEqual([
      { name: "Jox_Pegle", state: "refused", slot: null, errors: ["InvalidSlot"], color: "#e2cd96" },
    ]);
    expect(s.raw()).not.toContain(PASSWORD);
    await s.close();
  });

  test("a disabled profile streams with stopped slots", async () => {
    const s = openStream("/api/profiles/off/stream");
    await waitFor(() => s.messages.length >= 1, "snapshot");
    expect((s.messages[0]!.data as Snapshot).slots).toEqual([{ name: "Jox_Peggle", state: "stopped", slot: null, color: "#e2cd96" }]);
    await s.close();
  });

  test("closing the stream unsubscribes", async () => {
    const s = openStream("/api/profiles/main/stream");
    await waitFor(() => service.hub.subscriberCount("main") === 1, "subscribed");
    await s.close();
    await waitFor(() => service.hub.subscriberCount("main") === 0, "unsubscribed");
  });
});

describe("routes", () => {
  test("overlay page for known profiles only, with no secrets", async () => {
    const ok = await fetch(service.url + "/overlay/main");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toStartWith("text/html");
    const html = await ok.text();
    expect(html).toContain("/static/overlay.js");
    expect(html).not.toContain(PASSWORD);
    expect(html).not.toContain("googleapis"); // no external requests from the overlay
    expect((await fetch(service.url + "/overlay/nope")).status).toBe(404);
    expect((await fetch(service.url + "/api/profiles/nope/stream")).status).toBe(404);
  });

  test("static assets and health check", async () => {
    const js = await fetch(service.url + "/static/overlay.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect((await fetch(service.url + "/static/overlay.css")).headers.get("content-type")).toStartWith("text/css");
    expect(await (await fetch(service.url + "/healthz")).json()).toEqual({ ok: true });
    expect((await fetch(service.url + "/static/../src/main.ts")).status).toBe(404);
    expect((await fetch(service.url + "/static/overlay.html")).status).toBe(404);
    expect((await fetch(service.url + "/static/fonts.css")).status).toBe(200);
    const font = await fetch(service.url + "/static/fonts/atkinson-hyperlegible-400-latin.woff2");
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
  });
});
