import type { Database } from "bun:sqlite";

/** Global key/value settings (the `settings` table, migration 7). */
export class SettingsStore {
  private readonly q;

  constructor(db: Database) {
    this.q = {
      get: db.query<{ value: string }, { key: string }>("SELECT value FROM settings WHERE key = $key"),
      set: db.query<unknown, { key: string; value: string }>(
        "INSERT INTO settings (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = $value",
      ),
      delete: db.query<unknown, { key: string }>("DELETE FROM settings WHERE key = $key"),
    };
  }

  get(key: string): string | null {
    return this.q.get.get({ key })?.value ?? null;
  }

  set(key: string, value: string) {
    this.q.set.run({ key, value });
  }

  delete(key: string) {
    this.q.delete.run({ key });
  }
}
