import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db.ts";
import { setLogLevel } from "../src/log.ts";
import { startService, type Service } from "../src/main.ts";
import type { TimerView } from "../src/timer/service.ts";
import { startFakeServer, type FakeServer } from "./fake-ap-server.ts";
import { GAMES, SLOTS } from "./fixtures/world.ts";
import { FAST_TIMING, openStream, waitFor } from "./helpers.ts";

beforeAll(() => setLogLevel("error"));

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function setup(opts: { adminToken?: string; profile?: Record<string, unknown> } = {}) {
  const fake = startFakeServer({ slots: SLOTS, games: GAMES });
  const svc = startService({ db: openDatabase(":memory:"), port: 0, timing: FAST_TIMING, logEvents: false, adminToken: opts.adminToken });
  cleanups.push(() => fake.stop(), () => svc.stop());
  svc.profiles.create({ slug: "p", server: fake.address, slots: ["Jox_Peggle", "Jox_Refunct"], ...opts.profile });
  return { fake, svc };
}

const online = (svc: Service) => () => svc.manager.statuses("p").every((s) => s.state === "online");
const timer = (svc: Service) => svc.timers.view("p");
async function act(svc: Service, action: string, token?: string) {
  const res = await fetch(`${svc.url}/api/profiles/p/timer/${action}`, {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return { status: res.status, body: (await res.json()) as TimerView & { error?: string } };
}

describe("timer with a fake Archipelago server", () => {
  test("two slots reach their goal at different times: finishes at the second", async () => {
    const { fake, svc } = setup();
    await waitFor(online(svc), "online");
    const s = openStream(`${svc.url}/api/profiles/p/stream`);
    await waitFor(() => s.of("snapshot").length === 1, "snapshot");
    expect(s.of("snapshot")[0]!.timer).toMatchObject({ state: "idle", elapsedMs: 0 });

    expect((await act(svc, "start")).body.state).toBe("running");
    fake.goal(1);
    await waitFor(() => timer(svc).goals.length === 1, "first goal recorded");
    expect(timer(svc).state).toBe("running");

    await Bun.sleep(40);
    const before = Date.now();
    fake.goal(2);
    await waitFor(() => timer(svc).state === "finished", "finished");
    const t = timer(svc);
    expect(t.finishedBy).toBe("Jox_Refunct");
    expect(t.finishedAt!).toBeGreaterThanOrEqual(before);
    expect(t.finishedAt!).toBeLessThan(before + 500);
    expect(t.goals.map((g) => [g.slot, g.approximate])).toEqual([["Jox_Peggle", false], ["Jox_Refunct", false]]);
    expect(t.goals[1]!.at).toBe(t.finishedAt);
    expect(t.goals[1]!.at! - t.goals[0]!.at!).toBeGreaterThanOrEqual(40);

    // overlays got timer messages; the feed shows both Goal lines but no team message (Mika and Sora aren't done)
    await waitFor(() => s.of("timer").some((m) => m.state === "finished"), "finished timer message");
    expect(s.of("timer").map((m) => m.state)).toEqual(["running", "running", "finished"]);
    await waitFor(() => s.of("event").filter((e) => e.type === "Goal").length === 2, "goal events");
    expect(s.of("event").some((e) => e.type === "TeamGoal")).toBe(false);

    // the profile list carries the timer too
    const list = (await (await fetch(`${svc.url}/api/profiles`)).json()) as { timer: TimerView }[];
    expect(list[0]!.timer).toMatchObject({ state: "finished", finishedBy: "Jox_Refunct" });
    s.close();
  });

  test("any: the first goal finishes; goals while idle are ignored", async () => {
    const { fake, svc } = setup({ profile: { timerFinishWhen: "any" } });
    await waitFor(online(svc), "online");
    fake.goal(1); // timer not started
    await Bun.sleep(50);
    expect(timer(svc)).toMatchObject({ state: "idle", goals: [] });

    await act(svc, "start");
    expect(timer(svc).goals).toEqual([{ slot: "Jox_Peggle", at: null, approximate: false, beforeStart: true }]);
    fake.goal(2);
    await waitFor(() => timer(svc).state === "finished", "finished");
    expect(timer(svc).finishedBy).toBe("Jox_Refunct");
  });

  test("a slot already at goal when started counts for all but doesn't finish alone", async () => {
    const { fake, svc } = setup();
    fake.setStatus(1, 30); // reached before we ever connected
    await waitFor(online(svc), "online");
    await waitFor(() => svc.manager.goalState("p").goaledSlots.length === 1, "status read on connect");
    await act(svc, "start");
    await Bun.sleep(50);
    expect(timer(svc).state).toBe("running");
    fake.goal(2);
    await waitFor(() => timer(svc).state === "finished", "finished");
    expect(timer(svc).finishedBy).toBe("Jox_Refunct");
  });

  test("a goal reached while disconnected is noticed on reconnect, marked approximate", async () => {
    const { fake, svc } = setup({ profile: { timerFinishWhen: "any" } });
    await waitFor(online(svc), "online");
    await act(svc, "start");
    // stop our service's sessions (as if it were down), then the slot reaches its goal
    svc.manager.stop("p");
    fake.setStatus(2, 30);
    svc.manager.apply(svc.profiles.get("p", true) as never);
    await waitFor(() => timer(svc).state === "finished", "finished from the status key");
    expect(timer(svc).goals).toEqual([{ slot: "Jox_Refunct", at: timer(svc).finishedAt, approximate: true, beforeStart: false }]);
  });

  test("everyone: finishes at the team's completion message, credited to the last player", async () => {
    const { fake, svc } = setup({ profile: { timerFinishWhen: "everyone" } });
    await waitFor(online(svc), "online");
    const s = openStream(`${svc.url}/api/profiles/p/stream`);
    await act(svc, "start");
    for (const slot of [1, 2, 3]) fake.goal(slot);
    await waitFor(() => timer(svc).goals.length === 2, "my goals recorded");
    await Bun.sleep(50);
    expect(timer(svc).state).toBe("running");
    fake.goal(4);
    await waitFor(() => timer(svc).state === "finished", "finished");
    expect(timer(svc).finishedBy).toBe("Sora");
    await waitFor(() => s.of("event").some((e) => e.type === "TeamGoal"), "TeamGoal in the feed");
    expect(s.of("event").filter((e) => e.type === "TeamGoal")).toHaveLength(1); // deduped across both slots
    s.close();
  });

  test("everyone: a player who released without a goal counts as finished", async () => {
    const { fake, svc } = setup({ profile: { timerFinishWhen: "everyone" } });
    await waitFor(online(svc), "online");
    await act(svc, "start");
    fake.release(3); // Mika gives up; the server will never send the team message
    for (const slot of [1, 2]) fake.goal(slot);
    await waitFor(() => timer(svc).goals.length === 2, "my goals recorded");
    await Bun.sleep(50);
    expect(timer(svc).state).toBe("running");
    fake.goal(4);
    await waitFor(() => timer(svc).state === "finished", "finished at the last goal");
    expect(timer(svc).finishedBy).toBe("Sora");
    // games finished still counts goals only
    await waitFor(() => svc.progress.view("p").gamesDone === 3, "games");
    expect(svc.progress.view("p").gamesTotal).toBe(4);
  });

  test("everyone: the last player releasing finishes it, credited to them", async () => {
    const { fake, svc } = setup({ profile: { timerFinishWhen: "everyone" } });
    await waitFor(online(svc), "online");
    await act(svc, "start");
    for (const slot of [1, 2, 4]) fake.goal(slot);
    await waitFor(() => timer(svc).goals.length === 2, "my goals recorded");
    fake.release(1); // after a goal (auto-release) it changes nothing
    await Bun.sleep(50);
    expect(timer(svc).state).toBe("running");
    fake.release(3);
    await waitFor(() => timer(svc).state === "finished", "finished");
    expect(timer(svc).finishedBy).toBe("Mika");
  });

  test("everyone: team finished while disconnected is noticed on reconnect", async () => {
    const { fake, svc } = setup({ profile: { timerFinishWhen: "everyone" } });
    await waitFor(online(svc), "online");
    await act(svc, "start");
    svc.manager.stop("p");
    for (const slot of [1, 2, 3, 4]) fake.setStatus(slot, 30);
    svc.manager.apply(svc.profiles.get("p", true) as never);
    await waitFor(() => timer(svc).state === "finished", "finished");
    expect(timer(svc).goals.every((g) => g.approximate)).toBe(true);
  });

  test("a server countdown starts the timer at GO, once, and not again while running", async () => {
    const { fake, svc } = setup();
    await waitFor(online(svc), "online");
    const countdown = (n: number, text = `[Server]: ${n}`) => fake.print({ type: "Countdown", countdown: n, data: [{ text }] });
    countdown(2, "[Server]: Starting countdown of 2s");
    countdown(2);
    countdown(1);
    await Bun.sleep(50);
    expect(timer(svc).state).toBe("idle");
    const before = Date.now();
    countdown(0, "[Server]: GO"); // reaches both slot connections; counted once
    await waitFor(() => timer(svc).state === "running", "started by GO");
    const startedAt = timer(svc).startedAt!;
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThan(before + 500);

    // A later countdown neither restarts a running timer nor resumes a paused one.
    countdown(0, "[Server]: GO");
    await Bun.sleep(50);
    expect(timer(svc)).toMatchObject({ state: "running", startedAt });
    await act(svc, "pause");
    countdown(0, "[Server]: GO");
    await Bun.sleep(50);
    expect(timer(svc).state).toBe("paused");
  });

  test("reset clears goals; actions that make no sense are 409; bad action is 400", async () => {
    const { fake, svc } = setup();
    await waitFor(online(svc), "online");
    expect(await act(svc, "pause")).toMatchObject({ status: 409 });
    expect((await act(svc, "fly")).status).toBe(400);
    expect((await fetch(`${svc.url}/api/profiles/nope/timer/start`, { method: "POST" })).status).toBe(404);
    await act(svc, "start");
    fake.goal(1);
    await waitFor(() => timer(svc).goals.length === 1, "goal");
    expect((await act(svc, "reset")).body).toMatchObject({ state: "idle", goals: [], startedAt: null });
    expect((await act(svc, "toggle")).body.state).toBe("running");
    expect((await act(svc, "toggle")).body.state).toBe("paused");
    expect((await act(svc, "finish")).body.state).toBe("finished");
    expect((await act(svc, "toggle")).body.state).toBe("finished");
  });

  test("timer endpoints follow ADMIN_TOKEN", async () => {
    const { svc } = setup({ adminToken: "tok" });
    expect((await act(svc, "start")).status).toBe(401);
    expect((await act(svc, "start", "tok")).body.state).toBe("running");
  });

  test("?events=0 gets the timer but no feed", async () => {
    const { fake, svc } = setup();
    await waitFor(online(svc), "online");
    fake.print({ type: "Chat", slot: 3, team: 0, message: "hi", data: [{ text: "Mika: hi" }] });
    await waitFor(() => svc.hub.snapshot("p")!.events.length === 1, "stored event");
    const s = openStream(`${svc.url}/api/profiles/p/stream?events=0`);
    await waitFor(() => s.of("snapshot").length === 1, "snapshot");
    expect(s.of("snapshot")[0]!.events).toEqual([]);
    expect(typeof s.of("snapshot")[0]!.serverTime).toBe("number");
    fake.print({ type: "Chat", slot: 3, team: 0, message: "again", data: [{ text: "Mika: again" }] });
    await act(svc, "start");
    await waitFor(() => s.of("timer").length === 1, "timer message");
    await Bun.sleep(50);
    expect(s.of("event")).toEqual([]);
    s.close();
  });

  test("timer colours and finish condition are profile settings; partial colour updates merge", async () => {
    const { svc } = setup();
    const res = await fetch(`${svc.url}/api/profiles/p`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timerFinishWhen: "any", timerColors: { running: "#00FF00" } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      timerFinishWhen: "any",
      timerColors: { idle: "#8fa3ad", running: "#00ff00", paused: "#8fa3ad", finished: "#8fc9f0" },
      timerOverlayPath: "/overlay/p/timer",
    });
    expect((await fetch(`${svc.url}/overlay/p/timer`)).status).toBe(200);
  });
});

describe("timer persistence", () => {
  test("a running timer survives a service restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lighthouse-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "lighthouse.db");
    const db1 = openDatabase(path);
    const first = startService({ db: db1, port: 0, timing: FAST_TIMING, logEvents: false });
    first.profiles.create({ slug: "p", server: "localhost:1", slots: ["a"], enabled: false });
    const started = first.timers.action("p", "start");
    first.timers.action("p", "pause");
    first.timers.action("p", "resume");
    first.stop();
    db1.close();

    await Bun.sleep(30);
    const db2 = openDatabase(path);
    const second = startService({ db: db2, port: 0, timing: FAST_TIMING, logEvents: false });
    cleanups.push(() => (second.stop(), db2.close()));
    const t = second.timers.view("p");
    expect(t).toMatchObject({ state: "running", startedAt: started.startedAt });
    expect(t.elapsedMs).toBeGreaterThanOrEqual(30);
  });
});

describe("past runs", () => {
  type Listed = { slug: string; runs: { id: number; seedName: string | null; elapsedMs: number; finishedBy: string | null; finishWhen: string }[] };
  const runs = async (svc: Service) => ((await (await fetch(`${svc.url}/api/profiles`)).json()) as Listed[]).find((p) => p.slug === "p")!.runs;

  test("each finish is saved with its seed and outlives reset; newest first", async () => {
    const { fake, svc } = setup({ profile: { timerFinishWhen: "any" } });
    await waitFor(online(svc), "online");
    await act(svc, "start");
    await Bun.sleep(20);
    fake.goal(2);
    await waitFor(() => timer(svc).state === "finished", "finished by goal");
    const first = timer(svc);
    await act(svc, "reset");
    await act(svc, "start");
    await act(svc, "pause");
    await act(svc, "finish"); // manual, while paused
    await act(svc, "finish"); // already finished: no second row
    const list = await runs(svc);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ seedName: "fake-seed", finishedBy: null, finishWhen: "any" });
    expect(list[1]).toMatchObject({ seedName: "fake-seed", finishedBy: "Jox_Refunct", finishWhen: "any", elapsedMs: first.elapsedMs });
    expect(list[1]!.elapsedMs).toBeGreaterThanOrEqual(20);
  });

  test("deleting a run: token required, 404 for another profile's or unknown id, 400 for a bad id", async () => {
    const { svc } = setup({ adminToken: "tok" });
    await act(svc, "start", "tok");
    await act(svc, "finish", "tok");
    svc.profiles.create({ slug: "other", server: "localhost:1", slots: ["a"], enabled: false });
    const [run] = await runs(svc);
    const del = (slug: string, id: string | number, token?: string) =>
      fetch(`${svc.url}/api/profiles/${slug}/runs/${id}`, { method: "DELETE", headers: token ? { Authorization: `Bearer ${token}` } : {} });
    expect((await del("p", run!.id)).status).toBe(401);
    expect((await del("other", run!.id, "tok")).status).toBe(404);
    expect((await del("p", "x", "tok")).status).toBe(400);
    expect((await del("p", run!.id, "tok")).status).toBe(204);
    expect((await del("p", run!.id, "tok")).status).toBe(404);
    expect(await runs(svc)).toEqual([]);
  });

  test("a new multiworld resets a finished timer (the run stays); a running one is left alone", async () => {
    const { fake, svc } = setup();
    await waitFor(online(svc), "online");
    await act(svc, "start");
    await act(svc, "finish");
    fake.dropAll(); // same seed: a plain reconnect keeps the finished time
    await waitFor(() => !online(svc)(), "offline");
    await waitFor(online(svc), "online again");
    expect(timer(svc).state).toBe("finished");

    fake.setSeedName("seed-B");
    fake.dropAll();
    await waitFor(() => timer(svc).state === "idle", "reset by the new seed");
    expect(await runs(svc)).toMatchObject([{ seedName: "fake-seed" }]);

    await waitFor(online(svc), "online in seed-B");
    await act(svc, "start");
    fake.setSeedName("seed-C");
    fake.dropAll();
    await waitFor(() => svc.profiles.get("p").seedName === "seed-C", "seed-C seen");
    expect(timer(svc).state).toBe("running");
  });

  test("the first seed a profile sees doesn't reset anything", async () => {
    const fake = startFakeServer({ slots: SLOTS, games: GAMES });
    const svc = startService({ db: openDatabase(":memory:"), port: 0, timing: FAST_TIMING, logEvents: false });
    cleanups.push(() => fake.stop(), () => svc.stop());
    svc.profiles.create({ slug: "p", server: fake.address, slots: ["Jox_Peggle"], enabled: false });
    svc.timers.action("p", "start");
    svc.timers.action("p", "finish");
    svc.profiles.setEnabled("p", true);
    await waitFor(() => svc.profiles.get("p").seedName === "fake-seed", "first seed");
    expect(timer(svc).state).toBe("finished");
  });

  test("migration: a timer that was already finished becomes the first run", () => {
    const dir = mkdtempSync(join(tmpdir(), "lighthouse-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "lighthouse.db");
    const db1 = openDatabase(path);
    const svc = startService({ db: db1, port: 0, timing: FAST_TIMING, logEvents: false });
    svc.profiles.create({ slug: "p", server: "localhost:1", slots: ["a"], enabled: false, timerFinishWhen: "everyone" });
    svc.stop();
    // Roll back to schema 5 with a finished timer, as an existing install would be (later migrations' tables gone).
    db1.exec(`DROP TABLE timer_runs; DROP TABLE settings; DROP TABLE twitch_auth; DROP TABLE scene_mappings; DROP TABLE game_categories; PRAGMA user_version = 5;
      UPDATE profiles SET seed_name = 'old-seed';
      INSERT INTO timers (profile_id, state, started_at, paused_ms, finished_at, finished_by)
        SELECT id, 'finished', 1000, 500, 11000, 'Mika' FROM profiles`);
    db1.close();
    const db2 = openDatabase(path);
    cleanups.push(() => db2.close());
    expect(db2.query("SELECT seed_name, started_at, finished_at, elapsed_ms, finished_by, finish_when FROM timer_runs").all()).toEqual([
      { seed_name: "old-seed", started_at: 1000, finished_at: 11000, elapsed_ms: 9500, finished_by: "Mika", finish_when: "everyone" },
    ]);
  });
});
