import { expect } from "bun:test";
import type { ConnectionTiming } from "../src/ap/slot-connection.ts";
import type { FeedMessage } from "../src/feed/hub.ts";

export const FAST_TIMING: ConnectionTiming = {
  backoffBaseMs: 20,
  backoffMaxMs: 100,
  refusedRetryMs: 5000,
  handshakeTimeoutMs: 1000,
  dataPackageTimeoutMs: 1000,
};

export async function waitFor(cond: () => boolean, what: string, timeoutMs = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

type DataOf = { [M in FeedMessage as M["type"]]: M["data"] };

/** Reads an SSE stream into parsed messages. */
export function openStream(url: string) {
  const ac = new AbortController();
  const messages: FeedMessage[] = [];
  (async () => {
    const res = await fetch(url, { signal: ac.signal });
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body!) {
      buf += decoder.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const type = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (type && data) messages.push({ type, data: JSON.parse(data) } as FeedMessage);
      }
    }
  })().catch(() => {});
  return {
    messages,
    of: <T extends keyof DataOf>(type: T): DataOf[T][] =>
      messages.filter((m) => m.type === type).map((m) => m.data as unknown as DataOf[T]),
    close: () => ac.abort(),
  };
}

/** Parses the text format into name → value, checking every sample has its HELP and TYPE lines. */
export function parseMetrics(text: string): Record<string, number> {
  const values: Record<string, number> = {};
  const typed = new Set<string>();
  for (const line of text.split("\n").filter(Boolean)) {
    const t = /^# TYPE (\w+) gauge$/.exec(line);
    if (t) typed.add(t[1]!);
    if (line.startsWith("#")) {
      expect(line).toMatch(/^# (HELP \w+ .+|TYPE \w+ gauge)$/);
      continue;
    }
    const m = /^(\w+) (\d+)$/.exec(line);
    expect(m).not.toBeNull();
    expect(typed.has(m![1]!)).toBe(true);
    values[m![1]!] = Number(m![2]);
  }
  return values;
}
