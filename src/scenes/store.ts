import type { Database } from "bun:sqlite";
import { SettingsStore } from "../settings.ts";
import type { Category } from "../twitch/api.ts";

export interface SceneMapping {
  scene: string;
  category: Category;
  updatedAt: number;
}

interface Row {
  scene_name: string;
  game_id: string;
  game_name: string;
  box_art_url: string;
  updated_at: number;
}

const AUTO_KEY = "scene_category_auto";

const toMapping = (r: Row): SceneMapping => ({
  scene: r.scene_name,
  category: { id: r.game_id, name: r.game_name, boxArtUrl: r.box_art_url },
  updatedAt: r.updated_at,
});

/** scene_categories (OBS scene name → Twitch category) and the auto switch setting. */
export class SceneStore {
  private readonly q;
  private readonly settings: SettingsStore;

  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    this.settings = new SettingsStore(db);
    this.q = {
      list: db.query<Row, []>("SELECT * FROM scene_categories ORDER BY scene_name"),
      get: db.query<Row, { scene: string }>("SELECT * FROM scene_categories WHERE scene_name = $scene"),
      set: db.query<unknown, Record<string, string | number>>(
        `INSERT INTO scene_categories (scene_name, game_id, game_name, box_art_url, updated_at)
         VALUES ($scene, $id, $name, $art, $at)
         ON CONFLICT (scene_name) DO UPDATE SET game_id = $id, game_name = $name, box_art_url = $art, updated_at = $at`,
      ),
      delete: db.query<unknown, { scene: string }>("DELETE FROM scene_categories WHERE scene_name = $scene"),
      rename: db.query<unknown, { from: string; to: string }>("UPDATE scene_categories SET scene_name = $to WHERE scene_name = $from"),
    };
  }

  list(): SceneMapping[] {
    return this.q.list.all().map(toMapping);
  }

  get(scene: string): SceneMapping | null {
    const r = this.q.get.get({ scene });
    return r ? toMapping(r) : null;
  }

  set(scene: string, c: Category): SceneMapping {
    this.q.set.run({ scene, id: c.id, name: c.name, art: c.boxArtUrl, at: this.now() });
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

  /** Auto switch; on unless turned off. */
  get auto(): boolean {
    return this.settings.get(AUTO_KEY) !== "0";
  }

  set auto(on: boolean) {
    this.settings.set(AUTO_KEY, on ? "1" : "0");
  }
}
