import { HintStatus, type JSONMessagePart, type PrintJSON } from "../ap/protocol.ts";

/** One rendered run of text. `c` is a colour name from Archipelago's default client palette. */
export interface Part {
  text: string;
  c?: string;
}

/** What the overlay receives. */
export interface NormalisedEvent {
  id: number;
  ts: number;
  type: string;
  involvedSlot: number | null; // one of my slot ids, if the event involves one
  key: boolean; // progression item received by one of my slots
  parts: Part[];
}

export type EventBody = Omit<NormalisedEvent, "id" | "ts">;

/** A normalised event before the feed hub assigns its id. */
export type TimedEvent = Omit<NormalisedEvent, "id">;

export const SHOWN_TYPES: ReadonlySet<string> = new Set([
  "ItemSend", "ItemCheat", "Hint", "Goal", "Release", "Collect", "Chat", "ServerChat", "Countdown",
]);

/** Our own type for the server's untyped "Team #n has completed all of their games!" message. */
export const TEAM_GOAL = "TeamGoal";

/** Shown in "mine" mode regardless of involvement. */
export const ALWAYS_VISIBLE: ReadonlySet<string> = new Set(["Chat", "ServerChat", "Countdown", TEAM_GOAL]);

const TEAM_DONE_TEXT = /^Team #(\d+) has completed all of their games! Congratulations!$/;

/**
 * The server's whole-multiworld completion message (MultiServer.update_client_status) has no `type`,
 * so it's recognised by its exact text. Returns the team number as written (1-based), or null.
 */
export function teamDoneNumber(msg: PrintJSON): number | null {
  if (msg.type || msg.data?.length !== 1) return null;
  const m = TEAM_DONE_TEXT.exec(msg.data[0]?.text ?? "");
  return m ? Number(m[1]) : null;
}

/** Session state the normaliser needs: slot names/games, data packages, and which slots are mine. */
export interface Resolver {
  playerName(slot: number): string;
  itemName(id: number, ownerSlot: number | undefined): string;
  locationName(id: number, ownerSlot: number | undefined): string;
  /** My slot id behind `slot` (itself, or my member of an item-link group), or null. */
  mySlotFor(slot: number): number | null;
  isMyName(name: string): boolean;
}

const FLAG_PROGRESSION = 0b001;
const FLAG_USEFUL = 0b010;
const FLAG_TRAP = 0b100;

export function itemColour(flags: number | undefined): string {
  const f = flags ?? 0;
  if (f & FLAG_PROGRESSION) return "plum";
  if (f & FLAG_USEFUL) return "slateblue";
  if (f & FLAG_TRAP) return "salmon";
  return "cyan";
}

// Same mapping as NetUtils.status_colors; the reference client uses red for unknown values.
const HINT_STATUS_COLOURS: Record<number, string> = {
  [HintStatus.FOUND]: "green",
  [HintStatus.UNSPECIFIED]: "white",
  [HintStatus.NO_PRIORITY]: "slateblue",
  [HintStatus.AVOID]: "salmon",
  [HintStatus.PRIORITY]: "plum",
};

export function hintColour(part: JSONMessagePart): string {
  if (typeof part.hint_status === "number") return HINT_STATUS_COLOURS[part.hint_status] ?? "red";
  // No numeric status (older servers): fall back to the text, as the prototype did.
  const t = (part.text ?? "").toLowerCase();
  if (t.includes("not found")) return "red";
  if (t.includes("found")) return "green";
  if (t.includes("no priority")) return "slateblue";
  if (t.includes("priority")) return "plum";
  if (t.includes("avoid")) return "salmon";
  return "white";
}

function part(text: string, c?: string): Part {
  return c ? { text, c } : { text };
}

export function normalisePart(p: JSONMessagePart, r: Resolver): Part {
  const text = p.text ?? "";
  switch (p.type) {
    case "player_id": {
      const id = Number(text);
      return part(r.playerName(id), r.mySlotFor(id) != null ? "magenta" : "yellow");
    }
    case "player_name":
      return part(text, r.isMyName(text) ? "magenta" : "yellow");
    case "item_id":
      return part(r.itemName(Number(text), p.player), itemColour(p.flags));
    case "item_name":
      return part(text, itemColour(p.flags));
    case "location_id":
      return part(r.locationName(Number(text), p.player), "green");
    case "location_name":
      return part(text, "green");
    case "entrance_name":
      return part(text, "blue");
    case "hint_status":
      return part(text, hintColour(p));
    case "color": {
      // One colour per part (protocol doc). Background variants are drawn as the foreground colour.
      const c = (p.color ?? "").replace(/_bg$/, "");
      return part(text, c || undefined);
    }
    default:
      return part(text);
  }
}

/** The first of my slots this message involves: receiving, then item sender, then triggering slot. */
export function involvedSlot(msg: PrintJSON, r: Resolver): number | null {
  for (const id of [msg.receiving, msg.item?.player, msg.slot]) {
    const mine = id == null ? null : r.mySlotFor(id);
    if (mine != null) return mine;
  }
  return null;
}

/**
 * Player commands ("!hint …", "!countdown 3"): the server echoes every one of them to everyone as a Chat
 * message (ClientMessageProcessor.__call__). They're noise on stream, so the feed hides them.
 */
export function isPlayerCommand(msg: PrintJSON): boolean {
  return msg.type === "Chat" && typeof msg.message === "string" && msg.message.trimStart().startsWith("!");
}

/** Turns a PrintJSON packet into an overlay event, or null for messages the feed doesn't show. */
export function normalise(msg: PrintJSON, r: Resolver): EventBody | null {
  if (teamDoneNumber(msg) !== null) {
    return { type: TEAM_GOAL, involvedSlot: null, key: false, parts: [{ text: msg.data[0]!.text! }] };
  }
  if (!msg.type || !SHOWN_TYPES.has(msg.type) || isPlayerCommand(msg)) return null;
  const key =
    msg.type === "ItemSend" &&
    msg.receiving != null &&
    r.mySlotFor(msg.receiving) != null &&
    ((msg.item?.flags ?? 0) & FLAG_PROGRESSION) !== 0;
  return {
    type: msg.type,
    involvedSlot: involvedSlot(msg, r),
    key,
    parts: (msg.data ?? []).map((p) => normalisePart(p, r)),
  };
}
