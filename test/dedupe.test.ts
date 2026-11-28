import { describe, expect, test } from "bun:test";
import { Deduper, dedupeKey } from "../src/feed/dedupe.ts";
import { fixture } from "./fixtures/load.ts";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("Deduper", () => {
  test("drops the copy delivered on my other slot", () => {
    const c = clock();
    const d = new Deduper(4000, c.now);
    expect(d.accept("a", "k")).toBe(true);
    c.advance(30);
    expect(d.accept("b", "k")).toBe(false);
  });

  test("keeps a real repeat on the same connection, and drops its copies", () => {
    const c = clock();
    const d = new Deduper(4000, c.now);
    expect(d.accept("a", "gg")).toBe(true);
    expect(d.accept("b", "gg")).toBe(false);
    c.advance(500);
    expect(d.accept("a", "gg")).toBe(true); // second "gg" from the same chatter
    expect(d.accept("b", "gg")).toBe(false);
  });

  test("copies may arrive in any order across connections", () => {
    const d = new Deduper(4000, clock().now);
    expect(d.accept("a", "k")).toBe(true);
    expect(d.accept("a", "k")).toBe(true);
    expect(d.accept("b", "k")).toBe(false);
    expect(d.accept("b", "k")).toBe(false);
    expect(d.accept("c", "k")).toBe(false);
  });

  test("the same key after the window is a new event", () => {
    const c = clock();
    const d = new Deduper(4000, c.now);
    expect(d.accept("a", "k")).toBe(true);
    c.advance(4001);
    expect(d.accept("b", "k")).toBe(true);
  });

  test("different keys are independent", () => {
    const d = new Deduper(4000, clock().now);
    expect(d.accept("a", "k1")).toBe(true);
    expect(d.accept("b", "k2")).toBe(true);
  });

  test("expired entries are pruned", () => {
    const c = clock();
    const d = new Deduper(4000, c.now);
    for (let i = 0; i < 100; i++) d.accept("a", `k${i}`);
    expect(d.size).toBe(100);
    c.advance(5000);
    d.accept("a", "fresh");
    expect(d.size).toBe(1);
  });

  test("an entry refreshed by a recent delivery survives pruning", () => {
    const c = clock();
    const d = new Deduper(4000, c.now);
    d.accept("a", "old");
    d.accept("a", "kept");
    c.advance(3000);
    d.accept("b", "kept"); // refreshes "kept"
    c.advance(2000);
    d.accept("a", "other"); // prunes "old" only
    expect(d.size).toBe(2);
    expect(d.accept("c", "kept")).toBe(false);
  });
});

describe("dedupeKey", () => {
  test("same type and data give the same key; type matters", async () => {
    const a = await fixture("item-send-to-me");
    const b = { ...(await fixture("item-send-to-me")) };
    expect(dedupeKey(a)).toBe(dedupeKey(b));
    expect(dedupeKey({ ...a, type: "Hint" })).not.toBe(dedupeKey(a));
  });
});
