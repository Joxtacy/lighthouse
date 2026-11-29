import { Emitter } from "../emitter.ts";
import { ACTIVE_SLUG, PROFILE_DEFAULTS, PROGRESS_COLOR_DEFAULT, TIMER_COLOR_DEFAULTS, type Mode, type Profile, type TimerColors } from "../profiles/profile.ts";
import type { TimerView } from "../timer/service.ts";
import type { ProgressView } from "../progress/service.ts";
import type { SlotStatus } from "../session/profile-session.ts";
import type { Logger } from "../log.ts";
import type { SessionManager } from "../session/manager.ts";
import type { EventStore } from "./event-store.ts";
import type { NormalisedEvent } from "./normalise.ts";

/** Marker colours for my slots, in profile order (from the prototype). */
export const MARKERS = ["#e2cd96", "#7fc1c6", "#b9d48a", "#d9a0a8", "#c3a6e0"];

/** What the overlay may know about a profile. No server address, no password. */
export interface OverlayConfig {
  slug: string;
  name: string;
  mode: Mode;
  fontSize: number;
  maxEntries: number;
  timerColors: TimerColors;
  progressColor: string;
}

export interface LegendSlot extends SlotStatus {
  color: string;
}

export interface Snapshot {
  config: OverlayConfig;
  slots: LegendSlot[];
  events: NormalisedEvent[]; // oldest first; empty for subscribers that asked for no events
  timer: TimerView | null;
  progress: ProgressView | null;
  serverTime: number; // ms; lets the overlay correct for clock offset
}

/** One SSE message: `type` is the SSE event name. */
export type FeedMessage =
  | { type: "snapshot"; data: Snapshot }
  | { type: "event"; data: NormalisedEvent }
  | { type: "config"; data: OverlayConfig }
  | { type: "status"; data: { slots: LegendSlot[] } }
  | { type: "timer"; data: TimerView }
  | { type: "progress"; data: ProgressView };

export interface ProfileSource {
  get(slug: string): Profile | undefined;
}

export function overlayConfig(p: Profile): OverlayConfig {
  return { slug: p.slug, name: p.name, mode: p.mode, fontSize: p.fontSize, maxEntries: p.maxEntries, timerColors: p.timerColors,
    progressColor: p.progressColor };
}

export interface Subscriber {
  /** false: no feed history in the snapshot and no `event` messages (the timer overlay). Default true. */
  events?: boolean;
  send(msg: FeedMessage): void;
  /** The profile was deleted; end the stream. */
  close(): void;
}

/**
 * Stores each profile's events (the store assigns ids and keeps recent history) and fans them out
 * to overlay subscribers.
 */
export class FeedHub extends Emitter<{ event: { slug: string; event: NormalisedEvent } }> {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private timerSource: (slug: string) => TimerView | null = () => null;
  private progressSource: (slug: string) => ProgressView | null = () => null;

  constructor(
    private readonly manager: SessionManager,
    private readonly profiles: ProfileSource,
    private readonly events: EventStore,
    private readonly log: Logger,
  ) {
    super();
    manager.on("event", ({ slug, event }) => {
      let ev: NormalisedEvent | null;
      try {
        ev = this.events.add(slug, event);
        if (!ev) return; // profile deleted meanwhile
      } catch (err) {
        // Still show it live; it just won't be in the history. id 0 = not stored.
        this.log.error("could not store event", { slug, error: String(err) });
        ev = { id: 0, ...event };
      }
      this.emit("event", { slug, event: ev });
      this.broadcast(slug, { type: "event", data: ev });
    });
    manager.on("status", ({ slug }) => this.statusChanged(slug));
  }

  /** Pushes the current legend; also call when a profile's slot list changes. */
  statusChanged(slug: string) {
    this.broadcast(slug, { type: "status", data: { slots: this.legend(slug) } });
  }

  /** Sends a snapshot, then live messages. Returns null for an unknown profile, else an unsubscribe function. */
  subscribe(slug: string, sub: Subscriber): (() => void) | null {
    const snapshot = this.snapshot(slug, sub.events !== false);
    if (!snapshot) return null;
    sub.send({ type: "snapshot", data: snapshot });
    const set = this.subscribers.get(slug) ?? new Set();
    set.add(sub);
    this.subscribers.set(slug, set);
    return () => {
      set.delete(sub);
      if (!set.size && this.subscribers.get(slug) === set) this.subscribers.delete(slug);
    };
  }

  snapshot(slug: string, withEvents = true): Snapshot | null {
    const profile = this.profiles.get(slug);
    if (!profile) return null;
    return {
      config: overlayConfig(profile),
      slots: this.legend(slug),
      events: withEvents ? this.events.recent(slug) : [],
      timer: this.timerSource(slug),
      progress: this.progressSource(slug),
      serverTime: Date.now(),
    };
  }

  /** What the `active` overlays get when no profile is active: nothing to show. */
  emptySnapshot(): Snapshot {
    return {
      config: {
        slug: ACTIVE_SLUG,
        name: "",
        mode: PROFILE_DEFAULTS.mode,
        fontSize: PROFILE_DEFAULTS.fontSize,
        maxEntries: PROFILE_DEFAULTS.maxEntries,
        timerColors: { ...TIMER_COLOR_DEFAULTS },
        progressColor: PROGRESS_COLOR_DEFAULT,
      },
      slots: [],
      events: [],
      timer: null,
      progress: null,
      serverTime: Date.now(),
    };
  }

  setTimerSource(fn: (slug: string) => TimerView | null) {
    this.timerSource = fn;
  }

  timerChanged(slug: string, timer: TimerView) {
    this.broadcast(slug, { type: "timer", data: timer });
  }

  setProgressSource(fn: (slug: string) => ProgressView | null) {
    this.progressSource = fn;
  }

  progressChanged(slug: string, progress: ProgressView) {
    this.broadcast(slug, { type: "progress", data: progress });
  }

  /** Call after a profile's display settings (name, mode, font size, max entries) change. */
  configChanged(profile: Profile) {
    this.broadcast(profile.slug, { type: "config", data: overlayConfig(profile) });
  }

  /** Deletes a profile's history and sends open overlays a fresh (empty) snapshot. */
  clearHistory(slug: string) {
    this.events.clear(slug);
    for (const sub of this.subscribers.get(slug) ?? []) {
      const snapshot = this.snapshot(slug, sub.events !== false);
      if (snapshot) sub.send({ type: "snapshot", data: snapshot });
    }
  }

  /** Call after a profile is deleted (its events go with it, ON DELETE CASCADE): ends its streams. */
  removeProfile(slug: string) {
    const subs = this.subscribers.get(slug);
    this.subscribers.delete(slug);
    for (const sub of subs ?? []) sub.close();
  }

  subscriberCount(slug: string): number {
    return this.subscribers.get(slug)?.size ?? 0;
  }

  /** Slots in profile order with marker colours; "stopped" for slots without a running session. */
  legend(slug: string): LegendSlot[] {
    const profile = this.profiles.get(slug);
    if (!profile) return [];
    const live = new Map(this.manager.statuses(slug).map((s) => [s.name, s]));
    return profile.slots.map((name, i) => ({
      ...(live.get(name) ?? { name, state: "stopped" as const, slot: null }),
      color: MARKERS[i % MARKERS.length]!,
    }));
  }

  private broadcast(slug: string, msg: FeedMessage) {
    for (const sub of this.subscribers.get(slug) ?? []) {
      if (msg.type === "event" && sub.events === false) continue;
      sub.send(msg);
    }
  }
}
