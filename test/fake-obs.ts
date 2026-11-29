// A fake OBS (obs-websocket v5): Hello with authentication, Identify check, GetSceneList, and scene events
// on demand. Shapes follow obs-websocket docs/generated/protocol.md. Plain ws:// only.
import type { ServerWebSocket } from "bun";

export interface FakeObsOptions {
  password?: string; // default: no authentication
  scenes: string[]; // top of the Scenes dock first
  current?: string;
}

interface Client {
  identified: boolean;
  challenge: string;
}

// Computed with Bun.CryptoHasher rather than the client's node:crypto code, as an independent check.
function expectedAuth(password: string, salt: string, challenge: string) {
  const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("base64");
  return sha(sha(password + salt) + challenge);
}

export function startFakeObs(opts: FakeObsOptions) {
  const salt = "c2FsdC1mb3ItdGVzdHM=";
  let scenes = [...opts.scenes];
  let current = opts.current ?? scenes[0] ?? "";
  const clients = new Set<ServerWebSocket<Client>>();
  const received: { op: number; d: Record<string, unknown> }[] = [];
  let identifies = 0;
  let protocols: string[] = [];

  // OBS reports sceneIndex 0 for the bottom of the dock.
  const sceneList = () => scenes.map((sceneName, i) => ({ sceneName, sceneUuid: `uuid-${sceneName}`, sceneIndex: scenes.length - 1 - i }));
  const send = (ws: ServerWebSocket<Client>, op: number, d: object) => ws.send(JSON.stringify({ op, d }));
  const event = (eventType: string, eventData: object) => {
    for (const ws of clients) if (ws.data.identified) send(ws, 5, { eventType, eventIntent: 4, eventData });
  };

  const server = Bun.serve<Client>({
    port: 0,
    fetch(req, srv) {
      protocols = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim());
      const ok = srv.upgrade(req, {
        data: { identified: false, challenge: crypto.randomUUID() },
        headers: { "Sec-WebSocket-Protocol": "obswebsocket.json" },
      });
      return ok ? undefined : new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      open(ws) {
        clients.add(ws);
        send(ws, 0, {
          obsStudioVersion: "33.0.3",
          obsWebSocketVersion: "5.7.6",
          rpcVersion: 1,
          ...(opts.password ? { authentication: { challenge: ws.data.challenge, salt } } : {}),
        });
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { op: number; d: Record<string, unknown> };
        received.push(msg);
        if (msg.op === 1) {
          identifies++;
          if (opts.password && msg.d.authentication !== expectedAuth(opts.password, salt, ws.data.challenge)) {
            ws.close(4009, "Authentication failed.");
            return;
          }
          ws.data.identified = true;
          send(ws, 2, { negotiatedRpcVersion: 1 });
          return;
        }
        if (!ws.data.identified) {
          ws.close(4007, "Not identified");
          return;
        }
        if (msg.op === 6) {
          const { requestType, requestId } = msg.d;
          const responseData =
            requestType === "GetSceneList"
              ? { currentProgramSceneName: current, currentProgramSceneUuid: `uuid-${current}`, currentPreviewSceneName: null, currentPreviewSceneUuid: null, scenes: sceneList() }
              : undefined;
          send(ws, 7, {
            requestType,
            requestId,
            requestStatus: responseData ? { result: true, code: 100 } : { result: false, code: 204, comment: "unknown request" },
            ...(responseData ? { responseData } : {}),
          });
        }
      },
      close(ws) {
        clients.delete(ws);
      },
    },
  });

  return {
    url: `ws://localhost:${server.port}`,
    received,
    get identifies() {
      return identifies;
    },
    get protocols() {
      return protocols;
    },
    get identifiedClients() {
      return [...clients].filter((c) => c.data.identified).length;
    },
    /** Switch the program scene, as clicking a scene in OBS does. */
    switchScene(name: string) {
      current = name;
      event("CurrentProgramSceneChanged", { sceneName: name, sceneUuid: `uuid-${name}` });
    },
    renameScene(oldName: string, newName: string) {
      scenes = scenes.map((s) => (s === oldName ? newName : s));
      if (current === oldName) current = newName;
      event("SceneNameChanged", { sceneUuid: `uuid-${newName}`, oldSceneName: oldName, sceneName: newName });
    },
    setScenes(next: string[]) {
      scenes = [...next];
      event("SceneListChanged", { scenes: sceneList() });
    },
    /** OBS quitting: every connection drops. */
    dropAll(code = 1001) {
      for (const ws of clients) ws.close(code, "going away");
    },
    stop() {
      server.stop(true);
    },
  };
}

export type FakeObs = ReturnType<typeof startFakeObs>;
