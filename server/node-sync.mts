// Peer-to-peer Threebot state sync over HTTPS (Tailscale or paired peer URLs).
// Replicates portable Bot state (bot.json, AGENTS.md, memory/, library/, .bot/skills/, last-context.md),
// .botapp/ shared JSON files, and vault.enc (encrypted ciphertext only!) between Threebot nodes so
// any online node (e.g. Air M5) can take over seamlessly if the NAS goes down.
// Conflict rule:
// - For `.bot/bot.json`: higher `placementEpoch` always wins, then `updatedAt`, then `mtimeMs`.
// - For all other files: different SHA-256 -> newer `mtimeMs` wins.
// There are no deletion tombstones, exactly as for memory/ and library/: removing a file on one node does
// not remove it on another, it simply stops being sent from here. Each node then projects the canonical
// skills it received into its own harness folders (bot-skills-sync.mts); the manifest never travels.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Pinned } from "./external-fetch.mts";
import { withFileLock } from "./file-lock.mts";
import { safeOrigin } from "./machines.mts";
import {
  fetchPinnedPeer,
  formatPeerError,
  formatPeerHttpError,
  PeerRequestError,
  redactSensitiveText,
  resolvePeerAddresses,
  type PeerDiagnostic,
} from "./peer-network.mts";

export type ClusterPeer = {
  id: string;
  label: string;
  url: string;
  lastSyncedAt: string | null;
  lastError: string | null;
  lastDiagnostic?: PeerDiagnostic | null;
  requirePrivate?: boolean;
};

export type ClusterConfig = {
  clusterId: string;
  clusterToken: string;
  peers: ClusterPeer[];
};

export type SyncFileEntry = {
  /** POSIX-style relative path under botsRoot (or "vault.enc" for the encrypted vault). */
  path: string;
  sha256: string;
  size: number;
  mtimeMs: number;
  /** For `.bot/bot.json`: monotonic placement epoch so failover cleanly supersedes stale hosts. */
  epoch?: number;
};

type JoinTicket = { code: string; expiresAt: number };
type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const MAX_SYNC_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per replicated file
const JOIN_CODE_TTL_MS = 10 * 60_000;
const BOTAPP_SYNC_FILES = new Set([
  "settings.json",
  "shared-memory.md",
  "projects.json",
  "rooms.json",
  "routine-alerts.json",
  "push.json",
  "mcp-fleet.json",
]);

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });

function eqSecret(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function isAllowedSkillSegment(seg: string): boolean {
  return (
    Boolean(seg) &&
    seg !== "." &&
    seg !== ".." &&
    seg !== "node_modules" &&
    !seg.startsWith(".") &&
    !seg.endsWith(".") &&
    !seg.endsWith(" ") &&
    !seg.toLowerCase().endsWith(".tmp")
  );
}

/** Validate a relative sync path so peers can never escape botsRoot or touch host secrets. */
export function isAllowedSyncPath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.split("/").includes("..")) return false;
  if (rel === "vault.enc") return true;
  if (rel.startsWith(".botapp/skills/")) {
    // The shared library: `.botapp/skills/<slug>/<file…>`, real files only, by the same rules as a Bot's
    // canonical folder (valid slug, no dotfiles, temporaries, node_modules or Windows-reserved names).
    const parts = rel.slice(".botapp/skills/".length).split("/");
    if (parts.length < 2) return false;
    const [slug, ...files] = parts;
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(slug)) return false;
    return files.every(isAllowedSkillSegment);
  }
  if (rel.startsWith(".botapp/")) {
    const name = rel.slice(".botapp/".length);
    return !name.includes("/") && BOTAPP_SYNC_FILES.has(name);
  }
  // Portable Bot folder files: `<slug>/<subpath>`
  const parts = rel.split("/");
  if (parts.length < 2) return false;
  const [slug, ...rest] = parts;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return false;
  const sub = rest.join("/");
  if (sub === ".bot/bot.json" || sub === ".bot/last-context.md" || sub === "AGENTS.md") return true;
  // A Bot's canonical skills: real files only, never the manifest, a temporary file or a hidden one.
  // Each machine projects them itself (see bot-skills-sync.mts), so only the canonical folder travels.
  if (sub.startsWith(".bot/skills/")) {
    // `.bot/skills/<slug>/<file…>`: a stray file beside the skills, a folder name Windows would refuse and a
    // temporary file are all refused, whatever their case.
    if (rest.length < 4) return false;
    const slug = rest[2];
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(slug)) return false;
    return rest.slice(3).every(isAllowedSkillSegment);
  }
  if (sub.startsWith("memory/") || sub.startsWith("library/")) {
    return !sub.endsWith(".tmp") && !rest.some((seg) => seg === ".git" || seg === "node_modules" || seg === "" || seg === ".");
  }
  return false;
}

function isBotSkillSyncPath(rel: string): boolean {
  if (rel.startsWith(".botapp/skills/")) return true;
  const parts = rel.split("/");
  return parts.length >= 4 && parts[1] === ".bot" && parts[2] === "skills";
}

/** True only while every one of these folders, from `root` down, exists and is a real folder and not a link. */
async function realFolderChain(root: string, segments: readonly string[]): Promise<boolean> {
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  }
  return true;
}

/**
 * Creates the folders `rel` needs under `botsRoot`, refusing to write through a link: a peer sends a path, and a
 * link there would decide where the bytes land. Each level is checked as it is created, so a folder that appears
 * as a link in between stops the write instead of being followed.
 */
async function ensureSyncParents(botsRoot: string, rel: string): Promise<string> {
  const parts = rel.split("/");
  let current = botsRoot;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const info = await lstat(current).catch(() => null);
    if (info?.isSymbolicLink()) throw failure("Refusing to write through a symbolic link.", 409);
    if (info && !info.isDirectory()) throw failure("Refusing to write over a file.", 409);
    if (!info) await mkdir(current);
  }
  const full = path.join(botsRoot, ...parts);
  const target = await lstat(full).catch(() => null);
  if (target?.isSymbolicLink() || (target && !target.isFile())) throw failure("Refusing to write over a symbolic link.", 409);
  return full;
}

function resolveSyncTarget(botsRoot: string, vaultFile: string, rel: string): string {
  if (rel === "vault.enc") return vaultFile;
  return path.join(botsRoot, ...rel.split("/"));
}

async function hashFile(file: string): Promise<{ sha256: string; size: number; mtimeMs: number; bytes: Buffer } | null> {
  const info = await lstat(file).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > MAX_SYNC_FILE_BYTES) return null;
  const bytes = await readFile(file);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    mtimeMs: Math.floor(info.mtimeMs),
    bytes,
  };
}

async function walkDir(dir: string, prefix: string, out: string[]) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name.startsWith(".") || entry.name.endsWith(".tmp")) continue;
    const rel = `${prefix}/${entry.name}`;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walkDir(full, rel, out);
    else if (entry.isFile() && isAllowedSyncPath(rel)) out.push(rel);
  }
}

export function createNodeSync({
  botsRoot,
  appDir,
  vaultFile,
  vaultKeyFile,
  sessionSecretFile,
  onJoined,
  beforeManifest,
  applyFile,
  onApplied,
  fetcher,
  publicPeerOrigins = (process.env.THREEBOT_CLUSTER_PEER_ORIGINS ?? "").split(/[\s,]+/),
  now = Date.now,
}: {
  botsRoot: string;
  appDir: string;
  vaultFile: string;
  vaultKeyFile: string;
  sessionSecretFile: string;
  onJoined?: () => Promise<unknown>;
  beforeManifest?: () => Promise<unknown>;
  /** SQLite stores serialize compare, replacement, and cache reload with their local writers. */
  applyFile?: (path: string, write: () => Promise<boolean>) => Promise<boolean>;
  onApplied?: (paths: string[]) => Promise<unknown> | unknown;
  fetcher?: FetchFn;
  publicPeerOrigins?: string[];
  now?: () => number;
}) {
  const configFile = path.join(appDir, "machines", "cluster.json");
  const configuredOrigins = new Set(publicPeerOrigins.map(safeOrigin).filter(Boolean));
  let ticket: JoinTicket | null = null;

  async function checkedPeer(origin: string, legacyOrPublic = false) {
    const url = new URL(origin);
    try {
      return await resolvePeerAddresses(url, { allowPublic: legacyOrPublic || configuredOrigins.has(origin), allowLoopback: true });
    } catch (error) {
      if (error instanceof PeerRequestError) throw error;
      throw formatPeerError(error, { url, purpose: "node-sync" });
    }
  }

  async function peerRequest(target: string, init: RequestInit, addresses: readonly Pinned[]): Promise<Response> {
    if (!fetcher) {
      return fetchPinnedPeer(new URL(target), init, addresses, { attemptTimeoutMs: 3000, purpose: "node-sync" });
    }
    let response: Response;
    try {
      response = await fetcher(target, init);
    } catch (error) {
      throw formatPeerError(error, { url: target, addresses, purpose: "node-sync" });
    }
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      throw formatPeerHttpError({ url: target, response, addresses, purpose: "node-sync" });
    }
    return response;
  }

  async function readJsonOrPreview(response: Response, maxErrorBytes = 64 * 1024): Promise<{ json: any; preview: string }> {
    if (!response.ok) {
      const reader = response.body?.getReader();
      if (!reader) return { json: null, preview: "" };
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const remaining = maxErrorBytes - size;
          if (remaining <= 0) break;
          chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
          size += Math.min(value.byteLength, remaining);
          if (size >= maxErrorBytes) break;
        }
      } catch {
        // Best-effort error body read.
      } finally {
        await reader.cancel().catch(() => {});
      }
      const text = Buffer.concat(chunks).toString("utf8");
      const preview = text.slice(0, 4096);
      try { return { json: text ? JSON.parse(text) : null, preview }; }
      catch { return { json: null, preview }; }
    }
    const text = await response.text().catch(() => "");
    const preview = text.slice(0, 4096);
    if (!text) return { json: null, preview };
    try {
      return { json: JSON.parse(text), preview };
    } catch {
      return { json: null, preview };
    }
  }
  let cachedConfig: ClusterConfig | null = null;

  async function loadConfig(): Promise<ClusterConfig> {
    if (cachedConfig) return cachedConfig;
    const raw = await readFile(configFile, "utf8").catch(() => null);
    if (cachedConfig) return cachedConfig; // Another caller may have initialized it during the read.
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as ClusterConfig;
        if (parsed?.clusterId && parsed?.clusterToken) {
          cachedConfig = { clusterId: parsed.clusterId, clusterToken: parsed.clusterToken, peers: Array.isArray(parsed.peers) ? parsed.peers : [] };
          return cachedConfig;
        }
      } catch {}
    }
    cachedConfig = { clusterId: randomBytes(12).toString("hex"), clusterToken: randomBytes(32).toString("hex"), peers: [] };
    await saveConfig(cachedConfig);
    return cachedConfig;
  }

  async function saveConfig(cfg: ClusterConfig) {
    cachedConfig = cfg;
    await mkdir(path.dirname(configFile), { recursive: true, mode: 0o700 });
    await withFileLock(configFile, async () => {
      const tmp = `${configFile}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
      await rename(tmp, configFile);
    });
  }

  async function verifyBearer(header: string | undefined): Promise<boolean> {
    if (!header?.startsWith("Bearer ")) return false;
    const cfg = await loadConfig();
    return eqSecret(header.slice(7).trim(), cfg.clusterToken);
  }

  /** Mint a one-time 10-minute join code to pair another Threebot node into this cluster. */
  async function createJoinCode(): Promise<{ code: string; expiresAt: string; clusterId: string }> {
    const cfg = await loadConfig();
    const raw = randomBytes(9).toString("hex").toUpperCase();
    const code = `TB-${raw.slice(0, 6)}-${raw.slice(6, 12)}-${raw.slice(12, 18)}`;
    const expiresAt = now() + JOIN_CODE_TTL_MS;
    ticket = { code, expiresAt };
    return { code, expiresAt: new Date(expiresAt).toISOString(), clusterId: cfg.clusterId };
  }

  /** Redeem a join code from a joining peer, transferring cluster token + vault key + session secret. */
  async function redeemJoinCode(input: { code: string; id: string; label: string; url: string }) {
    const code = String(input?.code ?? "").trim();
    const issued = ticket;
    if (!issued || now() > issued.expiresAt || !eqSecret(code, issued.code)) {
      throw failure("Invalid or expired node join code.", 401);
    }
    const origin = safeOrigin(input.url);
    if (!origin) throw failure("Peer URL must be HTTPS or loopback HTTP.");
    await checkedPeer(origin);
    if (ticket !== issued || now() > issued.expiresAt) throw failure("Invalid or expired node join code.", 401);
    ticket = null; // One-time use
    const cfg = await loadConfig();
    const peer: ClusterPeer = { id: String(input.id || origin), label: String(input.label || new URL(origin).hostname), url: origin, lastSyncedAt: null, lastError: null, requirePrivate: true };
    cfg.peers = [...cfg.peers.filter((p) => p.url !== origin && p.id !== peer.id), peer];
    await saveConfig(cfg);
    const vaultKeyBase64 = existsSync(vaultKeyFile) ? (await readFile(vaultKeyFile)).toString("base64") : null;
    const sessionSecret = existsSync(sessionSecretFile) ? (await readFile(sessionSecretFile, "utf8")).trim() : null;
    return { clusterId: cfg.clusterId, clusterToken: cfg.clusterToken, vaultKeyBase64, sessionSecret };
  }

  /** Join an existing Threebot node using its one-time join code, bootstrapping Vault + session parity. */
  async function joinPeer({ peerUrl, code, self }: { peerUrl: string; code: string; self: { id: string; label: string; url: string } }) {
    const origin = safeOrigin(peerUrl);
    if (!origin) throw failure("Peer URL must be HTTPS or loopback HTTP.");
    const addresses = await checkedPeer(origin);
    const target = `${origin}/api/cluster/redeem`;
    const init: RequestInit = {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: code.trim(), ...self }),
    };
    const res = await peerRequest(target, init, addresses);
    const { json: body, preview } = await readJsonOrPreview(res);
    if (!res.ok || typeof body?.clusterToken !== "string") {
      const serverError = typeof body?.error === "string" ? body.error : undefined;
      throw formatPeerHttpError({
        url: target,
        response: res,
        addresses,
        purpose: "node-sync",
        bodyText: preview,
        serverError,
        prefix: "Peer refused join",
        invalidJson: res.ok && body === null,
      });
    }
    const cfg = await loadConfig();
    cfg.clusterId = String(body.clusterId ?? cfg.clusterId);
    cfg.clusterToken = body.clusterToken;
    const peer: ClusterPeer = { id: String(body.peerId ?? new URL(origin).hostname), label: String(body.peerLabel ?? new URL(origin).hostname), url: origin, lastSyncedAt: null, lastError: null, lastDiagnostic: null, requirePrivate: true };
    cfg.peers = [...cfg.peers.filter((p) => p.url !== origin), peer];
    await saveConfig(cfg);

    // Bootstrap vault key when this node has no vault yet (or an empty one) so Vault survives failover.
    if (typeof body.vaultKeyBase64 === "string" && body.vaultKeyBase64 && !existsSync(vaultFile)) {
      await mkdir(path.dirname(vaultKeyFile), { recursive: true, mode: 0o700 });
      await writeFile(vaultKeyFile, Buffer.from(body.vaultKeyBase64, "base64"), { mode: 0o600 });
    }
    if (typeof body.sessionSecret === "string" && body.sessionSecret) {
      await mkdir(path.dirname(sessionSecretFile), { recursive: true });
      await writeFile(sessionSecretFile, body.sessionSecret, { mode: 0o600 });
    }
    await onJoined?.();
    const synced = await syncWithPeer(peer).catch(async (error) => {
      if (error instanceof PeerRequestError) {
        peer.lastError = error.message;
        peer.lastDiagnostic = error.diagnostic;
        await saveConfig(cfg).catch(() => {});
        return { pulled: 0, pushed: 0, error: error.message, diagnostic: error.diagnostic };
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = /^fetch failed$/i.test(rawMessage.trim())
        ? formatPeerError(error, { url: `${origin}/api/cluster/manifest`, addresses, purpose: "node-sync" }).message
        : redactSensitiveText(rawMessage);
      peer.lastError = message;
      peer.lastDiagnostic = null;
      await saveConfig(cfg).catch(() => {});
      return { pulled: 0, pushed: 0, error: message };
    });
    return { clusterId: cfg.clusterId, peer, synced };
  }

  /** Build a manifest of all portable replicated files on this node. */
  async function manifest(): Promise<SyncFileEntry[]> {
    await beforeManifest?.();
    const relPaths: string[] = [];
    if (existsSync(vaultFile)) relPaths.push("vault.enc");
    for (const name of BOTAPP_SYNC_FILES) {
      const full = path.join(appDir, name);
      if (existsSync(full)) relPaths.push(`.botapp/${name}`);
    }
    const botDirs = await readdir(botsRoot, { withFileTypes: true }).catch(() => []);
    // The shared library travels with the app dir, under the same no-link walk as a Bot's canonical folder.
    if (await realFolderChain(appDir, ["skills"])) await walkDir(path.join(appDir, "skills"), ".botapp/skills", relPaths);
    for (const entry of botDirs) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(entry.name)) continue;
      const dir = path.join(botsRoot, entry.name);
      const botJson = path.join(dir, ".bot", "bot.json");
      if (!existsSync(botJson)) continue;
      relPaths.push(`${entry.name}/.bot/bot.json`);
      if (existsSync(path.join(dir, ".bot", "last-context.md"))) relPaths.push(`${entry.name}/.bot/last-context.md`);
      if (existsSync(path.join(dir, "AGENTS.md"))) relPaths.push(`${entry.name}/AGENTS.md`);
      if (await realFolderChain(dir, ["memory"])) await walkDir(path.join(dir, "memory"), `${entry.name}/memory`, relPaths);
      if (await realFolderChain(dir, ["library"])) await walkDir(path.join(dir, "library"), `${entry.name}/library`, relPaths);
      // The canonical skills folder is a dotfile tree, so the walk starts at it by name; walkDir skips the
      // manifest and temporary files. A deleted skill has no tombstone: the copy just stops being sent. A link
      // anywhere on the way is not walked at all, so nothing outside the Bot is offered.
      if (await realFolderChain(dir, [".bot", "skills"])) await walkDir(path.join(dir, ".bot", "skills"), `${entry.name}/.bot/skills`, relPaths);
    }

    const entries: SyncFileEntry[] = [];
    for (const rel of relPaths) {
      const full = resolveSyncTarget(botsRoot, vaultFile, rel);
      const hashed = await hashFile(full);
      if (!hashed) continue;
      let epoch: number | undefined;
      if (rel.endsWith("/.bot/bot.json")) {
        try {
          const parsed = JSON.parse(hashed.bytes.toString("utf8"));
          if (typeof parsed?.placementEpoch === "number") epoch = parsed.placementEpoch;
        } catch {}
      }
      entries.push({ path: rel, sha256: hashed.sha256, size: hashed.size, mtimeMs: hashed.mtimeMs, ...(epoch !== undefined ? { epoch } : {}) });
    }
    return entries;
  }

  async function readSyncFile(rel: string): Promise<{ bytes: Buffer; mtimeMs: number; sha256: string } | null> {
    if (!isAllowedSyncPath(rel)) throw failure("Forbidden sync path", 403);
    const full = resolveSyncTarget(botsRoot, vaultFile, rel);
    const hashed = await hashFile(full);
    return hashed ? { bytes: hashed.bytes, mtimeMs: hashed.mtimeMs, sha256: hashed.sha256 } : null;
  }

  /** Decide whether an incoming file version should replace the local copy. */
  function incomingWins(local: SyncFileEntry | undefined, incoming: Pick<SyncFileEntry, "sha256" | "mtimeMs" | "epoch">): boolean {
    if (!local) return true;
    if (local.sha256 === incoming.sha256) return false;
    const localEpoch = local.epoch ?? 0;
    const incomingEpoch = incoming.epoch ?? 0;
    if (incomingEpoch !== localEpoch) return incomingEpoch > localEpoch;
    // SQLite snapshots may commit on two machines in the same millisecond.
    if (incoming.mtimeMs === local.mtimeMs && (local.path === ".botapp/rooms.json" || local.path === ".botapp/projects.json")) {
      return incoming.sha256 > local.sha256;
    }
    return incoming.mtimeMs > local.mtimeMs;
  }

  async function applyIncomingFile(rel: string, bytes: Buffer, mtimeMs: number, epoch?: number): Promise<boolean> {
    const applied = await applyIncomingFileLocked(rel, bytes, mtimeMs, epoch);
    // A shared-library file or bot.json arrived: re-project affected Bots only after node-sync's file lock is
    // released, so the projection's shared/skills locks can never deadlock against it.
    if (applied && (rel.startsWith(".botapp/skills/") || rel.endsWith("/.bot/bot.json"))) await onApplied?.([rel]);
    return applied;
  }

  async function applyIncomingFileLocked(rel: string, bytes: Buffer, mtimeMs: number, epoch?: number): Promise<boolean> {
    if (!isAllowedSyncPath(rel)) throw failure("Forbidden sync path", 403);
    if (bytes.length > MAX_SYNC_FILE_BYTES) throw failure("File exceeds sync size limit", 413);
    const full = resolveSyncTarget(botsRoot, vaultFile, rel);
    const write = () => writeIncomingFile(full, rel, bytes, mtimeMs, epoch);
    return withFileLock(full, () => applyFile ? applyFile(rel, write) : write());
  }

  async function writeIncomingFile(full: string, rel: string, bytes: Buffer, mtimeMs: number, epoch?: number) {
    const local = await hashFile(full);
    let localEpoch: number | undefined;
    if (local && rel.endsWith("/.bot/bot.json")) {
      try {
        const parsed = JSON.parse(local.bytes.toString("utf8"));
        if (typeof parsed?.placementEpoch === "number") localEpoch = parsed.placementEpoch;
      } catch {}
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const shouldWrite = incomingWins(
      local ? { path: rel, sha256: local.sha256, size: local.size, mtimeMs: local.mtimeMs, epoch: localEpoch } : undefined,
      { sha256, mtimeMs, epoch },
    );
    if (!shouldWrite) return false;
    // For `.bot/skills/`, never `mkdir`, write or rename through a link: a peer sends a path, and a link there
    // would decide where the bytes land. Other paths (vault, memory/, library/, …) keep `mkdir` so bots that
    // intentionally link `memory/` or `library/` keep syncing as before.
    if (isBotSkillSyncPath(rel)) await ensureSyncParents(botsRoot, rel);
    else await mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
    const tmp = `${full}.${process.pid}.${randomBytes(6).toString("hex")}.sync.tmp`;
    let renamed = false;
    try {
      await writeFile(tmp, bytes, { flag: "wx", mode: 0o600 });
      const time = new Date(mtimeMs);
      await utimes(tmp, time, time);
      await rename(tmp, full);
      renamed = true;
    } finally {
      if (!renamed) await unlink(tmp).catch(() => {});
    }
    return true;
  }

  /** Bidirectional sync with one peer node: pulls newer files and pushes our newer files. */
  async function syncWithPeer(peer: ClusterPeer): Promise<{ pulled: number; pushed: number }> {
    const cfg = await loadConfig();
    const origin = safeOrigin(peer.url);
    if (!origin) throw failure("Peer URL must be HTTPS or loopback HTTP.");
    // Origins already paired before the private-destination check stay explicitly trusted.
    const addresses = await checkedPeer(origin, !peer.requirePrivate);
    const request = (pathname: string, init: RequestInit) => peerRequest(origin + pathname, init, addresses);
    const headers = { authorization: `Bearer ${cfg.clusterToken}` };
    const manifestUrl = origin + "/api/cluster/manifest";
    const manifestRes = await request("/api/cluster/manifest", { redirect: "error", signal: AbortSignal.timeout(15_000), headers });
    const { json: manifestBody, preview: manifestPreview } = await readJsonOrPreview(manifestRes);
    if (!manifestRes.ok || !manifestBody || typeof manifestBody !== "object" || !Array.isArray(manifestBody.files)) {
      const serverError = typeof manifestBody?.error === "string" ? manifestBody.error : undefined;
      throw formatPeerHttpError({
        url: manifestUrl,
        response: manifestRes,
        addresses,
        purpose: "node-sync",
        bodyText: manifestPreview,
        serverError,
        prefix: "Peer manifest failed",
        invalidJson: manifestRes.ok,
      });
    }
    const remoteList = manifestBody.files as SyncFileEntry[];
    const localList = await manifest();
    const localMap = new Map(localList.map((e) => [e.path, e]));
    const remoteMap = new Map(remoteList.map((e) => [e.path, e]));

    let pulled = 0;
    let pushed = 0;
    const appliedPaths: string[] = [];

    // Pull files where remote wins. One skipped or refused path (for example a local symlink) must not abort the cycle.
    for (const remote of remoteList) {
      if (!isAllowedSyncPath(remote.path)) continue;
      if (!incomingWins(localMap.get(remote.path), remote)) continue;
      const res = await request(`/api/cluster/file?path=${encodeURIComponent(remote.path)}`, { redirect: "error", signal: AbortSignal.timeout(20_000), headers });
      if (!res.ok) continue;
      const bytes = Buffer.from(await res.arrayBuffer());
      if (createHash("sha256").update(bytes).digest("hex") !== remote.sha256) continue;
      try {
        const wrote = await applyIncomingFileLocked(remote.path, bytes, remote.mtimeMs, remote.epoch);
        if (wrote) { pulled++; appliedPaths.push(remote.path); }
      } catch {
        continue;
      }
    }

    // Push files where local wins.
    for (const local of localList) {
      const remote = remoteMap.get(local.path);
      if (remote && !incomingWins(remote, local)) continue;
      const data = await readSyncFile(local.path);
      if (!data || data.sha256 !== local.sha256) continue;
      const res = await request("/api/cluster/file", {
        method: "PUT",
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ path: local.path, mtimeMs: local.mtimeMs, epoch: local.epoch, contentBase64: data.bytes.toString("base64") }),
      });
      if (res.ok) pushed++;
    }

    peer.lastSyncedAt = new Date(now()).toISOString();
    peer.lastError = null;
    peer.lastDiagnostic = null;
    await saveConfig(cfg);
    if (appliedPaths.length) await onApplied?.(appliedPaths);
    return { pulled, pushed };
  }

  /** Sync with every registered peer node (best-effort; unreachable peers record lastError and move on). */
  async function syncAll(): Promise<Array<{ peer: string; pulled: number; pushed: number; error?: string; diagnostic?: PeerDiagnostic }>> {
    const cfg = await loadConfig();
    const results: Array<{ peer: string; pulled: number; pushed: number; error?: string; diagnostic?: PeerDiagnostic }> = [];
    for (const peer of cfg.peers) {
      try {
        const res = await syncWithPeer(peer);
        results.push({ peer: peer.url, ...res });
      } catch (error) {
        if (error instanceof PeerRequestError) {
          peer.lastError = error.message;
          peer.lastDiagnostic = error.diagnostic;
          await saveConfig(cfg).catch(() => {});
          results.push({ peer: peer.url, pulled: 0, pushed: 0, error: peer.lastError, diagnostic: error.diagnostic });
          continue;
        }
        const rawMessage = error instanceof Error ? error.message : String(error);
        if (/^fetch failed$/i.test(rawMessage.trim())) {
          const formatted = formatPeerError(error, { url: peer.url, purpose: "node-sync" });
          peer.lastError = formatted.message;
          peer.lastDiagnostic = formatted.diagnostic;
          await saveConfig(cfg).catch(() => {});
          results.push({ peer: peer.url, pulled: 0, pushed: 0, error: peer.lastError, diagnostic: formatted.diagnostic });
          continue;
        }
        peer.lastError = redactSensitiveText(rawMessage);
        peer.lastDiagnostic = null;
        await saveConfig(cfg).catch(() => {});
        results.push({ peer: peer.url, pulled: 0, pushed: 0, error: peer.lastError });
      }
    }
    return results;
  }

  // Batch local writes, including changes made while a peer sync is in flight.
  let syncTimer: NodeJS.Timeout | undefined;
  let syncingChanges = false;
  let changesPending = false;
  function scheduleSync() {
    changesPending = true;
    if (syncTimer || syncingChanges) return;
    syncTimer = setTimeout(async () => {
      syncTimer = undefined;
      changesPending = false;
      syncingChanges = true;
      try { await syncAll(); }
      catch (error) { console.error("cluster sync", (error as Error).message); }
      finally {
        syncingChanges = false;
        if (changesPending) scheduleSync();
      }
    }, 2_000).unref();
  }

  async function status() {
    const cfg = await loadConfig();
    return {
      clusterId: cfg.clusterId,
      peers: cfg.peers,
      activeJoinCode: ticket && now() < ticket.expiresAt ? { expiresAt: new Date(ticket.expiresAt).toISOString() } : null,
    };
  }

  async function removePeer(urlOrId: string) {
    const cfg = await loadConfig();
    cfg.peers = cfg.peers.filter((p) => p.id !== urlOrId && p.url !== urlOrId);
    await saveConfig(cfg);
    return { peers: cfg.peers };
  }

  return {
    status,
    verifyBearer,
    createJoinCode,
    redeemJoinCode,
    joinPeer,
    manifest,
    readSyncFile,
    applyIncomingFile,
    syncWithPeer,
    syncAll,
    scheduleSync,
    removePeer,
    stat: (rel: string) => stat(resolveSyncTarget(botsRoot, vaultFile, rel)),
  };
}

export type NodeSync = ReturnType<typeof createNodeSync>;
