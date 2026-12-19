import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamUser } from "./team-auth.mts";
import { evaluateGatewayApiAccess, evaluateT3WsFrame, evaluateT3WsFrameLive, isT3HttpAllowed } from "./team-ws-guard.mts";

const admin: TeamUser = { id: "sam@example.com", email: "sam@example.com", name: "Sam", role: "admin", source: "tailscale" };
const member: TeamUser = { id: "alex@example.com", email: "alex@example.com", name: "Alex", role: "member", source: "tailscale" };
const viewer: TeamUser = { id: "guest@example.com", email: "guest@example.com", name: "Guest", role: "viewer", source: "cloudflare" };

function reqFrame(id: string, tag: string, payload: Record<string, unknown> = {}) {
  return JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] });
}

test("evaluateT3WsFrame passes everything untouched when teamMode is off or caller is admin", () => {
  const approval = reqFrame("1", "orchestration.dispatchCommand", { type: "runtime-request.respond", decision: "approve" });

  const offRes = evaluateT3WsFrame(approval, viewer, false);
  assert.equal(offRes.forward, approval);
  assert.deepEqual(offRes.rejections, []);
  assert.deepEqual(offRes.denied, []);

  const adminRes = evaluateT3WsFrame(approval, admin, true);
  assert.equal(adminRes.forward, approval);
  assert.deepEqual(adminRes.rejections, []);
  assert.deepEqual(adminRes.denied, []);
});

test("evaluateT3WsFrame restricts viewer to explicit read-only RPC allowlist and control frames", () => {
  for (const tag of ["server.getConfig", "orchestration.subscribeThread", "scheduledTasks.list", "assets.createUrl"]) {
    const raw = reqFrame("r1", tag, {});
    const res = evaluateT3WsFrame(raw, viewer, true);
    assert.equal(res.forward, raw, `viewer should be allowed ${tag}`);
    assert.equal(res.denied.length, 0);
  }

  const visit = reqFrame("r2", "orchestration.dispatchCommand", { type: "thread.visit", threadId: "t1" });
  assert.equal(evaluateT3WsFrame(visit, viewer, true).forward, visit);

  const ping = JSON.stringify({ _tag: "Ping" });
  assert.equal(evaluateT3WsFrame(ping, viewer, true).forward, ping);

  for (const [id, tag, payload] of [
    ["v1", "orchestration.dispatchCommand", { type: "message.dispatch", threadId: "t1", text: "hi" }],
    ["v2", "orchestration.dispatchCommand", { type: "runtime-request.respond", decision: "approve" }],
    ["v3", "server.setHtmlPreviewTheme", { theme: "dark" }],
    ["v4", "scheduledTasks.upsert", { title: "Job", prompt: "hi" }],
    ["v5", "projects.readFile", { cwd: "/tmp", relativePath: ".env" }],
    ["v6", "terminal.open", { cwd: "/tmp" }],
  ] as const) {
    const res = evaluateT3WsFrame(reqFrame(id, tag, payload), viewer, true);
    assert.equal(res.forward, null, `viewer must be blocked from ${tag}`);
    assert.equal(res.denied.length, 1);
    assert.equal(res.rejections.length, 1);
    const exit = JSON.parse(res.rejections[0]);
    assert.equal(exit._tag, "Exit");
    assert.equal(exit.requestId, id);
    assert.equal(exit.exit.cause.error._tag, "TeamPermissionError");
  }

  // Malformed JSON and non-Request frames fail closed for non-admins.
  const badJson = evaluateT3WsFrame("{not-json", viewer, true);
  assert.equal(badJson.forward, null);
  assert.equal(badJson.denied[0]?.tag, "<invalid-json>");

  const unknownTag = evaluateT3WsFrame(JSON.stringify({ _tag: "WeirdFrame" }), viewer, true);
  assert.equal(unknownTag.forward, null);
  assert.equal(unknownTag.denied[0]?.tag, "WeirdFrame");
});

test("evaluateT3WsFrame enforces fail-closed member allowlist and blocks auto/full-access, shell, files, routines, and admin RPCs", () => {
  // Normal member operations pass.
  const allowedFrames = [
    reqFrame("m1", "orchestration.dispatchCommand", { type: "message.dispatch", threadId: "t1", text: "hello" }),
    reqFrame("m2", "orchestration.dispatchCommand", { type: "thread.create", threadId: "t2", runtimeMode: "approval-required" }),
    reqFrame("m4", "orchestration.dispatchCommand", { type: "thread.fork", sourceThreadId: "t1", targetThreadId: "t4" }),
    reqFrame("m5", "attachments.createUploadUrl", { type: "image", name: "a.png", mimeType: "image/png", sizeBytes: 12 }),
    reqFrame("m6", "server.getConfig", {}),
  ];
  for (const frame of allowedFrames) {
    const res = evaluateT3WsFrame(frame, member, true);
    assert.equal(res.forward, frame);
    assert.equal(res.denied.length, 0);
  }

  // Everything outside the member allowlist fails closed with TeamPermissionError.
  const blockedFrames: Array<[string, string, Record<string, unknown>]> = [
    ["b1", "orchestration.dispatchCommand", { type: "runtime-request.respond", requestId: "req-1", decision: "approve" }],
    ["b2", "orchestration.dispatchCommand", { type: "thread.runtime-mode.set", threadId: "t1", runtimeMode: "auto" }],
    ["b3", "orchestration.dispatchCommand", { type: "thread.delete", threadId: "t1" }],
    ["b4", "orchestration.dispatchCommand", { type: "thread.merge_back", sourceThreadId: "t2" }],
    ["b5", "orchestration.dispatchCommand", { type: "thread.create", threadId: "t2", runtimeMode: "auto" }],
    ["b6", "orchestration.dispatchCommand", { type: "thread.create", threadId: "t2", runtimeMode: "full-access" }],
    ["b6b", "orchestration.dispatchCommand", { type: "thread.create", threadId: "t2", runtimeMode: "auto-accept-edits" }],
    ["b7", "orchestration.dispatchCommand", { type: "thread.create", threadId: "t2" }],
    ["b8", "orchestration.dispatchCommand", { type: "checkpoint.rollback", threadId: "t1" }],
    ["b9", "orchestration.dispatchCommand", { type: "thread.guest-share.open", threadId: "t1" }],
    ["b10", "orchestration.launchThread", { threadId: "t4", runtimeMode: "auto" }],
    ["b11", "orchestration.forceStopThread", { threadId: "t1" }],
    ["b12", "terminal.open", { cwd: "/" }],
    ["b13", "terminal.write", { id: "term-1", data: "id\n" }],
    ["b14", "projects.writeFile", { cwd: "/", relativePath: "x", content: "y" }],
    ["b15", "projects.readFile", { cwd: "/", relativePath: ".env" }],
    ["b16", "projects.mutate", { type: "project.delete" }],
    ["b17", "filesystem.browse", { path: "/" }],
    ["b18", "secrets.answerRequest", { requestId: "s1", value: "secret" }],
    ["b19", "peerLinks.answerRequest", { requestId: "p1", approved: true }],
    ["b20", "peerLinks.link", { host: "evil" }],
    ["b21", "agentFeedback.answerRequest", { requestId: "f1" }],
    ["b22", "guestShare.create", { threadId: "t1" }],
    ["b23", "threadHandoff.start", { threadId: "t1" }],
    ["b24", "cloud.installRelayClient", {}],
    ["b25", "server.updateSettings", { patch: {} }],
    ["b26", "server.updateServer", {}],
    ["b27", "scheduledTasks.upsert", { id: "r1", gateScript: null, runtimeMode: "approval-required" }],
    ["b28", "scheduledTasks.runNow", { id: "r1" }],
    ["b29", "scheduledTasks.setEnabled", { id: "r1", enabled: true }],
    ["b30", "scheduledTasks.delete", { id: "r1" }],
    ["b31", "mcpGateway.update", {}],
    ["b32", "mcpApps.callTool", {}],
    ["b33", "provider.auth.start", {}],
    ["b34", "provider.install.start", {}],
    ["b35", "sourceControl.publishRepository", {}],
  ];

  for (const [id, tag, payload] of blockedFrames) {
    const res = evaluateT3WsFrame(reqFrame(id, tag, payload), member, true);
    assert.equal(res.forward, null, `member must be blocked from ${tag}:${String(payload.type ?? "")}`);
    assert.equal(res.denied.length, 1);
    assert.equal(res.rejections.length, 1);
    const exit = JSON.parse(res.rejections[0]);
    assert.equal(exit._tag, "Exit");
    assert.equal(exit.requestId, id);
    assert.equal(exit.exit.cause.error._tag, "TeamPermissionError");
  }
});

test("evaluateT3WsFrame filters mixed batched Effect-RPC arrays without dropping safe frames", () => {
  const safe = { _tag: "Request", id: "ok-1", tag: "orchestration.dispatchCommand", payload: { type: "message.dispatch", text: "hi" }, headers: [] };
  const blocked = { _tag: "Request", id: "bad-2", tag: "orchestration.dispatchCommand", payload: { type: "runtime-request.respond", decision: "approve" }, headers: [] };
  const res = evaluateT3WsFrame(JSON.stringify([safe, blocked]), member, true);

  assert.ok(res.forward !== null);
  assert.deepEqual(JSON.parse(res.forward), [safe]);
  assert.equal(res.denied.length, 1);
  assert.equal(res.denied[0]?.commandType, "runtime-request.respond");
  assert.equal(res.rejections.length, 1);
  assert.equal(JSON.parse(res.rejections[0]).requestId, "bad-2");
});

test("isT3HttpAllowed enforces strict GET/HEAD and POST allowlists for non-admins and blocks sensitive T3 endpoints", () => {
  // Allowed read paths for viewer & member.
  for (const user of [viewer, member]) {
    assert.equal(isT3HttpAllowed("GET", "/.well-known/t3/environment", user, true), true);
    assert.equal(isT3HttpAllowed("GET", "/api/assets/page.html?sig=1", user, true), true);
    assert.equal(isT3HttpAllowed("HEAD", "/api/attachments/att-1", user, true), true);
    assert.equal(isT3HttpAllowed("GET", "/api/voice/status", user, true), true);
    assert.equal(isT3HttpAllowed("GET", "/api/orchestration/threads/t1/history?cursor=2", user, true), true);
    assert.equal(isT3HttpAllowed("GET", "/api/device-hub/vendor/ios/helper/sim-1/stream.mjpeg?hostId=h1", user, true), true);

    // Sensitive T3 GET endpoints are strictly denied to both viewer & member.
    assert.equal(isT3HttpAllowed("GET", "/api/credential", user, true), false);
    assert.equal(isT3HttpAllowed("GET", "/api/voice/cloud/keys", user, true), false);
    assert.equal(isT3HttpAllowed("GET", "/api/fs/list?path=/", user, true), false);
    assert.equal(isT3HttpAllowed("GET", "/api/fs/find?q=env", user, true), false);
    assert.equal(isT3HttpAllowed("GET", "/api/experimental/persistent-pty/1/snapshot", user, true), false);
    assert.equal(isT3HttpAllowed("GET", "/api/session/s1/log", user, true), false);
    assert.equal(isT3HttpAllowed("GET", "/api/orchestration/shell", user, true), false);
  }

  // Viewer cannot POST anything.
  assert.equal(isT3HttpAllowed("POST", "/api/attachments", viewer, true), false);
  assert.equal(isT3HttpAllowed("POST", "/api/voice/transcribe", viewer, true), false);

  // Member can POST attachments and voice transcription only; no DELETE/PUT or traversal.
  assert.equal(isT3HttpAllowed("POST", "/api/attachments", member, true), true);
  assert.equal(isT3HttpAllowed("POST", "/api/attachments/upload-1?token=abc", member, true), true);
  assert.equal(isT3HttpAllowed("POST", "/api/voice/transcribe", member, true), true);
  assert.equal(isT3HttpAllowed("DELETE", "/api/attachments/upload-1", member, true), false);
  assert.equal(isT3HttpAllowed("PUT", "/api/attachments/upload-1", member, true), false);
  assert.equal(isT3HttpAllowed("POST", "/api/attachments/../credential", member, true), false);
  assert.equal(isT3HttpAllowed("POST", "/api/attachments/%2e%2e/credential", member, true), false);
  assert.equal(isT3HttpAllowed("GET", "/api/assets/%2e%2e/credential", viewer, true), false);

  // Admin and single-owner mode stay unrestricted.
  assert.equal(isT3HttpAllowed("GET", "/api/credential", admin, true), true);
  assert.equal(isT3HttpAllowed("POST", "/api/settings", admin, true), true);
  assert.equal(isT3HttpAllowed("GET", "/api/credential", viewer, false), true);
});

test("evaluateGatewayApiAccess enforces fail-closed write allowlists and sensitive GET denials across all gateway routes", () => {
  const adminOnlyRequests: Array<[string, string]> = [
    ["POST", "/api/bots/chief/routines/r1/test-gate"],
    ["POST", "/api/bots"],
    ["PUT", "/api/bots/chief"],
    ["DELETE", "/api/bots/chief"],
    ["PUT", "/api/main-bot"],
    ["GET", "/api/profiles"],
    ["POST", "/api/profiles"],
    ["GET", "/api/memory/external"],
    ["GET", "/api/memory/external/tools"],
    ["PUT", "/api/memory/external"],
    ["POST", "/api/bot-skills/install"],
    ["POST", "/api/setup/connect"],
    ["POST", "/api/import/workspace"],
    ["POST", "/api/catalog/install"],
    ["POST", "/api/executor/start"],
    ["GET", "/api/oauth/pkce/callback"],
    ["POST", "/api/oauth/pkce/start"],
    ["POST", "/api/projects"],
    ["POST", "/api/themes"],
    ["POST", "/api/push/test"],
    ["POST", "/api/t3/providers/install"],
    ["POST", "/api/t3/providers/auth/start"],
    ["GET", "/api/t3/providers/auth/s1/events"],
    ["PUT", "/api/t3/mcp-gateway"],
    ["PUT", "/api/t3/acp-registry/foo"],
    ["POST", "/api/t3/usage-limits/p1/reset-credit"],
    ["POST", "/api/t3/mcp-apps/call-tool"],
    ["GET", "/api/t3/guest-shares"],
    ["POST", "/api/t3/guest-shares"],
    ["DELETE", "/api/t3/guest-shares/gs1"],
    ["PUT", "/api/mcp/servers/slack"],
    ["DELETE", "/api/mcp/servers/slack"],
    ["POST", "/api/mcp/gateway/start"],
    ["POST", "/api/mcp/sign-in/start"],
    ["POST", "/api/handoff/start"],
    ["POST", "/api/machines/mac-1/pair"],
    ["POST", "/api/machines/mac-1/threads/t1/messages"],
    ["POST", "/api/cluster/join"],
    ["POST", "/api/bots/chief/failover"],
    ["POST", "/api/system/update"],
    ["PUT", "/api/updates/channel"],
    ["GET", "/api/audit"],
    ["GET", "/api/vault"],
    ["POST", "/api/secrets/reveal"],
    ["PUT", "/api/voice/cloud"],
    ["POST", "/api/reviewed-actions/11111111-1111-1111-1111-111111111111/send"],
    ["POST", "/api/reviewed-actions/11111111-1111-1111-1111-111111111111/decline"],
  ];

  for (const [method, p] of adminOnlyRequests) {
    assert.ok(evaluateGatewayApiAccess(method, p, member, true) !== null, `member must be denied ${method} ${p}`);
    assert.ok(evaluateGatewayApiAccess(method, p, viewer, true) !== null, `viewer must be denied ${method} ${p}`);
    assert.equal(evaluateGatewayApiAccess(method, p, admin, true), null, `admin must be allowed ${method} ${p}`);
    assert.equal(evaluateGatewayApiAccess(method, p, viewer, false), null, `single-owner must be allowed ${method} ${p}`);
  }

  // Member allowed normal collaborative actions.
  assert.equal(evaluateGatewayApiAccess("POST", "/api/rooms/room-1/messages", member, true), null);
  assert.equal(evaluateGatewayApiAccess("POST", "/api/rooms/room-1/stop", member, true), null);
  assert.equal(evaluateGatewayApiAccess("POST", "/api/reviewed-actions", member, true), null);
  assert.equal(evaluateGatewayApiAccess("POST", "/api/reviewed-actions/11111111-1111-1111-1111-111111111111/edit", member, true), null);
  assert.equal(evaluateGatewayApiAccess("POST", "/api/thread-meta/reactions", member, true), null);
  assert.equal(evaluateGatewayApiAccess("POST", "/api/team/presence", member, true), null);
  assert.equal(evaluateGatewayApiAccess("POST", "/api/push/subscribe", member, true), null);
  assert.equal(evaluateGatewayApiAccess("POST", "/api/voice/cloud/transcribe", member, true), null);
  assert.equal(evaluateGatewayApiAccess("GET", "/api/t3/features", member, true), null);

  // Viewer blocked on all non-GET writes except read-only thread-previews and presence heartbeat (paid TTS denied).
  assert.equal(evaluateGatewayApiAccess("POST", "/api/thread-previews", viewer, true), null);
  assert.equal(evaluateGatewayApiAccess("POST", "/api/team/presence", viewer, true), null);
  assert.ok(evaluateGatewayApiAccess("POST", "/api/read-aloud", viewer, true) !== null);
  assert.ok(evaluateGatewayApiAccess("POST", "/api/voice/read-aloud", viewer, true) !== null);
  assert.ok(evaluateGatewayApiAccess("POST", "/api/rooms/room-1/messages", viewer, true) !== null);
  assert.ok(evaluateGatewayApiAccess("POST", "/api/rooms/room-1/stop", viewer, true) !== null);
  assert.ok(evaluateGatewayApiAccess("POST", "/api/reviewed-actions", viewer, true) !== null);
  assert.ok(evaluateGatewayApiAccess("POST", "/api/thread-meta/reactions", viewer, true) !== null);
  assert.ok(evaluateGatewayApiAccess("POST", "/api/push/subscribe", viewer, true) !== null);
});

test("evaluateT3WsFrameLive blocks member message.dispatch and thread.fork on auto/full-access/unknown threads and allows approval-required threads", async () => {
  const modes: Record<string, string | null> = {
    "t-safe": "approval-required",
    "t-auto": "auto",
    "t-full": "full-access",
    "t-edits": "auto-accept-edits",
  };
  const safeCreatedThreads = new Set<string>();
  const resolveThreadRuntimeMode = async (id: string) => modes[id] ?? null;

  // Messaging an approval-required thread succeeds.
  const okMsg = reqFrame("1", "orchestration.dispatchCommand", { type: "message.dispatch", threadId: "t-safe", text: "hi" });
  const okRes = await evaluateT3WsFrameLive(okMsg, member, true, { resolveThreadRuntimeMode, safeCreatedThreads });
  assert.equal(okRes.forward, okMsg);
  assert.equal(okRes.denied.length, 0);

  // Messaging or forking auto, full-access, auto-accept-edits, or unknown threads is denied (fail closed).
  for (const tid of ["t-auto", "t-full", "t-edits", "t-unknown"]) {
    const msgRes = await evaluateT3WsFrameLive(
      reqFrame("m", "orchestration.dispatchCommand", { type: "message.dispatch", threadId: tid, text: "run shell" }),
      member,
      true,
      { resolveThreadRuntimeMode, safeCreatedThreads },
    );
    assert.equal(msgRes.forward, null, `member must not dispatch to ${tid}`);
    assert.equal(msgRes.denied.length, 1);

    const forkRes = await evaluateT3WsFrameLive(
      reqFrame("f", "orchestration.dispatchCommand", { type: "thread.fork", sourceThreadId: tid, targetThreadId: "t-new" }),
      member,
      true,
      { resolveThreadRuntimeMode, safeCreatedThreads },
    );
    assert.equal(forkRes.forward, null, `member must not fork ${tid}`);
    assert.equal(forkRes.denied.length, 1);
  }

  // A brand-new thread created by the member in approval-required mode is immediately messageable before projection catches up,
  // but if T3 later reports it was escalated to full-access, live mode wins and blocks the member.
  const created = reqFrame("c1", "orchestration.dispatchCommand", { type: "thread.create", threadId: "t-brand-new", runtimeMode: "approval-required" });
  assert.equal((await evaluateT3WsFrameLive(created, member, true, { resolveThreadRuntimeMode, safeCreatedThreads })).forward, created);
  const firstMsg = reqFrame("c2", "orchestration.dispatchCommand", { type: "message.dispatch", threadId: "t-brand-new", text: "hello" });
  assert.equal((await evaluateT3WsFrameLive(firstMsg, member, true, { resolveThreadRuntimeMode, safeCreatedThreads })).forward, firstMsg);

  modes["t-brand-new"] = "full-access";
  const escalatedMsg = await evaluateT3WsFrameLive(firstMsg, member, true, { resolveThreadRuntimeMode, safeCreatedThreads });
  assert.equal(escalatedMsg.forward, null);
  assert.equal(escalatedMsg.denied.length, 1);
});
