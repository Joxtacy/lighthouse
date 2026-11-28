import { describe, expect, test } from "bun:test";
import { hintColour, involvedSlot, itemColour, normalise, normalisePart, teamDoneNumber } from "../src/feed/normalise.ts";
import { fixture } from "./fixtures/load.ts";
import { buildRoom } from "./fixtures/world.ts";

const room = buildRoom(); // my slots: 1 (Jox_Peggle), 2 (Jox_Refunct)

describe("normalise", () => {
  test("ItemSend to one of my slots resolves names in the right games", async () => {
    const ev = normalise(await fixture("item-send-to-me"), room);
    expect(ev).toEqual({
      type: "ItemSend",
      involvedSlot: 2,
      key: false, // useful, not progression
      parts: [
        { text: "Sora", c: "yellow" },
        { text: " sent " },
        { text: "Ledge Grab", c: "slateblue" }, // id 300 looked up in Refunct (receiver's game), not Hollow Knight
        { text: " to " },
        { text: "Jox_Refunct", c: "magenta" },
        { text: " (" },
        { text: "Greenpath - Vessel Fragment", c: "green" },
        { text: ")" },
      ],
    });
  });

  test("progression item received by my slot is a key event", async () => {
    const ev = normalise(await fixture("item-send-progression-to-me"), room)!;
    expect(ev.key).toBe(true);
    expect(ev.involvedSlot).toBe(1);
    expect(ev.parts[2]).toEqual({ text: "Magic Power: Superguide", c: "plum" });
    expect(ev.parts[6]).toEqual({ text: "Desert Palace - Big Chest", c: "green" });
  });

  test("own find in own world", async () => {
    const ev = normalise(await fixture("item-found-own"), room)!;
    expect(ev.parts.map((p) => p.text).join("")).toBe("Jox_Peggle found their Extra Ball (Level 1-1 Complete)");
    expect(ev.parts[2]).toEqual({ text: "Extra Ball", c: "cyan" });
    expect(ev.key).toBe(false);
  });

  test("trap to me is involved but not key", async () => {
    const ev = normalise(await fixture("item-send-trap-to-me"), room)!;
    expect(ev.parts[2]).toEqual({ text: "Lucky Spin Trap", c: "salmon" });
    expect(ev.involvedSlot).toBe(1);
    expect(ev.key).toBe(false);
  });

  test("item sent from my slot to someone else involves the sender", async () => {
    const ev = normalise(await fixture("item-send-from-me"), room)!;
    expect(ev.involvedSlot).toBe(2);
    expect(ev.key).toBe(false);
    expect(ev.parts[0]).toEqual({ text: "Jox_Refunct", c: "magenta" });
    expect(ev.parts[2]).toEqual({ text: "Mantis Claw", c: "plum" }); // flags 3: progression wins over useful
    expect(ev.parts[6]).toEqual({ text: "Cube 3", c: "green" });
  });

  test("event between other players", async () => {
    const ev = normalise(await fixture("item-send-others"), room)!;
    expect(ev.involvedSlot).toBeNull();
    expect(ev.parts[2]).toEqual({ text: "Mothwing Cloak", c: "cyan" }); // id 300 in Hollow Knight
    expect(ev.parts[4]).toEqual({ text: "Mika", c: "yellow" });
  });

  test("item for an item-link group I'm in counts as mine", async () => {
    const ev = normalise(await fixture("item-send-to-group"), room)!;
    expect(ev.involvedSlot).toBe(2);
    expect(ev.key).toBe(true);
    expect(ev.parts[2]).toEqual({ text: "Hookshot", c: "plum" }); // group's game
    expect(ev.parts[4]).toEqual({ text: "Shared Hookshots", c: "magenta" });
  });

  test("ItemCheat is plain text, attributed to the receiver", async () => {
    const ev = normalise(await fixture("item-cheat"), room)!;
    expect(ev.parts).toEqual([{ text: 'Cheat console: sending "Extra Ball" to Jox_Peggle' }]);
    expect(ev.involvedSlot).toBe(1);
    expect(ev.key).toBe(false); // only ItemSend is emphasised, as in the prototype
  });

  test("slot 0 and ids ≤ 0 resolve via the Archipelago package", () => {
    expect(normalisePart({ type: "player_id", text: "0" }, room)).toEqual({ text: "Archipelago", c: "yellow" });
    expect(normalisePart({ type: "location_id", text: "-1", player: 0 }, room)).toEqual({ text: "Cheat Console", c: "green" });
    expect(normalisePart({ type: "location_id", text: "-2", player: 1 }, room)).toEqual({ text: "Server", c: "green" });
  });

  test("hint with entrance and numeric status", async () => {
    const ev = normalise(await fixture("hint"), room)!;
    expect(ev.type).toBe("Hint");
    expect(ev.involvedSlot).toBe(2);
    expect(ev.key).toBe(false);
    expect(ev.parts.map((p) => p.text).join("")).toBe(
      "[Hint]: Jox_Refunct's Jump Pad is at Crossroads - Geo Rock in Sora's World at Fungal Wastes Entrance. (priority)",
    );
    expect(ev.parts[9]).toEqual({ text: "Fungal Wastes Entrance", c: "blue" });
    expect(ev.parts[11]).toEqual({ text: "(priority)", c: "plum" });
  });

  test("hint status without a number falls back to the text", async () => {
    const ev = normalise(await fixture("hint-legacy-status"), room)!;
    expect(ev.parts.at(-1)).toEqual({ text: "(not found)", c: "red" });
    expect(ev.involvedSlot).toBe(2); // item.player = finder = my slot 2
  });

  test("colour parts: one colour, background drawn as foreground; player_name", async () => {
    const ev = normalise(await fixture("colour-parts"), room)!;
    expect(ev.parts).toEqual([
      { text: "[Server]", c: "red" },
      { text: ": " },
      { text: "Room closes at 22:00", c: "bold" },
      { text: " Mika", c: "yellow" },
    ]);
    expect(ev.involvedSlot).toBeNull();
  });

  test("chat from my slot is attributed; other chat isn't", async () => {
    expect(normalise(await fixture("chat-mine"), room)).toEqual({
      type: "Chat",
      involvedSlot: 2,
      key: false,
      parts: [{ text: "Jox_Refunct: capture test: hello" }],
    });
    expect(normalise(await fixture("chat-other"), room)!.involvedSlot).toBeNull();
  });

  test("!commands typed by players arrive as Chat and are hidden", async () => {
    expect(normalise(await fixture("chat-command"), room)).toBeNull();
    // Only the raw message decides: a chat that merely mentions a command is shown.
    const chat = await fixture("chat-mine");
    expect(normalise({ ...chat, message: "try !hint" }, room)).not.toBeNull();
  });

  test("ServerChat is plain text", async () => {
    expect(normalise(await fixture("server-chat"), room)).toMatchObject({
      type: "ServerChat",
      involvedSlot: null,
      parts: [{ text: "[Server]: Room closes at 22:00" }],
    });
  });

  test("a countdown is several Countdown messages", async () => {
    const texts = await Promise.all(
      ["countdown-start", "countdown", "countdown-go"].map(async (f) => normalise(await fixture(f), room)!.parts[0]!.text),
    );
    expect(texts).toEqual(["[Server]: Starting countdown of 3s", "[Server]: 3", "[Server]: GO"]);
  });

  test("Goal, Release, Collect and Countdown are shown", async () => {
    expect(normalise(await fixture("goal"), room)).toMatchObject({ type: "Goal", involvedSlot: 1 });
    expect(normalise(await fixture("release-other"), room)).toMatchObject({ type: "Release", involvedSlot: null });
    expect(normalise(await fixture("collect-mine"), room)).toMatchObject({ type: "Collect", involvedSlot: 2 });
    expect(normalise(await fixture("countdown"), room)).toMatchObject({ type: "Countdown", parts: [{ text: "[Server]: 3" }] });
  });

  test("the untyped all-games-completed message becomes a TeamGoal entry", async () => {
    const msg = await fixture("team-done");
    expect(teamDoneNumber(msg)).toBe(1);
    expect(normalise(msg, room)).toEqual({
      type: "TeamGoal",
      involvedSlot: null,
      key: false,
      parts: [{ text: "Team #1 has completed all of their games! Congratulations!" }],
    });
    // only that exact text; a typed message or other text doesn't count
    expect(teamDoneNumber({ ...msg, type: "Chat" })).toBeNull();
    expect(teamDoneNumber({ cmd: "PrintJSON", data: [{ text: "Team #1 has completed all of their games! Not." }] })).toBeNull();
  });

  test("Join, CommandResult and untyped messages are ignored", async () => {
    expect(normalise(await fixture("join"), room)).toBeNull();
    expect(normalise(await fixture("tutorial"), room)).toBeNull();
    expect(normalise(await fixture("command-result"), room)).toBeNull();
    expect(normalise({ cmd: "PrintJSON", data: [{ text: "hi" }] }, room)).toBeNull();
  });

  test("unknown slot, item and location ids get placeholders", async () => {
    const ev = normalise(await fixture("unknown-ids"), room)!;
    expect(ev.parts.map((p) => p.text).join("")).toBe("Player 9 found their Item 9999 (Location 8888)");
  });

  test("my slots are known by name before their own connection is up", async () => {
    // Connected only as slot 1, but slot 2's name is in the profile: slot_info tells us its id.
    const onlyOne = buildRoom(["Jox_Peggle", "Jox_Refunct"], 1);
    expect(normalise(await fixture("item-send-to-me"), onlyOne)!.involvedSlot).toBe(2);
  });

  test("aliases replace slot names", async () => {
    const r = buildRoom();
    r.applyPlayers([{ team: 0, slot: 4, alias: "SoraTheGreat", name: "Sora" }]);
    expect(normalise(await fixture("item-send-to-me"), r)!.parts[0]).toEqual({ text: "SoraTheGreat", c: "yellow" });
  });
});

describe("involvement", () => {
  test("checks receiving, then item sender, then triggering slot", () => {
    const r = buildRoom(["Jox_Peggle", "Jox_Refunct"]);
    const base = { cmd: "PrintJSON" as const, type: "ItemSend", data: [] };
    expect(involvedSlot({ ...base, receiving: 2, item: { item: 1, location: 1, player: 1, flags: 0 } }, r)).toBe(2);
    expect(involvedSlot({ ...base, receiving: 3, item: { item: 1, location: 1, player: 1, flags: 0 } }, r)).toBe(1);
    expect(involvedSlot({ ...base, type: "Goal", slot: 2 }, r)).toBe(2);
    expect(involvedSlot({ ...base, receiving: 3, item: { item: 1, location: 1, player: 4, flags: 0 } }, r)).toBeNull();
  });

  test("with only one of my slots, the other is someone else's", async () => {
    const r = buildRoom(["Jox_Peggle"]);
    expect(normalise(await fixture("item-send-to-me"), r)!.involvedSlot).toBeNull();
    expect(normalise(await fixture("item-send-to-me"), r)!.parts[4]).toEqual({ text: "Jox_Refunct", c: "yellow" });
  });
});

describe("colours", () => {
  test("item flag precedence: progression, useful, trap, filler", () => {
    expect(itemColour(0b111)).toBe("plum");
    expect(itemColour(0b110)).toBe("slateblue");
    expect(itemColour(0b100)).toBe("salmon");
    expect(itemColour(0)).toBe("cyan");
    expect(itemColour(undefined)).toBe("cyan");
  });

  test("hint status colours match NetUtils.status_colors", () => {
    expect(hintColour({ hint_status: 0 })).toBe("white");
    expect(hintColour({ hint_status: 10 })).toBe("slateblue");
    expect(hintColour({ hint_status: 20 })).toBe("salmon");
    expect(hintColour({ hint_status: 30 })).toBe("plum");
    expect(hintColour({ hint_status: 40 })).toBe("green");
    expect(hintColour({ hint_status: 99 })).toBe("red");
    expect(hintColour({ text: "(found)" })).toBe("green");
    expect(hintColour({ text: "(no priority)" })).toBe("slateblue");
  });
});
