import type { Server } from "bun";
import type { FeedHub, FeedMessage } from "../feed/hub.ts";

const HEARTBEAT_MS = 15_000;
const encoder = new TextEncoder();

export function encodeSse(msg: FeedMessage): Uint8Array {
  return encoder.encode(`event: ${msg.type}\ndata: ${JSON.stringify(msg.data)}\n\n`);
}

/** SSE stream for one overlay: snapshot first, then live messages, with a comment heartbeat. */
export function sseResponse(req: Request, server: Server<unknown>, hub: FeedHub, slug: string): Response {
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
      const unsubscribe = hub.subscribe(slug, {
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
