import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ConnectionTiming } from "../src/ap/slot-connection.ts";
import { openDatabase } from "../src/db.ts";
import type { FeedMessage, Snapshot } from "../src/feed/hub.ts";
import { setLogLevel } from "../src/log.ts";
import { startService, type Service } from "../src/main.ts";
import { startFakeServer, type FakeServer } from "./fake-ap-server.ts";
import { GAMES, SLOTS } from "./fixtures/world.ts";

const TIMING: ConnectionTiming = { backoffBaseMs: 20, backoffMaxMs: 100, refusedRetryMs: 5000, handshakeTimeoutMs: 1000, dataPackageTimeoutMs: 1000 };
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

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(service.url + path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
};

function openStream(slug: string) {
  const ac = new AbortController();
  const messages: FeedMessage[] = [];
  let ended = false;
  (async () => {
    const res = await fetch(`${service.url}/api/profiles/${slug}/stream`, { signal: ac.signal });
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body!) {
      buf += decoder.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const type = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (type && data) messages.push({ type, data: JSON.parse(data) } as FeedMessage);
      }
    }
    ended = true;
  })().catch(() => {});
  return { messages, ended: () => ended, close: () => ac.abort() };
}

const online = (slug: string, n: number) => () => {
  const s = service.manager.statuses(slug);
  return s.length === n && s.every((x) => x.state === "online");
};
const connects = () => fake.received.filter((p) => p.cmd === "Connect").length;

beforeAll(() => {
  setLogLevel("error");
  fake = startFakeServer({ slots: SLOTS, games: GAMES, password: PASSWORD });
  service = startService({ db: openDatabase(":memory:"), port: 0, timing: TIMING, logEvents: false });
});
afterAll(() => {
  service.stop();
  fake.stop();
});

const base = () => ({ name: "Thursday sync", slug: "thursday", server: fake.address, password: PASSWORD, slots: "Jox_Peggle, Jox_Refunct" });

describe("profile API", () => {
  test("create connects; list and create never include the password", async () => {
    const res = await call("POST", "/api/profiles", base());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ slug: "thursday", slots: ["Jox_Peggle", "Jox_Refunct"], hasPassword: true, overlayPath: "/overlay/thursday" });
    expect(res.text).not.toContain(PASSWORD);
    await waitFor(online("thursday", 2), "both slots online");

    const list = await call("GET", "/api/profiles");
    expect(list.text).not.toContain(PASSWORD);
    expect(list.body[0].slotStatus).toEqual([
      { name: "Jox_Peggle", state: "online", slot: 1, color: "#e2cd96" },
      { name: "Jox_Refunct", state: "online", slot: 2, color: "#7fc1c6" },
    ]);
  });

  test("GET one includes the password for the edit view", async () => {
    const res = await call("GET", "/api/profiles/thursday");
    expect(res.status).toBe(200);
    expect(res.body.password).toBe(PASSWORD);
    expect((await call("GET", "/api/profiles/nope")).status).toBe(404);
  });

  test("validation and conflicts", async () => {
    expect(await call("POST", "/api/profiles", base())).toMatchObject({ status: 409 });
    expect(await call("POST", "/api/profiles", { ...base(), slug: "Bad Slug" })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/profiles", "{not json")).toMatchObject({ status: 400, body: { error: "request body must be JSON" } });
    expect(await call("PUT", "/api/profiles/thursday", { slug: "renamed" })).toMatchObject({ status: 400, body: { error: "slug can't be changed" } });
    expect(await call("PUT", "/api/profiles/thursday", { fontSize: 99 })).toMatchObject({ status: 400 });
    expect(await call("PUT", "/api/profiles/nope", {})).toMatchObject({ status: 404 });
  });

  test("display-only edits push a config message and don't reconnect", async () => {
    const before = connects();
    const s = openStream("thursday");
    await waitFor(() => s.messages.length >= 1, "snapshot");
    const res = await call("PUT", "/api/profiles/thursday", { fontSize: 24, mode: "mine", name: "Thu" });
    expect(res.status).toBe(200);
    await waitFor(() => s.messages.some((m) => m.type === "config"), "config message");
    expect(s.messages.find((m) => m.type === "config")!.data).toMatchObject({ slug: "thursday", name: "Thu", mode: "mine", fontSize: 24, maxEntries: 30 });
    expect(connects()).toBe(before);
    // omitted password is kept
    expect((await call("GET", "/api/profiles/thursday")).body.password).toBe(PASSWORD);
    s.close();
  });

  test("changing slots reconnects and updates the overlay legend", async () => {
    const s = openStream("thursday");
    await waitFor(() => s.messages.length >= 1, "snapshot");
    await call("PUT", "/api/profiles/thursday", { slots: ["Jox_Refunct"] });
    await waitFor(online("thursday", 1), "one slot online");
    const legends = () => s.messages.filter((m) => m.type === "status").map((m) => (m.data as { slots: Snapshot["slots"] }).slots);
    await waitFor(() => legends().at(-1)?.[0]?.state === "online", "legend online");
    expect(legends().at(-1)).toEqual([{ name: "Jox_Refunct", state: "online", slot: 2, color: "#e2cd96" }]);
    s.close();
  });

  test("a wrong password is refused, and fixing it reconnects", async () => {
    await call("PUT", "/api/profiles/thursday", { password: "wrong" });
    await waitFor(() => service.manager.statuses("thursday")[0]?.state === "refused", "refused");
    expect((await call("GET", "/api/profiles")).body[0].slotStatus[0].errors).toEqual(["InvalidPassword"]);
    await call("PUT", "/api/profiles/thursday", { password: PASSWORD });
    await waitFor(online("thursday", 1), "online again");
  });

  test("disable stops connections; enable starts them", async () => {
    const off = await call("POST", "/api/profiles/thursday/disable");
    expect(off.body).toMatchObject({ enabled: false, slotStatus: [{ state: "stopped" }] });
    await waitFor(() => fake.connectedSlots().length === 0, "sockets closed");
    expect((await call("GET", "/api/profiles/thursday")).body.enabled).toBe(false);

    expect((await call("POST", "/api/profiles/thursday/enable")).body.enabled).toBe(true);
    await waitFor(online("thursday", 1), "online");
    expect((await call("POST", "/api/profiles/nope/enable")).status).toBe(404);
  });

  test("duplicate (as the admin page does it): settings copied, disabled, no runs", async () => {
    await call("PUT", "/api/profiles/thursday", { timerFinishWhen: "any", timerColors: { running: "#123456" }, progressColor: "#abcdef" });
    const p = (await call("GET", "/api/profiles/thursday")).body;
    const carried = { timerFinishWhen: p.timerFinishWhen, timerColors: p.timerColors, progressColor: p.progressColor };
    const form = { name: `${p.name} copy`, server: p.server, roomUrl: p.roomUrl, slots: p.slots.join(", "), password: p.password,
      mode: p.mode, fontSize: p.fontSize, maxEntries: p.maxEntries, enabled: false };
    const res = await call("POST", "/api/profiles", { ...carried, ...form, slug: "thu-copy" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      slug: "thu-copy", name: "Thu copy", enabled: false, active: false, hasPassword: true, slots: p.slots, mode: p.mode, fontSize: p.fontSize,
      timerFinishWhen: "any", timerColors: { ...p.timerColors, running: "#123456" }, progressColor: "#abcdef", runs: [],
    });
    expect(res.body.timer.state).toBe("idle");
    expect(service.manager.statuses("thu-copy").every((s) => s.state === "stopped")).toBe(true);
    expect((await call("DELETE", "/api/profiles/thu-copy")).status).toBe(204);
  });

  test("delete stops the session, ends overlay streams, and 404s afterwards", async () => {
    const s = openStream("thursday");
    await waitFor(() => s.messages.length >= 1, "snapshot");
    expect((await call("DELETE", "/api/profiles/thursday")).status).toBe(204);
    await waitFor(s.ended, "stream ended");
    await waitFor(() => fake.connectedSlots().length === 0, "sockets closed");
    expect(service.manager.statuses("thursday")).toEqual([]);
    expect((await call("DELETE", "/api/profiles/thursday")).status).toBe(404);
    expect((await fetch(service.url + "/overlay/thursday")).status).toBe(404);
    expect((await call("GET", "/api/profiles")).body).toEqual([]);
  });

  test("admin page and assets are served", async () => {
    const page = await fetch(service.url + "/");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("/static/admin.js");
    expect((await fetch(service.url + "/static/admin.js")).status).toBe(200);
    expect((await fetch(service.url + "/static/admin.css")).status).toBe(200);
    expect((await fetch(service.url + "/api/profiles/x", { method: "PATCH" })).status).toBe(404);
  });
});
