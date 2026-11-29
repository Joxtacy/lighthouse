import type { Database } from "bun:sqlite";
import { SettingsStore } from "../settings.ts";
import type { Category } from "../twitch/api.ts";

/** What a scene stands for: a fixed Twitch category, or the game of my Nth slot in the active profile. */
export type SceneTarget = { kind: "category"; category: Category } | { kind: "slot"; slot: number };

export type SceneMapping = { scene: string; updatedAt: number } & SceneTarget;

/** A remembered Twitch category for an Archipelago game. `confirmed` false: Twitch's best match, not checked yet. */
export interface GameCategory {
  game: string;
  category: Category;
  confirmed: boolean;
  updatedAt: number;
}

interface MappingRow {
  scene_name: string;
  kind: "category" | "slot";
  game_id: string | null;
  game_name: string | null;
  box_art_url: string | null;
  slot: number | null;
  updated_at: number;
}

interface GameRow {
  ap_game: string;
  game_id: string;
  game_name: string;
  box_art_url: string;
  confirmed: number;
  updated_at: number;
}

const AUTO_KEY = "scene_category_auto";

const toMapping = (r: MappingRow): SceneMapping =>
  r.kind === "slot"
    ? { scene: r.scene_name, kind: "slot", slot: r.slot!, updatedAt: r.updated_at }
    : {
        scene: r.scene_name,
        kind: "category",
        category: { id: r.game_id!, name: r.game_name!, boxArtUrl: r.box_art_url ?? "" },
        updatedAt: r.updated_at,
      };

const toGame = (r: GameRow): GameCategory => ({
  game: r.ap_game,
  category: { id: r.game_id, name: r.game_name, boxArtUrl: r.box_art_url },
  confirmed: r.confirmed === 1,
  updatedAt: r.updated_at,
});

/** scene_mappings (OBS scene name → target), game_categories (AP game → Twitch category) and the auto switch. */
export class SceneStore {
  private readonly q;
  private readonly settings: SettingsStore;

  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    this.settings = new SettingsStore(db);
    this.q = {
      list: db.query<MappingRow, []>("SELECT * FROM scene_mappings ORDER BY scene_name"),
      get: db.query<MappingRow, { scene: string }>("SELECT * FROM scene_mappings WHERE scene_name = $scene"),
      set: db.query<unknown, Record<string, string | number | null>>(
        `INSERT INTO scene_mappings (scene_name, kind, game_id, game_name, box_art_url, slot, updated_at)
         VALUES ($scene, $kind, $id, $name, $art, $slot, $at)
         ON CONFLICT (scene_name) DO UPDATE SET kind = $kind, game_id = $id, game_name = $name, box_art_url = $art,
           slot = $slot, updated_at = $at`,
      ),
      delete: db.query<unknown, { scene: string }>("DELETE FROM scene_mappings WHERE scene_name = $scene"),
      rename: db.query<unknown, { from: string; to: string }>("UPDATE scene_mappings SET scene_name = $to WHERE scene_name = $from"),
      game: db.query<GameRow, { game: string }>("SELECT * FROM game_categories WHERE ap_game = $game"),
      setGame: db.query<unknown, Record<string, string | number>>(
        `INSERT INTO game_categories (ap_game, game_id, game_name, box_art_url, confirmed, updated_at)
         VALUES ($game, $id, $name, $art, $confirmed, $at)
         ON CONFLICT (ap_game) DO UPDATE SET game_id = $id, game_name = $name, box_art_url = $art,
           confirmed = $confirmed, updated_at = $at`,
      ),
    };
  }

  list(): SceneMapping[] {
    return this.q.list.all().map(toMapping);
  }

  get(scene: string): SceneMapping | null {
    const r = this.q.get.get({ scene });
    return r ? toMapping(r) : null;
  }

  set(scene: string, target: SceneTarget): SceneMapping {
    const c = target.kind === "category" ? target.category : null;
    this.q.set.run({
      scene,
      kind: target.kind,
      id: c?.id ?? null,
      name: c?.name ?? null,
      art: c?.boxArtUrl ?? null,
      slot: target.kind === "slot" ? target.slot : null,
      at: this.now(),
    });
    return this.get(scene)!;
  }

  /** False if the scene had no mapping. */
  delete(scene: string): boolean {
    return this.q.delete.run({ scene }).changes > 0;
  }

  /** Moves a mapping to a scene's new name, replacing a stale mapping under that name. */
  rename(from: string, to: string) {
    if (from === to || !this.get(from)) return;
    this.db.transaction(() => {
      this.q.delete.run({ scene: to });
      this.q.rename.run({ from, to });
    })();
  }

  game(game: string): GameCategory | null {
    const r = this.q.game.get({ game });
    return r ? toGame(r) : null;
  }

  setGame(game: string, c: Category, confirmed: boolean): GameCategory {
    this.q.setGame.run({ game, id: c.id, name: c.name, art: c.boxArtUrl, confirmed: confirmed ? 1 : 0, at: this.now() });
    return this.game(game)!;
  }

  /** Auto switch; on unless turned off. */
  get auto(): boolean {
    return this.settings.get(AUTO_KEY) !== "0";
  }

  set auto(on: boolean) {
    this.settings.set(AUTO_KEY, on ? "1" : "0");
  }
}
