import type { FeedHub } from "../feed/hub.ts";
import type { Logger } from "../log.ts";
import { parseRoomUrl, type RoomRef } from "../profiles/profile.ts";
import type { ProfileStore } from "../profiles/store.ts";
import type { SessionManager } from "../session/manager.ts";
import { roomStatus, staticTracker, tracker, WebHostError } from "../webhost/client.ts";

/**
 * Checks done/total and games finished. `scope`: "room" = every player slot on our team, "mine" = only
 * the profile's own slots (no room URL, and other players in the room), null = checks unknown.
 */
export interface ProgressView {
  checksDone: number;
  checksTotal: number;
  gamesDone: number;
  gamesTotal: number;
  scope: "room" | "mine" | null;
}

interface State {
  checked: Map<number, Set<number>>; // slot -> checked location ids (union of every source)
  slotTotals: Map<number, number>; // own slots, from Connected
  webTotals: Map<number, number> | null; // every player on our team, from the WebHost static tracker
  games: { done: number; total: number; team: number };
  seed: string | null;
  trackerId: string | null;
  lastWebError: string | null;
  catchUpUntil: number; // until then, complete worlds are reported to the session as released (see CATCH_UP_MS)
}

const POLL_MS = 60_000; // the tracker API caches for 60 s, so polling faster gains nothing
const THROTTLE_MS = 250;
// After a (re)connect, worlds with every location checked count as released: a release while we weren't
// connected leaves no other trace. Long enough for the tracker API's 60 s cache to catch up.
const CATCH_UP_MS = 150_000;

const fresh = (): State => ({
  checked: new Map(),
  slotTotals: new Map(),
  webTotals: null,
  games: { done: 0, total: 0, team: 0 },
  seed: null,
  trackerId: null,
  lastWebError: null,
  catchUpUntil: 0,
});

export function computeProgress(s: State): ProgressView {
  const games = { gamesDone: s.games.done, gamesTotal: s.games.total };
  const count = (totals: Map<number, number>) => {
    let done = 0;
    let total = 0;
    for (const [slot, t] of totals) {
      total += t;
      done += Math.min(t, s.checked.get(slot)?.size ?? 0);
    }
    return { checksDone: done, checksTotal: total };
  };
  if (s.webTotals) return { ...count(s.webTotals), ...games, scope: "room" };
  if (s.slotTotals.size) {
    // Own slots only; that's the whole room when they're every player slot (solo play).
    const whole = s.games.total > 0 && s.slotTotals.size >= s.games.total;
    return { ...count(s.slotTotals), ...games, scope: whole ? "room" : "mine" };
  }
  return { checksDone: 0, checksTotal: 0, ...games, scope: null };
}

/** Keeps each enabled profile's progress from session events and (with a room URL) the WebHost tracker API. */
export class ProgressService {
  private readonly states = new Map<string, State>();
  private readonly lastSent = new Map<string, string>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly profiles: ProfileStore,
    private readonly manager: SessionManager,
    private readonly hub: FeedHub,
    private readonly log: Logger,
    pollMs = POLL_MS,
    private readonly catchUpMs = CATCH_UP_MS,
  ) {
    manager.on("started", ({ slug }) => {
      this.states.set(slug, { ...fresh(), catchUpUntil: Date.now() + this.catchUpMs });
      this.changed(slug);
      void this.poll(slug);
    });
    manager.on("locations", ({ slug, slot, checked, total }) => {
      const s = this.state(slug);
      const set = s.checked.get(slot) ?? new Set<number>();
      for (const loc of checked) set.add(loc);
      s.checked.set(slot, set);
      if (total !== undefined) {
        // From Connected, i.e. a (re)connect: catch up on this slot now and on the next tracker polls.
        s.slotTotals.set(slot, total);
        s.catchUpUntil = Date.now() + this.catchUpMs;
        if (total > 0 && set.size >= total) this.manager.slotsComplete(slug, [slot]);
      }
      this.changed(slug);
    });
    manager.on("games", ({ slug, done, total, team }) => {
      this.state(slug).games = { done, total, team };
      this.changed(slug);
    });
    manager.on("room", ({ slug, seedName }) => {
      const s = this.state(slug);
      if (s.seed !== null && s.seed !== seedName) {
        // A new multiworld behind the same profile: nothing carries over.
        const next = fresh();
        next.games = s.games;
        this.states.set(slug, next);
        next.seed = seedName;
        next.catchUpUntil = Date.now() + this.catchUpMs;
        this.changed(slug);
        void this.poll(slug);
        return;
      }
      s.seed = seedName;
    });
    this.timer = setInterval(() => {
      for (const p of this.profiles.list()) if (p.enabled && p.roomUrl) void this.poll(p.slug);
    }, pollMs);
    hub.setProgressSource((slug) => this.view(slug));
  }

  view(slug: string): ProgressView {
    return computeProgress(this.state(slug));
  }

  stop() {
    clearInterval(this.timer);
    for (const t of this.pending.values()) clearTimeout(t);
  }

  /** Fetches totals (once per tracker) and checked lists from the WebHost, if the profile has a room URL. */
  async poll(slug: string): Promise<void> {
    const p = this.profiles.get(slug);
    const room: RoomRef | null = p?.enabled && p.roomUrl ? parseRoomUrl(p.roomUrl) : null;
    if (!room) return;
    const s = this.state(slug);
    try {
      s.trackerId ??= (await roomStatus(room)).tracker;
      const id = s.trackerId;
      if (!s.webTotals) {
        const st = await staticTracker(room, id);
        const team = s.games.team;
        s.webTotals = new Map(
          st.player_locations_total.filter((e) => e.team === team).map((e) => [e.player, e.total_locations]),
        );
      }
      const t = await tracker(room, id);
      for (const e of t.player_checks_done) {
        if (e.team !== s.games.team) continue;
        const set = s.checked.get(e.player) ?? new Set<number>();
        for (const loc of e.locations) set.add(loc);
        s.checked.set(e.player, set);
      }
      if (this.states.get(slug) === s) {
        s.lastWebError = null;
        this.changed(slug);
        if (Date.now() <= s.catchUpUntil) {
          const complete = [...s.webTotals].filter(([slot, n]) => n > 0 && (s.checked.get(slot)?.size ?? 0) >= n).map(([slot]) => slot);
          if (complete.length) this.manager.slotsComplete(slug, complete);
        }
      }
    } catch (err) {
      const msg = err instanceof WebHostError ? err.message : String(err);
      if (msg !== s.lastWebError) this.log.warn("tracker API request failed", { slug, error: msg });
      s.lastWebError = msg;
    }
  }

  private state(slug: string): State {
    let s = this.states.get(slug);
    if (!s) this.states.set(slug, (s = fresh()));
    return s;
  }

  /** Pushes the new numbers to overlays, at most every THROTTLE_MS (a release is hundreds of checks). */
  private changed(slug: string) {
    if (this.pending.has(slug)) return;
    this.pending.set(
      slug,
      setTimeout(() => {
        this.pending.delete(slug);
        const view = this.view(slug);
        const key = JSON.stringify(view);
        if (key === this.lastSent.get(slug)) return;
        this.lastSent.set(slug, key);
        this.hub.progressChanged(slug, view);
      }, THROTTLE_MS),
    );
  }
}
