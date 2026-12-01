import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { setLogLevel } from "../src/log.ts";
import { startService, type Service } from "../src/main.ts";
import type { ObsTiming } from "../src/obs/client.ts";
import { gameInSceneName, normaliseName, parseCategory } from "../src/scenes/service.ts";
import { startFakeServer, type FakeServer } from "./fake-ap-server.ts";
import { startFakeObs, type FakeObs } from "./fake-obs.ts";
import { startFakeTwitch, type FakeTwitch } from "./fake-twitch.ts";
import { GAMES, SLOTS } from "./fixtures/world.ts";
import { FAST_TIMING, parseMetrics, waitFor } from "./helpers.ts";

setLogLevel("error");
const OBS_TIMING: ObsTiming = { backoffBaseMs: 20, backoffMaxMs: 100, authRetryMs: 5_000, handshakeTimeoutMs: 1_000, requestTimeoutMs: 1_000 };
const DEBOUNCE = 80;
const SM = { id: "1229", name: "Super Metroid", boxArtUrl: "https://static-cdn.jtvnw.net/ttv-boxart/1229-52x72.jpg" };
const ALTTP = { id: "9435", name: "The Legend of Zelda: A Link to the Past", boxArtUrl: "https://static-cdn.jtvnw.net/ttv-boxart/9435-52x72.jpg" };
const HK = { id: "490904", name: "Hollow Knight", boxArtUrl: "https://static-cdn.jtvnw.net/ttv-boxart/490904-52x72.jpg" };

describe("suggestion matching", () => {
  test("normalises case, accents and punctuation", () => {
    expect(normaliseName("Pokémon: Red/Blue!")).toBe("pokemon red blue");
  });

  test("finds an AP game named in the scene, as whole words, preferring the longest", () => {
    const games = ["Super Mario 64", "Mario", "Hollow Knight", "Refunct"];
    expect(gameInSceneName("SM64 – Super Mario 64", games)).toBe("Super Mario 64");
    expect(gameInSceneName("hollow knight (main)", games)).toBe("Hollow Knight");
    expect(gameInSceneName("Refunctional", games)).toBeNull(); // not a whole word
    expect(gameInSceneName("Starting soon", games)).toBeNull();
  });

  test("category input is validated", () => {
    expect(parseCategory({ id: "1229", name: " Super Metroid ", boxArtUrl: SM.boxArtUrl })).toEqual(SM);
    expect(parseCategory({ id: "1229", name: "Super Metroid" })).toEqual({ ...SM, boxArtUrl: "" });
    expect(() => parseCategory({ id: "abc", name: "x" })).toThrow("digits");
    expect(() => parseCategory({ id: "1", name: "" })).toThrow("1 to 200");
    expect(() => parseCategory({ id: "1", name: "x", boxArtUrl: "javascript:alert(1)" })).toThrow("https");
  });
});

describe("Twitch category per OBS scene", () => {
  let ap: FakeServer;
  let obs: FakeObs;
  let twitch: FakeTwitch;
  let service: Service;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(service.url + path, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  };
  const scenePath = (name: string) => `/api/scenes/${encodeURIComponent(name)}/category`;
  const view = async () => (await call("GET", "/api/scenes")).body;

  beforeAll(async () => {
    ap = startFakeServer({ slots: SLOTS, games: GAMES });
    obs = startFakeObs({ password: "obs-pw", scenes: ["Starting soon", "Super Metroid", "Hollow Knight", "A/B test"], current: "Starting soon" });
    twitch = startFakeTwitch();
    service = startService({
      db: openDatabase(":memory:"),
      port: 0,
      timing: FAST_TIMING,
      logEvents: false,
      obs: { url: obs.url, password: "obs-pw", timing: OBS_TIMING },
      twitch: { clientId: twitch.clientId, endpoints: twitch.endpoints, pollMs: 10, chat: { eventSubUrl: twitch.eventSubUrl } },
      sceneDebounceMs: DEBOUNCE,
    });
    service.profiles.create({ slug: "solo", name: "Solo", server: ap.address, slots: ["Mika", "Sora"] });
    await waitFor(() => service.scenes.view().games.every((g) => g.game !== null), "AP games known");
    await waitFor(() => obs.identifiedClients === 1, "OBS connected");
  });
  afterAll(() => {
    service.stop();
    ap.stop();
    obs.stop();
    twitch.stop();
  });
  afterEach(async () => {
    await service.scenes.settled();
  });

  test("before linking: OBS scenes listed, Twitch unlinked, search refused", async () => {
    await waitFor(() => service.scenes.view().scenes.length === 4, "scene list");
    const v = await view();
    expect(v.obs).toEqual({ state: "online", currentScene: "Starting soon" });
    expect(v.twitch).toEqual({ state: "unlinked" });
    expect(v.auto).toBe(true);
    expect(v.scenes.map((s: { name: string }) => s.name)).toEqual(["Starting soon", "Super Metroid", "Hollow Knight", "A/B test"]);
    expect(v.games.map((g: { slot: number; slotName: string; game: string }) => [g.slot, g.slotName, g.game])).toEqual([
      [1, "Mika", "A Link to the Past"],
      [2, "Sora", "Hollow Knight"],
    ]);
    expect(await call("GET", "/api/twitch/categories?query=metroid")).toMatchObject({ status: 409 });
    const m = parseMetrics(await (await fetch(service.url + "/metrics")).text());
    expect(m).toMatchObject({ lighthouse_obs_connected: 1, lighthouse_twitch_linked: 0 });
    expect(m).not.toHaveProperty("lighthouse_twitch_refreshed_timestamp_seconds");
  });

  test("linking with the device code flow", async () => {
    const res = await call("POST", "/api/twitch/link");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: "linking", userCode: "ABCDEFGH" });
    await waitFor(() => service.scenes.view().twitch.state === "linked", "linked");
    const v = await view();
    expect(v.twitch).toEqual({ state: "linked", login: "joxtacy" });
    expect(JSON.stringify(v)).not.toContain("access-");
    expect(JSON.stringify(v)).not.toContain("refresh-");
    const m = parseMetrics(await (await fetch(service.url + "/metrics")).text());
    expect(m.lighthouse_twitch_linked).toBe(1);
    expect(Math.abs(m.lighthouse_twitch_refreshed_timestamp_seconds! - Date.now() / 1000)).toBeLessThan(10);
  });

  test("search, and suggestions from the AP games once linked", async () => {
    const res = await call("GET", "/api/twitch/categories?query=metroid");
    expect(res.body).toEqual([SM]);
    expect((await call("GET", "/api/twitch/categories?query=")).body).toEqual([]);
    // GET /api/scenes starts the background searches for AP games.
    await view();
    await waitFor(() => service.scenes.view().games.every((g) => g.category !== null), "AP games' categories guessed");
    const v = await view();
    // Twitch's best match is used straight away, remembered as unconfirmed.
    expect(v.games).toEqual([
      { slot: 1, slotName: "Mika", game: "A Link to the Past", category: ALTTP, confirmed: false, matches: [ALTTP] },
      { slot: 2, slotName: "Sora", game: "Hollow Knight", category: HK, confirmed: false, matches: [HK] },
    ]);
    const hk = v.scenes.find((s: { name: string }) => s.name === "Hollow Knight");
    expect(hk.suggestion).toEqual({ game: "Hollow Knight", category: HK });
    expect(v.scenes.find((s: { name: string }) => s.name === "Super Metroid").suggestion).toBeNull(); // not an AP game of mine
  });

  test("mapping a scene; switching to it sets the category after the scene settles", async () => {
    expect(await call("PUT", scenePath("Super Metroid"), SM)).toMatchObject({ status: 200, body: { scene: "Super Metroid", category: SM } });
    expect(await call("PUT", scenePath("Hollow Knight"), HK)).toMatchObject({ status: 200 });
    obs.switchScene("Super Metroid");
    await Bun.sleep(DEBOUNCE / 2);
    expect(twitch.patches).toHaveLength(0); // still settling
    await waitFor(() => twitch.patches.length === 1, "category set");
    expect(twitch.patches[0]).toMatchObject({ broadcasterId: "4242", gameId: "1229" });
    const v = await view();
    expect(v.lastChange).toMatchObject({ scene: "Super Metroid", category: SM, ok: true });
    expect(v.scenes.find((s: { name: string }) => s.name === "Super Metroid")).toMatchObject({ current: true, category: SM });
  });

  test("clicking through scenes quickly sets only the last one", async () => {
    twitch.patches.length = 0;
    obs.switchScene("Hollow Knight");
    obs.switchScene("Starting soon");
    obs.switchScene("Hollow Knight");
    await waitFor(() => twitch.patches.length === 1, "one change");
    await Bun.sleep(DEBOUNCE * 2);
    expect(twitch.patches.map((p) => p.gameId)).toEqual(["490904"]);
  });

  test("an unmapped scene, or the category already set, changes nothing", async () => {
    twitch.patches.length = 0;
    obs.switchScene("Starting soon"); // unmapped
    await Bun.sleep(DEBOUNCE * 2);
    obs.switchScene("Hollow Knight"); // same category as the last one set
    await Bun.sleep(DEBOUNCE * 2);
    await service.scenes.settled();
    expect(twitch.patches).toHaveLength(0);
  });

  test("Apply now re-sends the current scene's category", async () => {
    const res = await call("POST", "/api/scenes/apply");
    expect(res).toMatchObject({ status: 200, body: { scene: "Hollow Knight", ok: true } });
    expect(twitch.patches.map((p) => p.gameId)).toEqual(["490904"]);
  });

  test("auto switch off: nothing is sent; on again applies the current scene", async () => {
    twitch.patches.length = 0;
    expect(await call("POST", "/api/scenes/auto/toggle")).toMatchObject({ status: 200, body: { auto: false } });
    obs.switchScene("Super Metroid");
    await Bun.sleep(DEBOUNCE * 2);
    await service.scenes.settled();
    expect(twitch.patches).toHaveLength(0);
    expect(await call("POST", "/api/scenes/auto/on")).toMatchObject({ body: { auto: true } });
    await waitFor(() => twitch.patches.length === 1, "applied on turning auto on");
    expect(twitch.patches[0]!.gameId).toBe("1229");
    expect(await call("POST", "/api/scenes/auto/sideways")).toMatchObject({ status: 400 });
  });

  test("Twitch errors are shown, not thrown, and the next change tries again", async () => {
    twitch.patches.length = 0;
    twitch.failNextPatches(1);
    obs.switchScene("Hollow Knight");
    await waitFor(() => service.scenes.view().lastChange?.ok === false, "failure recorded");
    expect((await view()).lastChange.error).toContain("500");
    obs.switchScene("Super Metroid");
    await waitFor(() => twitch.patches.length === 1, "next change sent");
  });

  test("an expired access token is refreshed transparently", async () => {
    twitch.patches.length = 0;
    twitch.expireAccessTokens();
    obs.switchScene("Hollow Knight");
    await waitFor(() => twitch.patches.length === 1, "sent after refresh");
    expect(twitch.patches[0]!.token).not.toBe("access-1");
  });

  test("scene names with slashes and spaces work in the path; delete unmaps", async () => {
    expect(await call("PUT", scenePath("A/B test"), SM)).toMatchObject({ status: 200, body: { scene: "A/B test" } });
    expect((await view()).scenes.find((s: { name: string }) => s.name === "A/B test").category).toEqual(SM);
    expect(await call("DELETE", scenePath("A/B test"))).toMatchObject({ status: 204 });
    expect(await call("DELETE", scenePath("A/B test"))).toMatchObject({ status: 404 });
    expect(await call("PUT", scenePath("x"), { id: "nope", name: "x" })).toMatchObject({ status: 400 });
  });

  test("renaming a scene in OBS moves its mapping", async () => {
    obs.renameScene("Super Metroid", "SM (any%)");
    await waitFor(() => service.scenes.view().scenes.some((s) => s.name === "SM (any%)"), "renamed");
    const v = await view();
    expect(v.scenes.find((s: { name: string }) => s.name === "SM (any%)").category).toEqual(SM);
    expect(v.scenes.some((s: { name: string }) => s.name === "Super Metroid")).toBe(false);
  });

  test("OBS reconnect applies the current scene; mappings stay listed while OBS is away", async () => {
    obs.dropAll();
    await waitFor(() => service.scenes.view().obs.state !== "online", "OBS gone");
    const away = await view();
    expect(away.obs.currentScene).toBeNull();
    // Only mappings are listed while OBS is away, marked as not live.
    expect(away.scenes.map((s: { name: string; live: boolean }) => [s.name, s.live])).toEqual([["Hollow Knight", false], ["SM (any%)", false]]);
    expect(await call("POST", "/api/scenes/apply")).toMatchObject({ status: 409 });
    await waitFor(() => service.scenes.view().obs.state === "online", "OBS back");
    expect((await view()).obs.currentScene).toBe("Hollow Knight");
  });

  test("a scene mapped to my slot's game sends that game's category", async () => {
    expect(await call("PUT", scenePath("Starting soon"), { slot: 1 })).toMatchObject({ status: 200, body: { scene: "Starting soon", kind: "slot", slot: 1 } });
    twitch.patches.length = 0;
    obs.switchScene("Starting soon");
    await waitFor(() => twitch.patches.length === 1, "slot 1's game sent");
    expect(twitch.patches[0]!.gameId).toBe(ALTTP.id);
    const v = await view();
    expect(v.scenes.find((s: { name: string }) => s.name === "Starting soon")).toMatchObject({ kind: "slot", slot: 1, game: "A Link to the Past", category: ALTTP });
    expect(v.lastChange).toMatchObject({ scene: "Starting soon", game: "A Link to the Past", category: ALTTP, ok: true });
    expect(await call("PUT", scenePath("x"), { slot: 0 })).toMatchObject({ status: 400 });
  });

  test("correcting a game's category confirms it and applies it while its scene is on program", async () => {
    twitch.patches.length = 0;
    const res = await call("PUT", `/api/games/${encodeURIComponent("A Link to the Past")}/category`, SM);
    expect(res).toMatchObject({ status: 200, body: { game: "A Link to the Past", category: SM, confirmed: true } });
    await waitFor(() => twitch.patches.length === 1, "corrected category sent");
    expect(twitch.patches[0]!.gameId).toBe(SM.id);
    expect((await view()).games[0]).toMatchObject({ game: "A Link to the Past", category: SM, confirmed: true });
  });

  test("a slot the active profile doesn't have leaves the category alone, and Apply now says why", async () => {
    await call("PUT", scenePath("A/B test"), { slot: 3 });
    twitch.patches.length = 0;
    obs.switchScene("A/B test");
    await Bun.sleep(DEBOUNCE * 2);
    await service.scenes.settled();
    expect(twitch.patches).toHaveLength(0);
    expect(await call("POST", "/api/scenes/apply")).toMatchObject({ status: 409, body: { error: expect.stringContaining("no slot 3") } });
  });

  test("making another profile active sends its slot's game as soon as it's known", async () => {
    obs.switchScene("Starting soon"); // slot 1: Mika → A Link to the Past → (corrected) Super Metroid, already set
    await Bun.sleep(DEBOUNCE * 2);
    await service.scenes.settled();
    twitch.patches.length = 0;
    service.profiles.create({ slug: "other", name: "Other", server: ap.address, slots: ["Sora"] });
    expect(await call("POST", "/api/profiles/other/activate")).toMatchObject({ status: 200 });
    // Slot 1 is now Sora, whose game (Hollow Knight) is known once the new profile has connected.
    await waitFor(() => twitch.patches.length === 1, "the new profile's slot 1 game sent");
    expect(twitch.patches[0]!.gameId).toBe(HK.id);
    expect((await view()).games.map((g: { slotName: string; game: string }) => [g.slotName, g.game])).toEqual([["Sora", "Hollow Knight"]]);
    await call("POST", "/api/profiles/solo/activate");
  });

  test("unlinking", async () => {
    expect(await call("DELETE", "/api/twitch/link")).toMatchObject({ status: 204 });
    expect((await view()).twitch).toEqual({ state: "unlinked" });
    expect(await call("POST", "/api/scenes/apply")).toMatchObject({ status: 409 });
  });
});

describe("without OBS and Twitch configured", () => {
  test("the section reports not configured and the actions are refused", async () => {
    const service = startService({ db: openDatabase(":memory:"), port: 0, logEvents: false });
    try {
      const get = (await (await fetch(`${service.url}/api/scenes`)).json()) as Record<string, unknown>;
      expect(get).toMatchObject({ obs: { state: "not-configured", currentScene: null }, twitch: { state: "not-configured" }, scenes: [] });
      expect((await fetch(`${service.url}/api/twitch/link`, { method: "POST" })).status).toBe(409);
      expect((await fetch(`${service.url}/api/scenes/apply`, { method: "POST" })).status).toBe(409);
      expect((await fetch(`${service.url}/api/twitch/categories?query=x`)).status).toBe(409);
    } finally {
      service.stop();
    }
  });
});

describe("migration 8", () => {
  test("existing scene → category mappings are kept", () => {
    const { mkdtempSync, rmSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "lighthouse-"));
    try {
      const path = join(dir, "lighthouse.db");
      const db1 = openDatabase(path);
      // Roll back to schema 7 with one mapping, as an existing install would be.
      db1.exec(`DROP TABLE scene_mappings; DROP TABLE game_categories;
        CREATE TABLE scene_categories (scene_name TEXT PRIMARY KEY, game_id TEXT NOT NULL, game_name TEXT NOT NULL,
          box_art_url TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
        INSERT INTO scene_categories VALUES ('BRB', '509658', 'Just Chatting', 'https://example.com/a.jpg', 1000);
        PRAGMA user_version = 7;`);
      db1.close();
      const db2 = openDatabase(path);
      expect(db2.query("SELECT scene_name, kind, game_id, game_name, box_art_url, slot, updated_at FROM scene_mappings").all()).toEqual([
        { scene_name: "BRB", kind: "category", game_id: "509658", game_name: "Just Chatting", box_art_url: "https://example.com/a.jpg", slot: null, updated_at: 1000 },
      ]);
      expect(db2.query("SELECT count(*) AS n FROM sqlite_master WHERE name = 'scene_categories'").get()).toEqual({ n: 0 });
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
