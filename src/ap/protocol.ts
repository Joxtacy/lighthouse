// Archipelago network protocol: only the packets and fields this service uses.
// Reference: docs/network protocol.md in ArchipelagoMW/Archipelago (checked 2026-11-28 against main,
// and against a local 0.6.8 server).

export interface NetworkVersion {
  major: number;
  minor: number;
  build: number;
  class: "Version";
}

export interface RoomInfo {
  cmd: "RoomInfo";
  version?: NetworkVersion;
  password?: boolean;
  games?: string[];
  // Game name -> checksum of that game's data package. The DataPackage reply carries the same value
  // per game in `data.games[game].checksum`. A 0.6.8 server includes "Archipelago" in `games`.
  datapackage_checksums?: Record<string, string>;
  seed_name?: string;
}

export interface GameData {
  item_name_to_id: Record<string, number>;
  location_name_to_id: Record<string, number>;
  checksum?: string;
}

export interface DataPackage {
  cmd: "DataPackage";
  data: { games: Record<string, GameData> };
}

export interface NetworkSlot {
  name: string;
  game: string;
  type?: number;
  group_members?: number[];
}

export interface NetworkPlayer {
  team: number;
  slot: number;
  alias: string; // what other clients display; equals `name` unless the player ran !alias
  name: string;
  class?: string;
}

export interface Connected {
  cmd: "Connected";
  team: number;
  slot: number;
  players?: NetworkPlayer[];
  // JSON object keys are strings: "1", "2", …
  slot_info?: Record<string, NetworkSlot>;
  missing_locations?: number[]; // this slot's unchecked locations
  checked_locations?: number[]; // this slot's checked locations
}

export interface ConnectionRefused {
  cmd: "ConnectionRefused";
  // InvalidSlot | InvalidGame | IncompatibleVersion | InvalidPassword | InvalidItemsHandling
  errors?: string[];
}

export interface RoomUpdate {
  cmd: "RoomUpdate";
  players?: NetworkPlayer[];
  checked_locations?: number[]; // new checks of the connected slot (partial)
}

export interface NetworkItem {
  item: number;
  location: number;
  // In PrintJSON (ItemSend/ItemCheat/Hint): the slot whose world the item was found in, i.e. the sender.
  player: number;
  flags: number;
}

// HintStatus enum from the protocol doc.
export const HintStatus = {
  UNSPECIFIED: 0,
  NO_PRIORITY: 10,
  AVOID: 20,
  PRIORITY: 30,
  FOUND: 40,
} as const;

export interface JSONMessagePart {
  type?: string; // defaults to "text"
  text?: string;
  color?: string; // only for type "color"; exactly one colour name per part
  flags?: number; // item_id / item_name
  player?: number; // item_*: slot whose game owns the item (receiver); location_*: slot whose game owns the location (finder)
  hint_status?: number; // hint_status parts carry both `text` and this
}

export interface PrintJSON {
  cmd: "PrintJSON";
  type?: string;
  data: JSONMessagePart[];
  receiving?: number; // ItemSend, ItemCheat, Hint
  item?: NetworkItem; // ItemSend, ItemCheat, Hint
  found?: boolean; // Hint
  team?: number;
  slot?: number; // Join, Part, Chat, TagsChanged, Goal, Release, Collect
  message?: string;
  countdown?: number;
}

export interface Retrieved {
  cmd: "Retrieved";
  keys: Record<string, unknown>;
}

/** ClientStatus enum; 30 = goal reached (can't be undone). */
export const ClientStatus = { UNKNOWN: 0, CONNECTED: 5, READY: 10, PLAYING: 20, GOAL: 30 } as const;

/** Read-only data storage key holding a slot's ClientStatus (protocol doc, Get). */
export const clientStatusKey = (team: number, slot: number) => `_read_client_status_${team}_${slot}`;

export type ServerPacket =
  | RoomInfo
  | DataPackage
  | Connected
  | ConnectionRefused
  | RoomUpdate
  | PrintJSON
  | Retrieved
  | { cmd: string; [k: string]: unknown };

// With the TextOnly tag the server accepts an empty `game` and skips game and version validation
// (protocol doc, Tags section), so this version only needs to be well-formed.
export const CLIENT_VERSION: NetworkVersion = { major: 0, minor: 6, build: 0, class: "Version" };

export function connectPacket(name: string, password: string, uuid: string) {
  return {
    cmd: "Connect",
    game: "",
    name,
    password,
    uuid,
    version: CLIENT_VERSION,
    items_handling: 0,
    tags: ["TextOnly"],
    slot_data: false,
  };
}
