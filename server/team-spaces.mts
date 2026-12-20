// Scoped Team Spaces & Mechanical Entity Isolation (M3).
//
// Backwards-compatible by default: when no Spaces are configured in `.botapp/team-spaces.json`,
// Team Mode behaves identically to flat M2b (every team member sees all Bots, Rooms, and Projects
// within their role limits) and single-owner mode is untouched.
//
// When one or more Spaces exist:
// - Human scoping (Team Mode, non-admin):
//   - Admins always see and manage all Spaces, Bots, Rooms, and Projects.
//   - Non-admin members and viewers only see Spaces whose `members` list contains their verified
//     email (fail-closed: an unassigned non-admin sees 0 Bots, 0 Rooms, 0 Space-scoped Projects).
// - Mechanical Bot isolation (applies EVEN in single-owner mode whenever a Bot belongs to an
//   `isolateBots: true` Space):
//   - Cross-space routine handoffs are mechanically rejected at the MCP server.
//   - Rooms cannot mix Bots across isolated Space boundaries.
//   - Shared memory (`memory_search`, `/api/memory`) respects each Space's `sharedMemoryMode`
//     (`"none"` disables shared memory completely; `"space"` scopes to `.botapp/spaces/<id>/shared-memory.md`).
//   - Scoped Bots' `projects_*` MCP calls are mechanically restricted to their Space's `projectAreas`.
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import type { AuditInput } from "./db.mts";
import { canApprove, type TeamUser } from "./team-auth.mts";
import { createRouter, type SendFn } from "./routes/router.mts";

export type SpaceSharedMemoryMode = "global" | "space" | "none";

export interface TeamSpace {
  id: string;
  name: string;
  description: string;
  /** Lowercased emails of non-admin team members/viewers admitted to this Space. */
  members: string[];
  /** Bot slugs assigned to this Space. */
  bots: string[];
  /** Room IDs assigned to this Space. */
  rooms: string[];
  /** Lowercased Projects board area tags visible in this Space. */
  projectAreas: string[];
  /** Shared-memory isolation mode for Bots in this Space. */
  sharedMemoryMode: SpaceSharedMemoryMode;
  /** When true, Bots in this Space cannot hand off to or join Rooms with Bots outside this Space. */
  isolateBots: boolean;
  updatedAt: string;
}

/** Public view of a Space returned to non-admin members (never leaks teammate email lists). */
export type PublicTeamSpace = Omit<TeamSpace, "members">;

export interface TeamSpaceInput {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  members?: unknown;
  bots?: unknown;
  rooms?: unknown;
  projectAreas?: unknown;
  sharedMemoryMode?: unknown;
  isolateBots?: unknown;
}

export interface TeamSpacesStore {
  list(): Promise<TeamSpace[]>;
  get(id: string): Promise<TeamSpace | null>;
  create(input: TeamSpaceInput): Promise<TeamSpace>;
  update(id: string, patch: TeamSpaceInput): Promise<TeamSpace | null>;
  remove(id: string): Promise<boolean>;
}

const SPACE_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const BOT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ROOM_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;
const AREA_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_SPACES = 64;
const MAX_LIST_ITEMS = 200;

export class SpaceValidationError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "SpaceValidationError";
    this.status = status;
  }
}

function cleanSingleLine(value: unknown, maxLen: number): string {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function slugifyName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base || "space";
}

function parseUniqueStringList(
  value: unknown,
  label: string,
  normalize: (item: string) => string | null,
  maxItems = MAX_LIST_ITEMS,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new SpaceValidationError(`${label} must be an array.`);
  if (value.length > maxItems) throw new SpaceValidationError(`${label} supports at most ${maxItems} entries.`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string") throw new SpaceValidationError(`${label} entries must be strings.`);
    const normalized = normalize(raw);
    if (!normalized) throw new SpaceValidationError(`Invalid entry in ${label}: "${raw.slice(0, 40)}".`);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function normalizeEmail(raw: string): string | null {
  const clean = raw.trim().toLowerCase();
  if (!clean || clean.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return null;
  return clean;
}

function normalizeBotSlug(raw: string): string | null {
  const clean = raw.trim().toLowerCase();
  return BOT_SLUG_RE.test(clean) ? clean : null;
}

function normalizeRoomId(raw: string): string | null {
  const clean = raw.trim();
  return ROOM_ID_RE.test(clean) ? clean : null;
}

function normalizeArea(raw: string): string | null {
  const clean = raw.trim().toLowerCase();
  return AREA_RE.test(clean) ? clean : null;
}

function normalizeSharedMemoryMode(raw: unknown): SpaceSharedMemoryMode {
  if (raw === undefined || raw === null || raw === "") return "global";
  if (raw === "global" || raw === "space" || raw === "none") return raw;
  throw new SpaceValidationError('sharedMemoryMode must be "global", "space", or "none".');
}

function normalizeSpaceRecord(raw: unknown): TeamSpace | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim().toLowerCase() : "";
  if (!SPACE_ID_RE.test(id)) return null;
  const name = cleanSingleLine(r.name, 80);
  if (!name) return null;
  const description = cleanSingleLine(r.description, 240);
  const members = Array.isArray(r.members)
    ? [...new Set(r.members.map((x) => (typeof x === "string" ? normalizeEmail(x) : null)).filter((x): x is string => Boolean(x)))]
    : [];
  const bots = Array.isArray(r.bots)
    ? [...new Set(r.bots.map((x) => (typeof x === "string" ? normalizeBotSlug(x) : null)).filter((x): x is string => Boolean(x)))]
    : [];
  const rooms = Array.isArray(r.rooms)
    ? [...new Set(r.rooms.map((x) => (typeof x === "string" ? normalizeRoomId(x) : null)).filter((x): x is string => Boolean(x)))]
    : [];
  const projectAreas = Array.isArray(r.projectAreas)
    ? [...new Set(r.projectAreas.map((x) => (typeof x === "string" ? normalizeArea(x) : null)).filter((x): x is string => Boolean(x)))]
    : [];
  const sharedMemoryMode: SpaceSharedMemoryMode =
    r.sharedMemoryMode === "space" || r.sharedMemoryMode === "none" ? r.sharedMemoryMode : "global";
  const isolateBots = typeof r.isolateBots === "boolean" ? r.isolateBots : true;
  const updatedAt = typeof r.updatedAt === "string" && r.updatedAt ? r.updatedAt : new Date().toISOString();
  return { id, name, description, members, bots, rooms, projectAreas, sharedMemoryMode, isolateBots, updatedAt };
}

/** File-backed Team Spaces store (`.botapp/team-spaces.json`) with serialized atomic writes. */
export function createTeamSpacesStore({ file }: { file: string }): TeamSpacesStore {
  let writeChain = Promise.resolve();

  const readSpaces = async (): Promise<TeamSpace[]> => {
    try {
      const raw = await fs.readFile(file, "utf8");
      const parsed = JSON.parse(raw) as { spaces?: unknown };
      if (!Array.isArray(parsed?.spaces)) return [];
      const seen = new Set<string>();
      const out: TeamSpace[] = [];
      for (const entry of parsed.spaces) {
        const space = normalizeSpaceRecord(entry);
        if (space && !seen.has(space.id)) {
          seen.add(space.id);
          out.push(space);
        }
      }
      return out;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw err;
    }
  };

  const writeSpaces = async (spaces: TeamSpace[]): Promise<void> => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
    const payload = JSON.stringify({ version: 1, spaces }, null, 2) + "\n";
    await fs.writeFile(tmp, payload, { mode: 0o600 });
    await fs.rename(tmp, file);
  };

  const withLock = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(fn, fn);
    writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  return {
    list: () => readSpaces(),
    get: async (id: string) => {
      const cleanId = id.trim().toLowerCase();
      return (await readSpaces()).find((s) => s.id === cleanId) ?? null;
    },
    create: (input: TeamSpaceInput) =>
      withLock(async () => {
        const current = await readSpaces();
        if (current.length >= MAX_SPACES) {
          throw new SpaceValidationError(`At most ${MAX_SPACES} Team Spaces are supported.`);
        }
        const name = cleanSingleLine(input?.name, 80);
        if (!name) throw new SpaceValidationError("Space name is required.");
        const requestedId =
          typeof input?.id === "string" && input.id.trim()
            ? input.id.trim().toLowerCase()
            : slugifyName(name);
        if (!SPACE_ID_RE.test(requestedId)) {
          throw new SpaceValidationError("Space id must be lowercase alphanumeric and hyphens (1-48 chars).");
        }
        if (current.some((s) => s.id === requestedId)) {
          throw new SpaceValidationError(`A Space with id "${requestedId}" already exists.`, 409);
        }
        const space: TeamSpace = {
          id: requestedId,
          name,
          description: cleanSingleLine(input?.description, 240),
          members: parseUniqueStringList(input?.members, "members", normalizeEmail),
          bots: parseUniqueStringList(input?.bots, "bots", normalizeBotSlug),
          rooms: parseUniqueStringList(input?.rooms, "rooms", normalizeRoomId),
          projectAreas: parseUniqueStringList(input?.projectAreas, "projectAreas", normalizeArea),
          sharedMemoryMode: normalizeSharedMemoryMode(input?.sharedMemoryMode),
          isolateBots: typeof input?.isolateBots === "boolean" ? input.isolateBots : true,
          updatedAt: new Date().toISOString(),
        };
        await writeSpaces([...current, space]);
        return space;
      }),
    update: (id: string, patch: TeamSpaceInput) =>
      withLock(async () => {
        const cleanId = id.trim().toLowerCase();
        const current = await readSpaces();
        const idx = current.findIndex((s) => s.id === cleanId);
        if (idx < 0) return null;
        const prev = current[idx]!;
        const name = patch.name !== undefined ? cleanSingleLine(patch.name, 80) : prev.name;
        if (!name) throw new SpaceValidationError("Space name cannot be empty.");
        const next: TeamSpace = {
          ...prev,
          name,
          description: patch.description !== undefined ? cleanSingleLine(patch.description, 240) : prev.description,
          members: patch.members !== undefined ? parseUniqueStringList(patch.members, "members", normalizeEmail) : prev.members,
          bots: patch.bots !== undefined ? parseUniqueStringList(patch.bots, "bots", normalizeBotSlug) : prev.bots,
          rooms: patch.rooms !== undefined ? parseUniqueStringList(patch.rooms, "rooms", normalizeRoomId) : prev.rooms,
          projectAreas:
            patch.projectAreas !== undefined
              ? parseUniqueStringList(patch.projectAreas, "projectAreas", normalizeArea)
              : prev.projectAreas,
          sharedMemoryMode:
            patch.sharedMemoryMode !== undefined
              ? normalizeSharedMemoryMode(patch.sharedMemoryMode)
              : prev.sharedMemoryMode,
          isolateBots: typeof patch.isolateBots === "boolean" ? patch.isolateBots : prev.isolateBots,
          updatedAt: new Date().toISOString(),
        };
        const updated = [...current];
        updated[idx] = next;
        await writeSpaces(updated);
        return next;
      }),
    remove: (id: string) =>
      withLock(async () => {
        const cleanId = id.trim().toLowerCase();
        const current = await readSpaces();
        const next = current.filter((s) => s.id !== cleanId);
        if (next.length === current.length) return false;
        await writeSpaces(next);
        return true;
      }),
  };
}

// ---------- Pure Policy & Mechanical Isolation Evaluators ----------

export function toPublicSpace(space: TeamSpace): PublicTeamSpace {
  const { members: _omit, ...pub } = space;
  return pub;
}

/** Spaces visible to `user`. Admins see all; non-admins in Team Mode see only Spaces listing their email. */
export function spacesForUser(spaces: readonly TeamSpace[], user: TeamUser, teamMode: boolean): TeamSpace[] {
  if (!teamMode || user.role === "admin") return [...spaces];
  const email = user.email?.trim().toLowerCase() ?? "";
  if (!email) return [];
  return spaces.filter((space) => space.members.includes(email));
}

/**
 * Allowed Bot slugs for `user`. Returns `null` when unrestricted (single-owner, admin, or no Spaces
 * configured). Returns a `Set<string>` (possibly empty — fail-closed) when Spaces scope this user.
 */
export function allowedBotSlugsForUser(
  spaces: readonly TeamSpace[],
  user: TeamUser,
  teamMode: boolean,
): Set<string> | null {
  if (!teamMode || user.role === "admin" || spaces.length === 0) return null;
  const out = new Set<string>();
  for (const space of spacesForUser(spaces, user, teamMode)) {
    for (const slug of space.bots) out.add(slug);
  }
  return out;
}

/**
 * Allowed Room IDs for `user`, or `null` when unrestricted.
 */
export function allowedRoomIdsForUser(
  spaces: readonly TeamSpace[],
  user: TeamUser,
  teamMode: boolean,
): Set<string> | null {
  if (!teamMode || user.role === "admin" || spaces.length === 0) return null;
  const out = new Set<string>();
  for (const space of spacesForUser(spaces, user, teamMode)) {
    for (const roomId of space.rooms) out.add(roomId);
  }
  return out;
}

/**
 * Whether `user` may view/access a Room.
 * Fail-closed when Spaces are active for a non-admin: the Room must be assigned to one of the user's
 * Spaces AND every active Bot member in the Room must also be within the user's allowed Bots
 * (prevents transitive leakage via a misconfigured Room).
 */
export function canUserAccessRoom(
  spaces: readonly TeamSpace[],
  user: TeamUser,
  teamMode: boolean,
  room: { id: string; members: ReadonlyArray<{ slug: string }> },
): boolean {
  if (!teamMode || user.role === "admin" || spaces.length === 0) return true;
  const allowedRooms = allowedRoomIdsForUser(spaces, user, teamMode);
  const allowedBots = allowedBotSlugsForUser(spaces, user, teamMode);
  if (!allowedRooms || !allowedBots) return true;
  if (!allowedRooms.has(room.id)) return false;
  for (const member of room.members) {
    if (!allowedBots.has(member.slug)) return false;
  }
  return true;
}

/** Allowed Projects board `area` tags for a human `user`, or `null` when unrestricted. */
export function allowedProjectAreasForUser(
  spaces: readonly TeamSpace[],
  user: TeamUser,
  teamMode: boolean,
): Set<string> | null {
  if (!teamMode || user.role === "admin" || spaces.length === 0) return null;
  const out = new Set<string>();
  for (const space of spacesForUser(spaces, user, teamMode)) {
    for (const area of space.projectAreas) out.add(area.toLowerCase());
  }
  return out;
}

/**
 * Allowed Projects board `area` tags for a Bot calling `projects_*` MCP tools.
 * Applies EVEN in single-owner mode whenever the Bot belongs to any Space with `isolateBots: true`.
 * Returns `null` if the Bot is not in any isolated Space (e.g., Chief/Personal retains global access).
 * When a Bot belongs to multiple isolated Spaces, returns the intersection of their `projectAreas`
 * so a single Bot cannot bridge two isolated boards.
 */
export function allowedProjectAreasForBot(
  spaces: readonly TeamSpace[],
  botSlug: string,
): Set<string> | null {
  const clean = botSlug.trim().toLowerCase();
  const isolated = spaces.filter((s) => s.isolateBots && s.bots.includes(clean));
  if (isolated.length === 0) return null;
  let allowed = new Set(isolated[0]!.projectAreas.map((a) => a.toLowerCase()));
  for (let i = 1; i < isolated.length; i += 1) {
    const next = new Set(isolated[i]!.projectAreas.map((a) => a.toLowerCase()));
    allowed = new Set([...allowed].filter((area) => next.has(area)));
  }
  return allowed;
}

export interface ProjectItemLike {
  id: string;
  area?: string | null;
  parentId?: string | null;
  links?: ReadonlyArray<{ type: string; id?: string; slug?: string; [k: string]: unknown }>;
}

/**
 * Filter Projects board items to `allowedAreas`, preserving child items that inherit their parent's
 * area (unless the child carries an explicit foreign `area`) and stripping cross-space item/bot links.
 */
export function filterProjectsForAreas<T extends ProjectItemLike>(
  items: readonly T[],
  allowedAreas: ReadonlySet<string>,
  allowedBotSlugs?: ReadonlySet<string> | null,
  allowedThreadIds?: ReadonlySet<string> | null,
  allowedProjectIds?: ReadonlySet<string> | null,
): T[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const memo = new Map<string, boolean>();

  const isVisible = (id: string, visiting = new Set<string>()): boolean => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return false;
    const item = byId.get(id);
    if (!item) return false;
    const area = typeof item.area === "string" ? item.area.trim().toLowerCase() : "";
    if (area) {
      const ok = allowedAreas.has(area);
      memo.set(id, ok);
      return ok;
    }
    if (item.parentId) {
      visiting.add(id);
      const ok = isVisible(item.parentId, visiting);
      memo.set(id, ok);
      return ok;
    }
    memo.set(id, false);
    return false;
  };

  const visibleIds = new Set<string>();
  for (const item of items) {
    if (isVisible(item.id)) visibleIds.add(item.id);
  }

  return items
    .filter((item) => visibleIds.has(item.id))
    .map((item) => {
      if (!Array.isArray(item.links) || item.links.length === 0) return item;
      const filteredLinks = item.links.filter((link) => {
        if (link.type === "item" && typeof link.id === "string") return visibleIds.has(link.id);
        if (link.type === "bot" && typeof link.slug === "string" && allowedBotSlugs) {
          return allowedBotSlugs.has(link.slug.toLowerCase());
        }
        if (link.type === "thread" && typeof link.threadId === "string" && allowedThreadIds) {
          return allowedThreadIds.has(link.threadId);
        }
        if (link.type === "t3project" && typeof link.projectId === "string" && allowedProjectIds) {
          return allowedProjectIds.has(link.projectId);
        }
        return true;
      });
      return filteredLinks.length === item.links.length ? item : { ...item, links: filteredLinks };
    });
}

/**
 * Mechanical Bot-to-Bot isolation check (applies EVEN in single-owner mode).
 * If either Bot belongs to any Space with `isolateBots: true`, BOTH Bots must belong to the EXACT
 * same set of isolated Spaces (every isolated Space containing A must contain B, and vice versa).
 * This blocks both direct cross-client handoffs and indirect "bridge Bot" leaks.
 */
export function canBotsInteract(
  spaces: readonly TeamSpace[],
  slugA: string,
  slugB: string,
): { allowed: boolean; reason?: string } {
  const a = slugA.trim().toLowerCase();
  const b = slugB.trim().toLowerCase();
  if (!a || !b || a === b) return { allowed: true };
  const isolatedA = spaces.filter((s) => s.isolateBots && s.bots.includes(a));
  const isolatedB = spaces.filter((s) => s.isolateBots && s.bots.includes(b));
  if (isolatedA.length === 0 && isolatedB.length === 0) return { allowed: true };

  for (const space of isolatedA) {
    if (!space.bots.includes(b)) {
      return {
        allowed: false,
        reason: `Cross-space interaction blocked: "${a}" is isolated inside Space "${space.name}" (${space.id}), which does not include "${b}".`,
      };
    }
  }
  for (const space of isolatedB) {
    if (!space.bots.includes(a)) {
      return {
        allowed: false,
        reason: `Cross-space interaction blocked: "${b}" is isolated inside Space "${space.name}" (${space.id}), which does not include "${a}".`,
      };
    }
  }
  return { allowed: true };
}

/** Check whether a set of Room member Bots may coexist in the same Room without crossing Space isolation walls. */
export function canRoomMixBots(
  spaces: readonly TeamSpace[],
  botSlugs: readonly string[],
): { allowed: boolean; reason?: string } {
  for (let i = 0; i < botSlugs.length; i += 1) {
    for (let j = i + 1; j < botSlugs.length; j += 1) {
      const verdict = canBotsInteract(spaces, botSlugs[i]!, botSlugs[j]!);
      if (!verdict.allowed) return verdict;
    }
  }
  return { allowed: true };
}

/**
 * Resolve which shared-memory file a Bot may read/search/write.
 * - If any Space containing `botSlug` sets `sharedMemoryMode: "none"` -> `null` (disabled; strictest wins).
 * - If exactly one Space containing `botSlug` sets `sharedMemoryMode: "space"` -> `<spacesDir>/<spaceId>/shared-memory.md`.
 * - If multiple Spaces containing `botSlug` set `sharedMemoryMode: "space"` -> `null` (fail-closed, avoids cross-space mixing).
 * - Otherwise -> `defaultSharedFile` (`.botapp/shared-memory.md`).
 */
export function sharedMemoryFileForBot(
  spaces: readonly TeamSpace[],
  botSlug: string,
  defaultSharedFile: string,
  spacesDir: string,
): string | null {
  const clean = botSlug.trim().toLowerCase();
  const mine = spaces.filter((s) => s.bots.includes(clean));
  if (mine.length === 0) return defaultSharedFile;
  if (mine.some((s) => s.sharedMemoryMode === "none")) return null;
  const spaceScoped = mine.filter((s) => s.sharedMemoryMode === "space");
  if (spaceScoped.length === 1) {
    const id = spaceScoped[0]!.id;
    if (!SPACE_ID_RE.test(id)) return null;
    return path.join(spacesDir, id, "shared-memory.md");
  }
  if (spaceScoped.length > 1) return null;
  return defaultSharedFile;
}

/** Teammate emails visible to `user` in `/api/team/roster` & `/api/team/presence` when Spaces are active. */
export function visibleMemberEmailsForUser(
  spaces: readonly TeamSpace[],
  user: TeamUser,
  teamMode: boolean,
): Set<string> | null {
  if (!teamMode || user.role === "admin" || spaces.length === 0) return null;
  const out = new Set<string>();
  if (user.email) out.add(user.email.trim().toLowerCase());
  for (const space of spacesForUser(spaces, user, teamMode)) {
    for (const email of space.members) out.add(email);
  }
  return out;
}

// ---------- HTTP Routes (/api/team/spaces*) ----------

export function createTeamSpaceRoutes({
  store,
  teamMode,
  resolveUser,
  recordAudit,
  onSpacesChange,
  send,
  readBody,
  requireJson,
}: {
  store: TeamSpacesStore;
  teamMode: boolean;
  resolveUser: (req: IncomingMessage) => Promise<TeamUser | null>;
  recordAudit?: (entry: AuditInput) => void;
  onSpacesChange?: () => void;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();
  const NO_STORE = { "cache-control": "no-store" };
  const SPACE_ITEM_RE = /^\/api\/team\/spaces\/([a-z0-9][a-z0-9-]{0,47})$/;

  const requireAdmin = async (req: IncomingMessage, res: Parameters<SendFn>[0], target: string): Promise<TeamUser | null> => {
    if (!teamMode) {
      return { id: "owner", email: null, name: "Owner", role: "admin", source: "owner" };
    }
    const caller = await resolveUser(req);
    if (caller && canApprove(caller)) return caller;
    recordAudit?.({
      action: "team.spaces.write",
      target,
      status: "denied",
      details: { method: req.method, userId: caller?.id ?? "unknown", role: caller?.role ?? "unknown" },
    });
    send(res, 403, { error: "Only an admin can manage Team Spaces." }, NO_STORE);
    return null;
  };

  router.get("/api/team/spaces", async ({ req, res }) => {
    const spaces = await store.list();
    if (!teamMode) {
      return send(res, 200, { teamMode: false, spacesActive: spaces.length > 0, spaces }, NO_STORE);
    }
    const caller = await resolveUser(req);
    if (!caller) return send(res, 403, { error: "Unable to verify team caller." }, NO_STORE);
    if (canApprove(caller)) {
      return send(res, 200, { teamMode: true, spacesActive: spaces.length > 0, spaces }, NO_STORE);
    }
    const visible = spacesForUser(spaces, caller, true).map(toPublicSpace);
    return send(res, 200, { teamMode: true, spacesActive: spaces.length > 0, spaces: visible }, NO_STORE);
  });

  router.post("/api/team/spaces", async ({ req, res }) => {
    const admin = await requireAdmin(req, res, "/api/team/spaces");
    if (!admin) return;
    requireJson(req);
    try {
      const body = (await readBody(req, 64 * 1024)) as TeamSpaceInput;
      const created = await store.create(body ?? {});
      recordAudit?.({ action: "team.spaces.create", target: created.id, status: "ok", details: { userId: admin.id } });
      onSpacesChange?.();
      return send(res, 201, { space: created }, NO_STORE);
    } catch (err) {
      if (err instanceof SpaceValidationError) return send(res, err.status, { error: err.message }, NO_STORE);
      throw err;
    }
  });

  router.patch(SPACE_ITEM_RE, async ({ req, res, match }) => {
    const id = match![1]!;
    const admin = await requireAdmin(req, res, `/api/team/spaces/${id}`);
    if (!admin) return;
    requireJson(req);
    try {
      const body = (await readBody(req, 64 * 1024)) as TeamSpaceInput;
      const updated = await store.update(id, body ?? {});
      if (!updated) return send(res, 404, { error: "Space not found." }, NO_STORE);
      recordAudit?.({ action: "team.spaces.update", target: id, status: "ok", details: { userId: admin.id } });
      onSpacesChange?.();
      return send(res, 200, { space: updated }, NO_STORE);
    } catch (err) {
      if (err instanceof SpaceValidationError) return send(res, err.status, { error: err.message }, NO_STORE);
      throw err;
    }
  });

  router.delete(SPACE_ITEM_RE, async ({ req, res, match }) => {
    const id = match![1]!;
    const admin = await requireAdmin(req, res, `/api/team/spaces/${id}`);
    if (!admin) return;
    const removed = await store.remove(id);
    if (!removed) return send(res, 404, { error: "Space not found." }, NO_STORE);
    recordAudit?.({ action: "team.spaces.delete", target: id, status: "ok", details: { userId: admin.id } });
    onSpacesChange?.();
    return send(res, 200, { deleted: id }, NO_STORE);
  });

  return { handle: router.handle };
}
