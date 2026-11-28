import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectionTiming } from "../src/ap/slot-connection.ts";
import { openDatabase } from "../src/db.ts";
import { EventStore } from "../src/feed/event-store.ts";
import type { Snapshot } from "../src/feed/hub.ts";
import type { TimedEvent } from "../src/feed/normalise.ts";
import { setLogLevel } from "../src/log.ts";
import { startService } from "../src/main.ts";
import { parseProfile } from "../src/profiles/profile.ts";
import { ProfileStore } from "../src/profiles/store.ts";
import { startFakeServer } from "./fake-ap-server.ts";
import { fixture } from "./fixtures/load.ts";
import { GAMES, SLOTS } from "./fixtures/world.ts";

setLogLevel("error");

const ev = (n: number, extra: Partial<TimedEvent> = {}): TimedEvent => ({
  ts: 1000 + n, type: "ItemSend", involvedSlot: null, key: false, parts: [{ text: `event ${n}` }], ...extra,
});

function setup(keep = 5) {
  const db = openDatabase(":memory:");
  const profiles = new ProfileStore(db);
  for (const slug of ["a", "b"]) profiles.create(parseProfile({ slug, server: "x:1", slots: ["s"] }));
  return { db, profiles, events: new EventStore(db, keep) };
}

describe("EventStore", () => {
  test("round-trips events and returns them oldest first with increasing ids", () => {
    const { events } = setup();
    const a = events.add("a", ev(1, { involvedSlot: 2, key: true, parts: [{ text: "x", c: "plum" }, { text: " y" }] }))!;
    const b = events.add("a", ev(2))!;
    expect(b.id).toBeGreaterThan(a.id);
    expect(events.recent("a")).toEqual([
      { id: a.id, ts: 1001, type: "ItemSend", involvedSlot: 2, key: true, parts: [{ text: "x", c: "plum" }, { text: " y" }] },
      { id: b.id, ts: 1002, type: "ItemSend", involvedSlot: null, key: false, parts: [{ text: "event 2" }] },
    ]);
  });

  test("keeps only the newest N per profile, independently per profile", () => {
    const { db, events } = setup(5);
    for (let i = 1; i <= 12; i++) events.add("a", ev(i));
    for (let i = 1; i <= 3; i++) events.add("b", ev(100 + i));
    expect(events.recent("a").map((e) => e.ts)).toEqual([1008, 1009, 1010, 1011, 1012]);
    expect(events.recent("b")).toHaveLength(3);
    expect(events.recent("a", 2).map((e) => e.ts)).toEqual([1011, 1012]);
    const { n } = db.query("SELECT count(*) AS n FROM events").get() as { n: number };
    expect(n).toBe(8); // trimmed in the table, not just in the query
  });

  test("unknown profile: nothing stored", () => {
    const { events } = setup();
    expect(events.add("nope", ev(1))).toBeNull();
    expect(events.recent("nope")).toEqual([]);
  });

  test("deleting a profile deletes its events", () => {
    const { db, profiles, events } = setup();
    events.add("a", ev(1));
    events.add("b", ev(2));
    profiles.delete("a");
    expect(events.recent("a")).toEqual([]);
    expect(events.recent("b")).toHaveLength(1);
    expect((db.query("SELECT count(*) AS n FROM events").get() as { n: number }).n).toBe(1);
  });

  test("a burst (a release of hundreds of items) is fast enough", () => {
    const { events } = setup(200);
    const start = performance.now();
    for (let i = 0; i < 1000; i++) events.add("a", ev(i));
    expect(performance.now() - start).toBeLessThan(1000);
    expect(events.recent("a")).toHaveLength(200);
  });
});

describe("history across restarts", () => {
  test("a restarted service sends the stored events in its first snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-feed-"));
    const fake = startFakeServer({ slots: SLOTS, games: GAMES });
    const timing: ConnectionTiming = { backoffBaseMs: 20, backoffMaxMs: 100, refusedRetryMs: 5000, handshakeTimeoutMs: 1000, dataPackageTimeoutMs: 1000 };
    try {
      const path = join(dir, "ap-feed.db");
      const db1 = openDatabase(path);
      const first = startService({ db: db1, port: 0, timing, logEvents: false });
      first.profiles.create({ slug: "p", server: fake.address, slots: ["Jox_Peggle", "Jox_Refunct"] });
      const deadline = Date.now() + 3000;
      while (!first.manager.statuses("p").every((s) => s.state === "online") && Date.now() < deadline) await Bun.sleep(10);

      const sent: string[] = [];
      for (const name of ["item-send-progression-to-me", "chat-other", "hint"]) {
        const { cmd: _, ...msg } = await fixture(name);
        fake.print(msg);
        sent.push(msg.type!);
      }
      while (first.hub.snapshot("p")!.events.length < 3 && Date.now() < deadline) await Bun.sleep(10);
      const before = first.hub.snapshot("p")!.events;
      first.stop();
      db1.close();

      const db2 = openDatabase(path);
      const second = startService({ db: db2, port: 0, timing, logEvents: false });
      try {
        // what a freshly loaded overlay receives
        const res = await fetch(`${second.url}/api/profiles/p/stream`);
        const reader = res.body!.getReader();
        let text = "";
        while (!text.includes("event: snapshot")) text += new TextDecoder().decode((await reader.read()).value);
        while (!/event: snapshot\ndata: .*\n\n/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
        await reader.cancel();
        const snap = JSON.parse(/event: snapshot\ndata: (.*)\n/.exec(text)![1]!) as Snapshot;
        expect(snap.events).toEqual(before);
        expect(snap.events.map((e) => e.type)).toEqual(sent);
        expect(snap.events[0]).toMatchObject({ involvedSlot: 1, key: true });
      } finally {
        second.stop();
        db2.close();
      }
    } finally {
      fake.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
