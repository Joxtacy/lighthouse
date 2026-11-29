import { afterEach, describe, expect, test } from "bun:test";
import { authString, ObsClient, sceneNamesInDockOrder, type ObsTiming } from "../src/obs/client.ts";
import { createLogger, setLogLevel } from "../src/log.ts";
import { startFakeObs, type FakeObs } from "./fake-obs.ts";
import { waitFor } from "./helpers.ts";

setLogLevel("error");
const TIMING: ObsTiming = { backoffBaseMs: 20, backoffMaxMs: 100, authRetryMs: 5_000, handshakeTimeoutMs: 1_000, requestTimeoutMs: 1_000 };
const log = createLogger("obs");

let fake: FakeObs | null = null;
let client: ObsClient | null = null;
afterEach(() => {
  client?.stop();
  fake?.stop();
  client = fake = null;
});

function connect(password: string, opts: Parameters<typeof startFakeObs>[0]) {
  fake = startFakeObs(opts);
  client = new ObsClient(fake.url, password, log, TIMING);
  const events: { type: string; data: unknown }[] = [];
  client.on("programScene", (d) => events.push({ type: "programScene", data: d }));
  client.on("scenes", (d) => events.push({ type: "scenes", data: d }));
  client.on("sceneRenamed", (d) => events.push({ type: "sceneRenamed", data: d }));
  client.start();
  return events;
}

describe("obs-websocket protocol helpers", () => {
  test("authentication string follows the documented recipe", () => {
    // base64(sha256(base64(sha256(password + salt)) + challenge)), computed step by step here.
    const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("base64");
    expect(authString("supersecretpassword", "lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=", "+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY="))
      .toBe(sha(sha("supersecretpassword" + "lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=") + "+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY="));
  });

  test("scene list is sorted with the top of the dock first (sceneIndex 0 is the bottom)", () => {
    expect(sceneNamesInDockOrder([
      { sceneName: "Bottom", sceneIndex: 0 },
      { sceneName: "Top", sceneIndex: 2 },
      { sceneName: "Middle", sceneIndex: 1 },
    ])).toEqual(["Top", "Middle", "Bottom"]);
  });
});

describe("ObsClient", () => {
  test("authenticates, subscribes to scene events only, and reports the scene list and program scene", async () => {
    const events = connect("pw", { password: "pw", scenes: ["Starting", "Super Metroid", "Hollow Knight"], current: "Super Metroid" });
    await waitFor(() => client!.state.state === "online", "online");
    expect(fake!.protocols).toContain("obswebsocket.json");
    const identify = fake!.received.find((m) => m.op === 1)!;
    expect(identify.d).toMatchObject({ rpcVersion: 1, eventSubscriptions: 4 });
    await waitFor(() => events.some((e) => e.type === "programScene"), "initial program scene");
    expect(client!.scenes).toEqual(["Starting", "Super Metroid", "Hollow Knight"]);
    expect(client!.currentScene).toBe("Super Metroid");
    expect(events.find((e) => e.type === "programScene")!.data).toEqual({ sceneName: "Super Metroid", initial: true });
    expect(client!.state).toEqual({ state: "online", obsVersion: "33.0.3", wsVersion: "5.7.6" });
  });

  test("follows program scene changes, renames and list changes", async () => {
    const events = connect("", { scenes: ["A", "B"], current: "A" });
    await waitFor(() => client!.currentScene === "A", "connected");
    fake!.switchScene("B");
    await waitFor(() => client!.currentScene === "B", "switch");
    expect(events.at(-1)).toEqual({ type: "programScene", data: { sceneName: "B", initial: false } });
    fake!.renameScene("B", "B renamed");
    await waitFor(() => client!.currentScene === "B renamed", "rename");
    expect(client!.scenes).toEqual(["A", "B renamed"]);
    expect(events.some((e) => e.type === "sceneRenamed")).toBe(true);
    fake!.setScenes(["C", "A", "B renamed"]);
    await waitFor(() => client!.scenes.length === 3, "list change");
    expect(client!.scenes).toEqual(["C", "A", "B renamed"]);
  });

  test("a wrong password is reported and not retried quickly", async () => {
    connect("wrong", { password: "pw", scenes: ["A"] });
    await waitFor(() => client!.state.state === "auth-failed", "auth-failed");
    await Bun.sleep(300); // many backoff periods
    expect(fake!.identifies).toBe(1);
    expect(client!.currentScene).toBeNull();
  });

  test("a missing password for an OBS that requires one is reported without sending Identify", async () => {
    connect("", { password: "pw", scenes: ["A"] });
    await waitFor(() => client!.state.state === "auth-failed", "auth-failed");
    expect(fake!.identifies).toBe(0);
  });

  test("reconnects after OBS goes away and reports the program scene again", async () => {
    const events = connect("pw", { password: "pw", scenes: ["A", "B"], current: "A" });
    await waitFor(() => client!.state.state === "online", "online");
    fake!.dropAll();
    await waitFor(() => client!.state.state !== "online", "offline");
    expect(client!.currentScene).toBeNull();
    await waitFor(() => client!.state.state === "online", "back online");
    await waitFor(() => events.filter((e) => e.type === "programScene").length === 2, "program scene again");
    expect(fake!.identifies).toBe(2);
  });

  test("OBS not running: offline, retrying", async () => {
    client = new ObsClient("ws://localhost:1", "", log, TIMING);
    client.start();
    await waitFor(() => client!.state.state === "offline", "offline");
    expect(client.currentScene).toBeNull();
  });

  test("kicked by OBS (4011): no automatic reconnect", async () => {
    connect("", { scenes: ["A"] });
    await waitFor(() => client!.state.state === "online", "online");
    fake!.dropAll(4011);
    await waitFor(() => client!.state.state === "kicked", "kicked");
    await Bun.sleep(200);
    expect(fake!.identifies).toBe(1);
  });
});
