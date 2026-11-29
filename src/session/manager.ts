import { NameCache } from "../ap/names.ts";
import type { ConnectionTiming } from "../ap/slot-connection.ts";
import { Emitter } from "../emitter.ts";
import type { TimedEvent } from "../feed/normalise.ts";
import type { Logger } from "../log.ts";
import type { Profile } from "../profiles/profile.ts";
import { ProfileSession, type SessionEvents, type SlotStatus } from "./profile-session.ts";

type ManagerEvents = {
  event: { slug: string; event: TimedEvent };
  status: { slug: string; slots: SlotStatus[] };
  room: { slug: string; seedName: string };
  goal: { slug: string } & SessionEvents["goal"];
  teamDone: { slug: string } & SessionEvents["teamDone"];
  countdownEnd: { slug: string } & SessionEvents["countdownEnd"];
  locations: { slug: string } & SessionEvents["locations"];
  games: { slug: string } & SessionEvents["games"];
  /** A new session started for the profile (first start, or a restart after its connection settings changed). */
  started: { slug: string };
};

export interface ManagerOptions {
  log: Logger;
  cache?: NameCache;
  timing?: ConnectionTiming;
  dedupeWindowMs?: number;
}

/** Fields whose change requires reconnecting. Mode and display options apply live. */
export function needsReconnect(a: Profile, b: Profile): boolean {
  return (
    a.server !== b.server ||
    a.password !== b.password ||
    a.roomUrl !== b.roomUrl ||
    JSON.stringify(a.slots) !== JSON.stringify(b.slots)
  );
}

/** Keeps one ProfileSession per enabled profile. */
export class SessionManager extends Emitter<ManagerEvents> {
  private readonly sessions = new Map<string, { session: ProfileSession; unsubscribe: () => void }>();
  private readonly cache: NameCache;

  constructor(private readonly opts: ManagerOptions) {
    super();
    this.cache = opts.cache ?? new NameCache();
  }

  /** Starts (or restarts) the session for a profile; stops it if the profile is disabled. */
  apply(profile: Profile) {
    const current = this.sessions.get(profile.slug);
    if (!profile.enabled) {
      this.stop(profile.slug);
      return;
    }
    if (current && !needsReconnect(current.session.profile, profile)) return;
    this.stop(profile.slug);

    const session = new ProfileSession(profile, {
      cache: this.cache,
      log: this.opts.log.child(profile.slug),
      timing: this.opts.timing,
      dedupeWindowMs: this.opts.dedupeWindowMs,
    });
    const offEvent = session.on("event", (event) => this.emit("event", { slug: profile.slug, event }));
    const offStatus = session.on("status", (slots) => this.emit("status", { slug: profile.slug, slots }));
    const offRoom = session.on("room", ({ seedName }) => this.emit("room", { slug: profile.slug, seedName }));
    const offGoal = session.on("goal", (g) => this.emit("goal", { slug: profile.slug, ...g }));
    const offTeam = session.on("teamDone", (d) => this.emit("teamDone", { slug: profile.slug, ...d }));
    const offCountdown = session.on("countdownEnd", (c) => this.emit("countdownEnd", { slug: profile.slug, ...c }));
    const offLoc = session.on("locations", (l) => this.emit("locations", { slug: profile.slug, ...l }));
    const offGames = session.on("games", (g) => this.emit("games", { slug: profile.slug, ...g }));
    this.sessions.set(profile.slug, {
      session,
      unsubscribe: () => (offEvent(), offStatus(), offRoom(), offGoal(), offTeam(), offCountdown(), offLoc(), offGames()),
    });
    this.emit("started", { slug: profile.slug });
    session.start();
  }

  stop(slug: string) {
    const entry = this.sessions.get(slug);
    if (!entry) return;
    this.sessions.delete(slug);
    entry.session.stop();
    entry.unsubscribe();
    this.emit("status", { slug, slots: [] });
  }

  stopAll() {
    for (const slug of [...this.sessions.keys()]) this.stop(slug);
  }

  /** Catch-up after a (re)connect: these player slots have every location checked (see ProfileSession.slotsComplete). */
  slotsComplete(slug: string, slotIds: number[]) {
    this.sessions.get(slug)?.session.slotsComplete(slotIds);
  }

  /** Known goal state for a profile's running session (empty when not running). */
  goalState(slug: string): { goaledSlots: string[]; teamDone: boolean } {
    return this.sessions.get(slug)?.session.goalState() ?? { goaledSlots: [], teamDone: false };
  }

  /** Games of my slots across all running sessions, sorted (for Twitch category suggestions). */
  myGames(): string[] {
    const games = new Set<string>();
    for (const { session } of this.sessions.values()) for (const g of session.room.myGames()) games.add(g);
    return [...games].sort((a, b) => a.localeCompare(b));
  }

  statuses(slug: string): SlotStatus[] {
    return this.sessions.get(slug)?.session.statuses() ?? [];
  }
}
