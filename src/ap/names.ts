import type { GameData } from "./protocol.ts";

/** Id -> name lookups for one game's data package. */
export interface GameNames {
  items: Map<number, string>;
  locations: Map<number, string>;
  checksum?: string;
}

export function invert(data: GameData): GameNames {
  const flip = (o: Record<string, number> | undefined) =>
    new Map(Object.entries(o ?? {}).map(([name, id]) => [id, name] as const));
  return { items: flip(data.item_name_to_id), locations: flip(data.location_name_to_id), checksum: data.checksum };
}

/**
 * Process-wide cache of data packages keyed by (game, checksum), shared by all profiles.
 * Only packages that carry a checksum are cached here; without one we can't tell versions apart.
 * (Persisting this to disk is a stretch goal.)
 */
export class NameCache {
  private entries = new Map<string, GameNames>();

  private static key(game: string, checksum: string) {
    return `${game}\u0000${checksum}`;
  }

  get(game: string, checksum: string | undefined): GameNames | undefined {
    return checksum ? this.entries.get(NameCache.key(game, checksum)) : undefined;
  }

  put(game: string, names: GameNames) {
    if (names.checksum) this.entries.set(NameCache.key(game, names.checksum), names);
  }
}

/** The "Archipelago" package holds ids ≤ 0 (e.g. location -1 "Cheat Console", -2 "Server") usable by any world. */
export const GENERIC_GAME = "Archipelago";
