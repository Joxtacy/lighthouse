// Client for the Archipelago WebHost API (archipelago.gg or a self-hosted WebHost).
// Reference: WebHostLib/api/room.py and tracker.py at 8d0b720.
import type { RoomRef } from "../profiles/profile.ts";

const TIMEOUT_MS = 10_000;
// A generic client name; nothing about the user is sent.
const HEADERS = { "User-Agent": "lighthouse (Archipelago stream overlays)", Accept: "application/json" };

export interface RoomStatus {
  tracker: string; // tracker id (for /api/tracker/<id>)
  last_port: number | null; // 0/null while the room has never run
  last_activity?: string;
  timeout?: number;
}

export interface TrackerData {
  player_checks_done: { team: number; player: number; locations: number[] }[];
  total_checks_done: { team: number; checks_done: number }[];
  player_status?: { team: number; player: number; status: number }[];
}

export interface StaticTrackerData {
  player_locations_total: { team: number; player: number; total_locations: number }[];
}

export class WebHostError extends Error {}

async function getJson<T>(url: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new WebHostError(`request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) throw new WebHostError(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export const roomStatus = (room: RoomRef) => getJson<RoomStatus>(`${room.origin}/api/room_status/${room.roomId}`);
export const tracker = (room: RoomRef, trackerId: string) => getJson<TrackerData>(`${room.origin}/api/tracker/${trackerId}`);
export const staticTracker = (room: RoomRef, trackerId: string) =>
  getJson<StaticTrackerData>(`${room.origin}/api/static_tracker/${trackerId}`);

/** Requests the room page, which is what wakes a sleeping room (WebHostLib/misc.py host_room). */
export async function wakeRoom(room: RoomRef): Promise<void> {
  let res: Response;
  try {
    // "?update" marks the request as automated, so the server skips rendering the room log.
    res = await fetch(`${room.origin}/room/${room.roomId}?update`, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new WebHostError(`request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  await res.arrayBuffer();
  if (!res.ok) throw new WebHostError(`HTTP ${res.status}`);
}

/**
 * Resolves a room's current game server address from room_status.last_port. Shared by a profile's
 * connections; caches briefly so two slots connecting at once make one request.
 */
export class RoomResolver {
  private cached: { address: string; at: number } | null = null;
  private inflight: Promise<string> | null = null;

  constructor(
    readonly room: RoomRef,
    private readonly ttlMs = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** host:port of the running room. Throws WebHostError if the room isn't reachable or has no port yet. */
  async address(): Promise<string> {
    if (this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.address;
    this.inflight ??= (async () => {
      try {
        const status = await roomStatus(this.room);
        if (!status.last_port) throw new WebHostError("room has no port yet (open the room page to start it)");
        const address = `${this.room.host}:${status.last_port}`;
        this.cached = { address, at: this.now() };
        return address;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** Forget the cached port (after a failed connection: the room may have moved). */
  invalidate() {
    this.cached = null;
  }
}
