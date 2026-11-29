import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db.ts";
import { parseProfile, parseRoomUrl, ValidationError } from "../src/profiles/profile.ts";
import { ProfileStore, SlugTakenError } from "../src/profiles/store.ts";

const sample = (extra: Record<string, unknown> = {}) =>
  parseProfile({ slug: "thursday", name: "Thursday sync", server: "localhost:38281", slots: "Jox_Peggle, Jox_Refunct", ...extra });

function store(now = () => 1000) {
  return new ProfileStore(openDatabase(":memory:"), now);
}

describe("ProfileStore", () => {
  test("create, get and list round-trip every field", () => {
    const s = store();
    const created = s.create(sample({ password: " p w ", mode: "mine", fontSize: 22, maxEntries: 40, enabled: false }));
    const custom = s.create(sample({ slug: "custom", timerFinishWhen: "any", timerColors: { finished: "#123456" } }));
    expect(s.get("custom")).toEqual(custom);
    expect(custom.timerColors.finished).toBe("#123456");
    s.delete("custom");
    expect(created).toEqual({
      slug: "thursday",
      name: "Thursday sync",
      server: "localhost:38281",
      password: " p w ",
      slots: ["Jox_Peggle", "Jox_Refunct"],
      mode: "mine",
      fontSize: 22,
      maxEntries: 40,
      enabled: false,
      createdAt: 1000,
      updatedAt: 1000,
      seedName: null,
      timerFinishWhen: "all",
      timerColors: { idle: "#8fa3ad", running: "#8fd694", paused: "#8fa3ad", finished: "#8fc9f0" },
      roomUrl: null,
      progressColor: "#7fc1c6",
    });
    expect(s.get("thursday")).toEqual(created);
    expect(s.list()).toEqual([created]);
    expect(s.get("nope")).toBeUndefined();
  });

  test("duplicate slug is a SlugTakenError", () => {
    const s = store();
    s.create(sample());
    expect(() => s.create(sample({ name: "Other" }))).toThrow(SlugTakenError);
  });

  test("update replaces settings and bumps updatedAt", () => {
    let t = 1000;
    const s = store(() => t);
    s.create(sample());
    t = 2000;
    const updated = s.update(sample({ slots: ["A"], server: "example:1" }))!;
    expect(updated).toMatchObject({ slots: ["A"], server: "example:1", createdAt: 1000, updatedAt: 2000 });
    expect(s.update(sample({ slug: "missing" }))).toBeUndefined();
  });

  test("seed name is recorded without touching updatedAt, and survives updates", () => {
    let t = 1000;
    const s = store(() => t);
    s.create(sample());
    t = 2000;
    s.setSeedName("thursday", "seed-A");
    expect(s.get("thursday")).toMatchObject({ seedName: "seed-A", updatedAt: 1000 });
    s.update(sample({ fontSize: 20 }));
    expect(s.get("thursday")!.seedName).toBe("seed-A");
  });

  test("delete", () => {
    const s = store();
    s.create(sample());
    expect(s.delete("thursday")).toBe(true);
    expect(s.delete("thursday")).toBe(false);
    expect(s.list()).toEqual([]);
  });

  test("list is ordered by name, case-insensitively", () => {
    const s = store();
    s.create(sample({ slug: "b", name: "beta" }));
    s.create(sample({ slug: "a", name: "Alpha" }));
    expect(s.list().map((p) => p.slug)).toEqual(["a", "b"]);
  });
});

describe("openDatabase", () => {
  test("creates the directory, migrates once, and keeps data across reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "lighthouse-"));
    try {
      const path = join(dir, "nested", "lighthouse.db");
      const db1 = openDatabase(path);
      new ProfileStore(db1).create(sample());
      db1.close();
      const db2 = openDatabase(path);
      expect(new ProfileStore(db2).list()).toHaveLength(1);
      expect((db2.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBeGreaterThan(0);
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("parseProfile", () => {
  const bad = (extra: Record<string, unknown>, msg: RegExp) =>
    expect(() => parseProfile({ slug: "ok", server: "s:1", slots: ["a"], ...extra })).toThrow(msg);

  test("defaults", () => {
    expect(parseProfile({ slug: "ok", server: " s:1 ", slots: ["a", " a ", "", "b"] })).toEqual({
      slug: "ok", name: "ok", server: "s:1", password: "", slots: ["a", "b"],
      mode: "all", fontSize: 18, maxEntries: 30, enabled: true,
      timerFinishWhen: "all",
      timerColors: { idle: "#8fa3ad", running: "#8fd694", paused: "#8fa3ad", finished: "#8fc9f0" },
      roomUrl: null,
      progressColor: "#7fc1c6",
    });
  });

  test("room URL: optional, validated, and makes the server optional", () => {
    const p = parseProfile({ slug: "ok", slots: ["a"], roomUrl: " https://archipelago.gg/room/AbC-12_x " });
    expect(p).toMatchObject({ roomUrl: "https://archipelago.gg/room/AbC-12_x", server: "" });
    expect(parseRoomUrl(p.roomUrl!)).toEqual({ origin: "https://archipelago.gg", host: "archipelago.gg", roomId: "AbC-12_x" });
    expect(parseRoomUrl("http://localhost:8000/room/xyz/")).toEqual({ origin: "http://localhost:8000", host: "localhost", roomId: "xyz" });
    expect(() => parseProfile({ slug: "ok", slots: ["a"] })).toThrow(/server is required/);
    bad({ roomUrl: "https://archipelago.gg/tracker/abc" }, /roomUrl must be/);
    bad({ roomUrl: "ftp://archipelago.gg/room/abc" }, /roomUrl must be/);
    bad({ progressColor: "teal" }, /progressColor must be/);
    expect(parseProfile({ slug: "ok", server: "s:1", slots: ["a"], roomUrl: "" }).roomUrl).toBeNull();
  });

  test("timer settings: partial colours merge with defaults, are normalised, and are validated", () => {
    const p = parseProfile({ slug: "ok", server: "s:1", slots: ["a"], timerFinishWhen: "everyone", timerColors: { running: "#00FF00" } });
    expect(p.timerFinishWhen).toBe("everyone");
    expect(p.timerColors).toEqual({ idle: "#8fa3ad", running: "#00ff00", paused: "#8fa3ad", finished: "#8fc9f0" });
    bad({ timerFinishWhen: "most" }, /timerFinishWhen must be/);
    bad({ timerColors: { running: "green" } }, /must be a colour/);
    bad({ timerColors: { late: "#000000" } }, /not a timer state/);
    bad({ timerColors: "#000000" }, /must be an object/);
  });

  test("rejects bad input with readable messages", () => {
    bad({ slug: "Bad Slug" }, /slug may contain/);
    bad({ slug: "-x" }, /slug may contain/);
    bad({ server: "" }, /server is required/);
    bad({ slots: "" }, /at least one slot/);
    bad({ slots: [1, 2] }, /slots must be/);
    bad({ mode: "some" }, /mode must be/);
    bad({ fontSize: 9 }, /fontSize must be/);
    bad({ maxEntries: 10.5 }, /maxEntries must be/);
    bad({ enabled: "yes" }, /enabled must be/);
    bad({ password: 5 }, /password must be/);
    expect(() => parseProfile([])).toThrow(ValidationError);
  });
});
