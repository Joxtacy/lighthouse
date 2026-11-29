import { GENERIC_GAME, type GameNames } from "../ap/names.ts";
import type { Connected, NetworkPlayer, NetworkSlot } from "../ap/protocol.ts";
import type { Resolver } from "../feed/normalise.ts";

/**
 * What a profile knows about its multiworld: slots, aliases, data packages, and which slots are mine.
 * Shared by all of the profile's connections (they're all in the same room).
 */
export class Room implements Resolver {
  readonly slotInfo = new Map<number, NetworkSlot>();
  readonly games = new Map<string, GameNames>();
  private readonly aliases = new Map<number, string>();
  private readonly mySlotIds = new Set<number>();
  private _team = 0;

  constructor(private readonly myNames: ReadonlySet<string>) {}

  applyConnected(pkt: Connected) {
    this._team = pkt.team;
    if (pkt.slot_info) {
      this.slotInfo.clear();
      for (const [id, info] of Object.entries(pkt.slot_info)) this.slotInfo.set(Number(id), info);
    }
    if (pkt.players) this.applyPlayers(pkt.players);
    this.mySlotIds.add(pkt.slot);
    // Also learn my other slots' ids by name, so events are attributed correctly
    // while one of my connections is still down.
    for (const [id, info] of this.slotInfo) if (this.myNames.has(info.name)) this.mySlotIds.add(id);
  }

  /** From Connected or RoomUpdate. Aliases (set with !alias) are what other clients display. */
  applyPlayers(players: NetworkPlayer[]) {
    for (const p of players) if (p.team === this._team && p.alias) this.aliases.set(p.slot, p.alias);
  }

  get team(): number {
    return this._team;
  }

  /** Player slots (not groups or spectators): the ones the server waits for before "all games completed". */
  playerSlotIds(): number[] {
    return [...this.slotInfo].filter(([, info]) => ((info.type ?? 1) & 1) === 1).map(([id]) => id);
  }

  /** Games of my own player slots (not groups). Empty until a connection has received slot_info. */
  myGames(): string[] {
    const games = new Set<string>();
    for (const info of this.slotInfo.values()) {
      if (this.myNames.has(info.name) && ((info.type ?? 1) & 1) === 1 && info.game) games.add(info.game);
    }
    return [...games];
  }

  slotIdByName(name: string): number | null {
    for (const [id, info] of this.slotInfo) if (info.name === name) return id;
    return null;
  }

  playerName(slot: number): string {
    const name = this.aliases.get(slot) ?? this.slotInfo.get(slot)?.name;
    if (name) return name;
    // Slot 0 is the server itself (e.g. the source of !getitem items); CommonClient names it "Archipelago".
    return slot === 0 ? "Archipelago" : `Player ${slot}`;
  }

  itemName(id: number, ownerSlot: number | undefined): string {
    return this.lookup(ownerSlot, (g) => g.items.get(id)) ?? `Item ${id}`;
  }

  locationName(id: number, ownerSlot: number | undefined): string {
    return this.lookup(ownerSlot, (g) => g.locations.get(id)) ?? `Location ${id}`;
  }

  /**
   * My slot behind `slot`: the slot itself if it's mine, or my slot that is a member of the item-link
   * group `slot` (as the reference client's slot_concerns_self does). Null if it isn't mine.
   */
  mySlotFor(slot: number): number | null {
    if (this.mySlotIds.has(slot)) return slot;
    for (const member of this.slotInfo.get(slot)?.group_members ?? []) if (this.mySlotIds.has(member)) return member;
    return null;
  }

  isMyName(name: string): boolean {
    return this.myNames.has(name);
  }

  /**
   * Ids are only unique per game: look in the owning slot's game, then the generic "Archipelago"
   * package (ids ≤ 0, valid in any world; CommonClient chains them the same way). Slot 0 has no
   * slot_info entry and so resolves through the generic package.
   */
  private lookup(ownerSlot: number | undefined, get: (g: GameNames) => string | undefined): string | undefined {
    const game = ownerSlot == null ? undefined : this.slotInfo.get(ownerSlot)?.game;
    const own = game ? this.games.get(game) : undefined;
    const generic = this.games.get(GENERIC_GAME);
    return (own && get(own)) ?? (generic && get(generic));
  }
}
