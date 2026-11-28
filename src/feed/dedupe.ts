import type { PrintJSON } from "../ap/protocol.ts";

export function dedupeKey(msg: PrintJSON): string {
  return (msg.type ?? "") + JSON.stringify(msg.data);
}

interface Entry {
  emitted: number; // how many distinct events with this key we've let through
  perSource: Map<string, number>; // how many times each connection delivered the key
  last: number;
}

/**
 * The server sends the same PrintJSON to every connected client that should see it, so with two of
 * my slots connected most events arrive twice. A delivery counts as a new event only when its
 * connection has now delivered the key more often than any connection had before. So copies from my
 * other slots are dropped, but a real repeat (the same chat line twice) on one connection is kept.
 * Entries expire `windowMs` after their last delivery.
 */
export class Deduper {
  private entries = new Map<string, Entry>(); // kept in order of last delivery

  constructor(
    private readonly windowMs = 4000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Returns true if this delivery from `source` is a new event. */
  accept(source: string, key: string): boolean {
    const now = this.now();
    this.prune(now);

    let e = this.entries.get(key);
    if (e) this.entries.delete(key); // re-inserted below to keep the map ordered by `last`
    else e = { emitted: 0, perSource: new Map(), last: now };
    e.last = now;
    this.entries.set(key, e);

    const n = (e.perSource.get(source) ?? 0) + 1;
    e.perSource.set(source, n);
    if (n > e.emitted) {
      e.emitted = n;
      return true;
    }
    return false;
  }

  get size() {
    return this.entries.size;
  }

  private prune(now: number) {
    for (const [k, e] of this.entries) {
      if (now - e.last <= this.windowMs) break;
      this.entries.delete(k);
    }
  }
}
