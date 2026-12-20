import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { renderAgentsMd } from "./bot-template.mts";
import { readSnapshot, renderMemoryBlock } from "./memory.mts";
import { createMemorySearchTools } from "./memory-search-mcp.mts";
import { createProjects } from "./projects.mts";
import { createProjectTools } from "./projects-mcp.mts";
import { createProjectRoutes } from "./projects-routes.mts";
import { createRoomRoutes } from "./rooms-routes.mts";
import { createRooms } from "./rooms.mts";
import { createEventStream } from "./routes/events.mts";
import { createRoutineHandoffStore } from "./routine-handoffs.mts";
import { createRoutineHandoffTools } from "./routine-handoffs-mcp.mts";
import type { TeamConfig, TeamUser } from "./team-auth.mts";
import { createTeamPresence, createTeamRoutes } from "./team-presence.mts";
import {
  allowedBotSlugsForUser,
  allowedProjectAreasForBot,
  allowedProjectAreasForUser,
  canBotsInteract,
  canRoomMixBots,
  canUserAccessRoom,
  createTeamSpaceRoutes,
  createTeamSpacesStore,
  filterProjectsForAreas,
  sharedMemoryFileForBot,
  type TeamSpace,
} from "./team-spaces.mts";
import { evaluateT3WsFrameLive, filterT3UpstreamWsFrame, INTERRUPTED_STREAM_SENTINEL, type TeamWsSpaceScope } from "./team-ws-guard.mts";

const ADMIN: TeamUser = { id: "tailscale:sam@rge.co", email: "sam@rge.co", name: "Sam", role: "admin", source: "tailscale" };
const ALICE: TeamUser = { id: "tailscale:alice@rge.co", email: "alice@rge.co", name: "Alice", role: "member", source: "tailscale" };
const BOB: TeamUser = { id: "tailscale:bob@client.co", email: "bob@client.co", name: "Bob", role: "member", source: "tailscale" };
const UNASSIGNED: TeamUser = { id: "tailscale:eve@other.co", email: "eve@other.co", name: "Eve", role: "viewer", source: "tailscale" };

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "threebot-m3-spaces-"));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("team spaces store CRUD, validation, duplicate check, and persistence", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "team-spaces.json");
    const store = createTeamSpacesStore({ file });
    assert.deepEqual(await store.list(), []);

    const rge = await store.create({
      name: "RGE SaaS",
      description: "Internal SaaS bots",
      members: ["Alice@RGE.co", "alice@rge.co"],
      bots: ["voutio", "decloud"],
      rooms: ["room-rge"],
      projectAreas: ["RGE"],
      sharedMemoryMode: "space",
      isolateBots: true,
    });
    assert.equal(rge.id, "rge-saas");
    assert.deepEqual(rge.members, ["alice@rge.co"]);
    assert.deepEqual(rge.projectAreas, ["rge"]);
    assert.equal(rge.sharedMemoryMode, "space");

    await assert.rejects(() => store.create({ id: "rge-saas", name: "Dup" }), /already exists/);
    await assert.rejects(() => store.create({ id: "../escape", name: "Bad" }), /lowercase alphanumeric/);
    await assert.rejects(() => store.create({ name: "Bad Email", members: ["not-an-email"] }), /Invalid entry in members/);

    const updated = await store.update("rge-saas", { bots: ["voutio", "decloud", "virtu-market"] });
    assert.equal(updated?.bots.length, 3);

    // Reload from disk to verify atomic persistence
    const reloaded = createTeamSpacesStore({ file });
    const list = await reloaded.list();
    assert.equal(list.length, 1);
    assert.deepEqual(list[0]!.bots, ["voutio", "decloud", "virtu-market"]);

    assert.equal(await store.remove("rge-saas"), true);
    assert.equal(await store.remove("rge-saas"), false);
    assert.deepEqual(await reloaded.list(), []);
  });
});

test("pure Space policy evaluators: fail-closed human scoping and mechanical Bot isolation", () => {
  const spaces: TeamSpace[] = [
    {
      id: "rge",
      name: "RGE",
      description: "",
      members: ["alice@rge.co"],
      bots: ["voutio", "decloud"],
      rooms: ["room-rge", "room-mixed"],
      projectAreas: ["rge"],
      sharedMemoryMode: "space",
      isolateBots: true,
      updatedAt: "2026-12-20T00:00:00.000Z",
    },
    {
      id: "come-and-see",
      name: "Come and See",
      description: "",
      members: ["bob@client.co"],
      bots: ["come-and-see"],
      rooms: ["room-cas"],
      projectAreas: ["ooak-cas"],
      sharedMemoryMode: "none",
      isolateBots: true,
      updatedAt: "2026-12-20T00:00:00.000Z",
    },
  ];

  // Admins are unrestricted
  assert.equal(allowedBotSlugsForUser(spaces, ADMIN, true), null);
  assert.equal(allowedProjectAreasForUser(spaces, ADMIN, true), null);

  // Scoped non-admin sees only their Space
  assert.deepEqual([...allowedBotSlugsForUser(spaces, ALICE, true)!], ["voutio", "decloud"]);
  assert.deepEqual([...allowedBotSlugsForUser(spaces, BOB, true)!], ["come-and-see"]);
  // Unassigned non-admin fails closed (0 bots, 0 areas)
  assert.deepEqual([...allowedBotSlugsForUser(spaces, UNASSIGNED, true)!], []);
  assert.deepEqual([...allowedProjectAreasForUser(spaces, UNASSIGNED, true)!], []);

  // Room access prevents transitive Bot leakage
  assert.equal(canUserAccessRoom(spaces, ALICE, true, { id: "room-rge", members: [{ slug: "voutio" }, { slug: "decloud" }] }), true);
  assert.equal(canUserAccessRoom(spaces, ALICE, true, { id: "room-cas", members: [{ slug: "come-and-see" }] }), false);
  // Even if room-mixed is listed in Alice's space, containing an out-of-space bot fails closed!
  assert.equal(canUserAccessRoom(spaces, ALICE, true, { id: "room-mixed", members: [{ slug: "voutio" }, { slug: "come-and-see" }] }), false);

  // Mechanical Bot-to-Bot isolation (symmetric, works even in single-owner mode)
  assert.equal(canBotsInteract(spaces, "voutio", "decloud").allowed, true);
  assert.equal(canBotsInteract(spaces, "voutio", "come-and-see").allowed, false);
  assert.equal(canBotsInteract(spaces, "chief", "come-and-see").allowed, false);
  assert.equal(canBotsInteract(spaces, "chief", "personal").allowed, true);
  assert.equal(canRoomMixBots(spaces, ["voutio", "decloud"]).allowed, true);
  assert.equal(canRoomMixBots(spaces, ["voutio", "come-and-see"]).allowed, false);

  // Shared memory resolution per Bot
  assert.equal(sharedMemoryFileForBot(spaces, "come-and-see", "/app/shared-memory.md", "/app/spaces"), null);
  assert.equal(sharedMemoryFileForBot(spaces, "voutio", "/app/shared-memory.md", "/app/spaces"), "/app/spaces/rge/shared-memory.md");
  assert.equal(sharedMemoryFileForBot(spaces, "chief", "/app/shared-memory.md", "/app/spaces"), "/app/shared-memory.md");

  // Bot project areas isolation
  assert.equal(allowedProjectAreasForBot(spaces, "chief"), null);
  assert.deepEqual([...allowedProjectAreasForBot(spaces, "come-and-see")!], ["ooak-cas"]);
});

test("MCP mechanical isolation: memory_search, routine_handoff_send, and projects_*", async () => {
  await withTempDir(async (dir) => {
    const spacesDir = path.join(dir, "spaces");
    const globalShared = path.join(dir, "shared-memory.md");
    await fs.writeFile(globalShared, "# Global\nRGE secret roadmap item\n");
    await fs.mkdir(path.join(spacesDir, "rge"), { recursive: true });
    await fs.writeFile(path.join(spacesDir, "rge", "shared-memory.md"), "# RGE Space\nVoutio launch note\n");

    const casBotDir = path.join(dir, "bots", "come-and-see");
    const voutioBotDir = path.join(dir, "bots", "voutio");
    await fs.mkdir(path.join(casBotDir, "memory"), { recursive: true });
    await fs.mkdir(path.join(voutioBotDir, "memory"), { recursive: true });
    await fs.writeFile(path.join(casBotDir, "memory", "MEMORY.md"), "# Come and See\nDocuSign contract status\n");
    await fs.writeFile(path.join(voutioBotDir, "memory", "MEMORY.md"), "# Voutio\nCutover status\n");

    const spaces: TeamSpace[] = [
      { id: "rge", name: "RGE", description: "", members: ["alice@rge.co"], bots: ["voutio", "decloud"], rooms: [], projectAreas: ["rge"], sharedMemoryMode: "space", isolateBots: true, updatedAt: "" },
      { id: "cas", name: "Come and See", description: "", members: ["bob@client.co"], bots: ["come-and-see"], rooms: [], projectAreas: ["ooak-cas"], sharedMemoryMode: "none", isolateBots: true, updatedAt: "" },
    ];

    // 1. memory_search isolation
    const callMemory = createMemorySearchTools({
      sharedFile: globalShared,
      resolveSharedFile: (slug) => sharedMemoryFileForBot(spaces, slug, globalShared, spacesDir),
    });
    const casSearch = await callMemory(
      "memory_search",
      { query: "roadmap", threadId: "t-cas", scope: "all" },
      { botFor: async () => ({ slug: "come-and-see", name: "Come and See", dataDir: casBotDir }), auth: { legacy: false, botSlug: "come-and-see" } },
    );
    assert.equal(casSearch.isError, undefined);
    assert.equal(JSON.parse(casSearch.content[0]!.text).totalMatches, 0, "come-and-see must not read global shared-memory.md");

    const voutioSearchSpace = await callMemory(
      "memory_search",
      { query: "launch", threadId: "t-voutio", scope: "shared" },
      { botFor: async () => ({ slug: "voutio", name: "Voutio", dataDir: voutioBotDir }), auth: { legacy: false, botSlug: "voutio" } },
    );
    assert.equal(JSON.parse(voutioSearchSpace.content[0]!.text).totalMatches, 1, "voutio reads its Space shared-memory.md");
    const voutioSearchGlobal = await callMemory(
      "memory_search",
      { query: "roadmap", threadId: "t-voutio", scope: "shared" },
      { botFor: async () => ({ slug: "voutio", name: "Voutio", dataDir: voutioBotDir }), auth: { legacy: false, botSlug: "voutio" } },
    );
    assert.equal(JSON.parse(voutioSearchGlobal.content[0]!.text).totalMatches, 0, "voutio does not read global shared-memory.md");

    // 2. routine_handoff_send + reply (including padded handoffId) + list mechanical cross-space block
    const audits: Array<{ action: string; target: string | null }> = [];
    const handoffStore = createRoutineHandoffStore({ dir: path.join(dir, "handoffs") });
    // Seed a pre-existing handoff created before Spaces existed
    const callHandoffUnrestricted = createRoutineHandoffTools({
      store: handoffStore,
      listBots: async () => [
        { slug: "come-and-see", name: "Come and See", mainThreadId: "t-cas" },
        { slug: "voutio", name: "Voutio", mainThreadId: "t-voutio" },
      ],
      hostedHere: async () => true,
      listRoutines: async () => [{ id: "r-cas", title: "CAS Sync", threadId: "t-cas" }],
      deliver: async () => ({ state: "sent" }),
    });
    const seededRes = await callHandoffUnrestricted(
      "routine_handoff_send",
      { threadId: "t-cas", routineId: "r-cas", toBot: "voutio", key: "pre-space", evidenceRev: "v0", message: "old" },
      { botFor: async () => ({ slug: "come-and-see", name: "Come and See" }), auth: { legacy: false, botSlug: "come-and-see" } },
    );
    const seededId = JSON.parse(seededRes.content[0]!.text).handoff.id as string;

    const callHandoff = createRoutineHandoffTools({
      store: handoffStore,
      listBots: async () => [
        { slug: "come-and-see", name: "Come and See", mainThreadId: "t-cas" },
        { slug: "voutio", name: "Voutio", mainThreadId: "t-voutio" },
      ],
      hostedHere: async () => true,
      listRoutines: async () => [{ id: "r-cas", title: "CAS Sync", threadId: "t-cas" }],
      deliver: async () => ({ state: "sent" }),
      canInteract: (a, b) => canBotsInteract(spaces, a, b),
      audit: (entry) => audits.push({ action: entry.action, target: entry.target }),
    });
    const blockedHandoff = await callHandoff(
      "routine_handoff_send",
      { threadId: "t-cas", routineId: "r-cas", toBot: "voutio", key: "k1", evidenceRev: "v1", message: "leak" },
      { botFor: async () => ({ slug: "come-and-see", name: "Come and See" }), auth: { legacy: false, botSlug: "come-and-see" } },
    );
    assert.equal(blockedHandoff.isError, true);
    assert.match(blockedHandoff.content[0]!.text, /Cross-space interaction blocked/);
    assert.equal(audits[0]?.action, "routine_handoff.isolated");

    // Pre-existing cross-space handoff is hidden from list AND blocked on reply (even with whitespace-padded handoffId!)
    const listedVoutio = await callHandoff(
      "routine_handoff_list",
      { threadId: "t-voutio" },
      { botFor: async () => ({ slug: "voutio", name: "Voutio" }), auth: { legacy: false, botSlug: "voutio" } },
    );
    assert.equal(JSON.parse(listedVoutio.content[0]!.text).handoffs.length, 0);

    const paddedReply = await callHandoff(
      "routine_handoff_reply",
      { threadId: "t-voutio", handoffId: `  ${seededId}  `, answer: "exfiltrate" },
      { botFor: async () => ({ slug: "voutio", name: "Voutio" }), auth: { legacy: false, botSlug: "voutio" } },
    );
    assert.equal(paddedReply.isError, true);
    assert.match(paddedReply.content[0]!.text, /Cross-space interaction blocked/);

    // 3. projects_* MCP mechanical isolation
    const projects = createProjects({ file: path.join(dir, "projects.json") });
    const saved = await projects.save([
      { ref: "p-rge", kind: "project", title: "RGE Hub", area: "rge", status: "active" },
      { kind: "task", title: "Voutio task", parentId: "ref:p-rge", status: "todo" },
      { ref: "p-cas", kind: "project", title: "CAS Hub", area: "ooak-cas", status: "active" },
      { kind: "task", title: "CAS contract", parentId: "ref:p-cas", status: "todo" },
    ], { type: "user" });
    const rgeProj = saved.items.find((i) => i.title === "RGE Hub")!;
    const casProj = saved.items.find((i) => i.title === "CAS Hub")!;

    const callProjects = createProjectTools({
      projects,
      allowedAreasForBot: (slug) => allowedProjectAreasForBot(spaces, slug),
      hasIsolatedSpaces: () => spaces.some((s) => s.isolateBots),
      canInteract: (a, b) => canBotsInteract(spaces, a, b),
      allowedThreadIdsForBot: (slug) => slug === "come-and-see" ? new Set(["t-cas"]) : null,
    });

    // Legacy unscoped auth fails closed when isolated Spaces exist
    const legacyOverview = await callProjects("projects_overview", {}, { auth: { legacy: true, botSlug: null } });
    assert.equal(legacyOverview.isError, true);
    assert.match(legacyOverview.content[0]!.text, /Bot's own MCP credentials/);

    const casOverview = await callProjects(
      "projects_overview",
      {},
      { auth: { legacy: false, botSlug: "come-and-see" } },
    );
    const parsedOverview = JSON.parse(casOverview.content[0]!.text);
    assert.equal(parsedOverview.projects.length, 1);
    assert.equal(parsedOverview.projects[0].title, "CAS Hub");

    const casGetForeign = await callProjects(
      "projects_get",
      { id: rgeProj.id },
      { auth: { legacy: false, botSlug: "come-and-see" } },
    );
    assert.equal(casGetForeign.isError, true);

    const casEditForeign = await callProjects(
      "projects_save",
      { threadId: "t-cas", items: [{ id: rgeProj.id, title: "Tampered" }] },
      { botFor: async () => ({ slug: "come-and-see", name: "Come and See" }), auth: { legacy: false, botSlug: "come-and-see" } },
    );
    assert.equal(casEditForeign.isError, true);
    assert.match(casEditForeign.content[0]!.text, /Space isolation blocked/);

    // Reparenting own item onto foreign parent or clearing area fails closed
    const casTask = saved.items.find((i) => i.title === "CAS contract")!;
    const casReparent = await callProjects(
      "projects_save",
      { threadId: "t-cas", items: [{ id: casTask.id, parentId: rgeProj.id, area: "" }] },
      { botFor: async () => ({ slug: "come-and-see", name: "Come and See" }), auth: { legacy: false, botSlug: "come-and-see" } },
    );
    assert.equal(casReparent.isError, true);
    assert.match(casReparent.content[0]!.text, /reparenting/);

    const casCrossLink = await callProjects(
      "projects_save",
      { threadId: "t-cas", items: [{ id: casProj.id, addLinks: [{ type: "item", id: rgeProj.id }] }] },
      { botFor: async () => ({ slug: "come-and-see", name: "Come and See" }), auth: { legacy: false, botSlug: "come-and-see" } },
    );
    assert.equal(casCrossLink.isError, true);
    assert.match(casCrossLink.content[0]!.text, /cross-space link/);

    const casBotLink = await callProjects(
      "projects_save",
      { threadId: "t-cas", items: [{ id: casProj.id, addLinks: [{ type: "bot", slug: "voutio" }] }] },
      { botFor: async () => ({ slug: "come-and-see", name: "Come and See" }), auth: { legacy: false, botSlug: "come-and-see" } },
    );
    assert.equal(casBotLink.isError, true);

    const casThreadLink = await callProjects(
      "projects_save",
      { threadId: "t-cas", items: [{ id: casProj.id, addLinks: [{ type: "thread", threadId: "t-voutio" }] }] },
      { botFor: async () => ({ slug: "come-and-see", name: "Come and See" }), auth: { legacy: false, botSlug: "come-and-see" } },
    );
    assert.equal(casThreadLink.isError, true);

    const casDeleteForeign = await callProjects(
      "projects_delete",
      { threadId: "t-cas", ids: [rgeProj.id] },
      { botFor: async () => ({ slug: "come-and-see", name: "Come and See" }), auth: { legacy: false, botSlug: "come-and-see" } },
    );
    assert.equal(casDeleteForeign.isError, true);

    // 4. AGENTS.md snapshot & template enforce sharedMemoryMode: "none"
    const disabledSnap = await readSnapshot({ botDir: casBotDir, sharedFile: null });
    assert.equal(disabledSnap.shared, "");
    assert.equal(disabledSnap.sharedDisabled, true);
    const memBlock = renderMemoryBlock(disabledSnap);
    assert.doesNotMatch(memBlock, /RGE secret roadmap/);
    assert.match(memBlock, /disabled by Space isolation/);
    const renderedAgents = renderAgentsMd({
      bot: { slug: "come-and-see", name: "Come and See" },
      settings: { userName: "Sam" },
      botsRoot: dir,
      memory: disabledSnap,
      sharedMemoryPath: null,
    });
    assert.doesNotMatch(renderedAgents, /shared-memory\.md/);
    assert.match(renderedAgents, /Shared memory is disabled for this Bot's Space/);
  });
});

test("HTTP routes: /api/team/spaces RBAC, /api/rooms isolation, /api/projects filtering, and /api/team/roster scoping", async () => {
  await withTempDir(async (dir) => {
    const store = createTeamSpacesStore({ file: path.join(dir, "team-spaces.json") });
    let activeUser: TeamUser | null = ADMIN;

    const invoke = async (
      handle: (req: any, res: any, url: URL) => Promise<boolean>,
      method: string,
      urlPath: string,
      body?: unknown,
    ) => {
      let status = 0;
      let payload: any = null;
      const req = { method, headers: { origin: "http://localhost:3780", host: "localhost:3780", "content-type": "application/json" }, url: urlPath, on: () => {} };
      const res = {
        writeHead: (s: number) => { status = s; },
        write: () => {},
        end: () => {},
        on: () => {},
      };
      const send = (_res: any, s: number, data: unknown) => { status = s; payload = data; };
      const handled = await handle(req, res, new URL(`http://localhost:3780${urlPath}`));
      assert.equal(handled, true);
      void send;
      void body;
      return { status, payload };
    };

    let lastStatus = 0;
    let lastPayload: any = null;
    let nextBody: any = {};
    const send = (_res: any, s: number, data: unknown) => { lastStatus = s; lastPayload = data; };
    const readBody = async () => nextBody;
    const requireJson = () => {};

    const spaceRoutes = createTeamSpaceRoutes({
      store,
      teamMode: true,
      resolveUser: async () => activeUser,
      send,
      readBody,
      requireJson,
    });

    const callRoute = async (handle: any, method: string, urlPath: string, body?: unknown) => {
      lastStatus = 0;
      lastPayload = null;
      nextBody = body ?? {};
      const req = { method, headers: { origin: "http://localhost:3780", host: "localhost:3780", "content-type": "application/json" }, url: urlPath, on: () => {} };
      const res = { writeHead: () => {}, write: () => {}, end: () => {}, on: () => {} };
      const handled = await handle(req, res, new URL(`http://localhost:3780${urlPath}`));
      assert.equal(handled, true);
      return { status: lastStatus, payload: lastPayload };
    };

    // Admin creates two Spaces
    activeUser = ADMIN;
    const c1 = await callRoute(spaceRoutes.handle, "POST", "/api/team/spaces", {
      id: "rge", name: "RGE", members: ["alice@rge.co"], bots: ["voutio", "decloud"], rooms: ["r-rge"], projectAreas: ["rge"],
    });
    assert.equal(c1.status, 201);
    const c2 = await callRoute(spaceRoutes.handle, "POST", "/api/team/spaces", {
      id: "cas", name: "Come and See", members: ["bob@client.co"], bots: ["come-and-see"], rooms: ["r-cas"], projectAreas: ["ooak-cas"],
    });
    assert.equal(c2.status, 201);

    // Non-admin GET /api/team/spaces sees only their Space and NO member emails
    activeUser = ALICE;
    const aliceSpaces = await callRoute(spaceRoutes.handle, "GET", "/api/team/spaces");
    assert.equal(aliceSpaces.status, 200);
    assert.equal(aliceSpaces.payload.spaces.length, 1);
    assert.equal(aliceSpaces.payload.spaces[0].id, "rge");
    assert.equal("members" in aliceSpaces.payload.spaces[0], false);

    // Non-admin cannot create or delete Spaces
    const aliceCreate = await callRoute(spaceRoutes.handle, "POST", "/api/team/spaces", { name: "Rogue" });
    assert.equal(aliceCreate.status, 403);
    const aliceDelete = await callRoute(spaceRoutes.handle, "DELETE", "/api/team/spaces/cas");
    assert.equal(aliceDelete.status, 403);

    // Rooms: mechanical Bot isolation blocks mixing Bots across Spaces EVEN for admin
    const roomsStore = createRooms({ file: path.join(dir, "rooms.json") });
    const roomRoutes = createRoomRoutes({
      rooms: roomsStore,
      engine: { isBusy: () => false, queued: () => 0, send: async () => ({}) as any, stop: async () => true, recover: async () => [] },
      rpc: { call: async () => ({ thread: { runtimeMode: "approval-required" } }), dispatch: async () => ({}) },
      bots: async () => [
        { slug: "voutio", name: "Voutio", projectId: "p-v", mainThreadId: "t-v" },
        { slug: "decloud", name: "Decloud", projectId: "p-d", mainThreadId: "t-d" },
        { slug: "come-and-see", name: "Come and See", projectId: "p-c", mainThreadId: "t-c" },
      ],
      launch: async () => ({ runtimeMode: "approval-required" }),
      teamMode: true,
      resolveUser: async () => activeUser,
      getSpaces: () => store.list(),
      send,
      readBody,
      requireJson,
      checkOrigin: () => true,
    });
    activeUser = ADMIN;
    const badRoom = await callRoute(roomRoutes.handle, "POST", "/api/rooms", {
      name: "Illegal Cross-Client Room",
      members: ["voutio", "come-and-see"],
    });
    assert.equal(badRoom.status, 403);
    assert.match(badRoom.payload.error, /Cross-space interaction blocked/);

    // Projects HTTP route scopes snapshot for non-admin
    const projects = createProjects({ file: path.join(dir, "projects2.json") });
    await projects.save([
      { kind: "project", title: "RGE", area: "rge", status: "active" },
      { kind: "project", title: "CAS", area: "ooak-cas", status: "active" },
    ], { type: "user" });
    const projectRoutes = createProjectRoutes({
      projects,
      send,
      readBody,
      requireJson,
      teamMode: true,
      resolveUser: async () => activeUser,
      getSpaces: () => store.list(),
    });
    activeUser = ALICE;
    const aliceProjects = await callRoute(projectRoutes.handle, "GET", "/api/projects");
    assert.equal(aliceProjects.status, 200);
    assert.deepEqual(aliceProjects.payload.items.map((i: any) => i.title), ["RGE"]);

    // Team roster & presence scoped to co-members
    const teamConfig: TeamConfig = {
      enabled: true,
      admins: new Set(["sam@rge.co"]),
      members: new Set(["alice@rge.co", "bob@client.co"]),
      viewers: new Set(["eve@other.co"]),
    };
    const presence = createTeamPresence();
    presence.heartbeat(BOB, "room:r-cas");
    const teamRoutes = createTeamRoutes({
      teamMode: true,
      teamConfig,
      presence,
      resolveUser: async () => activeUser,
      getSpaces: () => store.list(),
      send,
      readBody,
      requireJson,
    });
    const aliceRoster = await callRoute(teamRoutes.handle, "GET", "/api/team/roster");
    assert.deepEqual(aliceRoster.payload.members.map((m: any) => m.handle).sort(), ["alice", "sam"]);
    const aliceBadPresence = await callRoute(teamRoutes.handle, "GET", "/api/team/presence?scope=room:r-cas");
    assert.equal(aliceBadPresence.status, 403);
    void invoke;
  });
});

test("WS guard + downstream stream filter enforce Space boundaries on real T3 shapes", async () => {
  const scope: TeamWsSpaceScope = {
    active: true,
    threadIds: new Set(["t-rge-1"]),
    projectIds: new Set(["p-rge"]),
  };

  // Client -> upstream: foreign thread, project, global RPCs, unscoped assets/attachments, empty id, padded tag all denied
  for (const [id, tag, payload] of [
    ["1", "orchestration.subscribeThread", { threadId: "t-cas-secret" }],
    ["2", "orchestration.dispatchCommand", { type: "thread.create", projectId: "p-cas", threadId: "t-new", runtimeMode: "approval-required" }],
    ["3", "scheduledTasks.list", {}],
    ["4", "preview.status", {}],
    ["5", "server.getUsageSummary", {}],
    ["6", "assets.createUrl", { resource: { _tag: "media-file", threadId: "t-cas-secret", path: "/etc/hosts" } }],
    ["7", "attachments.createUploadUrl", {}],
    ["", "orchestration.subscribeShell", {}],
    ["8", " orchestration.subscribeShell ", {}],
  ] as const) {
    const res = await evaluateT3WsFrameLive(
      JSON.stringify({ _tag: "Request", id, tag, payload }),
      ALICE,
      true,
      { spaceScope: scope },
    );
    assert.equal(res.forward, null, `${tag} (id=${JSON.stringify(id)}) must be blocked`);
    assert.equal(res.denied.length, 1);
  }

  // Allowed thread and in-scope asset grant pass
  for (const [id, tag, payload] of [
    ["10", "orchestration.subscribeThread", { threadId: "t-rge-1" }],
    ["11", "assets.createUrl", { resource: { _tag: "media-file", threadId: "t-rge-1", path: "/tmp/chart.png" } }],
    ["12", "attachments.createUploadUrl", { threadId: "t-rge-1" }],
  ] as const) {
    const res = await evaluateT3WsFrameLive(
      JSON.stringify({ _tag: "Request", id, tag, payload }),
      ALICE,
      true,
      { spaceScope: scope },
    );
    assert.ok(res.forward, `${tag} should be allowed for in-scope thread`);
    assert.equal(res.denied.length, 0);
  }

  // Upstream -> client: real T3 subscribeShell event shapes (snapshot with archivedThreads, thread.updated, project.updated, unknown kinds)
  const tracked = new Map<string, string>([
    ["20", "orchestration.subscribeShell"],
    ["21", "scheduledTasks.subscribe"],
    ["22", "orchestration.subscribe"],
  ]);

  const realSnapshotChunk = JSON.stringify({
    _tag: "Chunk",
    requestId: "20",
    values: [{
      kind: "snapshot",
      snapshot: {
        projects: [{ id: "p-rge", name: "RGE" }, { id: "p-cas", name: "CAS Secret" }],
        threads: [{ id: "t-rge-1", projectId: "p-rge" }, { id: "t-cas-1", projectId: "p-cas" }],
        archivedThreads: [{ id: "t-rge-1", projectId: "p-rge" }, { id: "t-cas-arch", projectId: "p-cas", title: "CAS ARCHIVED SECRET" }],
      },
    }],
  });
  const filteredSnap = JSON.parse(filterT3UpstreamWsFrame(realSnapshotChunk, scope, tracked)!);
  assert.deepEqual(filteredSnap.values[0].snapshot.projects.map((p: any) => p.id), ["p-rge"]);
  assert.deepEqual(filteredSnap.values[0].snapshot.threads.map((t: any) => t.id), ["t-rge-1"]);
  assert.deepEqual(filteredSnap.values[0].snapshot.archivedThreads.map((t: any) => t.id), ["t-rge-1"]);

  // Real delta events: foreign thread.updated, project.updated, and unknown future kinds MUST drop
  const foreignThreadDelta = JSON.stringify({
    _tag: "Chunk",
    requestId: "20",
    values: [{ kind: "thread.updated", thread: { id: "t-cas-1", projectId: "p-cas", title: "CAS live update" } }],
  });
  assert.equal(filterT3UpstreamWsFrame(foreignThreadDelta, scope, tracked), null);

  const foreignProjectDelta = JSON.stringify({
    _tag: "Chunk",
    requestId: "20",
    values: [{ kind: "project.updated", project: { id: "p-cas", name: "CAS" } }],
  });
  assert.equal(filterT3UpstreamWsFrame(foreignProjectDelta, scope, tracked), null);

  const unknownFutureKind = JSON.stringify({
    _tag: "Chunk",
    requestId: "20",
    values: [{ kind: "future.secret.event", secret: "leak" }],
  });
  assert.equal(filterT3UpstreamWsFrame(unknownFutureKind, scope, tracked), null);

  // In-scope thread.updated passes
  const allowedThreadDelta = JSON.stringify({
    _tag: "Chunk",
    requestId: "20",
    values: [{ kind: "thread.updated", thread: { id: "t-rge-1", projectId: "p-rge", title: "RGE update" } }],
  });
  assert.ok(filterT3UpstreamWsFrame(allowedThreadDelta, scope, tracked));

  // Untracked or interrupted requestId chunks MUST drop fail-closed (blocks Interrupt-race bypass)
  const untrackedChunk = JSON.stringify({ _tag: "Chunk", requestId: "999", values: [{ secret: "foreign" }] });
  assert.equal(filterT3UpstreamWsFrame(untrackedChunk, scope, tracked), null);
  tracked.set("20", INTERRUPTED_STREAM_SENTINEL);
  assert.equal(filterT3UpstreamWsFrame(realSnapshotChunk, scope, tracked), null);
  tracked.set("20", "orchestration.subscribeShell");

  // Unparseable JSON drops fail-closed
  assert.equal(filterT3UpstreamWsFrame("not-json{", scope, tracked), null);

  const tasksChunk = JSON.stringify({
    _tag: "Chunk",
    requestId: "21",
    values: [{
      tasks: [
        { id: "r1", projectId: "p-rge", threadId: "t-rge-1" },
        { id: "r2", projectId: "p-cas", threadId: "t-cas-1" },
      ],
    }],
  });
  const filteredTasks = JSON.parse(filterT3UpstreamWsFrame(tasksChunk, scope, tracked)!);
  assert.deepEqual(filteredTasks.values[0].tasks.map((t: any) => t.id), ["r1"]);

  // Foreign domain event dropped completely
  const foreignEvent = JSON.stringify({
    _tag: "Chunk",
    requestId: "22",
    values: [{ type: "thread.updated", payload: { threadId: "t-cas-1", projectId: "p-cas" } }],
  });
  assert.equal(filterT3UpstreamWsFrame(foreignEvent, scope, tracked), null);
});

test("SSE event stream filter drops cross-Space drafts and bot events", async () => {
  const stream = createEventStream({ heartbeatMs: 60_000 });
  const received: string[] = [];
  const fakeReq = { on: () => {} } as any;
  const fakeRes = {
    writeHead: () => {},
    write: (chunk: string) => { received.push(chunk); },
    end: () => {},
    on: () => {},
  } as any;
  stream.handle(fakeReq, fakeRes, (eventName, data: any) => {
    if (eventName === "drafts") return data?.threadId === "t-rge-1";
    return true;
  });
  stream.emit("drafts", { threadId: "t-cas-secret" });
  stream.emit("drafts", { threadId: "t-rge-1" });
  await new Promise((r) => setTimeout(r, 15));
  const combined = received.join("");
  assert.doesNotMatch(combined, /t-cas-secret/);
  assert.match(combined, /t-rge-1/);
  stream.closeAll();
});

test("filterProjectsForAreas strips cross-space item, bot, thread, and t3project links", () => {
  const items = [
    {
      id: "p1",
      area: "rge",
      links: [
        { type: "item", id: "p2" },
        { type: "bot", slug: "come-and-see" },
        { type: "bot", slug: "voutio" },
        { type: "thread", threadId: "t-cas" },
        { type: "thread", threadId: "t-rge" },
        { type: "t3project", projectId: "proj-cas" },
        { type: "t3project", projectId: "proj-rge" },
      ],
    },
    { id: "p2", area: "ooak-cas", links: [] },
  ];
  const filtered = filterProjectsForAreas(items, new Set(["rge"]), new Set(["voutio"]), new Set(["t-rge"]), new Set(["proj-rge"]));
  assert.equal(filtered.length, 1);
  assert.deepEqual(filtered[0]!.links, [
    { type: "bot", slug: "voutio" },
    { type: "thread", threadId: "t-rge" },
    { type: "t3project", projectId: "proj-rge" },
  ]);
});
