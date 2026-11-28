import type { Database } from "bun:sqlite";
import type { NormalisedEvent, Part, TimedEvent } from "./normalise.ts";

interface Row {
  id: number;
  ts: number;
  type: string;
  involved_slot: number | null;
  key: number;
  parts: string;
}

function fromRow(r: Row): NormalisedEvent {
  return { id: r.id, ts: r.ts, type: r.type, involvedSlot: r.involved_slot, key: r.key === 1, parts: JSON.parse(r.parts) as Part[] };
}

/** Recent feed events per profile, trimmed to the newest `keep` on every insert. */
export class EventStore {
  private readonly q;
  private readonly insertTx;

  constructor(
    db: Database,
    readonly keep = 200,
  ) {
    this.q = {
      insert: db.query<{ id: number; profile_id: number }, Record<string, string | number | null>>(
        `INSERT INTO events (profile_id, ts, type, involved_slot, key, parts)
         SELECT id, $ts, $type, $involved_slot, $key, $parts FROM profiles WHERE slug = $slug
         RETURNING id, profile_id`,
      ),
      // Delete everything older than the keep-th newest row; a no-op while there are fewer rows.
      trim: db.query<unknown, { profile_id: number; offset: number }>(
        `DELETE FROM events WHERE profile_id = $profile_id AND id < (
           SELECT id FROM events WHERE profile_id = $profile_id ORDER BY id DESC LIMIT 1 OFFSET $offset)`,
      ),
      clear: db.query<unknown, { slug: string }>(
        `DELETE FROM events WHERE profile_id = (SELECT id FROM profiles WHERE slug = $slug)`,
      ),
      recent: db.query<Row, { slug: string; limit: number }>(
        `SELECT e.id, e.ts, e.type, e.involved_slot, e.key, e.parts
         FROM events e JOIN profiles p ON p.id = e.profile_id
         WHERE p.slug = $slug ORDER BY e.id DESC LIMIT $limit`,
      ),
    };
    this.insertTx = db.transaction((slug: string, ev: TimedEvent) => {
      const row = this.q.insert.get({
        slug,
        ts: ev.ts,
        type: ev.type,
        involved_slot: ev.involvedSlot,
        key: ev.key ? 1 : 0,
        parts: JSON.stringify(ev.parts),
      });
      if (!row) return null;
      this.q.trim.run({ profile_id: row.profile_id, offset: this.keep - 1 });
      return row.id;
    });
  }

  /** Stores the event and returns it with its id, or null if the profile no longer exists. */
  add(slug: string, ev: TimedEvent): NormalisedEvent | null {
    const id = this.insertTx(slug, ev);
    return id === null ? null : { id, ...ev };
  }

  clear(slug: string) {
    this.q.clear.run({ slug });
  }

  /** The newest `limit` events, oldest first. */
  recent(slug: string, limit = this.keep): NormalisedEvent[] {
    return this.q.recent.all({ slug, limit }).map(fromRow).reverse();
  }
}
