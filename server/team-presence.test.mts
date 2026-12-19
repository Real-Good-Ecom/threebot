import assert from "node:assert/strict";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { test } from "node:test";
import { parseTeamConfig, type TeamUser } from "./team-auth.mts";
import {
  createTeamPresence,
  createTeamRoutes,
  normalizePresenceScope,
  parseHumanMentions,
  teamRosterFromConfig,
} from "./team-presence.mts";

const admin: TeamUser = { id: "tailscale:sam@example.com", email: "sam@example.com", name: "Sam", role: "admin", source: "tailscale" };
const member: TeamUser = { id: "tailscale:alex@example.com", email: "alex@example.com", name: "Alex", role: "member", source: "tailscale" };
const viewer: TeamUser = { id: "cloudflare:guest@example.com", email: "guest@example.com", name: "Guest", role: "viewer", source: "cloudflare" };

test("teamRosterFromConfig builds email-free deduplicated handles sorted by role", () => {
  const disabled = parseTeamConfig({});
  assert.deepEqual(teamRosterFromConfig(disabled), []);

  const config = parseTeamConfig({
    TEAM_ADMINS: "sam@example.com",
    TEAM_MEMBERS: "alex@one.com, alex@two.com, sam@example.com",
    TEAM_VIEWERS: "guest.user@example.com",
  });
  const roster = teamRosterFromConfig(config);
  assert.deepEqual(roster, [
    { handle: "sam", name: "Sam", role: "admin" },
    { handle: "alex", name: "Alex", role: "member" },
    { handle: "alex-2", name: "Alex", role: "member" },
    { handle: "guest.user", name: "Guest User", role: "viewer" },
  ]);
  // Never exposes raw email addresses in roster objects.
  assert.equal(JSON.stringify(roster).includes("@"), false);
});

test("parseHumanMentions matches @handle and @firstName while keeping Bot precedence", () => {
  const roster = teamRosterFromConfig(parseTeamConfig({
    TEAM_ADMINS: "sam.roberts@example.com",
    TEAM_MEMBERS: "alex@example.com, chief@example.com",
  }));
  const excludeBots = new Set(["chief", "alpha"]);
  const found = parseHumanMentions("Hey @sam and @alex, ask @chief to review (@sam again) not@email.com", roster, excludeBots);
  assert.deepEqual(found, [
    { handle: "sam.roberts", name: "Sam Roberts", role: "admin" },
    { handle: "alex", name: "Alex", role: "member" },
  ]);
});

test("createTeamPresence tracks scopes, prunes TTL, and bounds maxEntries", () => {
  let now = 10_000;
  const store = createTeamPresence({ ttlMs: 30_000, maxEntries: 2, now: () => now });

  assert.equal(normalizePresenceScope("room:abc-123"), "room:abc-123");
  assert.equal(normalizePresenceScope("room:../evil"), "app");

  const r1 = store.heartbeat(admin, "room:r1");
  assert.equal(r1.changed, true);
  assert.equal(r1.entries.length, 1);

  // Same user & scope again reports changed=false.
  now += 5_000;
  const r2 = store.heartbeat(admin, "room:r1");
  assert.equal(r2.changed, false);

  store.heartbeat(member, "room:r2");
  assert.equal(store.list("room:r1").length, 1);
  assert.equal(store.list("room:r2").length, 1);
  assert.equal(store.list().length, 2);

  // Third entry evicts oldest (admin @ 15_000).
  now += 1_000;
  store.heartbeat(viewer, "room:r1");
  assert.equal(store.list().length, 2);
  assert.equal(store.list().some((e) => e.id === admin.id), false);

  // TTL expiry prunes stale entries.
  now += 35_000;
  assert.deepEqual(store.list(), []);
});

test("createTeamRoutes serves roster/presence in Team Mode and stays empty when disabled", async () => {
  const config = parseTeamConfig({
    TEAM_ADMINS: "sam@example.com",
    TEAM_MEMBERS: "alex@example.com",
  });
  let current: TeamUser | null = member;
  let changes = 0;
  let clock = 10_000;
  const presence = createTeamPresence({ now: () => clock });

  type Out = { status: number; body: any; headers: OutgoingHttpHeaders };
  const send = (res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}) => {
    (res as unknown as { __out: Out }).__out = { status, body, headers };
  };
  const call = async (handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>, method: string, rawUrl: string, body?: unknown) => {
    const req = { method, headers: { "content-type": "application/json" }, __body: body } as unknown as IncomingMessage;
    const res = {} as unknown as ServerResponse & { __out?: Out };
    const handled = await handle(req, res, new URL(rawUrl, "http://127.0.0.1:4123"));
    assert.equal(handled, true);
    return res.__out!;
  };

  const routes = createTeamRoutes({
    teamMode: true,
    teamConfig: config,
    presence,
    resolveUser: async () => current,
    send,
    readBody: async (req) => (req as unknown as { __body: any }).__body,
    requireJson: () => {},
    onPresenceChange: () => { changes++; },
    broadcastIntervalMs: 1_000,
    now: () => clock,
  });

  const rosterRes = await call(routes.handle, "GET", "/api/team/roster");
  assert.equal(rosterRes.status, 200);
  assert.equal(rosterRes.body.teamMode, true);
  assert.equal(rosterRes.body.members.length, 2);

  const beatRes = await call(routes.handle, "POST", "/api/team/presence", { scope: "room:r1" });
  assert.equal(beatRes.status, 200);
  assert.equal(beatRes.body.online.length, 1);
  assert.equal(changes, 1);

  // Rapid scope flipping within throttle window does not amplify SSE broadcasts.
  await call(routes.handle, "POST", "/api/team/presence", { scope: "app" });
  await call(routes.handle, "POST", "/api/team/presence", { scope: "room:r1" });
  assert.equal(changes, 1);

  const listRes = await call(routes.handle, "GET", "/api/team/presence?scope=room:r1");
  assert.equal(listRes.body.online[0].name, "Alex");

  clock += 1_500;
  const leaveRes = await call(routes.handle, "POST", "/api/team/presence", { leave: true });
  assert.equal(leaveRes.status, 200);
  assert.equal(leaveRes.body.online.length, 0);
  assert.equal(changes, 2);

  // Unresolved caller fails closed with 403.
  current = null;
  const denied = await call(routes.handle, "POST", "/api/team/presence", { scope: "room:r1" });
  assert.equal(denied.status, 403);

  // Single-owner mode returns empty lists cleanly.
  const single = createTeamRoutes({
    teamMode: false,
    teamConfig: parseTeamConfig({}),
    presence: createTeamPresence(),
    resolveUser: async () => admin,
    send,
    readBody: async () => ({}),
    requireJson: () => {},
  });
  const singleRoster = await call(single.handle, "GET", "/api/team/roster");
  assert.deepEqual(singleRoster.body, { teamMode: false, members: [] });
});
