// A small hand-written multiworld shared by the unit tests, the fake server and dev:fake.
// Slots 1 and 2 are "mine" in most tests. Hollow Knight reuses Refunct's item id 300 on purpose:
// ids are only unique per game.
import { invert } from "../../src/ap/names.ts";
import type { Connected, GameData, NetworkSlot } from "../../src/ap/protocol.ts";
import { Room } from "../../src/session/room.ts";

export const SLOTS: Record<number, NetworkSlot> = {
  1: { name: "Jox_Peggle", game: "Peggle Deluxe", type: 1, group_members: [] },
  2: { name: "Jox_Refunct", game: "Refunct", type: 1, group_members: [] },
  3: { name: "Mika", game: "A Link to the Past", type: 1, group_members: [] },
  4: { name: "Sora", game: "Hollow Knight", type: 1, group_members: [] },
  // An item-link group containing slot 2 and Mika.
  5: { name: "Shared Hookshots", game: "A Link to the Past", type: 2, group_members: [2, 3] },
};

export const GAMES: Record<string, GameData> = {
  Archipelago: {
    item_name_to_id: { Nothing: -1 },
    location_name_to_id: { "Cheat Console": -1, Server: -2 },
    checksum: "ap-0001",
  },
  "Peggle Deluxe": {
    item_name_to_id: { "Extra Ball": 100, "Magic Power: Superguide": 101, "Lucky Spin Trap": 102 },
    location_name_to_id: { "Level 1-1 Complete": 200, "Level 2-3 All Orange Pegs": 201 },
    checksum: "peggle-0001",
  },
  Refunct: {
    item_name_to_id: { "Ledge Grab": 300, "Jump Pad": 301 },
    location_name_to_id: { "Button 12": 400, "Cube 3": 401 },
    checksum: "refunct-0001",
  },
  "A Link to the Past": {
    item_name_to_id: { Hookshot: 500, "Rupees (20)": 501 },
    location_name_to_id: { "Desert Palace - Big Chest": 600, "Kakariko Well - Top": 601 },
    checksum: "alttp-0001",
  },
  "Hollow Knight": {
    item_name_to_id: { "Mantis Claw": 700, "Mothwing Cloak": 300 },
    location_name_to_id: { "Greenpath - Vessel Fragment": 800, "Crossroads - Geo Rock": 801 },
    checksum: "hk-0001",
  },
};

export function connectedPacket(slot: number): Connected {
  return {
    cmd: "Connected",
    team: 0,
    slot,
    players: Object.entries(SLOTS)
      .filter(([, s]) => s.type === 1)
      .map(([id, s]) => ({ team: 0, slot: Number(id), alias: s.name, name: s.name, class: "NetworkPlayer" })),
    slot_info: Object.fromEntries(Object.entries(SLOTS)),
  };
}

/** A Room with every data package loaded, connected as `connectedAs`, owning `mine`. */
export function buildRoom(mine: string[] = ["Jox_Peggle", "Jox_Refunct"], connectedAs = 1): Room {
  const room = new Room(new Set(mine));
  for (const [game, data] of Object.entries(GAMES)) room.games.set(game, invert(data));
  room.applyConnected(connectedPacket(connectedAs));
  return room;
}
