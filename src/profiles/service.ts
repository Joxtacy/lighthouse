import { overlayConfig, type FeedHub, type LegendSlot } from "../feed/hub.ts";
import type { Logger } from "../log.ts";
import type { SessionManager } from "../session/manager.ts";
import { parseProfile, ValidationError, type Mode, type Profile } from "./profile.ts";
import type { ProfileStore, StoredProfile } from "./store.ts";
import type { Run } from "../timer/runs.ts";
import type { TimerService, TimerView } from "../timer/service.ts";
import type { ProgressService, ProgressView } from "../progress/service.ts";
import { wakeRoom } from "../webhost/client.ts";
import { parseRoomUrl } from "./profile.ts";

export class NotFoundError extends Error {}

/** A profile as the admin UI sees it. The password is only included where asked for. */
export interface AdminProfile extends Omit<StoredProfile, "password"> {
  password?: string;
  hasPassword: boolean;
  overlayPath: string;
  timerOverlayPath: string;
  progressOverlayPath: string;
  slotStatus: LegendSlot[];
  timer: TimerView;
  runs: Run[]; // past runs, newest first
  progress: ProgressView;
}

/**
 * Profile operations: the store is the source of truth; every change is applied to the running
 * sessions and pushed to open overlays.
 */
export class ProfileService {
  constructor(
    private readonly store: ProfileStore,
    private readonly manager: SessionManager,
    private readonly hub: FeedHub,
    private readonly timers: TimerService,
    private readonly progress: ProgressService,
    private readonly log: Logger,
  ) {
    manager.on("room", ({ slug, seedName }) => this.roomSeen(slug, seedName));
  }

  /**
   * A profile reused for a new multiworld shouldn't start with the previous one's feed or finished
   * time: when the room's seed_name differs from the one stored, clear the history and reset a finished
   * timer (its result is kept as a run). The first seed seen for a profile changes nothing (the existing
   * history can't be attributed).
   */
  private roomSeen(slug: string, seedName: string) {
    const p = this.store.get(slug);
    if (!p || p.seedName === seedName) return;
    if (p.seedName !== null) {
      this.hub.clearHistory(slug);
      this.log.info("new multiworld, history cleared", { slug, seedName });
      this.timers.newMultiworld(slug);
    }
    this.store.setSeedName(slug, seedName);
  }

  /** Starts sessions for all enabled profiles. */
  startAll() {
    for (const p of this.store.list()) this.manager.apply(p);
  }

  list(): AdminProfile[] {
    return this.store.list().map((p) => this.view(p, false));
  }

  get(slug: string, withPassword = false): AdminProfile {
    return this.view(this.require(slug), withPassword);
  }

  /** Throws ValidationError or SlugTakenError. */
  create(input: unknown): AdminProfile {
    const profile = this.store.create(parseProfile(input));
    this.log.info("profile created", { slug: profile.slug });
    this.manager.apply(profile);
    return this.view(profile, false);
  }

  /**
   * Replaces a profile's settings. The slug can't change (overlay URLs depend on it).
   * An omitted password keeps the current one. Reconnects only if server, password or slots changed.
   */
  update(slug: string, input: unknown): AdminProfile {
    const current = this.require(slug);
    if (typeof input !== "object" || input === null || Array.isArray(input)) throw new ValidationError("profile must be an object");
    const body = input as Record<string, unknown>;
    if (body.slug !== undefined && body.slug !== slug) throw new ValidationError("slug can't be changed");
    const { createdAt: _c, updatedAt: _u, ...base } = current;
    // Timer colours may be sent partially; the rest keep their current values.
    const timerColors =
      typeof body.timerColors === "object" && body.timerColors !== null && !Array.isArray(body.timerColors)
        ? { ...current.timerColors, ...body.timerColors }
        : (body.timerColors ?? current.timerColors);
    const next = parseProfile({ ...base, ...body, slug, password: body.password ?? current.password, timerColors });
    return this.save(current, next);
  }

  setEnabled(slug: string, enabled: boolean): AdminProfile {
    const current = this.require(slug);
    return this.save(current, { ...current, enabled });
  }

  /** "toggle" switches between "all" and "mine". The new mode reaches open overlays immediately. */
  setMode(slug: string, mode: Mode | "toggle"): AdminProfile {
    const current = this.require(slug);
    const next: Mode = mode === "toggle" ? (current.mode === "all" ? "mine" : "all") : mode;
    return this.save(current, { ...current, mode: next });
  }

  /** Requests the room page, which starts a sleeping WebHost room. Throws WebHostError. */
  async wakeRoom(slug: string): Promise<void> {
    const p = this.require(slug);
    const room = p.roomUrl ? parseRoomUrl(p.roomUrl) : null;
    if (!room) throw new ValidationError("this profile has no room URL");
    await wakeRoom(room);
    this.log.info("room woken", { slug });
  }

  delete(slug: string) {
    if (!this.store.delete(slug)) throw new NotFoundError(`no profile "${slug}"`);
    this.manager.stop(slug);
    this.hub.removeProfile(slug);
    this.log.info("profile deleted", { slug });
  }

  private save(current: StoredProfile, next: Profile): AdminProfile {
    const saved = this.store.update(next);
    if (!saved) throw new NotFoundError(`no profile "${current.slug}"`);
    this.manager.apply(saved);
    if (JSON.stringify(overlayConfig(current)) !== JSON.stringify(overlayConfig(saved))) this.hub.configChanged(saved);
    if (JSON.stringify(current.slots) !== JSON.stringify(saved.slots)) this.hub.statusChanged(saved.slug);
    this.log.info("profile updated", { slug: saved.slug });
    return this.view(saved, false);
  }

  private require(slug: string): StoredProfile {
    const p = this.store.get(slug);
    if (!p) throw new NotFoundError(`no profile "${slug}"`);
    return p;
  }

  private view(p: StoredProfile, withPassword: boolean): AdminProfile {
    const { password, ...rest } = p;
    return {
      ...rest,
      ...(withPassword ? { password } : {}),
      hasPassword: password !== "",
      overlayPath: `/overlay/${p.slug}`,
      timerOverlayPath: `/overlay/${p.slug}/timer`,
      progressOverlayPath: `/overlay/${p.slug}/progress`,
      slotStatus: this.hub.legend(p.slug),
      timer: this.timers.view(p.slug),
      runs: this.timers.runs(p.slug),
      progress: this.progress.view(p.slug),
    };
  }
}
