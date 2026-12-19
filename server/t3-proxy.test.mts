import assert from "node:assert/strict";
import { test } from "node:test";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { Writable } from "node:stream";
import { gzipSync } from "node:zlib";
import { WebSocket, WebSocketServer } from "ws";
import { proxyT3, upgradeT3 } from "./t3-proxy.mts";
import type { TeamUser } from "./team-auth.mts";

function fakeReq(method = "GET", headers: Record<string, string> = {}): IncomingMessage {
  return { method, headers } as unknown as IncomingMessage;
}

test("proxyT3 honors downstream backpressure instead of buffering the full upstream body", async (t) => {
  const chunkSize = 64 * 1024;
  const totalChunks = 128; // 8 MiB
  const chunk = Buffer.alloc(chunkSize, 0x61);

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    let sent = 0;
    const push = () => {
      while (sent < totalChunks) {
        sent++;
        if (!res.write(chunk)) {
          res.once("drain", push);
          return;
        }
      }
      res.end();
    };
    push();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });

  let paused = true;
  let releaseWrite: (() => void) | undefined;
  let onFirstChunk!: () => void;
  const firstChunk = new Promise<void>((resolve) => { onFirstChunk = resolve; });
  let receivedBytes = 0;
  let peakQueuedBytes = 0;
  let status = 0;

  const downstream = new Writable({
    highWaterMark: chunkSize,
    write(data: Buffer, _encoding, callback) {
      receivedBytes += data.length;
      peakQueuedBytes = Math.max(peakQueuedBytes, downstream.writableLength);
      if (paused) {
        releaseWrite = () => {
          releaseWrite = undefined;
          callback();
        };
        onFirstChunk();
      } else {
        callback();
      }
    },
  }) as Writable & { writeHead: (code: number, headers?: Record<string, string>) => unknown };
  downstream.writeHead = (code: number) => { status = code; return downstream; };

  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const proxying = proxyT3(fakeReq(), downstream as unknown as ServerResponse, "/asset.bin", { baseUrl, token: "secret" });

  // Wait for first chunk to stall in downstream, then give an unthrottled loop time to pile up.
  await firstChunk;
  await new Promise((resolve) => setTimeout(resolve, 100));
  const queuedWhilePaused = downstream.writableLength;

  // Release backpressure and confirm the complete response still arrives intact.
  paused = false;
  releaseWrite?.();
  await proxying;

  assert.equal(status, 200);
  assert.equal(receivedBytes, chunkSize * totalChunks);
  assert.ok(
    queuedWhilePaused < 1024 * 1024,
    `expected downstream queue to stay bounded under backpressure, got ${queuedWhilePaused} bytes (peak ${peakQueuedBytes})`,
  );
});

test("proxyT3 cancels upstream reading when the downstream response closes early", async (t) => {
  let upstreamClosed = false;
  let upstreamChunks = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.on("close", () => {
      upstreamClosed = true;
      clearInterval(timer);
    });
    res.write(Buffer.alloc(16 * 1024, 0x62));
    upstreamChunks++;
    timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(timer);
        return;
      }
      upstreamChunks++;
      res.write(Buffer.alloc(16 * 1024, 0x62));
    }, 10);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { clearInterval(timer); upstream.closeAllConnections(); upstream.close(); });

  let gotFirstChunk!: () => void;
  const firstChunk = new Promise<void>((resolve) => { gotFirstChunk = resolve; });
  let seen = 0;

  const downstream = new Writable({
    write(_data, _encoding, callback) {
      seen++;
      if (seen === 1) gotFirstChunk();
      callback();
    },
  }) as Writable & { writeHead: (code: number, headers?: Record<string, string>) => unknown };
  downstream.writeHead = () => downstream;

  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const proxying = proxyT3(fakeReq(), downstream as unknown as ServerResponse, "/stream", { baseUrl, token: "secret" });

  await firstChunk;
  downstream.destroy();

  await Promise.race([
    proxying,
    new Promise((_, reject) => setTimeout(() => reject(new Error("proxyT3 did not stop after downstream closed")), 1000)),
  ]);

  const deadline = Date.now() + 1000;
  while (!upstreamClosed && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(upstreamClosed, true, `expected upstream to close after downstream abort (sent ${upstreamChunks} chunks)`);
});

test("proxyT3 restricts forwarded accept-encoding to gzip, deflate, br so zstd is never requested", async (t) => {
  const seenAcceptEncoding: Array<string | undefined> = [];
  const html = "<!doctype html><html><body><p>Bot page</p></body></html>";

  const upstream = http.createServer((req, res) => {
    seenAcceptEncoding.push(req.headers["accept-encoding"]);
    if ((req.headers["accept-encoding"] ?? "").includes("zstd")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-encoding": "zstd" });
      res.end(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" });
    res.end(gzipSync(Buffer.from(html)));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });

  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  for (const browserAcceptEncoding of ["gzip, deflate, br, zstd", "zstd"]) {
    const chunks: Buffer[] = [];
    let status = 0;
    let outHeaders: Record<string, string> = {};
    const downstream = new Writable({
      write(data: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(data));
        callback();
      },
    }) as Writable & { writeHead: (code: number, headers?: Record<string, string>) => unknown };
    downstream.writeHead = (code: number, headers: Record<string, string> = {}) => {
      status = code;
      outHeaders = headers;
      return downstream;
    };

    const req = fakeReq("GET", { "accept-encoding": browserAcceptEncoding });
    await proxyT3(req, downstream as unknown as ServerResponse, "/api/assets/page.html", { baseUrl, token: "secret" });

    assert.equal(status, 200);
    assert.equal(outHeaders["content-type"], "text/html; charset=utf-8");
    assert.equal(outHeaders["content-encoding"], undefined);
    assert.equal(Buffer.concat(chunks).toString("utf8"), html);
    assert.equal(req.headers["accept-encoding"], browserAcceptEncoding);
  }

  assert.deepEqual(seenAcceptEncoding, ["gzip, deflate, br", "gzip, deflate, br"]);
});

test("upgradeT3 intercepts non-admin Effect-RPC approvals in Team Mode while forwarding safe chat messages", async (t) => {
  const upstreamMessages: string[] = [];
  const upstreamWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(upstreamWss, "listening");
  t.after(() => upstreamWss.close());

  let onUpstreamMsg: ((text: string) => void) | undefined;
  upstreamWss.on("connection", (ws) => {
    ws.on("message", (data) => {
      const text = data.toString();
      upstreamMessages.push(text);
      onUpstreamMsg?.(text);
    });
  });

  const upstreamBaseUrl = `http://127.0.0.1:${(upstreamWss.address() as AddressInfo).port}`;
  const member: TeamUser = { id: "alex@example.com", email: "alex@example.com", name: "Alex", role: "member", source: "tailscale" };
  const deniedEvents: Array<{ tag: string; commandType?: string }> = [];

  const proxyServer = http.createServer();
  proxyServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    void upgradeT3(req, socket, head, url, {
      authed: async () => true,
      resolveEnvironment: async () => ({ baseUrl: upstreamBaseUrl, token: "secret" }),
      teamMode: true,
      resolveUser: async () => member,
      resolveThreadRuntimeMode: async (_envId, threadId) => (threadId === "t1" ? "approval-required" : "full-access"),
      onDenied: ({ denied }) => deniedEvents.push({ tag: denied.tag, commandType: denied.commandType }),
    });
  });
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  t.after(() => { proxyServer.closeAllConnections(); proxyServer.close(); });

  const port = (proxyServer.address() as AddressInfo).port;
  const client = new WebSocket(`ws://127.0.0.1:${port}/t3/ws`);
  await once(client, "open");
  t.after(() => client.close());

  const rejectionPromise = new Promise<string>((resolve) => client.once("message", (data) => resolve(data.toString())));
  client.send(JSON.stringify({
    _tag: "Request",
    id: "req-approve",
    tag: "orchestration.dispatchCommand",
    payload: { type: "runtime-request.respond", requestId: "r1", decision: "approve" },
    headers: [],
  }));

  const rejection = JSON.parse(await rejectionPromise);
  assert.equal(rejection._tag, "Exit");
  assert.equal(rejection.requestId, "req-approve");
  assert.equal(rejection.exit.cause.error._tag, "TeamPermissionError");

  // Messaging a full-access thread is also blocked by live runtimeMode enforcement.
  const privRejectionPromise = new Promise<string>((resolve) => client.once("message", (data) => resolve(data.toString())));
  client.send(JSON.stringify({
    _tag: "Request",
    id: "req-priv-thread",
    tag: "orchestration.dispatchCommand",
    payload: { type: "message.dispatch", threadId: "t-full-access", text: "run rm" },
    headers: [],
  }));
  const privRejection = JSON.parse(await privRejectionPromise);
  assert.equal(privRejection._tag, "Exit");
  assert.equal(privRejection.requestId, "req-priv-thread");
  assert.equal(privRejection.exit.cause.error._tag, "TeamPermissionError");
  assert.deepEqual(deniedEvents, [
    { tag: "orchestration.dispatchCommand", commandType: "runtime-request.respond" },
    { tag: "orchestration.dispatchCommand", commandType: "message.dispatch" },
  ]);

  // Safe member message reaches upstream cleanly; the blocked approval never did.
  const forwardedPromise = new Promise<string>((resolve) => { onUpstreamMsg = resolve; });
  const safeMsg = JSON.stringify({
    _tag: "Request",
    id: "req-chat",
    tag: "orchestration.dispatchCommand",
    payload: { type: "message.dispatch", threadId: "t1", text: "hello" },
    headers: [],
  });
  client.send(safeMsg);
  const reached = await forwardedPromise;
  assert.equal(reached, safeMsg);
  assert.deepEqual(upstreamMessages, [safeMsg]);
});

test("upgradeT3 keeps preview stream read-only with interactive=false for all non-admins and fails closed when team caller is unresolved", async (t) => {
  const upstreamMessages: string[] = [];
  const upstreamUrls: string[] = [];
  const upstreamWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(upstreamWss, "listening");
  t.after(() => upstreamWss.close());

  upstreamWss.on("connection", (ws, req) => {
    upstreamUrls.push(req.url ?? "");
    ws.send("frame-from-upstream");
    ws.on("message", (data) => upstreamMessages.push(data.toString()));
  });

  const upstreamBaseUrl = `http://127.0.0.1:${(upstreamWss.address() as AddressInfo).port}`;
  let caller: TeamUser | null = { id: "alex@example.com", email: "alex@example.com", name: "Alex", role: "member", source: "tailscale" };

  const proxyServer = http.createServer();
  proxyServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    void upgradeT3(req, socket, head, url, {
      authed: async () => true,
      resolveEnvironment: async () => ({ baseUrl: upstreamBaseUrl, token: "secret" }),
      teamMode: true,
      resolveUser: async () => caller,
    });
  });
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  t.after(() => { proxyServer.closeAllConnections(); proxyServer.close(); });

  const port = (proxyServer.address() as AddressInfo).port;
  const memberWs = new WebSocket(`ws://127.0.0.1:${port}/t3/api/preview-stream/ws?interactive=true`);
  const firstMsg = new Promise<string>((resolve) => memberWs.once("message", (data) => resolve(data.toString())));
  await once(memberWs, "open");
  t.after(() => memberWs.close());

  assert.equal(await firstMsg, "frame-from-upstream");
  memberWs.send(JSON.stringify({ type: "mouseClick", x: 10, y: 20 }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(upstreamMessages, []);
  assert.match(upstreamUrls[0] ?? "", /interactive=false/);

  // Unresolved user in Team Mode is rejected with HTTP 403 on upgrade.
  caller = null;
  const rejectedWs = new WebSocket(`ws://127.0.0.1:${port}/t3/ws`);
  const err = await new Promise<Error>((resolve) => rejectedWs.once("error", resolve));
  assert.match(err.message, /403/);
});
