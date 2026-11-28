import { Emitter } from "../emitter.ts";
import type { Mode, Profile } from "../profiles/profile.ts";
import type { SlotStatus } from "../session/profile-session.ts";
import type { SessionManager } from "../session/manager.ts";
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
}

export interface LegendSlot extends SlotStatus {
  color: string;
}

export interface Snapshot {
  config: OverlayConfig;
  slots: LegendSlot[];
  events: NormalisedEvent[]; // oldest first
}

/** One SSE message: `type` is the SSE event name. */
export type FeedMessage =
  | { type: "snapshot"; data: Snapshot }
  | { type: "event"; data: NormalisedEvent }
  | { type: "config"; data: OverlayConfig }
  | { type: "status"; data: { slots: LegendSlot[] } };

export interface ProfileSource {
  get(slug: string): Profile | undefined;
}

export function overlayConfig(p: Profile): OverlayConfig {
  return { slug: p.slug, name: p.name, mode: p.mode, fontSize: p.fontSize, maxEntries: p.maxEntries };
}

export interface Subscriber {
  send(msg: FeedMessage): void;
  /** The profile was deleted; end the stream. */
  close(): void;
}

/**
 * Per-profile recent history and fan-out to overlay subscribers. Assigns event ids.
 * History is in memory for now; milestone 5 persists it to SQLite.
 */
export class FeedHub extends Emitter<{ event: { slug: string; event: NormalisedEvent } }> {
  private readonly history = new Map<string, NormalisedEvent[]>();
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private nextId = 1;

  constructor(
    private readonly manager: SessionManager,
    private readonly profiles: ProfileSource,
    private readonly historySize = 200,
  ) {
    super();
    manager.on("event", ({ slug, event }) => {
      const ev: NormalisedEvent = { id: this.nextId++, ...event };
      const list = this.history.get(slug) ?? [];
      list.push(ev);
      if (list.length > this.historySize) list.splice(0, list.length - this.historySize);
      this.history.set(slug, list);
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
    const snapshot = this.snapshot(slug);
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

  snapshot(slug: string): Snapshot | null {
    const profile = this.profiles.get(slug);
    if (!profile) return null;
    return { config: overlayConfig(profile), slots: this.legend(slug), events: [...(this.history.get(slug) ?? [])] };
  }

  /** Call after a profile's display settings (name, mode, font size, max entries) change. */
  configChanged(profile: Profile) {
    this.broadcast(profile.slug, { type: "config", data: overlayConfig(profile) });
  }

  /** Call after a profile is deleted: drops its history and ends its streams. */
  removeProfile(slug: string) {
    this.history.delete(slug);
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
    for (const sub of this.subscribers.get(slug) ?? []) sub.send(msg);
  }
}
