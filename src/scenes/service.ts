import type { Logger } from "../log.ts";
import type { ObsClient, ObsState } from "../obs/client.ts";
import { ValidationError } from "../profiles/profile.ts";
import { NotFoundError } from "../profiles/service.ts";
import type { Category } from "../twitch/api.ts";
import { NotLinkedError, type TwitchAuth, type TwitchStatus } from "../twitch/auth.ts";
import type { SceneMapping, SceneStore } from "./store.ts";

/** The request makes sense, but not now (409). The message is safe to show. */
export class ConflictError extends Error {}

/** The last attempt to set the category. */
export interface LastChange {
  at: number;
  scene: string;
  category: Category;
  ok: boolean;
  error?: string;
}

export interface SceneView {
  name: string;
  /** On program in OBS right now. */
  current: boolean;
  /** Reported by OBS right now. False for a mapping whose scene OBS doesn't have (or while OBS is off). */
  live: boolean;
  category: Category | null;
  /** For an unmapped scene whose name contains one of my AP games: that game's best Twitch match. */
  suggestion: { game: string; category: Category } | null;
}

/** Everything the admin page shows. No tokens. */
export interface ScenesView {
  obs: { state: ObsState["state"] | "not-configured"; currentScene: string | null };
  twitch: TwitchStatus | { state: "not-configured" };
  auto: boolean;
  lastChange: LastChange | null;
  scenes: SceneView[];
  /** Games of my slots (connected profiles) with their Twitch category search results, best first. */
  apGames: { game: string; matches: Category[] }[];
}

export interface SceneServiceOptions {
  /** How long a scene must stay on program before its category is sent. */
  debounceMs?: number;
  now?: () => number;
}

const MATCHES_KEPT = 5;
const SEARCH_RETRY_MS = 5 * 60_000;
const SCENE_NAME_MAX = 256;

/** Lowercase, accents and punctuation dropped, single spaces: "Pokémon: Red" → "pokemon red". */
export function normaliseName(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

/** The AP game whose name appears in the scene name as whole words; the longest one if several do. */
export function gameInSceneName(scene: string, games: string[]): string | null {
  const s = ` ${normaliseName(scene)} `;
  let best: string | null = null;
  for (const g of games) {
    const n = normaliseName(g);
    if (n && s.includes(` ${n} `) && (best === null || n.length > normaliseName(best).length)) best = g;
  }
  return best;
}

export function parseCategory(input: unknown): Category {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new ValidationError("category must be an object");
  const { id, name, boxArtUrl } = input as Record<string, unknown>;
  if (typeof id !== "string" || !/^\d{1,20}$/.test(id)) throw new ValidationError("category id must be a Twitch category id (digits)");
  if (typeof name !== "string" || !name.trim() || name.length > 200) throw new ValidationError("category name must be 1 to 200 characters");
  if (boxArtUrl !== undefined && boxArtUrl !== null && boxArtUrl !== "") {
    if (typeof boxArtUrl !== "string" || !/^https:\/\//.test(boxArtUrl) || boxArtUrl.length > 500) {
      throw new ValidationError("boxArtUrl must be an https URL");
    }
  }
  return { id, name: name.trim(), boxArtUrl: typeof boxArtUrl === "string" ? boxArtUrl : "" };
}

function checkSceneName(scene: string) {
  if (!scene || scene.length > SCENE_NAME_MAX) throw new ValidationError(`scene name must be 1 to ${SCENE_NAME_MAX} characters`);
}

/**
 * Twitch category per OBS scene: when a mapped scene has been on program for a moment, set the channel's
 * category. Unmapped scenes leave it alone. Works whether or not OBS is streaming.
 */
export class SceneCategoryService {
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private lastSetId: string | null = null; // in memory: after a restart the first mapped scene is sent again
  private lastChange: LastChange | null = null;
  private queue: Promise<unknown> = Promise.resolve(); // one category change at a time, in order
  private readonly matches = new Map<string, { matches: Category[]; at: number; failed: boolean } | "pending">();
  private readonly debounceMs: number;
  private readonly now: () => number;
  private readonly offs: (() => void)[] = [];

  constructor(
    private readonly store: SceneStore,
    private readonly obs: ObsClient | null,
    private readonly twitch: TwitchAuth | null,
    /** Games of my slots, from the running profile sessions. */
    private readonly myGames: () => string[],
    private readonly log: Logger,
    opts: SceneServiceOptions = {},
  ) {
    this.debounceMs = opts.debounceMs ?? 3_000;
    this.now = opts.now ?? Date.now;
    if (obs) {
      this.offs.push(
        obs.on("programScene", ({ sceneName }) => this.sceneChanged(sceneName)),
        obs.on("sceneRenamed", ({ oldName, newName }) => {
          this.store.rename(oldName, newName);
          this.log.info("scene renamed; mapping follows", { from: oldName, to: newName });
        }),
      );
    }
  }

  start() {
    this.obs?.start();
    this.twitch?.start();
  }

  stop() {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null;
    for (const off of this.offs) off();
    this.obs?.stop();
    this.twitch?.stop();
  }

  /** Resolves when queued category changes are done (tests). */
  settled(): Promise<void> {
    return this.queue.then(() => {});
  }

  view(): ScenesView {
    const obs = this.obs;
    const online = obs?.state.state === "online";
    const current = obs?.currentScene ?? null;
    const games = this.myGames();
    this.searchMissing(games);
    const mappings = new Map(this.store.list().map((m) => [m.scene, m]));
    const liveNames = online ? obs!.scenes : [];
    const sceneView = (name: string, live: boolean): SceneView => {
      const m = mappings.get(name);
      let suggestion: SceneView["suggestion"] = null;
      if (!m && live) {
        const game = gameInSceneName(name, games);
        const best = game ? this.cachedMatches(game)[0] : undefined;
        if (game && best) suggestion = { game, category: best };
      }
      return { name, current: name === current, live, category: m?.category ?? null, suggestion };
    };
    const scenes = [
      ...liveNames.map((n) => sceneView(n, true)),
      ...[...mappings.keys()].filter((n) => !liveNames.includes(n)).map((n) => sceneView(n, false)),
    ];
    return {
      obs: { state: obs ? obs.state.state : "not-configured", currentScene: current },
      twitch: this.twitch ? this.twitch.status() : { state: "not-configured" },
      auto: this.store.auto,
      lastChange: this.lastChange,
      scenes,
      apGames: games.map((game) => ({ game, matches: this.cachedMatches(game) })),
    };
  }

  setMapping(scene: string, input: unknown): SceneMapping {
    checkSceneName(scene);
    const mapping = this.store.set(scene, parseCategory(input));
    this.log.info("scene mapped", { scene, category: mapping.category.name });
    if (scene === this.obs?.currentScene && this.store.auto) this.enqueue(scene, false).catch(() => {});
    return mapping;
  }

  deleteMapping(scene: string) {
    if (!this.store.delete(scene)) throw new NotFoundError(`scene "${scene}" has no category`);
    this.log.info("scene unmapped", { scene });
  }

  /** "toggle" flips it. Turning it on applies the current scene's category (unless it's the last one sent). */
  setAuto(action: "on" | "off" | "toggle"): { auto: boolean } {
    const on = action === "toggle" ? !this.store.auto : action === "on";
    const was = this.store.auto;
    this.store.auto = on;
    if (on !== was) this.log.info(`auto switch ${on ? "on" : "off"}`);
    if (on && !was && this.obs?.currentScene) this.enqueue(this.obs.currentScene, false).catch(() => {});
    return { auto: on };
  }

  /** Re-sends the current scene's category, even if it's the last one sent or auto switch is off. */
  async applyNow(): Promise<LastChange> {
    if (!this.obs) throw new ConflictError("OBS isn't configured (OBS_URL)");
    const scene = this.obs.currentScene;
    if (scene === null) throw new ConflictError("not connected to OBS");
    if (!this.store.get(scene)) throw new ConflictError(`scene "${scene}" has no category`);
    if (!this.twitch) throw new ConflictError("Twitch isn't configured (TWITCH_CLIENT_ID)");
    if (!this.twitch.linked) throw new NotLinkedError();
    await this.enqueue(scene, true);
    return this.lastChange!;
  }

  async searchCategories(query: string): Promise<Category[]> {
    if (!this.twitch) throw new ConflictError("Twitch isn't configured (TWITCH_CLIENT_ID)");
    const q = query.trim();
    if (!q) return [];
    if (q.length > 100) throw new ValidationError("query must be at most 100 characters");
    return this.twitch.withToken((token) => this.twitch!.api.searchCategories(token, q));
  }

  // ---------- scene changes ----------

  private sceneChanged(scene: string) {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      // The scene must still be on program (it is, or another change would have reset the timer).
      this.enqueue(scene, false).catch(() => {});
    }, this.debounceMs);
  }

  /** Queues a category change. `force` (Apply now): send even if it's the last one sent, or auto is off; throws on failure. */
  private enqueue(scene: string, force: boolean): Promise<void> {
    const run = this.queue.then(() => this.apply(scene, force));
    this.queue = run.catch(() => {});
    return run;
  }

  private async apply(scene: string, force: boolean): Promise<void> {
    if (!force && !this.store.auto) return;
    const mapping = this.store.get(scene);
    if (!mapping) return; // unmapped: leave the category alone
    if (!force && mapping.category.id === this.lastSetId) return;
    const record = (ok: boolean, error?: string) => {
      this.lastChange = { at: this.now(), scene, category: mapping.category, ok, ...(error ? { error } : {}) };
    };
    if (!this.twitch) {
      record(false, "Twitch isn't configured (TWITCH_CLIENT_ID)");
      if (force) throw new ConflictError(this.lastChange!.error);
      return;
    }
    try {
      await this.twitch.withToken((token, userId) => this.twitch!.api.setCategory(token, userId, mapping.category.id));
      this.lastSetId = mapping.category.id;
      record(true);
      this.log.info("Twitch category set", { scene, category: mapping.category.name });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The channel's category is unknown now (a timed-out request may still have gone through), so the
      // next mapped scene is sent even if it matches the last success.
      this.lastSetId = null;
      record(false, message);
      this.log.warn("could not set the Twitch category", { scene, category: mapping.category.name, error: message });
      if (force) throw err;
    }
  }

  // ---------- suggestions ----------

  private cachedMatches(game: string): Category[] {
    const m = this.matches.get(game);
    return m && m !== "pending" ? m.matches : [];
  }

  /** Searches Twitch for AP games not looked up yet, one at a time, in the background. */
  private searchMissing(games: string[]) {
    if (!this.twitch?.linked) return;
    const todo = games.filter((g) => {
      const m = this.matches.get(g);
      return m === undefined || (m !== "pending" && m.failed && this.now() - m.at > SEARCH_RETRY_MS);
    });
    for (const g of todo) this.matches.set(g, "pending");
    void (async () => {
      for (const game of todo) {
        try {
          const found = await this.searchCategories(game);
          this.matches.set(game, { matches: found.slice(0, MATCHES_KEPT), at: this.now(), failed: false });
        } catch (err) {
          this.matches.set(game, { matches: [], at: this.now(), failed: true });
          this.log.debug("category search for an AP game failed", { game, error: String(err) });
        }
      }
    })();
  }
}
