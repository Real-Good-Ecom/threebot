import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createGatewayAuth } from "./gateway-auth.mts";
import { createMainBotRegistry } from "./main-bot.mts";
import { formatRoomLine } from "./room-lines.mts";
import { promptFor } from "./room-turn.mts";
import type { Room, RoomMember } from "./rooms.mts";
import { createAuthRoutes } from "./routes/auth.mts";
import { canJoinRooms } from "./routes/rooms.mts";
import {
  canApprove,
  canSend,
  displayNameFromEmail,
  parseTeamConfig,
  resolveTeamUser,
  roleForEmail,
  sanitizeDisplayName,
  toTurnSender,
  type TeamUser,
} from "./team-auth.mts";

test("parseTeamConfig defaults to disabled when no TEAM_* vars are configured", () => {
  const config = parseTeamConfig({});
  assert.equal(config.enabled, false);
  assert.equal(config.admins.size, 0);
  assert.equal(config.members.size, 0);
  assert.equal(config.viewers.size, 0);
});

test("parseTeamConfig normalizes emails, splits mixed delimiters, and roleForEmail fails closed", () => {
  const config = parseTeamConfig({
    TEAM_ADMINS: " Alice@Example.com, bob@example.com ",
    TEAM_MEMBERS: "bob@example.com; carol.dev@example.com\ndave@example.com",
    TEAM_VIEWERS: "eve@example.com",
  });
  assert.equal(config.enabled, true);
  assert.equal(roleForEmail("alice@example.com", config), "admin");
  // Precedence: admin beats member when listed in both.
  assert.equal(roleForEmail("BOB@EXAMPLE.COM", config), "admin");
  assert.equal(roleForEmail("carol.dev@example.com", config), "member");
  assert.equal(roleForEmail("dave@example.com", config), "member");
  assert.equal(roleForEmail("eve@example.com", config), "viewer");
  // Fail-closed: unknown authenticated email gets viewer.
  assert.equal(roleForEmail("stranger@example.com", config), "viewer");
  assert.equal(roleForEmail("", config), "viewer");
});

test("resolveTeamUser falls back to single-owner admin when Team Mode is off", () => {
  const config = parseTeamConfig({});
  const user = resolveTeamUser({
    config,
    identity: { source: "tailscale", email: "teammate@example.com", name: "Teammate" },
    ownerName: "Owner Name",
  });
  assert.deepEqual(user, {
    id: "owner",
    email: null,
    name: "Owner Name",
    role: "admin",
    source: "owner",
  });
  assert.equal(canSend(user), true);
  assert.equal(canApprove(user), true);
});

test("resolveTeamUser resolves Tailscale and Cloudflare roles and sanitizes names", () => {
  const config = parseTeamConfig({
    TEAM_ADMINS: "owner@example.com",
    TEAM_MEMBERS: "alice.smith@example.com",
    TEAM_VIEWERS: "viewer@example.com",
  });

  const member = resolveTeamUser({
    config,
    identity: { source: "tailscale", email: "ALICE.SMITH@example.com", name: "Alice\nSmith\t" },
  });
  assert.deepEqual(member, {
    id: "tailscale:alice.smith@example.com",
    email: "alice.smith@example.com",
    name: "Alice Smith",
    role: "member",
    source: "tailscale",
  });
  assert.equal(canSend(member), true);
  assert.equal(canApprove(member), false);
  assert.deepEqual(toTurnSender(member), {
    id: "tailscale:alice.smith@example.com",
    name: "Alice Smith",
    role: "member",
  });

  const cfUnknown = resolveTeamUser({
    config,
    identity: { source: "cloudflare", email: "guest.user@example.com" },
  });
  assert.deepEqual(cfUnknown, {
    id: "cloudflare:guest.user@example.com",
    email: "guest.user@example.com",
    name: "Guest User",
    role: "viewer",
    source: "cloudflare",
  });
  assert.equal(canSend(cfUnknown), false);
  assert.equal(canApprove(cfUnknown), false);
  assert.equal(displayNameFromEmail("jane_doe-dev@example.com"), "Jane Doe Dev");
  assert.equal(sanitizeDisplayName("a".repeat(120)).length, 80);
});

test("gateway-auth ignores spoofed Tailscale/Cloudflare headers on direct localhost requests", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "team-auth-gw-"));
  try {
    const auth = await createGatewayAuth({
      appDir: dir,
      dataRoot: dir,
      localPort: 3780,
      envPassword: "test-owner-password",
      appUrl: "",
      secondaryProfile: false,
      env: {
        THREEBOT_TRUST_LOCAL: "1",
        TEAM_ADMINS: "owner@example.com",
        TEAM_VIEWERS: "spoof@example.com",
      },
    });
    assert.equal(auth.teamMode, true);
    const spoofedReq = {
      headers: {
        host: "127.0.0.1:3780",
        cookie: `${auth.cookieName}=${auth.makeSession()}`,
        "tailscale-user-login": "spoof@example.com",
        "tailscale-user-name": "Spoofed User",
        "cf-access-authenticated-user-email": "spoof@example.com",
      },
      socket: { remoteAddress: "127.0.0.1", localPort: 3780 },
    } as unknown as IncomingMessage;

    const user = await auth.resolveUser(spoofedReq, "Local Owner");
    assert.deepEqual(user, {
      id: "owner",
      email: null,
      name: "Local Owner",
      role: "admin",
      source: "owner",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("gateway-auth fails closed in Team Mode when no password, CF Access, Tailnet, or THREEBOT_TRUST_LOCAL is configured", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "team-auth-failclosed-"));
  try {
    const auth = await createGatewayAuth({
      appDir: dir,
      dataRoot: dir,
      localPort: 3780,
      envPassword: "",
      appUrl: "",
      secondaryProfile: false,
      env: {
        TEAM_ADMINS: "owner@example.com",
        TEAM_VIEWERS: "guest@example.com",
      },
    });
    assert.equal(auth.teamMode, true);
    const directReq = {
      headers: { host: "127.0.0.1:3780" },
      socket: { remoteAddress: "127.0.0.1", localPort: 3780 },
    } as unknown as IncomingMessage;
    assert.equal(await auth.authed(directReq), false);
    assert.equal(await auth.resolveUser(directReq), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GET /api/me returns 401 when unauthenticated and { teamMode, user } when authenticated", async () => {
  let currentUser: TeamUser | null = null;
  let lastStatus = 0;
  let lastBody: unknown = null;
  let lastHeaders: Record<string, string> | undefined;

  const authRoutes = createAuthRoutes({
    cookieName: "bot_session",
    makeSession: () => "sess",
    sign: (v) => v,
    passwordRequired: async () => true,
    passwordMatches: async () => false,
    authed: async () => Boolean(currentUser),
    hasAccess: false,
    readBody: async () => ({}),
    send: (_res, status, body, headers) => {
      lastStatus = status;
      lastBody = body;
      lastHeaders = headers as Record<string, string> | undefined;
    },
    isHttps: () => false,
    teamMode: true,
    resolveUser: async () => currentUser,
  });

  const req = { method: "GET", headers: { host: "127.0.0.1:3780" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  const res = {} as ServerResponse;

  const handled1 = await authRoutes.handle(req, res, new URL("http://127.0.0.1:3780/api/me"));
  assert.equal(handled1, true);
  assert.equal(lastStatus, 401);
  assert.deepEqual(lastBody, { error: "login required" });
  assert.equal(lastHeaders?.["cache-control"], "no-store");

  currentUser = {
    id: "tailscale:alice@example.com",
    email: "alice@example.com",
    name: "Alice",
    role: "member",
    source: "tailscale",
  };
  const handled2 = await authRoutes.handle(req, res, new URL("http://127.0.0.1:3780/api/me"));
  assert.equal(handled2, true);
  assert.equal(lastStatus, 200);
  assert.deepEqual(lastBody, { teamMode: true, user: currentUser, spacesActive: false, spaces: [] });
  assert.equal(lastHeaders?.["cache-control"], "no-store");
});

test("canJoinRooms allows native Bots and opt-in adopted Bots while excluding default adopted Bots", () => {
  assert.equal(canJoinRooms({ adopted: false }), true);
  assert.equal(canJoinRooms({ adopted: false, allowInRooms: false }), true);
  assert.equal(canJoinRooms({ adopted: true }), false);
  assert.equal(canJoinRooms({ adopted: true, allowInRooms: false }), false);
  assert.equal(canJoinRooms({ adopted: true, allowInRooms: true }), true);
});

test("main-bot metadata validates allowInRooms as boolean", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "team-auth-bot-"));
  try {
    const botFile = (slug: string) => path.join(dir, slug, ".bot", "bot.json");
    await mkdir(path.dirname(botFile("builder")), { recursive: true });
    await writeFile(botFile("builder"), JSON.stringify({ name: "Builder", createdAt: "2026-01-01T00:00:00Z" }));
    await mkdir(path.dirname(botFile("invalid")), { recursive: true });
    await writeFile(botFile("invalid"), JSON.stringify({ name: "Invalid", createdAt: "2026-01-01T00:00:00Z", allowInRooms: "yes" }));

    const registry = createMainBotRegistry({ botsRoot: dir });
    const bots = await registry.list();
    assert.deepEqual(bots.map((bot) => bot.slug), ["builder"], "non-boolean allowInRooms is rejected as malformed metadata");

    const updated = await registry.save("builder", { allowInRooms: true });
    assert.equal(updated.allowInRooms, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatRoomLine and promptFor preserve single-owner wording and attribute named human senders", () => {
  assert.equal(formatRoomLine({ at: "2026-01-01T00:00:00Z", author: { kind: "user" }, text: "hi" }), "User: hi");
  assert.equal(formatRoomLine({ at: "2026-01-01T00:00:00Z", author: { kind: "user", name: "Alice" }, text: "hi" }), "Alice: hi");

  const member: RoomMember = {
    slug: "alpha",
    name: "Alpha",
    threadId: "t1",
    status: "ready",
    model: null,
    runtimeMode: "auto",
    lastTurnAt: null,
    addedAt: "2026-01-01T00:00:00Z",
  };
  const room: Room = {
    id: "r1",
    name: "War Room",
    description: "",
    guidance: "",
    section: null,
    pinned: false,
    createdAt: "2026-01-01T00:00:00Z",
    settings: {
      mode: "panel",
      defaultResponder: "lead",
      lead: "alpha",
      model: "inherit",
      mentionPolicy: "anywhere",
      allowCrossMentions: true,
      maxWaves: 3,
      maxReplies: 10,
      memberTimeoutMin: 10,
      turnDeadlineMin: 20,
      notifications: true,
    },
    members: [member],
    formerMembers: [],
    turns: [],
  };

  const singleOwnerPrompt = promptFor({ room, member, message: { text: "Status?" }, lines: [] });
  assert.match(singleOwnerPrompt, /The user's message:\nStatus\?/);

  const teamPrompt = promptFor({
    room,
    member,
    message: { text: "Status?", sender: { id: "tailscale:alice@example.com", name: "Alice", role: "member" } },
    lines: [],
  });
  assert.match(teamPrompt, /Alice's message:\nStatus\?/);
});
