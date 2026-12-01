import type { Server } from "bun";
import type { ChatService } from "../chat/service.ts";
import type { FeedHub } from "../feed/hub.ts";
import type { ProfileService } from "../profiles/service.ts";

const HEARTBEAT_MS = 15_000;
const encoder = new TextEncoder();

/** Any stream's message: the feed's, or the chat overlay's. */
interface SseMessage {
  type: string;
  data: unknown;
}

interface StreamSubscriber {
  events: boolean;
  send(msg: SseMessage): void;
  close(): void;
}

export function encodeSse(msg: SseMessage): Uint8Array {
  return encoder.encode(`event: ${msg.type}\ndata: ${JSON.stringify(msg.data)}\n\n`);
}

/** Attaches a subscriber to its source. Returns an unsubscribe function, or null if there's nothing to follow. */
type Attach = (sub: StreamSubscriber) => (() => void) | null;

/** An SSE response: snapshot first, then live messages, with a comment heartbeat. */
function streamResponse(req: Request, server: Server<unknown>, attach: Attach): Response {
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: Uint8Array) => {
        try {
          controller.enqueue(chunk);
        } catch {
          cleanup(); // stream already closed
        }
      };
      write(encoder.encode("retry: 2000\n\n")); // EventSource reconnect delay
      const unsubscribe = attach({
        // ?events=0: timer-only subscribers skip the feed history and feed events
        events: new URL(req.url).searchParams.get("events") !== "0",
        send: (msg) => write(encodeSse(msg)),
        close: () => {
          cleanup();
          try {
            controller.close();
          } catch {}
        },
      });
      if (!unsubscribe) {
        controller.close();
        return;
      }
      const heartbeat = setInterval(() => write(encoder.encode(": ping\n\n")), HEARTBEAT_MS);
      cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
        cleanup = () => {};
      };
      req.signal.addEventListener("abort", () => cleanup());
    },
    cancel() {
      cleanup();
    },
  });
  server.timeout(req, 0); // Bun closes idle connections after 10 s by default
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}

/** SSE stream for the chat overlay. */
export function chatSseResponse(req: Request, server: Server<unknown>, chat: ChatService): Response {
  return streamResponse(req, server, (sub) => chat.subscribe(sub));
}

/** SSE stream for one profile's overlay. */
export function sseResponse(req: Request, server: Server<unknown>, hub: FeedHub, slug: string): Response {
  return streamResponse(req, server, (sub) => hub.subscribe(slug, sub));
}

/**
 * SSE stream that follows the active profile: its snapshot and messages, and a fresh snapshot of the new
 * profile whenever another one is made active. With none active it sends an empty snapshot and stays open.
 */
export function activeSseResponse(req: Request, server: Server<unknown>, hub: FeedHub, profiles: ProfileService): Response {
  return streamResponse(req, server, (sub) => {
    let current: (() => void) | null = null;
    const follow = (slug: string | null) => {
      current?.();
      current = null;
      // A deleted active profile is replaced (by `active` → null) before its streams are closed, so the
      // hub's close never needs to end this stream.
      if (slug !== null) current = hub.subscribe(slug, { events: sub.events, send: sub.send, close: () => {} });
      if (current === null) sub.send({ type: "snapshot", data: hub.emptySnapshot() });
    };
    follow(profiles.activeSlug());
    const off = profiles.on("active", ({ slug }) => follow(slug));
    return () => {
      off();
      current?.();
    };
  });
}
