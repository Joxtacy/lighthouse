import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ConnectionTiming } from "../src/ap/slot-connection.ts";
import { openDatabase } from "../src/db.ts";
import type { FeedMessage } from "../src/feed/hub.ts";
import { setLogLevel } from "../src/log.ts";
import { startService, type Service } from "../src/main.ts";
import { startFakeServer, type FakeServer } from "./fake-ap-server.ts";
import { GAMES, SLOTS } from "./fixtures/world.ts";

const TIMING: ConnectionTiming = { backoffBaseMs: 20, backoffMaxMs: 100, refusedRetryMs: 5000, handshakeTimeoutMs: 1000, dataPackageTimeoutMs: 1000 };
const TOKEN = "s3cret-token";

let fake: FakeServer;
let open: Service; // no ADMIN_TOKEN
let locked: Service; // ADMIN_TOKEN set

async function waitFor(cond: () => boolean, what: string, timeoutMs = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

type Json = Record<string, unknown>;

function call(svc: Service, method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token !== undefined) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(svc.url + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}

function stream(svc: Service, slug: string) {
  const ac = new AbortController();
  const messages: FeedMessage[] = [];
  (async () => {
    const res = await fetch(`${svc.url}/api/profiles/${slug}/stream`, { signal: ac.signal });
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
  })().catch(() => {});
  return { messages, close: () => ac.abort() };
}

beforeAll(() => {
  setLogLevel("error");
  fake = startFakeServer({ slots: SLOTS, games: GAMES });
  open = startService({ db: openDatabase(":memory:"), port: 0, timing: TIMING, logEvents: false });
  locked = startService({ db: openDatabase(":memory:"), port: 0, timing: TIMING, logEvents: false, adminToken: TOKEN });
  for (const svc of [open, locked]) {
    svc.profiles.create({ slug: "p", server: fake.address, slots: ["Jox_Peggle"], password: "pw" });
  }
});
afterAll(() => {
  open.stop();
  locked.stop();
  fake.stop();
});

describe("mode endpoints", () => {
  test("set and toggle; the overlay gets a config message right away", async () => {
    const s = stream(open, "p");
    await waitFor(() => s.messages.length >= 1, "snapshot");

    const t0 = performance.now();
    const res = await call(open, "POST", "/api/profiles/p/mode/toggle");
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json).mode).toBe("mine");
    await waitFor(() => s.messages.some((m) => m.type === "config"), "config message", 1000);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(s.messages.find((m) => m.type === "config")!.data).toMatchObject({ mode: "mine" });

    expect(((await (await call(open, "POST", "/api/profiles/p/mode/toggle")).json()) as Json).mode).toBe("all");
    expect(((await (await call(open, "POST", "/api/profiles/p/mode/mine")).json()) as Json).mode).toBe("mine");
    expect(((await (await call(open, "POST", "/api/profiles/p/mode/mine")).json()) as Json).mode).toBe("mine");
    expect(((await (await call(open, "POST", "/api/profiles/p/mode/all")).json()) as Json).mode).toBe("all");
    s.close();
  });

  test("mode changes don't reconnect", async () => {
    await waitFor(() => open.manager.statuses("p")[0]?.state === "online", "online");
    const before = fake.received.filter((p) => p.cmd === "Connect").length;
    await call(open, "POST", "/api/profiles/p/mode/toggle");
    await Bun.sleep(50);
    expect(fake.received.filter((p) => p.cmd === "Connect").length).toBe(before);
  });

  test("bad mode and unknown profile", async () => {
    const bad = await call(open, "POST", "/api/profiles/p/mode/some");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'mode must be "all", "mine" or "toggle"' });
    expect((await call(open, "POST", "/api/profiles/nope/mode/toggle")).status).toBe(404);
  });
});

describe("ADMIN_TOKEN", () => {
  test("changes and the password-bearing GET need the token", async () => {
    const attempts: [string, string, unknown?][] = [
      ["POST", "/api/profiles/p/mode/toggle"],
      ["POST", "/api/profiles/p/disable"],
      ["POST", "/api/profiles/p/enable"],
      ["PUT", "/api/profiles/p", { fontSize: 20 }],
      ["POST", "/api/profiles", { slug: "q", server: "x:1", slots: ["a"] }],
      ["DELETE", "/api/profiles/p"],
      ["GET", "/api/profiles/p"],
    ];
    for (const [method, path, body] of attempts) {
      for (const token of [undefined, "wrong", ""]) {
        const res = await call(locked, method, path, { token, body });
        expect(res.status, `${method} ${path} token=${token}`).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
      }
    }
    // nothing changed
    expect(locked.profiles.get("p")).toMatchObject({ mode: "all", enabled: true, fontSize: 18 });
  });

  test("the right token works", async () => {
    expect(((await (await call(locked, "POST", "/api/profiles/p/mode/toggle", { token: TOKEN })).json()) as Json).mode).toBe("mine");
    const one = await call(locked, "GET", "/api/profiles/p", { token: TOKEN });
    expect(((await one.json()) as Json).password).toBe("pw");
    const lower = await fetch(locked.url + "/api/profiles/p", { headers: { authorization: `bearer ${TOKEN}` } });
    expect(lower.status).toBe(200);
  });

  test("overlay, stream, list, admin page and health stay open", async () => {
    for (const path of ["/overlay/p", "/api/profiles", "/", "/healthz", "/static/overlay.js"]) {
      expect((await fetch(locked.url + path)).status, path).toBe(200);
    }
    const s = stream(locked, "p");
    await waitFor(() => s.messages.length >= 1, "snapshot without a token");
    s.close();
    expect(await (await fetch(locked.url + "/api/profiles")).text()).not.toContain("pw\"");
  });
});
