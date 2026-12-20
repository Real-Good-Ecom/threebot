// Team Mode ephemeral human presence, safe team roster, and `@human` mention parsing.
// Opt-in: returns empty lists and no-ops when Team Mode is off. Never exposes raw emails in roster output.
import type { IncomingMessage } from "node:http";
import { displayNameFromEmail, type TeamConfig, type TeamRole, type TeamUser } from "./team-auth.mts";
import { allowedRoomIdsForUser, visibleMemberEmailsForUser, type TeamSpace } from "./team-spaces.mts";
import { createRouter, type SendFn } from "./routes/router.mts";

export interface TeamRosterMember {
  handle: string;
  name: string;
  role: TeamRole;
}

export interface RoomHumanMention {
  handle: string;
  name: string;
  role: TeamRole;
}

export interface PresenceEntry {
  id: string;
  name: string;
  role: TeamRole;
  scope: string;
  lastSeenAt: number;
}

const VALID_SCOPE_RE = /^(app|room:[a-zA-Z0-9_-]{1,128})$/;
const HANDLE_SAFE_RE = /[^a-z0-9._-]+/g;
const MAX_MENTIONS = 20;

export function handleFromEmail(email: string): string {
  const local = email.split("@")[0]?.trim().toLowerCase() ?? "";
  const cleaned = local.replace(HANDLE_SAFE_RE, "").slice(0, 40);
  return cleaned || "user";
}

/** Build a deduplicated, email-free team roster sorted by role (admin -> member -> viewer) then name. */
export function teamRosterFromConfig(config: TeamConfig): TeamRosterMember[] {
  if (!config.enabled) return [];
  const seenEmails = new Set<string>();
  const usedHandles = new Set<string>();
  const out: TeamRosterMember[] = [];

  const add = (emails: ReadonlySet<string>, role: TeamRole) => {
    for (const email of [...emails].sort()) {
      if (seenEmails.has(email)) continue;
      seenEmails.add(email);
      const base = handleFromEmail(email);
      let handle = base;
      let suffix = 2;
      while (usedHandles.has(handle)) {
        handle = `${base}-${suffix++}`;
      }
      usedHandles.add(handle);
      out.push({ handle, name: displayNameFromEmail(email), role });
    }
  };

  add(config.admins, "admin");
  add(config.members, "member");
  add(config.viewers, "viewer");
  return out;
}

/**
 * Parse `@human` mentions from a Room message against the configured Team Mode roster.
 * Skips tokens that match any Bot slug/name in `excludeLower` so Bot mentions always keep precedence.
 */
export function parseHumanMentions(
  text: string,
  roster: readonly TeamRosterMember[],
  excludeLower: ReadonlySet<string> = new Set(),
): RoomHumanMention[] {
  if (!text || roster.length === 0) return [];
  const byToken = new Map<string, TeamRosterMember>();
  for (const member of roster) {
    const handleKey = member.handle.toLowerCase();
    if (!excludeLower.has(handleKey) && !byToken.has(handleKey)) {
      byToken.set(handleKey, member);
    }
    const first = member.name.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    if (first && first.length >= 2 && !excludeLower.has(first) && !byToken.has(first)) {
      byToken.set(first, member);
    }
  }

  const found: RoomHumanMention[] = [];
  const seenHandles = new Set<string>();
  const mentionRe = /(^|[\s([{"'.,!?;:])@([a-zA-Z0-9][a-zA-Z0-9._-]{0,39})\b/g;
  for (const match of text.matchAll(mentionRe)) {
    const token = match[2].toLowerCase();
    if (excludeLower.has(token)) continue;
    const member = byToken.get(token);
    if (!member || seenHandles.has(member.handle)) continue;
    seenHandles.add(member.handle);
    found.push({ handle: member.handle, name: member.name, role: member.role });
    if (found.length >= MAX_MENTIONS) break;
  }
  return found;
}

export function normalizePresenceScope(raw: unknown): string {
  if (typeof raw !== "string") return "app";
  const trimmed = raw.trim();
  return VALID_SCOPE_RE.test(trimmed) ? trimmed : "app";
}

export interface TeamPresenceStore {
  heartbeat: (user: TeamUser, scope?: unknown) => { changed: boolean; entries: PresenceEntry[] };
  leave: (userId: string) => { changed: boolean; entries: PresenceEntry[] };
  list: (scope?: string) => PresenceEntry[];
  prune: () => boolean;
}

export function createTeamPresence({
  ttlMs = 45_000,
  maxEntries = 200,
  now = () => Date.now(),
}: {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
} = {}): TeamPresenceStore {
  const entries = new Map<string, PresenceEntry>();

  const prune = (): boolean => {
    const cutoff = now() - ttlMs;
    let changed = false;
    for (const [id, entry] of entries) {
      if (entry.lastSeenAt < cutoff) {
        entries.delete(id);
        changed = true;
      }
    }
    return changed;
  };

  const list = (scope?: string): PresenceEntry[] => {
    prune();
    const filter = scope ? normalizePresenceScope(scope) : null;
    const result: PresenceEntry[] = [];
    for (const entry of entries.values()) {
      if (filter && entry.scope !== filter) continue;
      result.push({ ...entry });
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
  };

  const heartbeat = (user: TeamUser, rawScope?: unknown) => {
    const pruned = prune();
    const scope = normalizePresenceScope(rawScope);
    const prev = entries.get(user.id);
    const changed = pruned || !prev || prev.scope !== scope || prev.name !== user.name || prev.role !== user.role;
    if (!prev && entries.size >= maxEntries) {
      let oldestId: string | null = null;
      let oldestAt = Infinity;
      for (const [id, item] of entries) {
        if (item.lastSeenAt < oldestAt) {
          oldestAt = item.lastSeenAt;
          oldestId = id;
        }
      }
      if (oldestId) entries.delete(oldestId);
    }
    entries.set(user.id, {
      id: user.id,
      name: user.name,
      role: user.role,
      scope,
      lastSeenAt: now(),
    });
    return { changed, entries: list(scope) };
  };

  const leave = (userId: string) => {
    const pruned = prune();
    const deleted = entries.delete(userId);
    return { changed: pruned || deleted, entries: list() };
  };

  return { heartbeat, leave, list, prune };
}

export function createTeamRoutes({
  teamMode,
  teamConfig,
  presence,
  resolveUser,
  getSpaces,
  send,
  readBody,
  requireJson,
  onPresenceChange,
  broadcastIntervalMs = 1_000,
  now = () => Date.now(),
}: {
  teamMode: boolean;
  teamConfig: TeamConfig;
  presence: TeamPresenceStore;
  resolveUser: (req: IncomingMessage) => Promise<TeamUser | null>;
  getSpaces?: () => Promise<TeamSpace[]>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
  onPresenceChange?: () => void;
  broadcastIntervalMs?: number;
  now?: () => number;
}) {
  const router = createRouter();
  const headers = { "cache-control": "no-store" };
  const roster = teamRosterFromConfig(teamConfig);
  let lastBroadcastAt = -Infinity;
  const emitPresence = () => {
    if (!onPresenceChange) return;
    const current = now();
    if (current - lastBroadcastAt < broadcastIntervalMs) return;
    lastBroadcastAt = current;
    onPresenceChange();
  };

  const emailFromUserId = (userId: string): string | null => {
    const idx = userId.indexOf(":");
    if (idx < 0) return null;
    const rest = userId.slice(idx + 1).trim().toLowerCase();
    return rest.includes("@") ? rest : null;
  };

  router.get("/api/team/roster", async ({ req, res }) => {
    if (!teamMode) return send(res, 200, { teamMode: false, members: [] }, headers);
    if (!getSpaces) return send(res, 200, { teamMode: true, members: roster }, headers);
    const caller = await resolveUser(req);
    if (!caller) return send(res, 403, { error: "Unable to verify team caller." }, headers);
    const spaces = await getSpaces();
    const visibleEmails = visibleMemberEmailsForUser(spaces, caller, true);
    if (!visibleEmails) return send(res, 200, { teamMode: true, members: roster }, headers);
    const scopedConfig: TeamConfig = {
      enabled: true,
      admins: teamConfig.admins,
      members: new Set([...teamConfig.members].filter((e) => visibleEmails.has(e))),
      viewers: new Set([...teamConfig.viewers].filter((e) => visibleEmails.has(e))),
    };
    return send(res, 200, { teamMode: true, members: teamRosterFromConfig(scopedConfig) }, headers);
  });

  router.get("/api/team/presence", async ({ req, res, url }) => {
    if (!teamMode) return send(res, 200, { teamMode: false, online: [] }, headers);
    const scope = url.searchParams.get("scope") ?? undefined;
    if (!getSpaces) return send(res, 200, { teamMode: true, online: presence.list(scope) }, headers);
    const caller = await resolveUser(req);
    if (!caller) return send(res, 403, { error: "Unable to verify team caller." }, headers);
    const spaces = await getSpaces();
    const allowedRooms = allowedRoomIdsForUser(spaces, caller, true);
    const visibleEmails = visibleMemberEmailsForUser(spaces, caller, true);
    if (allowedRooms && scope?.startsWith("room:")) {
      const roomId = scope.slice("room:".length);
      if (!allowedRooms.has(roomId)) {
        return send(res, 403, { error: "You do not have access to this Room's Space." }, headers);
      }
    }
    let online = presence.list(scope);
    if (allowedRooms || visibleEmails) {
      online = online.filter((entry) => {
        if (allowedRooms && entry.scope.startsWith("room:")) {
          if (!allowedRooms.has(entry.scope.slice("room:".length))) return false;
        }
        if (visibleEmails && entry.role !== "admin") {
          const email = emailFromUserId(entry.id);
          if (!email || !visibleEmails.has(email)) return false;
        }
        return true;
      });
    }
    return send(res, 200, { teamMode: true, online }, headers);
  });

  router.post("/api/team/presence", async ({ req, res }) => {
    if (!teamMode) return send(res, 200, { teamMode: false, online: [] }, headers);
    const caller = await resolveUser(req);
    if (!caller) return send(res, 403, { error: "Unable to verify team caller." }, headers);
    requireJson(req);
    const body = (await readBody(req, 4096)) ?? {};
    const requestedScope = typeof body?.scope === "string" ? body.scope.trim() : undefined;
    let allowedRooms: Set<string> | null = null;
    let visibleEmails: Set<string> | null = null;
    if (getSpaces) {
      const spaces = await getSpaces();
      allowedRooms = allowedRoomIdsForUser(spaces, caller, true);
      visibleEmails = visibleMemberEmailsForUser(spaces, caller, true);
      if (allowedRooms && requestedScope?.startsWith("room:")) {
        if (!allowedRooms.has(requestedScope.slice("room:".length))) {
          return send(res, 403, { error: "You do not have access to this Room's Space." }, headers);
        }
      }
    }
    const result = body?.leave === true
      ? presence.leave(caller.id)
      : presence.heartbeat(caller, requestedScope);
    if (result.changed) emitPresence();
    const entries = allowedRooms || visibleEmails
      ? result.entries.filter((entry) => {
          if (allowedRooms && entry.scope.startsWith("room:") && !allowedRooms.has(entry.scope.slice("room:".length))) return false;
          if (visibleEmails && entry.role !== "admin") {
            const email = emailFromUserId(entry.id);
            if (!email || !visibleEmails.has(email)) return false;
          }
          return true;
        })
      : result.entries;
    return send(res, 200, { teamMode: true, online: entries }, headers);
  });

  return { handle: router.handle };
}
