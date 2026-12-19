// Team Mode identity and role-based access control (RBAC).
//
// Backwards-compatible by default: when none of TEAM_ADMINS, TEAM_MEMBERS, or TEAM_VIEWERS are
// configured, Team Mode is off and every authenticated caller resolves to the single owner ("admin").
//
// When Team Mode is enabled, caller identity is derived ONLY from already-verified transport
// credentials passed in by gateway-auth.mts (verified Tailscale peer + allowed login, or verified
// Cloudflare Access RS256 JWT email) — never from raw untrusted HTTP headers.
export type TeamRole = "admin" | "member" | "viewer";
export type TeamIdentitySource = "owner" | "tailscale" | "cloudflare";

export interface TeamUser {
  /** Stable non-secret principal id ("owner", "tailscale:<email>", or "cloudflare:<email>"). */
  id: string;
  email: string | null;
  name: string;
  role: TeamRole;
  source: TeamIdentitySource;
}

export interface TeamTurnSender {
  id: string;
  name: string;
  role: TeamRole;
}

export interface TeamConfig {
  enabled: boolean;
  admins: ReadonlySet<string>;
  members: ReadonlySet<string>;
  viewers: ReadonlySet<string>;
}

export type VerifiedIdentity =
  | { source: "owner"; name?: string | null }
  | { source: "tailscale"; email: string; name?: string | null }
  | { source: "cloudflare"; email: string; name?: string | null };

function parseEmailList(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of String(raw ?? "").split(/[\s,;]+/)) {
    const email = part.trim().toLowerCase();
    if (email) out.add(email);
  }
  return out;
}

/** Parse TEAM_ADMINS, TEAM_MEMBERS, and TEAM_VIEWERS from environment variables. */
export function parseTeamConfig(env: Readonly<Record<string, string | undefined>> = process.env): TeamConfig {
  const admins = parseEmailList(env.TEAM_ADMINS);
  const members = parseEmailList(env.TEAM_MEMBERS);
  const viewers = parseEmailList(env.TEAM_VIEWERS);
  return {
    enabled: admins.size + members.size + viewers.size > 0,
    admins,
    members,
    viewers,
  };
}

/** Resolve an authenticated email's role. Precedence: admin > member > viewer (fail-closed). */
export function roleForEmail(email: string, config: TeamConfig): TeamRole {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return "viewer";
  if (config.admins.has(normalized)) return "admin";
  if (config.members.has(normalized)) return "member";
  if (config.viewers.has(normalized)) return "viewer";
  // Fail-closed: an authenticated user not explicitly listed gets read-only viewer access.
  return "viewer";
}

/** Sanitize a display name from an identity header (single line, bounded length). */
export function sanitizeDisplayName(value: unknown): string {
  const clean = String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.slice(0, 80);
}

/** Derive a friendly fallback display name from an email address (e.g. "alice.smith@x.com" -> "Alice Smith"). */
export function displayNameFromEmail(email: string): string {
  const local = email.split("@")[0]?.trim() ?? "";
  if (!local) return "Member";
  const words = local
    .split(/[._+-]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1));
  return words.join(" ").slice(0, 80) || "Member";
}

/** Resolve a verified transport identity into a TeamUser with role and display name. */
export function resolveTeamUser({
  config,
  identity,
  ownerName,
}: {
  config: TeamConfig;
  identity: VerifiedIdentity;
  ownerName?: string | null;
}): TeamUser {
  const fallbackOwner = sanitizeDisplayName(ownerName) || "Owner";

  if (!config.enabled) {
    return {
      id: "owner",
      email: null,
      name: fallbackOwner,
      role: "admin",
      source: "owner",
    };
  }

  if (identity.source === "owner") {
    return {
      id: "owner",
      email: null,
      name: sanitizeDisplayName(identity.name) || fallbackOwner,
      role: "admin",
      source: "owner",
    };
  }

  const email = identity.email.trim().toLowerCase();
  if (!email) {
    return {
      id: `${identity.source}:unknown`,
      email: null,
      name: "Guest",
      role: "viewer",
      source: identity.source,
    };
  }

  return {
    id: `${identity.source}:${email}`,
    email,
    name: sanitizeDisplayName(identity.name) || displayNameFromEmail(email),
    role: roleForEmail(email, config),
    source: identity.source,
  };
}

/** Members and admins can send messages and manage rooms; viewers are read-only. */
export function canSend(user: Pick<TeamUser, "role">): boolean {
  return user.role === "admin" || user.role === "member";
}

/** Only admins can approve reviewed actions, touch Vault credentials, or configure the gateway. */
export function canApprove(user: Pick<TeamUser, "role">): boolean {
  return user.role === "admin";
}

/** Compact sender attribution persisted on RoomTurn records. */
export function toTurnSender(user: Pick<TeamUser, "id" | "name" | "role">): TeamTurnSender {
  return { id: user.id, name: user.name, role: user.role };
}
