import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createNodeSync, isAllowedSyncPath } from "./node-sync.mts";
import { PeerRequestError } from "./peer-network.mts";
import { syncBotSkills } from "./bot-skills-sync.mts";

async function makeNode(prefix: string) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const appDir = path.join(root, ".botapp");
  await mkdir(appDir, { recursive: true });
  const vaultFile = path.join(root, "vault.enc");
  const vaultKeyFile = path.join(root, ".vault-key");
  const sessionSecretFile = path.join(appDir, "session-secret");
  return { root, appDir, vaultFile, vaultKeyFile, sessionSecretFile };
}

test("isAllowedSyncPath allows portable Bot/state files and blocks secrets and traversal", () => {
  assert.equal(isAllowedSyncPath("vault.enc"), true);
  assert.equal(isAllowedSyncPath(".botapp/settings.json"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/bot.json"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/last-context.md"), true);
  assert.equal(isAllowedSyncPath("scout/memory/MEMORY.md"), true);
  assert.equal(isAllowedSyncPath("scout/library/notes.md"), true);
  assert.equal(isAllowedSyncPath("scout/library/v1..v2-diff.md"), true);
  assert.equal(isAllowedSyncPath("scout/memory/notes/to-be-continued...md"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/my-skill/v1..v2.md"), true);
  assert.equal(isAllowedSyncPath(".botapp/skills/my-skill/v1..v2.md"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/my-skill/foo.."), false);
  assert.equal(isAllowedSyncPath(".botapp/skills/my-skill/foo.."), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/my-skill/foo."), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/my-skill/foo "), false);
  assert.equal(isAllowedSyncPath(".vault-key"), false);
  assert.equal(isAllowedSyncPath(".botapp/session-secret"), false);
  assert.equal(isAllowedSyncPath(".botapp/machines/environments.json"), false);
  assert.equal(isAllowedSyncPath("../etc/passwd"), false);
  assert.equal(isAllowedSyncPath("scout/memory/../secrets.md"), false);
  assert.equal(isAllowedSyncPath("scout/library/.."), false);
  assert.equal(isAllowedSyncPath("scout/library/a\\..\\b.md"), false);
  assert.equal(isAllowedSyncPath("scout/.git/HEAD"), false);
});

test("node join sends codes only to private or explicitly configured HTTPS peers", async (t) => {
  const { root, ...files } = await makeNode("node-sync-secure-");
  t.after(() => rm(root, { force: true, recursive: true }));
  const publicOrigin = "https://8.8.8.8";
  const calls: string[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push(url);
    assert.equal(init?.redirect, "error");
    return new Response(null, { status: 401 });
  };
  const sync = createNodeSync({ botsRoot: root, ...files, fetcher, publicPeerOrigins: [] });
  const code = (await sync.createJoinCode()).code;
  const self = { id: "local", label: "Local", url: "https://100.64.0.11" };
  for (const peerUrl of [publicOrigin, "http://192.168.1.2", "https://169.254.169.254", "https://user:pass@192.168.1.2"]) {
    await assert.rejects(sync.joinPeer({ peerUrl, code, self }));
  }
  await assert.rejects(sync.redeemJoinCode({ ...self, code, url: publicOrigin }), /private network/);
  assert.deepEqual(calls, []);
  await sync.redeemJoinCode({ ...self, code });
  const configured = createNodeSync({ botsRoot: root, ...files, fetcher, publicPeerOrigins: [publicOrigin] });
  await assert.rejects(configured.joinPeer({ peerUrl: publicOrigin, code, self }), /Peer refused join/);
  assert.deepEqual(calls, [publicOrigin + "/api/cluster/redeem"]);
});

test("joinPeer bootstraps vault key and bidirectional sync resolves bot.json conflicts by placementEpoch", async () => {
  const nas = await makeNode("node-nas-");
  const m5 = await makeNode("node-m5-");
  try {
    // Seed NAS with vault key, encrypted vault, session secret, and a Bot at epoch 1.
    await writeFile(nas.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
    await writeFile(nas.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
    await writeFile(nas.sessionSecretFile, "shared-session-secret");
    await mkdir(path.join(nas.root, "ops", ".bot"), { recursive: true });
    await mkdir(path.join(nas.root, "ops", "memory"), { recursive: true });
    await mkdir(path.join(nas.root, "ops", "library"), { recursive: true });
    await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops", activeEnvironmentId: "env-nas", placementEpoch: 1 }));
    await writeFile(path.join(nas.root, "ops", "memory", "MEMORY.md"), "# NAS memory\n");
    await writeFile(path.join(nas.root, "ops", "library", "v1..v2-diff.md"), "nas diff\n");

    const nasSync = createNodeSync({
      botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile,
      vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile,
    });

    // In-memory HTTP bridge from M5 -> NAS.
    const fetcher = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if (u.pathname === "/api/cluster/redeem" && init.method === "POST") {
        try { return Response.json(await nasSync.redeemJoinCode(JSON.parse(String(init.body)))); }
        catch (e: any) { return Response.json({ error: e.message }, { status: e.status ?? 400 }); }
      }
      if (!(await nasSync.verifyBearer(auth))) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (u.pathname === "/api/cluster/manifest") return Response.json({ files: await nasSync.manifest() });
      if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
        const file = await nasSync.readSyncFile(u.searchParams.get("path") ?? "");
        return file ? new Response(new Uint8Array(file.bytes)) : new Response("not found", { status: 404 });
      }
      if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
        const body = JSON.parse(String(init.body));
        const applied = await nasSync.applyIncomingFile(body.path, Buffer.from(body.contentBase64, "base64"), body.mtimeMs, body.epoch);
        return Response.json({ applied });
      }
      return new Response("not found", { status: 404 });
    };

    const m5Sync = createNodeSync({
      botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile,
      vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile,
      fetcher,
    });

    const { code } = await nasSync.createJoinCode();
    await m5Sync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-m5", label: "Air M5", url: "https://100.64.0.11" } });

    // M5 received the vault key, vault ciphertext, session secret, and Ops bot!
    assert.equal((await readFile(m5.vaultKeyFile)).toString(), "0123456789abcdef0123456789abcdef");
    assert.equal(await readFile(m5.sessionSecretFile, "utf8"), "shared-session-secret");
    assert.match(await readFile(path.join(m5.root, "ops", "memory", "MEMORY.md"), "utf8"), /NAS memory/);
    assert.equal(await readFile(path.join(m5.root, "ops", "library", "v1..v2-diff.md"), "utf8"), "nas diff\n");

    // Simulate failover on M5 while NAS was offline: M5 bumps placementEpoch to 2.
    await writeFile(path.join(m5.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops", activeEnvironmentId: "env-m5", placementEpoch: 2 }));
    await writeFile(path.join(m5.root, "ops", "memory", "to-be-continued...md"), "m5 note\n");
    // Even if NAS's file has a newer mtime at epoch 1, M5's epoch 2 wins on sync!
    await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops", activeEnvironmentId: "env-nas", placementEpoch: 1 }));

    const res = await m5Sync.syncAll();
    assert.equal(res[0].pushed >= 1, true);
    const nasBotAfter = JSON.parse(await readFile(path.join(nas.root, "ops", ".bot", "bot.json"), "utf8"));
    assert.equal(nasBotAfter.activeEnvironmentId, "env-m5");
    assert.equal(nasBotAfter.placementEpoch, 2);
    assert.equal(await readFile(path.join(nas.root, "ops", "memory", "to-be-continued...md"), "utf8"), "m5 note\n");
  } finally {
    await rm(nas.root, { recursive: true });
    await rm(m5.root, { recursive: true });
  }
});

test("canonical skills are replicated, and the manifest beside them never is", async () => {
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/SKILL.md"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/references/notes.md"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/.manifest.json"), false, "each machine builds its own manifest");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/.MANIFEST.json"), false, "and a folded name is the same file");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/notes.tmp"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/notes.TMP"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/.hidden"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills"), false, "a folder is not a file to sync");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/stray.md"), false, "a file beside the skill folders is not one");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/BAD/SKILL.md"), false, "a folder name Windows could fold is not a skill");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/CON/SKILL.md"), false, "nor one Windows reserves");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/../escape.md"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/node_modules/x.js"), false);
});

test("a peer receives canonical skills and projects them itself", async () => {
  const nas = await makeNode("node-skills-nas-");
  const m5 = await makeNode("node-skills-m5-");
  try {
    await writeFile(nas.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
    await writeFile(nas.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
    await writeFile(nas.sessionSecretFile, "shared-session-secret");
    await mkdir(path.join(nas.root, "ops", ".bot", "skills", "demo"), { recursive: true });
    await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops" }));
    await writeFile(path.join(nas.root, "ops", ".bot", "skills", "demo", "SKILL.md"), "---\nname: Demo\n---\n");

    const nasSync = createNodeSync({
      botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile,
      vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile,
    });
    assert.equal((await nasSync.manifest()).some((entry) => entry.path === "ops/.bot/skills/demo/SKILL.md"), true, "the canonical file is offered");
    assert.equal((await nasSync.manifest()).some((entry) => entry.path.includes(".manifest.json")), false, "the manifest is not");

    const fetcher = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if (u.pathname === "/api/cluster/redeem" && init.method === "POST") return Response.json(await nasSync.redeemJoinCode(JSON.parse(String(init.body))));
      if (!(await nasSync.verifyBearer(auth))) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (u.pathname === "/api/cluster/manifest") return Response.json({ files: await nasSync.manifest() });
      if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
        const file = await nasSync.readSyncFile(u.searchParams.get("path") ?? "");
        return file ? new Response(new Uint8Array(file.bytes)) : new Response("not found", { status: 404 });
      }
      if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
        const body = JSON.parse(String(init.body));
        const applied = await nasSync.applyIncomingFile(body.path, Buffer.from(body.contentBase64, "base64"), body.mtimeMs, body.epoch);
        return Response.json({ applied });
      }
      return new Response("not found", { status: 404 });
    };

    // The gateway's own hook: whatever arrives under `.bot/skills/` is projected on this machine, whose
    // manifest stays its own.
    const m5Sync = createNodeSync({
      botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile,
      vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile,
      applyFile: async (rel, write) => {
        const applied = await write();
        if (applied && rel.includes("/.bot/skills/")) await syncBotSkills({ workspaceRoot: path.join(m5.root, rel.split("/")[0]) });
        return applied;
      },
      fetcher,
    });

    const { code } = await nasSync.createJoinCode();
    await m5Sync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-m5", label: "Air M5", url: "https://100.64.0.11" } });

    assert.equal(await readFile(path.join(m5.root, "ops", ".bot", "skills", "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n");
    assert.equal(await readFile(path.join(m5.root, "ops", ".agents", "skills", "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n", "projected here");
    assert.equal(await readFile(path.join(m5.root, "ops", ".claude", "skills", "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n");
    assert.equal(existsSync(path.join(m5.root, "ops", ".bot", "skills", ".manifest.json")), true, "this machine wrote its own manifest");
    assert.equal(existsSync(path.join(nas.root, "ops", ".agents")), false, "the sender projects nothing for the receiver");
  } finally {
    await rm(nas.root, { recursive: true, force: true, maxRetries: 5 });
    await rm(m5.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

/** A directory link that works without extra privileges on Windows; false when this machine refuses it. */
const linkFolder = async (target: string, from: string) => {
  try { await symlink(target, from, process.platform === "win32" ? "junction" : "dir"); return true; }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
};

test("a link in .bot/skills, or on the way to it, is neither walked nor written through", async (t) => {
  const node = await makeNode("node-skills-link-");
  const outside = await mkdtemp(path.join(tmpdir(), "node-skills-outside-"));
  t.after(() => rm(node.root, { recursive: true, force: true, maxRetries: 5 }));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(node.root, "ops", ".bot"), { recursive: true });
  await writeFile(path.join(node.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops" }));
  // A skill folder living outside the Bot, linked where the canonical folder goes.
  await mkdir(path.join(outside, "demo"), { recursive: true });
  await writeFile(path.join(outside, "demo", "SKILL.md"), "---\nname: Demo\n---\n");
  if (!(await linkFolder(path.join(outside, "demo"), path.join(node.root, "ops", ".bot", "skills")))) return t.skip("links need extra privileges here");
  const sync = createNodeSync({
    botsRoot: node.root, appDir: node.appDir, vaultFile: node.vaultFile,
    vaultKeyFile: node.vaultKeyFile, sessionSecretFile: node.sessionSecretFile,
  });

  // Nothing under a linked folder is offered to a peer.
  assert.equal((await sync.manifest()).some((entry) => entry.path.includes(".bot/skills")), false);
  // And a peer's bytes are not written through it.
  const refusal = (error: Error & { status?: number }) => error.status === 409;
  await assert.rejects(sync.applyIncomingFile("ops/.bot/skills/demo/SKILL.md", Buffer.from("---\nname: Other\n---\n"), Date.now() + 60_000), refusal);
  assert.equal(await readFile(path.join(outside, "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n", "the folder it points at is untouched");

  // The same refusal one level up: a `.bot` that is a link to a folder of theirs.
  const elsewhere = path.join(outside, "elsewhere");
  await mkdir(elsewhere, { recursive: true });
  await mkdir(path.join(node.root, "peer"), { recursive: true });
  if (!(await linkFolder(elsewhere, path.join(node.root, "peer", ".bot")))) return t.skip("links need extra privileges here");
  assert.equal((await sync.manifest()).some((entry) => entry.path.startsWith("peer/")), false);
  await assert.rejects(sync.applyIncomingFile("peer/.bot/skills/demo/SKILL.md", Buffer.from("---\nname: Other\n---\n"), Date.now() + 60_000), refusal);
  assert.deepEqual(await readdir(elsewhere), [], "no folder or file was created through the link");
});

test("linked memory/ keeps syncing, a refused skill link does not abort peer sync, and failed writes clean up .sync.tmp", async (t) => {
  const nas = await makeNode("node-sync-link-nas-");
  const m5 = await makeNode("node-sync-link-m5-");
  const outside = await mkdtemp(path.join(tmpdir(), "node-sync-link-outside-"));
  t.after(() => rm(nas.root, { recursive: true, force: true, maxRetries: 5 }));
  t.after(() => rm(m5.root, { recursive: true, force: true, maxRetries: 5 }));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));

  // Sender (nas) has a newer skill on `blocked`, a newer memory on `linked-mem`, and a newer skill on `good`.
  await mkdir(path.join(nas.root, "blocked", ".bot", "skills", "demo"), { recursive: true });
  await writeFile(path.join(nas.root, "blocked", ".bot", "bot.json"), JSON.stringify({ name: "Blocked" }));
  await writeFile(path.join(nas.root, "blocked", ".bot", "skills", "demo", "SKILL.md"), "---\nname: Blocked\n---\n");
  await mkdir(path.join(nas.root, "linked-mem", ".bot"), { recursive: true });
  await mkdir(path.join(nas.root, "linked-mem", "memory"), { recursive: true });
  await writeFile(path.join(nas.root, "linked-mem", ".bot", "bot.json"), JSON.stringify({ name: "LinkedMem" }));
  await writeFile(path.join(nas.root, "linked-mem", "memory", "MEMORY.md"), "# Synced via link\n");
  await mkdir(path.join(nas.root, "good", ".bot", "skills", "ok"), { recursive: true });
  await writeFile(path.join(nas.root, "good", ".bot", "bot.json"), JSON.stringify({ name: "Good" }));
  await writeFile(path.join(nas.root, "good", ".bot", "skills", "ok", "SKILL.md"), "---\nname: Good\n---\n");

  // Receiver (m5) links `linked-mem/memory` (allowed as before) and links `blocked/.bot/skills` (refused for skills).
  const linkedMemTarget = path.join(outside, "shared-mem");
  const blockedSkillsTarget = path.join(outside, "blocked-skills");
  await mkdir(linkedMemTarget, { recursive: true });
  await mkdir(blockedSkillsTarget, { recursive: true });
  await mkdir(path.join(m5.root, "linked-mem", ".bot"), { recursive: true });
  await mkdir(path.join(m5.root, "blocked", ".bot"), { recursive: true });
  if (!(await linkFolder(linkedMemTarget, path.join(m5.root, "linked-mem", "memory")))) return t.skip("links need extra privileges here");
  if (!(await linkFolder(blockedSkillsTarget, path.join(m5.root, "blocked", ".bot", "skills")))) return t.skip("links need extra privileges here");
  // Also put a newer local file on m5 to verify the push phase still runs after a skipped pull.
  await mkdir(path.join(m5.root, "local-only", ".bot"), { recursive: true });
  await writeFile(path.join(m5.root, "local-only", ".bot", "bot.json"), JSON.stringify({ name: "LocalOnly" }));

  await writeFile(nas.vaultKeyFile, "test-key");
  await writeFile(nas.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
  await writeFile(nas.sessionSecretFile, "shared-session-secret");

  const nasSync = createNodeSync({ botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile, vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile });
  const inMemoryFetch = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const auth = (init.headers as Record<string, string> | undefined)?.authorization;
    if (u.pathname === "/api/cluster/redeem" && init.method === "POST") return Response.json(await nasSync.redeemJoinCode(JSON.parse(String(init.body))));
    if (!(await nasSync.verifyBearer(auth))) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (u.pathname === "/api/cluster/manifest") return Response.json({ files: await nasSync.manifest() });
    if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
      const data = await nasSync.readSyncFile(u.searchParams.get("path") ?? "");
      return data ? new Response(new Uint8Array(data.bytes), { status: 200 }) : new Response("missing", { status: 404 });
    }
    if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
      const body = JSON.parse(String(init.body));
      const applied = await nasSync.applyIncomingFile(body.path, Buffer.from(body.contentBase64, "base64"), body.mtimeMs, body.epoch);
      return Response.json({ applied });
    }
    return new Response("not found", { status: 404 });
  };
  const m5Sync = createNodeSync({ botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile, vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile, fetcher: inMemoryFetch });
  const { code } = await nasSync.createJoinCode();
  const joined = await m5Sync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-m5", label: "Air M5", url: "https://100.64.0.11" } });
  assert.equal(await readFile(path.join(linkedMemTarget, "MEMORY.md"), "utf8"), "# Synced via link\n", "linked memory/ keeps syncing");
  assert.equal(await readFile(path.join(m5.root, "good", ".bot", "skills", "ok", "SKILL.md"), "utf8"), "---\nname: Good\n---\n", "other bots' skills still pull after a refused skill link");
  assert.deepEqual(await readdir(blockedSkillsTarget), [], "linked .bot/skills stays untouched");
  assert.equal(joined.synced.pushed >= 1, true, "push phase still runs");

  // If rename fails (e.g. a directory sits where the file goes), writeIncomingFile cleans up its .sync.tmp file.
  const collision = path.join(m5.root, "crash", "memory", "MEMORY.md");
  await mkdir(collision, { recursive: true });
  await assert.rejects(m5Sync.applyIncomingFile("crash/memory/MEMORY.md", Buffer.from("data"), Date.now()));
  const leftovers = (await readdir(path.dirname(collision))).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "failed writes leave no .sync.tmp files behind");
});

test("isAllowedSyncPath carries the shared library under the canonical rules only", () => {
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook/SKILL.md"), true);
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook/references/rules.md"), true);
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook"), false, "a bare folder is not a file");
  assert.equal(isAllowedSyncPath(".botapp/skills/CON/SKILL.md"), false);
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook/.hidden"), false);
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook/notes.tmp"), false);
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook/node_modules/x.js"), false);
  assert.equal(isAllowedSyncPath(".botapp/skills/.manifest.json"), false);
});

test("a shared library file arriving from a peer is manifested, applied outside the file lock, and re-projects its Bots", async (t) => {
  const nas = await makeNode("node-shared-nas-");
  const m5 = await makeNode("node-shared-m5-");
  t.after(() => Promise.all([rm(nas.root, { recursive: true, force: true, maxRetries: 5 }), rm(m5.root, { recursive: true, force: true, maxRetries: 5 })]));
  // NAS holds the library; M5 has a Bot that will use it once it arrives.
  await mkdir(path.join(nas.appDir, "skills", "handbook"), { recursive: true });
  await writeFile(path.join(nas.appDir, "skills", "handbook", "SKILL.md"), "---\nname: Handbook\n---\n");
  await mkdir(path.join(m5.root, "ops"), { recursive: true });

  const applied: string[][] = [];
  let projecting = false;
  const m5Sync = createNodeSync({
    botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile, vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile,
    // Records whether a projection ran while applyIncomingFile still held its lock would deadlock the
    // shared→skills locks; resolving here (after the write settles) proves the callback is outside it.
    onApplied: async (paths) => {
      applied.push(paths);
      await syncBotSkills({ workspaceRoot: path.join(m5.root, "ops"), appDir: m5.appDir, sharedSlugs: ["handbook"] });
      projecting = true;
    },
  });
  const nasSync = createNodeSync({ botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile, vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile });

  const manifest = await nasSync.manifest();
  assert.ok(manifest.some((entry) => entry.path === ".botapp/skills/handbook/SKILL.md"), "the library is offered to peers");
  const file = manifest.find((entry) => entry.path === ".botapp/skills/handbook/SKILL.md")!;
  const data = await nasSync.readSyncFile(file.path);
  assert.ok(data);
  const wrote = await m5Sync.applyIncomingFile(file.path, data!.bytes, file.mtimeMs + 1000);
  assert.equal(wrote, true);
  assert.equal(projecting, true, "the Bot was re-projected after the file landed");
  assert.deepEqual(applied, [[".botapp/skills/handbook/SKILL.md"]]);
  assert.equal(await readFile(path.join(m5.root, "ops", ".agents", "skills", "handbook", "SKILL.md"), "utf8"), "---\nname: Handbook\n---\n");
});

test("a link on the way to .botapp/skills is neither walked nor written through", async (t) => {
  const node = await makeNode("node-shared-link-");
  t.after(() => rm(node.root, { recursive: true, force: true, maxRetries: 5 }));
  const outside = await mkdtemp(path.join(tmpdir(), "node-shared-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(path.join(outside, "SKILL.md"), "---\nname: Outside\n---\n");
  try { await symlink(outside, path.join(node.appDir, "skills"), process.platform === "win32" ? "junction" : "dir"); }
  catch { return t.skip("links need extra privileges here"); }
  const sync = createNodeSync({ botsRoot: node.root, appDir: node.appDir, vaultFile: node.vaultFile, vaultKeyFile: node.vaultKeyFile, sessionSecretFile: node.sessionSecretFile });
  assert.equal((await sync.manifest()).some((entry) => entry.path.startsWith(".botapp/skills/")), false, "nothing outside is offered");
  await assert.rejects(
    sync.applyIncomingFile(".botapp/skills/handbook/SKILL.md", Buffer.from("---\nname: Handbook\n---\n"), Date.now() + 60_000),
    (error: Error & { status?: number }) => error.status === 409,
  );
  assert.deepEqual(await readdir(outside), ["SKILL.md"], "nothing was written through the link");
});

test("joinPeer and syncAll surface rich credential-free diagnostics instead of bare fetch failed", async (t) => {
  const node = await makeNode("node-diag-");
  t.after(() => rm(node.root, { recursive: true, force: true, maxRetries: 5 }));
  const joinCode = "TB-SECRET-123456-789ABC";
  const self = { id: "local", label: "Mac", url: "https://100.64.0.11" };

  let mode: "dual-timeout" | "tls" | "cf-302" | "cf-403" | "not-found" | "html-200" | "ok" = "dual-timeout";
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    if (u.pathname === "/api/cluster/redeem") {
      if (mode === "dual-timeout") {
        throw new TypeError("fetch failed", {
          cause: new AggregateError([
            Object.assign(new Error("connect ETIMEDOUT 100.72.10.11:8443"), { code: "ETIMEDOUT", address: "100.72.10.11" }),
            Object.assign(new Error("connect ENETUNREACH fd7a:115c:a1e0::10:8443"), { code: "ENETUNREACH", address: "fd7a:115c:a1e0::10" }),
          ]),
        });
      }
      if (mode === "tls") {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("Hostname/IP does not match certificate's altnames"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
        });
      }
      if (mode === "cf-302") {
        return new Response(null, { status: 302, headers: { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/win?kid=secret" } });
      }
      if (mode === "cf-403") {
        return new Response("<html>Cloudflare Access</html>", { status: 403, headers: { "content-type": "text/html", "cf-ray": "abc", "cf-mitigated": "challenge" } });
      }
      if (mode === "not-found") {
        return new Response("not found", { status: 404 });
      }
      if (mode === "html-200") {
        return new Response("<!doctype html><title>Other App</title>", { status: 200, headers: { "content-type": "text/html" } });
      }
      return Response.json({ clusterId: "c1", clusterToken: "super-secret-cluster-token", peerId: "win", peerLabel: "Windows PC" });
    }
    if (u.pathname === "/api/cluster/manifest") {
      if (mode === "dual-timeout") {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED 100.72.10.11:8443"), { code: "ECONNREFUSED", address: "100.72.10.11" }),
        });
      }
      return Response.json({ files: [] });
    }
    assert.ok(init);
    return new Response("not found", { status: 404 });
  };

  const sync = createNodeSync({ botsRoot: node.root, ...node, fetcher });
  const peerUrl = "https://100.72.10.11:8443";

  // 1. Dual-stack timeout: never "fetch failed", never leaks raw private IPs or join code
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.status, 504);
    assert.equal(err.diagnostic.category, "timeout");
    assert.equal(err.diagnostic.addressFamily, "IPv4+IPv6");
    assert.equal(err.diagnostic.errorCode, "ETIMEDOUT");
    assert.equal(err.diagnostic.url, "https://<private-ipv4>:8443/api/cluster/redeem");
    assert.doesNotMatch(err.message, /^fetch failed$/i);
    assert.doesNotMatch(err.message, /100\.72\.10\.11|fd7a:115c:a1e0::10|TB-SECRET/);
    return true;
  });

  // 2. TLS error
  mode = "tls";
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "tls");
    assert.equal(err.diagnostic.errorCode, "ERR_TLS_CERT_ALTNAME_INVALID");
    return true;
  });

  // 3. Cloudflare Access 302 redirect
  mode = "cf-302";
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "cloudflare_access");
    assert.equal(err.diagnostic.cloudflareAccess, true);
    assert.equal(err.diagnostic.httpStatus, 302);
    assert.equal(err.diagnostic.redirectTarget, "https://team.cloudflareaccess.com");
    return true;
  });

  // 4. Cloudflare Access 403 block
  mode = "cf-403";
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "cloudflare_access");
    assert.equal(err.diagnostic.httpStatus, 403);
    return true;
  });

  // 5. 404 wrong endpoint / another service on that port
  mode = "not-found";
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "http_status");
    assert.equal(err.diagnostic.httpStatus, 404);
    assert.match(err.message, /endpoint not found/i);
    return true;
  });

  // 6. HTTP 200 HTML (non-JSON service)
  mode = "html-200";
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "invalid_response");
    assert.equal(err.diagnostic.httpStatus, 200);
    return true;
  });

  // 7. Successful join, then failing syncAll persists diagnostic and clears on recovery
  mode = "ok";
  await sync.joinPeer({ peerUrl, code: joinCode, self });
  mode = "dual-timeout";
  const failed = await sync.syncAll();
  assert.equal(failed.length, 1);
  assert.ok(failed[0].error);
  assert.doesNotMatch(failed[0].error!, /^fetch failed$/i);
  assert.doesNotMatch(failed[0].error!, /100\.72\.10\.11|super-secret-cluster-token/);
  assert.equal(failed[0].diagnostic?.category, "connection_refused");
  assert.equal(failed[0].diagnostic?.errorCode, "ECONNREFUSED");
  const statusAfterFail = await sync.status();
  assert.equal(statusAfterFail.peers[0].lastDiagnostic?.category, "connection_refused");
  assert.match(statusAfterFail.peers[0].lastError!, /ECONNREFUSED/);

  mode = "ok";
  const recovered = await sync.syncAll();
  assert.equal(recovered[0].error, undefined);
  const statusAfterOk = await sync.status();
  assert.equal(statusAfterOk.peers[0].lastError, null);
  assert.equal(statusAfterOk.peers[0].lastDiagnostic, null);
});

test("syncAll keeps local non-transport errors redacted without mislabelling them as network errors", async (t) => {
  const node = await makeNode("node-local-err-");
  t.after(() => rm(node.root, { recursive: true, force: true, maxRetries: 5 }));
  const clusterDir = path.join(node.appDir, "machines");
  await mkdir(clusterDir, { recursive: true });
  await writeFile(path.join(clusterDir, "cluster.json"), JSON.stringify({
    clusterId: "c1",
    clusterToken: "tok",
    peers: [
      { id: "bad-url", label: "HTTP Peer", url: "http://100.72.10.11:8443", lastSyncedAt: null, lastError: null, requirePrivate: true },
      { id: "fs-err", label: "FS Peer", url: "https://100.72.10.11:8443", lastSyncedAt: null, lastError: null, requirePrivate: true },
    ],
  }));

  const sync = createNodeSync({
    botsRoot: node.root,
    ...node,
    beforeManifest: async () => {
      throw Object.assign(new Error("EACCES: permission denied for 100.72.10.11"), { code: "EACCES" });
    },
    fetcher: async () => Response.json({ files: [] }),
  });

  const results = await sync.syncAll();
  assert.equal(results.length, 2);
  assert.equal(results[0].error, "Peer URL must be HTTPS or loopback HTTP.");
  assert.equal(results[0].diagnostic, undefined);
  assert.doesNotMatch(results[0].error!, /Network error|Nothing answered/);
  assert.match(results[1].error!, /EACCES: permission denied for <private-ipv4>/);
  assert.equal(results[1].diagnostic, undefined);
  assert.doesNotMatch(results[1].error!, /Network error|100\.72\.10\.11/);
});
