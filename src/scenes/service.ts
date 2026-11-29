import type { Logger } from "../log.ts";
import type { ObsClient, ObsState } from "../obs/client.ts";
import { ValidationError } from "../profiles/profile.ts";
import { NotFoundError } from "../profiles/service.ts";
import type { Category } from "../twitch/api.ts";
import { NotLinkedError, type TwitchAuth, type TwitchStatus } from "../twitch/auth.ts";
import type { GameCategory, SceneMapping, SceneStore, SceneTarget } from "./store.ts";

/** The request makes sense, but not now (409). The message is safe to show. */
export class ConflictError extends Error {}

/** One of the active profile's slots, in profile order. `game` is null until a connection has reported it. */
export interface ActiveSlot {
  slot: number; // 1-based
  name: string;
  game: string | null;
}

/** The active profile's slots, and a signal when they (or which profile is active) may have changed. */
export interface ActiveGames {
  slots(): ActiveSlot[];
  onChange(fn: () => void): () => void;
}

/** The last attempt to set the category. `game`: the AP game it came from, for a slot scene. */
export interface LastChange {
  at: number;
  scene: string;
  category: Category;
  game?: string;
  ok: boolean;
  error?: string;
}

export interface SceneView {
  name: string;
  /** On program in OBS right now. */
  current: boolean;
  /** Reported by OBS right now. False for a mapping whose scene OBS doesn't have (or while OBS is off). */
  live: boolean;
  kind: "none" | "category" | "slot";
  /** kind "slot": which of my slots (1-based). */
  slot: number | null;
  /** kind "slot": that slot's game in the active profile, when known. */
  game: string | null;
  /** The fixed category, or the one the slot's game resolves to (null when unknown). */
  category: Category | null;
  /** For an unmapped scene whose name contains one of my AP games: that game's best Twitch match. */
  suggestion: { game: string; category: Category } | null;
}

/** One of the active profile's slots with its game and that game's Twitch category. */
export interface GameView {
  slot: number;
  slotName: string;
  game: string | null;
  category: Category | null;
  /** false: Twitch's best match, used but not checked yet. */
  confirmed: boolean;
  /** Twitch's search results for the game, best first (for the picker). */
  matches: Category[];
}

/** Everything the admin page shows. No tokens. */
export interface ScenesView {
  obs: { state: ObsState["state"] | "not-configured"; currentScene: string | null };
  twitch: TwitchStatus | { state: "not-configured" };
  auto: boolean;
  lastChange: LastChange | null;
  scenes: SceneView[];
  games: GameView[];
}

export interface SceneServiceOptions {
  /** How long a scene must stay on program before its category is sent. */
  debounceMs?: number;
  now?: () => number;
}

const MATCHES_KEPT = 5;
const SEARCH_RETRY_MS = 5 * 60_000;
const SCENE_NAME_MAX = 256;
const GAME_NAME_MAX = 200;
const SLOT_MAX = 16;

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

/** `{ slot: N }` for "the game of my slot N", otherwise a category. */
export function parseTarget(input: unknown): SceneTarget {
  if (typeof input === "object" && input !== null && !Array.isArray(input) && "slot" in input) {
    const slot = (input as { slot: unknown }).slot;
    if (typeof slot !== "number" || !Number.isInteger(slot) || slot < 1 || slot > SLOT_MAX) {
      throw new ValidationError(`slot must be a whole number from 1 to ${SLOT_MAX}`);
    }
    return { kind: "slot", slot };
  }
  return { kind: "category", category: parseCategory(input) };
}

function checkName(what: string, name: string, max: number) {
  if (!name || name.length > max) throw new ValidationError(`${what} must be 1 to ${max} characters`);
}

const describe = (t: SceneTarget) => (t.kind === "slot" ? `game of slot ${t.slot}` : t.category.name);

/** What a scene resolves to right now, or why it doesn't. */
type Resolved = { category: Category; game?: string } | { reason: string };

/**
 * Twitch category per OBS scene: when a mapped scene has been on program for a moment, set the channel's
 * category. A scene maps to a fixed category, or to the game of one of my slots in the active profile (whose
 * category is remembered per game). Unmapped scenes leave it alone. Works whether or not OBS is streaming.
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
    private readonly active: ActiveGames,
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
    // Another profile made active, or its slots connected (games now known): a slot scene may mean another game.
    this.offs.push(active.onChange(() => this.recheckSlotScene()));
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
    const slots = this.active.slots();
    const gameNames = [...new Set(slots.map((s) => s.game).filter((g): g is string => g !== null))];
    this.searchMissing(gameNames);
    const mappings = new Map(this.store.list().map((m) => [m.scene, m]));
    const liveNames = online ? obs!.scenes : [];
    const sceneView = (name: string, live: boolean): SceneView => {
      const m = mappings.get(name);
      let suggestion: SceneView["suggestion"] = null;
      if (!m && live) {
        const game = gameInSceneName(name, gameNames);
        const best = game ? (this.store.game(game)?.category ?? this.cachedMatches(game)[0]) : undefined;
        if (game && best) suggestion = { game, category: best };
      }
      const base = { name, current: name === current, live, suggestion };
      if (!m) return { ...base, kind: "none", slot: null, game: null, category: null };
      if (m.kind === "category") return { ...base, kind: "category", slot: null, game: null, category: m.category };
      const game = slots[m.slot - 1]?.game ?? null;
      return { ...base, kind: "slot", slot: m.slot, game, category: game ? (this.store.game(game)?.category ?? null) : null };
    };
    const scenes = [
      ...liveNames.map((n) => sceneView(n, true)),
      ...[...mappings.keys()].filter((n) => !liveNames.includes(n)).map((n) => sceneView(n, false)),
    ];
    const games = slots.map((s): GameView => {
      const remembered = s.game ? this.store.game(s.game) : null;
      return {
        slot: s.slot,
        slotName: s.name,
        game: s.game,
        category: remembered?.category ?? null,
        confirmed: remembered?.confirmed ?? false,
        matches: s.game ? this.cachedMatches(s.game) : [],
      };
    });
    return {
      obs: { state: obs ? obs.state.state : "not-configured", currentScene: current },
      twitch: this.twitch ? this.twitch.status() : { state: "not-configured" },
      auto: this.store.auto,
      lastChange: this.lastChange,
      scenes,
      games,
    };
  }

  setMapping(scene: string, input: unknown): SceneMapping {
    checkName("scene name", scene, SCENE_NAME_MAX);
    const mapping = this.store.set(scene, parseTarget(input));
    this.log.info("scene mapped", { scene, to: describe(mapping) });
    if (scene === this.obs?.currentScene && this.store.auto) this.enqueue(scene, false).catch(() => {});
    return mapping;
  }

  deleteMapping(scene: string) {
    if (!this.store.delete(scene)) throw new NotFoundError(`scene "${scene}" has no category`);
    this.log.info("scene unmapped", { scene });
  }

  /** Remembers (and confirms) an AP game's Twitch category. Applied at once if a slot scene on program shows that game. */
  setGameCategory(game: string, input: unknown): GameCategory {
    checkName("game name", game, GAME_NAME_MAX);
    const remembered = this.store.setGame(game, parseCategory(input), true);
    this.log.info("game category set", { game, category: remembered.category.name });
    this.recheckSlotScene();
    return remembered;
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

  /** The current scene again, if it's a slot scene (its game may have changed or become known). */
  private recheckSlotScene() {
    const scene = this.obs?.currentScene;
    if (!scene || this.debounce || this.store.get(scene)?.kind !== "slot") return; // a pending change covers it
    this.enqueue(scene, false).catch(() => {});
  }

  /** Queues a category change. `force` (Apply now): send even if it's the last one sent, or auto is off; throws on failure. */
  private enqueue(scene: string, force: boolean): Promise<void> {
    const run = this.queue.then(() => this.apply(scene, force));
    this.queue = run.catch(() => {});
    return run;
  }

  private async resolve(mapping: SceneMapping): Promise<Resolved> {
    if (mapping.kind === "category") return { category: mapping.category };
    const slot = this.active.slots()[mapping.slot - 1];
    if (!slot) return { reason: `the active profile has no slot ${mapping.slot}` };
    if (!slot.game) return { reason: `the game of slot ${mapping.slot} (${slot.name}) isn't known yet` };
    const category = await this.categoryForGame(slot.game);
    return category ? { category, game: slot.game } : { reason: `no Twitch category found for ${slot.game}` };
  }

  /** The remembered category, or (the first time) Twitch's best match, remembered as unconfirmed. */
  private async categoryForGame(game: string): Promise<Category | null> {
    const remembered = this.store.game(game);
    if (remembered) return remembered.category;
    if (!this.twitch?.linked) return null;
    try {
      const best = (await this.matchesFor(game))[0];
      return best ? this.guess(game, best) : null;
    } catch (err) {
      this.log.warn("category search for an AP game failed", { game, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  private guess(game: string, best: Category): Category {
    if (this.store.game(game)) return this.store.game(game)!.category; // decided meanwhile
    this.store.setGame(game, best, false);
    this.log.info("game category guessed from Twitch's best match (confirm it in the admin page)", { game, category: best.name });
    return best;
  }

  private async apply(scene: string, force: boolean): Promise<void> {
    if (!force && !this.store.auto) return;
    const mapping = this.store.get(scene);
    if (!mapping) return; // unmapped: leave the category alone
    const resolved = await this.resolve(mapping);
    if ("reason" in resolved) {
      this.log.debug("category left alone", { scene, reason: resolved.reason });
      if (force) throw new ConflictError(`scene "${scene}": ${resolved.reason}`);
      return;
    }
    const { category, game } = resolved;
    if (!force && category.id === this.lastSetId) return;
    const record = (ok: boolean, error?: string) => {
      this.lastChange = { at: this.now(), scene, category, ...(game ? { game } : {}), ok, ...(error ? { error } : {}) };
    };
    if (!this.twitch) {
      record(false, "Twitch isn't configured (TWITCH_CLIENT_ID)");
      if (force) throw new ConflictError(this.lastChange!.error);
      return;
    }
    try {
      await this.twitch.withToken((token, userId) => this.twitch!.api.setCategory(token, userId, category.id));
      this.lastSetId = category.id;
      record(true);
      this.log.info("Twitch category set", { scene, category: category.name, ...(game ? { game } : {}) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The channel's category is unknown now (a timed-out request may still have gone through), so the
      // next mapped scene is sent even if it matches the last success.
      this.lastSetId = null;
      record(false, message);
      this.log.warn("could not set the Twitch category", { scene, category: category.name, error: message });
      if (force) throw err;
    }
  }

  // ---------- Twitch search results per AP game ----------

  private cachedMatches(game: string): Category[] {
    const m = this.matches.get(game);
    return m && m !== "pending" ? m.matches : [];
  }

  /** Search results for a game: cached, or searched now. Throws TwitchError / NotLinkedError. */
  private async matchesFor(game: string): Promise<Category[]> {
    const m = this.matches.get(game);
    if (m && m !== "pending" && !m.failed) return m.matches;
    const found = (await this.searchCategories(game)).slice(0, MATCHES_KEPT);
    this.matches.set(game, { matches: found, at: this.now(), failed: false });
    return found;
  }

  /**
   * Searches Twitch for AP games not looked up yet, one at a time, in the background. A game with no
   * remembered category gets the best match as an unconfirmed guess, so the admin page shows it early.
   */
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
          const found = (await this.searchCategories(game)).slice(0, MATCHES_KEPT);
          this.matches.set(game, { matches: found, at: this.now(), failed: false });
          if (found[0] && !this.store.game(game)) this.guess(game, found[0]);
        } catch (err) {
          this.matches.set(game, { matches: [], at: this.now(), failed: true });
          this.log.debug("category search for an AP game failed", { game, error: String(err) });
        }
      }
    })();
  }
}
