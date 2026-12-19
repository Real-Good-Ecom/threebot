# Team Spaces, Human + Bot Rooms, and Role-Gated Approvals

Status: proposed (2026-12-19). Opt-in; single-owner installs remain unchanged by default.

## Problem

Threebot works cleanly for one owner across desktop and mobile, and Rooms make multi-Bot collaboration feel natural. Small teams self-hosting Threebot behind Tailscale Serve or Cloudflare Access hit three gaps today:

1. **Single-owner identity:** `TAILNET_USERS` and `CF_ACCESS_EMAILS` can admit multiple people, but every request runs as one undifferentiated owner — there is no per-user identity, message attribution, or role split (`admin` / `member` / `viewer`).
2. **Adopted project Bots cannot join Rooms & Rooms lack multi-human attribution:** `server/routes/rooms.mts` excludes all `bot.adopted` Bots from Rooms unconditionally, preventing real repo/project Bots from joining a team Room even when opted in. Room turns also do not record which human teammate sent a prompt.
3. **No workspace scoping or role-gated approvals:** Every user reaching the gateway sees every Bot, Room, and `shared-memory.md`, and anyone can approve sensitive actions (`Send`, command execution, merges).

## Goals

Roll out opt-in **Team Mode** in three backwards-compatible milestones:

1. **M1 — Multi-User Identity, Roles & Opt-In Adopted Bots in Rooms (this milestone):**
   - Resolve verified caller identity (`id`, `email`, `name`, `role: "admin" | "member" | "viewer"`, `source`) from Tailscale (`Tailscale-User-Login` / `Tailscale-User-Name`) or Cloudflare Access (`Cf-Access-Authenticated-User-Email`) headers against `TEAM_ADMINS`, `TEAM_MEMBERS`, `TEAM_VIEWERS` (falling back to single-owner `admin` when none are configured).
   - Expose `GET /api/me` returning `{ teamMode, user }`.
   - Record verified `sender` (`{ id, name, role }`) on Room turns when Team Mode is active, and reject `viewer` write attempts to Room messages (`403`).
   - Add an explicit opt-in `allowInRooms?: boolean` flag (default `false`) on adopted project Bots so owners can selectively allow a project Bot into Rooms without changing the safe default.
2. **M2 — Human + Multi-Bot Collaborative Rooms & Admin-Gated Approvals:**
   - `@human` and `@bot` mentions in Rooms, live human presence, targeted push notifications to mentioned users or approvers, and `admin`-only gating on reviewed-action sends (`POST /api/reviewed-actions/.../approve`) and tool approvals.
3. **M3 — Scoped Team Spaces:**
   - Isolate Bots, Rooms, memory, and usage ledgers into named Spaces with per-Space member rosters so teammates in one product Space never see Bots or `shared-memory.md` from another.

## Non-goals

- Replacing T3 Code's per-project MCP or git worktree isolation.
- Requiring a cloud SaaS account or external database (stays 100% self-hosted and file-backed).
- Enterprise SAML/SCIM in v1 — start with the Tailscale Serve and Cloudflare Access identity headers Threebot already verifies.

## Security & Failure Modes

- **Header spoofing:** Identity headers (`Tailscale-User-Login`, `Cf-Access-Authenticated-User-Email`) are only trusted on requests already authenticated by Threebot's Tailnet peer-UID verifier or Cloudflare Access JWT verifier. Direct localhost requests never trust spoofed proxy headers.
- **Fail-closed role lookup:** When Team Mode is enabled (`TEAM_ADMINS` / `TEAM_MEMBERS` / `TEAM_VIEWERS` configured), an authenticated email not listed in any role defaults to `viewer` (read-only), never `admin`.
- **Safe adopted-Bot default:** `allowInRooms` defaults to `false`; existing adopted Bots remain excluded from Rooms unless explicitly opted in.

## Tests

- `server/team-auth.test.mts`: single-owner fallback, role resolution (`admin` / `member` / `viewer`), case-insensitive email normalization, fail-closed unknown user → `viewer`, header-spoofing refusal on untrusted requests, `canSend` / `canApprove` helpers.
- `server/rooms-routes.test.mts`: adopted Bots excluded by default, included when `allowInRooms: true`; Room turn `sender` recorded; `viewer` blocked with `403` on `POST /api/rooms/:id/messages`.
