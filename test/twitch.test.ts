import { afterEach, describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { createLogger, setLogLevel } from "../src/log.ts";
import { TwitchApi, TwitchError } from "../src/twitch/api.ts";
import { NotLinkedError, TwitchAuth, type TwitchAuthOptions } from "../src/twitch/auth.ts";
import { TwitchLinkStore } from "../src/twitch/store.ts";
import { startFakeTwitch, type FakeTwitch } from "./fake-twitch.ts";
import { waitFor } from "./helpers.ts";

setLogLevel("error");

let fake: FakeTwitch | null = null;
let auth: TwitchAuth | null = null;
afterEach(() => {
  auth?.stop();
  fake?.stop();
  auth = fake = null;
});

function setup(fakeOpts: Parameters<typeof startFakeTwitch>[0] = {}, opts: TwitchAuthOptions = {}) {
  fake = startFakeTwitch(fakeOpts);
  const store = new TwitchLinkStore(openDatabase(":memory:"));
  auth = new TwitchAuth(new TwitchApi(fake.clientId, fake.endpoints), store, createLogger("twitch"), { pollMs: 10, ...opts });
  return { store };
}

async function link() {
  await auth!.startLink();
  await waitFor(() => auth!.status().state === "linked", "linked");
}

describe("device code flow", () => {
  test("shows the code; starting again while pending returns the same code", async () => {
    setup({ pendingPolls: 1000 });
    const status = await auth!.startLink();
    expect(status).toMatchObject({ state: "linking", userCode: "ABCDEFGH", verificationUri: "https://www.twitch.tv/activate?public=true&device-code=ABCDEFGH" });
    expect(await auth!.startLink()).toMatchObject({ userCode: "ABCDEFGH" });
    expect(fake!.requests.filter((r) => r === "POST /oauth2/device")).toHaveLength(1);
    expect(JSON.stringify(status)).not.toMatch(/device-[0-9a-f]{8}-/); // the secret device_code stays on the server
  });

  test("links after approval and never exposes tokens in the status", async () => {
    const { store } = setup({ pendingPolls: 2 });
    await link();
    expect(auth!.status()).toEqual({ state: "linked", login: "joxtacy" });
    expect(fake!.requests.filter((r) => r === "POST /oauth2/token")).toHaveLength(3);
    expect(store.get()).toMatchObject({ userId: "4242", login: "joxtacy", accessToken: "access-1", refreshToken: "refresh-1", scopes: ["channel:manage:broadcast", "user:read:chat"] });
  });

  test("unlink revokes and forgets the tokens", async () => {
    const { store } = setup();
    await link();
    await auth!.unlink();
    expect(fake!.revoked).toEqual(["access-1"]);
    expect(store.get()).toBeNull();
    expect(auth!.status()).toEqual({ state: "unlinked" });
  });
});

describe("tokens", () => {
  test("a token close to expiry is refreshed before use, and the new refresh token is kept", async () => {
    const { store } = setup({ expiresIn: 60 }); // less than the 10 min margin
    await link();
    const used = await auth!.withToken(async (token) => token);
    expect(used).toBe("access-2");
    expect(store.get()!.refreshToken).toBe("refresh-2");
  });

  test("a 401 refreshes once and retries", async () => {
    setup();
    await link();
    fake!.expireAccessTokens();
    let calls = 0;
    const result = await auth!.withToken(async (token, userId) => {
      calls++;
      await auth!.api.setCategory(token, userId, "1229");
      return token;
    });
    expect(calls).toBe(2);
    expect(result).toBe("access-2");
    expect(fake!.patches).toEqual([{ broadcasterId: "4242", gameId: "1229", token: "access-2" }]);
  });

  test("a rejected refresh token forgets the link and asks to link again", async () => {
    const { store } = setup();
    await link();
    fake!.expireAccessTokens();
    fake!.expireRefreshTokens();
    await expect(auth!.withToken(async (t, u) => auth!.api.setCategory(t, u, "1"))).rejects.toBeInstanceOf(NotLinkedError);
    expect(store.get()).toBeNull();
    expect(auth!.status()).toEqual({ state: "unlinked", error: "the Twitch link expired; link again" });
  });

  test("withToken without a link throws NotLinkedError", async () => {
    setup();
    await expect(auth!.withToken(async () => 1)).rejects.toBeInstanceOf(NotLinkedError);
  });

  test("maintenance validates, and refreshes once a day even when nothing is sent", async () => {
    let now = 1_000_000;
    const { store } = setup({}, { now: () => now });
    await link();
    await auth!.maintain();
    expect(fake!.requests).toContain("GET /oauth2/validate");
    expect(store.get()!.refreshToken).toBe("refresh-1");
    now += 25 * 60 * 60_000; // a day later; the access token has expired too
    await auth!.maintain();
    expect(store.get()!.refreshToken).toBe("refresh-2");
    expect(store.get()!.refreshedAt).toBe(now);
  });

  test("Twitch unreachable: the link is kept and the error shown", async () => {
    const { store } = setup({ expiresIn: 60 });
    await link();
    fake!.stop();
    await expect(auth!.withToken(async () => 1)).rejects.toBeInstanceOf(TwitchError);
    expect(store.get()).not.toBeNull();
    expect(auth!.status()).toMatchObject({ state: "linked", login: "joxtacy" });
    expect((auth!.status() as { error?: string }).error).toContain("can't reach Twitch");
  });
});
