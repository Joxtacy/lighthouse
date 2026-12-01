import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { colorFor, normaliseChat, readable, type ChatEvent, type ChatMessage } from "../src/chat/message.ts";
import { badgeMap, CHAT_DEFAULTS, CHAT_SUBSCRIPTIONS, parseChatSettings, RECENT_MAX } from "../src/chat/service.ts";
import { openDatabase } from "../src/db.ts";
import { setLogLevel } from "../src/log.ts";
import { startService, type Service } from "../src/main.ts";
import { parseProfile } from "../src/profiles/profile.ts";
import { chatEvent, startFakeTwitch, type FakeTwitch } from "./fake-twitch.ts";
import { parseMetrics, waitFor } from "./helpers.ts";

setLogLevel("error");

const AT = Date.UTC(2026, 11, 1, 20, 0, 0);
const noBadges = () => undefined;
const norm = (o: Parameters<typeof chatEvent>[0], badge: Parameters<typeof normaliseChat>[2] = noBadges) =>
  normaliseChat(chatEvent(o) as unknown as ChatEvent, AT, badge);

const emote = (text: string, id: string, format: string[]) => ({ type: "emote", text, emote: { id, emote_set_id: "0", owner_id: "0", format } });

describe("chat messages", () => {
  test("text, emotes (animated when there is one) and mentions; neighbouring text joined", () => {
    const m = norm({
      login: "sora_",
      name: "Sora_",
      text: "hi Kappa @Mika catJAM Cheer100 !",
      fragments: [
        { type: "text", text: "hi " },
        emote("Kappa", "25", ["static"]),
        { type: "text", text: " " },
        { type: "mention", text: "@Mika", mention: { user_id: "1", user_login: "mika", user_name: "Mika" } },
        { type: "text", text: " " },
        emote("catJAM", "emotesv2_abc", ["static", "animated"]),
        { type: "text", text: " " },
        { type: "cheermote", text: "Cheer100" },
        { type: "text", text: " !" },
      ],
    });
    expect(m).toMatchObject({ at: AT, name: "Sora_", login: "sora_", action: false, replyTo: null, highlighted: false, badges: [] });
    expect(m.parts).toEqual([
      { type: "text", text: "hi " },
      { type: "emote", text: "Kappa", url: "https://static-cdn.jtvnw.net/emoticons/v2/25/static/dark/2.0" },
      { type: "text", text: " " },
      { type: "mention", text: "@Mika" },
      { type: "text", text: " " },
      { type: "emote", text: "catJAM", url: "https://static-cdn.jtvnw.net/emoticons/v2/emotesv2_abc/animated/dark/2.0" },
      { type: "text", text: " Cheer100 !" },
    ]);
  });

  test("/me loses its ACTION wrapper", () => {
    const text = "\u0001ACTION waves Kappa\u0001";
    const m = norm({ login: "mika", text, fragments: [{ type: "text", text: "\u0001ACTION waves " }, emote("Kappa", "25", ["static"]), { type: "text", text: "\u0001" }] });
    expect(m.action).toBe(true);
    expect(m.parts).toEqual([{ type: "text", text: "waves " }, { type: "emote", text: "Kappa", url: expect.any(String) }]);
    expect(norm({ login: "mika", text: "\u0001ACTION dances\u0001" }).parts).toEqual([{ type: "text", text: "dances" }]);
  });

  test("a reply names who it answers, without repeating the @mention", () => {
    const m = norm({
      login: "mika",
      text: "@Sora_ same",
      fragments: [{ type: "mention", text: "@Sora_" }, { type: "text", text: " same" }],
      reply: { parent_user_login: "sora_", parent_user_name: "Sora_" },
    });
    expect(m.replyTo).toBe("Sora_");
    expect(m.parts).toEqual([{ type: "text", text: "same" }]);
  });

  test("colours: a user's own, made readable; without one, a fixed colour from the login", () => {
    expect(norm({ login: "a", text: "x", color: "#8FD694" }).color).toBe("#8fd694"); // already readable
    const blue = norm({ login: "a", text: "x", color: "#0000FF" }).color;
    expect(blue).not.toBe("#0000ff");
    expect(blue).toMatch(/^#[0-9a-f]{6}$/);
    const none = norm({ login: "nocolour", text: "x" }).color;
    expect(none).toBe(readable(colorFor("nocolour")));
    expect(norm({ login: "nocolour", text: "y" }).color).toBe(none);
  });

  test("badges, the channel's replacing the global ones; unknown ones left out; highlights", () => {
    const badges = badgeMap([
      { set_id: "subscriber", versions: [{ id: "0", title: "Subscriber", image_url_1x: "g1", image_url_2x: "g2", image_url_4x: "g4" }] },
      { set_id: "moderator", versions: [{ id: "1", title: "Moderator", image_url_1x: "m1", image_url_2x: "m2", image_url_4x: "m4" }] },
      { set_id: "subscriber", versions: [{ id: "0", title: "Subscriber", image_url_1x: "c1", image_url_2x: "c2", image_url_4x: "c4" }] },
    ]);
    const m = norm(
      {
        login: "mika",
        text: "x",
        messageType: "channel_points_highlighted",
        badges: [{ set_id: "moderator", id: "1", info: "" }, { set_id: "subscriber", id: "0", info: "12" }, { set_id: "glhf-pledge", id: "1", info: "" }],
      },
      (s, id) => badges.get(`${s}/${id}`),
    );
    expect(m.badges).toEqual([{ url: "m2", title: "Moderator" }, { url: "c2", title: "Subscriber" }]);
    expect(m.highlighted).toBe(true);
  });
});

describe("chat settings", () => {
  test("defaults, partial updates, and hidden users tidied", () => {
    expect(parseChatSettings({})).toEqual(CHAT_DEFAULTS);
    expect(CHAT_DEFAULTS).toMatchObject({ hideUsers: [], hideCommands: true, fadeAfterSeconds: 0 });
    const s = parseChatSettings({ hideUsers: "Nightbot, @StreamElements  nightbot", fadeAfterSeconds: 30 });
    expect(s).toEqual({ ...CHAT_DEFAULTS, hideUsers: ["nightbot", "streamelements"], fadeAfterSeconds: 30 });
    expect(parseChatSettings({ fontSize: 24 }, s)).toEqual({ ...s, fontSize: 24 });
  });

  test("validation", () => {
    expect(() => parseChatSettings({ maxMessages: RECENT_MAX + 1 })).toThrow("maxMessages");
    expect(() => parseChatSettings({ fontSize: 9 })).toThrow("fontSize");
    expect(() => parseChatSettings({ hideUsers: ["not a login!"] })).toThrow("isn't a Twitch login");
    expect(() => parseChatSettings({ hideCommands: "yes" })).toThrow("hideCommands");
    expect(() => parseChatSettings([])).toThrow("object");
  });

  test('"chat" is not a profile slug', () => {
    expect(() => parseProfile({ slug: "chat", server: "localhost:38281", slots: ["Mika"] })).toThrow("reserved");
  });
});

// ---------- the service against a fake Twitch ----------

type StreamMsg = { type: string; data: any };

let twitch: FakeTwitch;
let service: Service;

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(service.url + path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

function openStream() {
  const ac = new AbortController();
  const messages: StreamMsg[] = [];
  (async () => {
    const res = await fetch(`${service.url}/api/chat/stream`, { signal: ac.signal });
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
        if (type && data) messages.push({ type, data: JSON.parse(data) });
      }
    }
  })().catch(() => {});
  return { messages, of: (type: string) => messages.filter((m) => m.type === type), close: () => ac.abort() };
}

const state = () => service.chat.state().state;
const ids = () => service.chat.messages().map((m) => m.id);
const say = (o: Parameters<typeof chatEvent>[0]) => twitch.notify("channel.chat.message", chatEvent(o));

async function link() {
  expect((await call("POST", "/api/twitch/link")).status).toBe(200);
  await waitFor(() => service.scenes.view().twitch.state === "linked", "linked");
}

async function unlink() {
  expect((await call("DELETE", "/api/twitch/link")).status).toBe(204);
  await waitFor(() => twitch.sessionCount() === 0, "EventSub closed");
}

describe("chat service", () => {
  beforeAll(() => {
    twitch = startFakeTwitch({ keepaliveSeconds: 0.3 });
    service = startService({
      db: openDatabase(":memory:"),
      port: 0,
      logEvents: false,
      twitch: {
        clientId: twitch.clientId,
        endpoints: twitch.endpoints,
        pollMs: 10,
        chat: { eventSubUrl: twitch.eventSubUrl, timing: { backoffBaseMs: 20, backoffMaxMs: 100, welcomeTimeoutMs: 1_000, keepaliveGraceMs: 150 } },
      },
    });
  });
  afterAll(() => {
    service.stop();
    twitch.stop();
  });

  test("before linking: the page, the state and the defaults", async () => {
    expect(await call("GET", "/api/chat")).toEqual({ status: 200, body: { state: { state: "unlinked" }, settings: CHAT_DEFAULTS, overlayPath: "/overlay/chat" } });
    const page = await fetch(service.url + "/overlay/chat");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("/static/chat.js");
    for (const f of ["/static/chat.js", "/static/chat.css"]) expect((await fetch(service.url + f)).status).toBe(200);
    expect(parseMetrics(await (await fetch(service.url + "/metrics")).text()).lighthouse_chat_connected).toBe(0);
    expect(twitch.sessionCount()).toBe(0);
  });

  test("linking connects and subscribes to my channel's chat on one session", async () => {
    await link();
    await waitFor(() => state() === "online", "chat online");
    expect(twitch.sessionCount()).toBe(1);
    expect(twitch.subscriptions.map((s) => s.type)).toEqual(CHAT_SUBSCRIPTIONS);
    expect(new Set(twitch.subscriptions.map((s) => s.sessionId)).size).toBe(1);
    for (const s of twitch.subscriptions) expect(s.condition).toEqual({ broadcaster_user_id: "4242", user_id: "4242" });
    expect(parseMetrics(await (await fetch(service.url + "/metrics")).text()).lighthouse_chat_connected).toBe(1);
    await waitFor(() => twitch.requests.includes("GET /helix/chat/badges"), "badges loaded");
  });

  test("messages reach the stream with badges; a repeated message id counts once", async () => {
    const s = openStream();
    await waitFor(() => s.of("snapshot").length === 1, "snapshot");
    expect(s.of("snapshot")[0]!.data).toEqual({ settings: CHAT_DEFAULTS, messages: [] });
    const id = twitch.notify("channel.chat.message", chatEvent({ id: "m1", login: "mika", text: "hello", badges: [{ set_id: "subscriber", id: "0", info: "3" }] }));
    twitch.notify("channel.chat.message", chatEvent({ id: "m1", login: "mika", text: "hello" }), id); // Twitch may resend
    say({ id: "m2", login: "sora_", text: "hi" });
    await waitFor(() => s.of("message").length === 2, "two messages");
    await Bun.sleep(30);
    expect(s.of("message").map((m) => m.data.id)).toEqual(["m1", "m2"]);
    const m1 = s.of("message")[0]!.data as ChatMessage;
    expect(m1).toMatchObject({ name: "mika", parts: [{ type: "text", text: "hello" }], badges: [{ url: "https://badges.test/sub-jox/2", title: "Subscriber" }] });
    s.close();
  });

  test("!commands are hidden by default; hiding a user removes their messages and sends a fresh snapshot", async () => {
    say({ id: "cmd", login: "mika", text: "  !hint Morph Ball" });
    say({ id: "bot", login: "nightbot", text: "Follow the stream!" });
    await waitFor(() => ids().includes("bot"), "bot message");
    expect(ids()).not.toContain("cmd");
    const s = openStream();
    await waitFor(() => s.of("snapshot").length === 1, "snapshot");
    const res = await call("PUT", "/api/chat/settings", { hideUsers: "Nightbot", fadeAfterSeconds: 20 });
    expect(res.body.settings).toMatchObject({ hideUsers: ["nightbot"], fadeAfterSeconds: 20, hideCommands: true });
    await waitFor(() => s.of("snapshot").length === 2, "fresh snapshot");
    expect(s.of("snapshot")[1]!.data.messages.map((m: ChatMessage) => m.id)).toEqual(["m1", "m2"]);
    say({ id: "bot2", login: "nightbot", text: "again" });
    say({ id: "m3", login: "mika", text: "after" });
    await waitFor(() => ids().includes("m3"), "m3");
    expect(ids()).toEqual(["m1", "m2", "m3"]);
    expect((await call("PUT", "/api/chat/settings", { maxMessages: 0 })).status).toBe(400);
    expect((await call("GET", "/api/chat")).body.settings.fadeAfterSeconds).toBe(20); // kept
    s.close();
  });

  test("deletes, timeouts and clears", async () => {
    say({ id: "t1", userId: "troll-id", login: "troll", text: "spam" });
    say({ id: "t2", userId: "troll-id", login: "troll", text: "more spam" });
    await waitFor(() => ids().includes("t2"), "troll messages");
    const s = openStream();
    await waitFor(() => s.of("snapshot").length === 1, "snapshot");
    twitch.notify("channel.chat.message_delete", { broadcaster_user_id: "4242", target_user_id: "id-mika", target_user_login: "mika", message_id: "m3" });
    twitch.notify("channel.chat.clear_user_messages", { broadcaster_user_id: "4242", target_user_id: "troll-id", target_user_login: "troll" });
    await waitFor(() => s.of("delete").length === 2, "two deletes");
    expect(s.of("delete").map((m) => m.data)).toEqual([{ ids: ["m3"] }, { ids: ["t1", "t2"] }]);
    expect(ids()).toEqual(["m1", "m2"]);

    twitch.notify("channel.chat.clear", { broadcaster_user_id: "4242" });
    await waitFor(() => s.of("clear").length === 1, "clear");
    expect(ids()).toEqual([]);
    say({ id: "m4", login: "mika", text: "still here" });
    await waitFor(() => ids().length === 1, "m4");
    expect((await call("POST", "/api/chat/clear")).status).toBe(200); // the overlay only, e.g. from the Stream Deck
    await waitFor(() => s.of("clear").length === 2, "second clear");
    expect(ids()).toEqual([]);
    s.close();
  });

  test(`only the newest ${RECENT_MAX} are kept, and a new overlay gets them`, async () => {
    for (let i = 0; i < RECENT_MAX + 5; i++) say({ id: `n${i}`, login: "mika", text: `${i}` });
    await waitFor(() => ids().at(-1) === `n${RECENT_MAX + 4}`, "all sent");
    expect(ids()).toHaveLength(RECENT_MAX);
    expect(ids()[0]).toBe("n5");
    const s = openStream();
    await waitFor(() => s.of("snapshot").length === 1, "snapshot");
    expect(s.of("snapshot")[0]!.data.messages).toHaveLength(RECENT_MAX);
    s.close();
    await call("POST", "/api/chat/clear");
  });

  test("session_reconnect moves to the new socket, keeping the subscriptions", async () => {
    const subs = twitch.subscriptions.length;
    const opened = twitch.sessionsOpened();
    twitch.askToReconnect();
    await waitFor(() => twitch.sessionsOpened() === opened + 1 && twitch.sessionCount() === 1, "moved to a new socket, old one closed");
    expect(twitch.subscriptions.length).toBe(subs); // nothing subscribed again
    expect(state()).toBe("online");
    say({ id: "r1", login: "mika", text: "after reconnect" });
    await waitFor(() => ids().includes("r1"), "message on the new socket");
    expect(ids()).toEqual(["r1"]);
  });

  test("a connection that goes quiet past its keepalive is replaced and subscribed again", async () => {
    const subs = twitch.subscriptions.length;
    twitch.muteSessions();
    await waitFor(() => twitch.subscriptions.length === subs + CHAT_SUBSCRIPTIONS.length, "subscribed again", 3000);
    await waitFor(() => state() === "online" && twitch.sessionCount() === 1, "online on one session");
    say({ id: "k1", login: "mika", text: "back" });
    await waitFor(() => ids().includes("k1"), "message after the keepalive reconnect");
  });

  test("a revoked subscription starts over", async () => {
    const subs = twitch.subscriptions.length;
    twitch.revoke("channel.chat.message");
    await waitFor(() => twitch.subscriptions.length === subs + CHAT_SUBSCRIPTIONS.length, "subscribed again");
    await waitFor(() => state() === "online" && twitch.sessionCount() === 1, "online on one session");
  });

  test("a link without the chat scope asks to link again; unlinking stops chat", async () => {
    await unlink();
    expect(state()).toBe("unlinked");
    twitch.grantScopes(["channel:manage:broadcast"]); // like a link made before the chat overlay
    await link();
    expect(state()).toBe("missing-scope");
    expect(service.scenes.view().twitch).toEqual({ state: "linked", login: "joxtacy", missingScopes: ["user:read:chat"] });
    await Bun.sleep(50);
    expect(twitch.sessionCount()).toBe(0);

    twitch.grantScopes(null);
    await link(); // "Link again for chat" while still linked
    await waitFor(() => state() === "online", "chat online after linking again");
    expect(service.scenes.view().twitch).toEqual({ state: "linked", login: "joxtacy" });

    await unlink();
    expect(state()).toBe("unlinked");
  });
});
