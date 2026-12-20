// Unified SSE stream for gateway state changes (bots, rooms, machines).
import type { IncomingMessage, ServerResponse } from "node:http";

export type GatewayEventName = "bots" | "rooms" | "machines" | "mcp" | "setup" | "feedback" | "drafts" | "failover" | "routine-handoffs" | "presence";

export type EventStreamFilter = (event: GatewayEventName, data: unknown) => Promise<boolean> | boolean;

export function createEventStream({ heartbeatMs = 25_000 }: { heartbeatMs?: number } = {}) {
  const streams = new Map<ServerResponse, EventStreamFilter | null>();
  const closers = new Map<ServerResponse, () => void>();

  function handle(req: IncomingMessage, res: ServerResponse, filter: EventStreamFilter | null = null) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    res.write("retry: 3000\n\n");
    streams.set(res, filter);
    const beat = setInterval(() => {
      try { res.write(": keep-alive\n\n"); } catch { /* stream closing */ }
    }, heartbeatMs);
    beat.unref?.();
    const close = () => {
      clearInterval(beat);
      streams.delete(res);
      closers.delete(res);
    };
    req.on("close", close);
    res.on("error", close);
    closers.set(res, () => {
      close();
      try { res.end(); } catch { /* already ended */ }
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
  }

  function emit(event: GatewayEventName, data: unknown = {}) {
    if (!streams.size) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [res, filter] of streams) {
      if (!filter) {
        try { res.write(payload); } catch { /* stream closing */ }
        continue;
      }
      void Promise.resolve(filter(event, data))
        .then((allowed) => {
          if (allowed && streams.has(res)) {
            try { res.write(payload); } catch { /* stream closing */ }
          }
        })
        .catch(() => { /* fail closed on filter error */ });
    }
  }

  function closeAll() {
    for (const close of [...closers.values()]) close();
  }

  return {
    handle,
    emit,
    closeAll,
    clientCount: () => streams.size,
  };
}

export type EventStream = ReturnType<typeof createEventStream>;
