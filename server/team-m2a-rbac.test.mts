import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createDatabase, type AuditInput } from "./db.mts";
import { externalDelivery } from "./draft-delivery.mts";
import type { GatewayAuth } from "./gateway-auth.mts";
import type { Bot } from "./main-bot.mts";
import { createReviewedActions } from "./reviewed-actions.mts";
import { createReviewRoutes } from "./routes/reviewed-actions.mts";
import { createSettingsRoutes, createSettingsStore } from "./routes/settings.mts";
import { createVaultRoutes } from "./routes/vault.mts";
import type { TeamUser } from "./team-auth.mts";
import type { Vault } from "./vault.mts";

const admin: TeamUser = { id: "sam@example.com", email: "sam@example.com", name: "Sam", role: "admin", source: "tailscale" };
const member: TeamUser = { id: "alex@example.com", email: "alex@example.com", name: "Alex", role: "member", source: "tailscale" };
const viewer: TeamUser = { id: "guest@example.com", email: "guest@example.com", name: "Guest", role: "viewer", source: "cloudflare" };

interface CaptureResponse {
  status: number;
  body: any;
  headers: OutgoingHttpHeaders;
}

function makeHarness() {
  const send = (_res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}) => {
    (_res as unknown as { __out: CaptureResponse }).__out = { status, body, headers };
  };
  const call = async (
    handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>,
    method: string,
    rawUrl: string,
    body?: unknown,
  ): Promise<CaptureResponse> => {
    const req = {
      method,
      headers: { "content-type": "application/json", host: "127.0.0.1:4123", origin: "http://127.0.0.1:4123" },
      __body: body,
    } as unknown as IncomingMessage;
    const res = {} as unknown as ServerResponse & { __out?: CaptureResponse };
    const handled = await handle(req, res, new URL(rawUrl, "http://127.0.0.1:4123"));
    assert.equal(handled, true, `expected route to handle ${method} ${rawUrl}`);
    return res.__out!;
  };
  const readBody = async (req: IncomingMessage) => (req as unknown as { __body: any }).__body;
  const requireJson = () => {};
  return { send, call, readBody, requireJson };
}

function setupReviews(t: TestContext, opts: { teamMode: boolean; getUser?: () => TeamUser | null }) {
  const db = createDatabase(":memory:");
  t.after(() => db.close());
  const source = { threadId: "home", environmentId: "local" };
  const to = { name: "Kit", slug: "kit", environmentId: "local", threadId: "work" };
  const bots = [to, { name: "Home", slug: "home", ...source }].map(({ threadId, ...b }) => ({ ...b, mainThreadId: threadId } as Bot));
  const delivered: object[] = [];
  const audits: AuditInput[] = [];
  const actions = createReviewedActions({
    db,
    listBots: async () => bots,
    external: externalDelivery({}),
    changed: () => {},
    pool: {
      keyOf: async (id?: string | null) => id || "local",
      dispatch: async (_env, command) => { delivered.push(command); return { sequence: delivered.length }; },
    },
  });
  const h = makeHarness();
  const router = createReviewRoutes({
    actions,
    send: h.send,
    readBody: h.readBody,
    requireJson: h.requireJson,
    teamMode: opts.teamMode,
    resolveUser: opts.getUser ? async () => opts.getUser!() : undefined,
    recordAudit: (entry) => audits.push(entry),
  });
  return { router, actions, delivered, audits, call: h.call, draft: { kind: "bot" as const, to, text: "Hello Kit" } };
}

test("reviewed-actions RBAC: viewer cannot create/edit/send/decline; member can create/edit but cannot send or decline; admin decides with attribution", async (t) => {
  let current: TeamUser | null = viewer;
  const { router, actions, delivered, audits, call, draft } = setupReviews(t, { teamMode: true, getUser: () => current });

  // Viewer blocked on create.
  const viewerCreate = await call(router.handle, "POST", "/api/reviewed-actions?threadId=home", { itemId: "m1", content: draft });
  assert.equal(viewerCreate.status, 403);
  assert.equal(audits.at(-1)?.action, "reviewed-action.create");
  assert.equal(audits.at(-1)?.status, "denied");

  // Member can create and edit.
  current = member;
  const created = await call(router.handle, "POST", "/api/reviewed-actions?threadId=home", { itemId: "m1", content: draft });
  assert.equal(created.status, 200);
  const actionId = created.body.id as string;

  const edited = await call(router.handle, "POST", `/api/reviewed-actions/${actionId}/edit?threadId=home`, {
    revision: 1,
    content: { ...draft, text: "Edited by member" },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.revision, 2);

  // Viewer blocked on edit.
  current = viewer;
  const viewerEdit = await call(router.handle, "POST", `/api/reviewed-actions/${actionId}/edit?threadId=home`, {
    revision: 2,
    content: { ...draft, text: "Viewer attempt" },
  });
  assert.equal(viewerEdit.status, 403);

  // Member blocked on BOTH send and decline.
  current = member;
  const memberSend = await call(router.handle, "POST", `/api/reviewed-actions/${actionId}/send?threadId=home`, { revision: 2 });
  assert.equal(memberSend.status, 403);
  assert.match(memberSend.body.error, /Only an admin can send/i);
  assert.equal(audits.at(-1)?.action, "reviewed-action.send");
  assert.equal(audits.at(-1)?.status, "denied");

  const memberDecline = await call(router.handle, "POST", `/api/reviewed-actions/${actionId}/decline?threadId=home`, { revision: 2 });
  assert.equal(memberDecline.status, 403);
  assert.match(memberDecline.body.error, /Only an admin can decline/i);
  assert.equal(audits.at(-1)?.action, "reviewed-action.decline");
  assert.equal(audits.at(-1)?.status, "denied");
  assert.equal(delivered.length, 0);

  // Admin approves send -> succeeds, persists decidedBy, logs audit.
  current = admin;
  const adminSend = await call(router.handle, "POST", `/api/reviewed-actions/${actionId}/send?threadId=home`, { revision: 2 });
  assert.equal(adminSend.status, 200);
  assert.equal(adminSend.body.state, "sent");
  assert.deepEqual(adminSend.body.decidedBy, { id: admin.id, name: admin.name, role: "admin" });
  assert.equal(delivered.length, 1);
  assert.equal(audits.at(-1)?.action, "reviewed-action.send");
  assert.equal(audits.at(-1)?.status, "ok");

  // Admin declines a second draft -> persists decidedBy.
  const second = await call(router.handle, "POST", "/api/reviewed-actions?threadId=home", { itemId: "m2", content: draft });
  const declined = await call(router.handle, "POST", `/api/reviewed-actions/${second.body.id}/decline?threadId=home`, { revision: 1 });
  assert.equal(declined.status, 200);
  assert.equal(declined.body.state, "declined");
  assert.deepEqual(declined.body.decidedBy, { id: admin.id, name: admin.name, role: "admin" });
  assert.deepEqual(actions.list({ threadId: "home", environmentId: "local" }).actions.find((a) => a.id === second.body.id)?.decidedBy, {
    id: admin.id,
    name: admin.name,
    role: "admin",
  });
});

test("reviewed-actions fails closed if teamMode is true without resolveUser, and stays single-owner when teamMode is false", async (t) => {
  const closed = setupReviews(t, { teamMode: true });
  const denied = await closed.call(closed.router.handle, "POST", "/api/reviewed-actions?threadId=home", { itemId: "m1", content: closed.draft });
  assert.equal(denied.status, 403);

  const single = setupReviews(t, { teamMode: false, getUser: () => viewer });
  const created = await single.call(single.router.handle, "POST", "/api/reviewed-actions?threadId=home", { itemId: "m1", content: single.draft });
  assert.equal(created.status, 200);
  const sent = await single.call(single.router.handle, "POST", `/api/reviewed-actions/${created.body.id}/send?threadId=home`, { revision: 1 });
  assert.equal(sent.status, 200);
});

test("vault routes are strictly admin-only when teamMode is enabled", async () => {
  const audits: AuditInput[] = [];
  let current: TeamUser | null = member;
  const fakeVault = {
    list: async () => [{ id: "v1", title: "GitHub" }],
    create: async () => ({ id: "v2" }),
    importItems: async () => ({ added: 1, updated: 0, skipped: 0 }),
    exportCsv: async () => "title,username\n",
    get: async () => ({ id: "v1", password: "pw" }),
    update: async () => ({ id: "v1" }),
    remove: async () => ({ ok: true }),
  } as unknown as Vault;

  const h = makeHarness();
  const routes = createVaultRoutes({
    vault: fakeVault,
    send: h.send,
    readBody: h.readBody,
    requireJson: h.requireJson,
    teamMode: true,
    resolveUser: async () => current,
    recordAudit: (entry) => audits.push(entry),
  });

  for (const roleUser of [member, viewer, null]) {
    current = roleUser;
    for (const [method, url] of [
      ["GET", "/api/vault"],
      ["POST", "/api/vault"],
      ["POST", "/api/vault/import"],
      ["GET", "/api/vault/export.csv?type=login"],
      ["GET", "/api/vault/v1?reveal=1"],
      ["PUT", "/api/vault/v1"],
      ["DELETE", "/api/vault/v1"],
      ["GET", "/api/vault/unknown/path"],
    ] as const) {
      const res = await h.call(routes.handle, method, url, { items: [] });
      assert.equal(res.status, 403, `${roleUser?.role ?? "null"} must get 403 on ${method} ${url}`);
    }
  }
  assert.ok(audits.length >= 24);
  assert.ok(audits.every((a) => a.action === "vault.access" && a.status === "denied"));

  current = admin;
  assert.equal((await h.call(routes.handle, "GET", "/api/vault")).status, 200);
  assert.equal((await h.call(routes.handle, "GET", "/api/vault/v1?reveal=1")).status, 200);

  // Single-owner mode leaves vault open to owner.
  const single = createVaultRoutes({
    vault: fakeVault,
    send: h.send,
    readBody: h.readBody,
    requireJson: h.requireJson,
    teamMode: false,
    resolveUser: async () => viewer,
  });
  assert.equal((await h.call(single.handle, "GET", "/api/vault")).status, 200);
});

test("settings, access, telemetry mutations and secret reveal are strictly admin-only in Team Mode", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "threebot-m2a-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = createDatabase(":memory:");
  t.after(() => db.close());

  const audits: AuditInput[] = [];
  let current: TeamUser | null = member;
  let teamMode = true;
  const settingsStore = createSettingsStore({
    appDir: dir,
    projectsFile: path.join(dir, "projects.json"),
    defaultUpdateChannel: "stable",
    executorConfigured: false,
    secondaryProfile: false,
  });

  const auth = {
    get teamMode() { return teamMode; },
    exposure: "local",
    cookieName: "threebot_session",
    originPolicy: { localPort: 4123, allowedHosts: () => new Set(["127.0.0.1:4123"]) },
    accessStatus: async () => ({ passwordSet: false }),
    remoteAccess: {
      setPassword: async () => {},
      tailscaleOn: async () => {},
      tailscaleOff: async () => {},
      tunnelOn: async () => {},
      tunnelOff: async () => {},
    },
    rotateSessionSecret: async () => {},
    dropUpgraded: () => {},
    makeSession: () => "sess",
    sessionIdFromRequest: () => "owner-1",
  } as unknown as GatewayAuth;

  const h = makeHarness();
  const routes = createSettingsRoutes({
    settingsStore,
    auth,
    botsRoot: dir,
    sandboxMode: "none",
    remoteOnly: false,
    hasLocalToken: () => true,
    executorPublicUrl: async () => null,
    watchdogNotices: new Map(),
    db,
    recordAudit: (entry) => audits.push(entry),
    devServers: (async () => []) as never,
    telemetry: {
      status: async () => ({ enabled: false }),
      setEnabled: async (enabled) => ({ enabled: Boolean(enabled) }),
      preview: async () => ({}),
      resetId: async () => ({ ok: true }),
    },
    usagePass: { lastPassAt: Date.now(), refresh: async () => {}, rows: async () => [] },
    t3rpc: async () => ({ call: async () => ({}) }),
    withTimeout: async (p) => p,
    siteIcons: { get: async () => null } as never,
    threadPreviews: async () => ({}),
    threadMeta: { get: async () => ({}), toggleReaction: async () => ({}), addVoiceCall: async () => ({}) } as never,
    secretMasker: { revealToken: (tok: string) => (tok === "tok-1" ? { secret: "s3cr3t", label: "API" } : null) } as never,
    onProjectsDisabled: () => {},
    onSettleBotsEnabled: () => {},
    onProfilesToggled: async () => {},
    onAgentsMdChanged: async () => {},
    isHttps: () => false,
    resolveUser: async () => current,
    send: h.send,
    readBody: h.readBody,
    requireJson: h.requireJson,
  });

  for (const roleUser of [member, viewer, null]) {
    current = roleUser;
    assert.equal((await h.call(routes.handle, "PUT", "/api/settings", { userName: "Hacker" })).status, 403);
    assert.equal((await h.call(routes.handle, "PUT", "/api/access/password", { password: "pw" })).status, 403);
    assert.equal((await h.call(routes.handle, "POST", "/api/access/tailscale", { on: true })).status, 403);
    assert.equal((await h.call(routes.handle, "POST", "/api/access/tunnel", { on: true })).status, 403);
    assert.equal((await h.call(routes.handle, "PUT", "/api/telemetry", { enabled: true })).status, 403);
    assert.equal((await h.call(routes.handle, "POST", "/api/telemetry/reset-id")).status, 403);
    assert.equal((await h.call(routes.handle, "POST", "/api/secrets/reveal", { token: "tok-1" })).status, 403);
    // Read-only GET /api/settings remains readable for UI rendering.
    assert.equal((await h.call(routes.handle, "GET", "/api/settings")).status, 200);
  }
  assert.ok(audits.some((a) => a.action === "settings.update" && a.status === "denied"));
  assert.ok(audits.some((a) => a.action === "secret.reveal" && a.status === "denied"));

  // Admin succeeds on all mutations and reveal.
  current = admin;
  const updated = await h.call(routes.handle, "PUT", "/api/settings", { userName: "Sam" });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.userName, "Sam");
  const revealed = await h.call(routes.handle, "POST", "/api/secrets/reveal", { token: "tok-1" });
  assert.equal(revealed.status, 200);
  assert.equal(revealed.body.secret, "s3cr3t");

  // Single-owner mode (teamMode = false) stays open.
  teamMode = false;
  current = viewer;
  assert.equal((await h.call(routes.handle, "PUT", "/api/telemetry", { enabled: false })).status, 200);
});
