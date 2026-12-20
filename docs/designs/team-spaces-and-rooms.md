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
2. **M2 — Role-Gated Approvals (M2a, this milestone) & Human + Multi-Bot Collaborative Rooms (M2b):**
   - **M2a (Role-Gated Approvals & T3 Proxy Guard):**
     - Reviewed-action drafts (`POST /api/reviewed-actions`, `POST /api/reviewed-actions/:id/edit`) require `member` or `admin` (`viewer` gets `403`); finalizing (`POST /api/reviewed-actions/:id/send` and `POST /api/reviewed-actions/:id/decline`) is strictly `admin`-only, persists `decidedBy: { id, name, role }`, and writes audit entries.
     - Vault (`/api/vault*`), audit log (`GET /api/audit`), gateway settings/access/telemetry/update mutations, `POST /api/secrets/reveal`, routine gate-script test execution (`POST /api/bots/:slug/routines/:id/test-gate`), guest shares (`/api/t3/guest-shares*`), and writes to `/api/t3/*`, `/api/mcp/*`, `/api/handoff/*`, `/api/machines/*`, `/api/cluster/*` are strictly `admin`-only when Team Mode is enabled. Viewers are read-only across all `/api/*` writes (except `POST /api/thread-previews`) and `/api/voice/cloud/live`.
     - The T3 proxy (`server/t3-proxy.mts` + `server/team-ws-guard.mts`) enforces **fail-closed allowlists** for both `viewer` and `member` over `/t3/ws` Effect-RPC WebSockets and `/t3/*` HTTP (plus read-only preview streams with `interactive=false` for all non-admins): viewers are restricted to read-only subscriptions and thread/asset reads; members are limited to normal chat, subscriptions, attachment uploads, and strictly `approval-required` threads (`message.dispatch` / `thread.fork` / thread mutations verify live T3 `runtimeMode === "approval-required"` and fail closed for `auto`, `full-access`, `auto-accept-edits`, or unknown threads; Rooms similarly block member messages if any Room Bot runs above `approval-required` mode and restrict Room create/edit/reset/delete to admins). Blocked WS requests return native Effect-RPC `Exit` failure frames (`TeamPermissionError`) and write audit logs.
     - Team Mode fails closed on open non-tailnet ports: when `TEAM_*` is configured, unauthenticated non-tailnet requests without a password or Cloudflare Access (outside explicit `THREEBOT_TRUST_LOCAL=1` loopback) are rejected instead of falling back to `owner`.
   - **M2b (Collaborative Rooms, Full Gateway Write Allowlist & Team Mode UI — this milestone):**
     - Fail-closed `/api/*` write allowlists for `member` and `viewer` plus admin-only sensitive GETs (`vault`, `audit`, `t3/guest-shares`, `t3/providers/auth`, `oauth`, `profiles`, `external-memory`), automatically protecting Bot/skill/profile/external-memory/setup/importer/catalog/executor/project/routine mutations.
     - Live T3 `runtimeMode === "approval-required"` projection check on Room `messages` and `stop` for non-admin members (prevents stored-vs-live drift).
     - Team roster (`GET /api/team/roster`, email-free handles), ephemeral human presence (`GET/POST /api/team/presence` + SSE `presence` event), and `@human` mentions in Rooms (`humanMentions` persisted on turns).
     - Team Mode Web UI: `TeamRoleBanner`, disabled `Send`/`Decline` with `decidedBy` attribution in `ReviewSheet`/`MessageReviews`, and human sender badges, `@human` mention suggestions/chips, presence pills, and viewer read-only bar in `RoomView` (zero UI change when `teamMode === false`).
3. **M3 — Scoped Team Spaces & Mechanical Entity Isolation:**
   - File-backed Team Spaces store (`.botapp/team-spaces.json`, `0600` atomic writes) + admin CRUD API (`/api/team/spaces`, `/api/team/spaces/:id`); non-admin reads return only Spaces the caller belongs to with member email lists stripped.
   - **Fail-closed human Space scoping** when Spaces exist in Team Mode: non-admins see only Bots, Rooms (verified both by Space assignment and all active member Bots), Projects board items/SSE refresh signals (filtered by `projectAreas` with cross-space links stripped), team roster/presence, reviewed actions, thread previews/meta, Space-filtered `/api/events` SSE, fail-closed `/t3/*` HTTP (only safe global voice/env endpoints and `/api/orchestration/threads/:id/history` for in-scope threads), Space-scoped preview streams, and T3 WebSocket guards (`evaluateT3WsFrameLive` blocks foreign `threadId`/`projectId`, `assets.createUrl`, `attachments.createUploadUrl`, and global cross-Space RPCs; `filterT3UpstreamWsFrame` filters real T3 `subscribeShell` `snapshot`/`archivedThreads`/`thread.updated`/`project.updated`/`removed`, `scheduledTasks.subscribe`, and `orchestration.subscribe` chunks, failing closed on unknown event kinds, binary frames, and unparseable frames). Unassigned non-admins see 0 Bots, 0 Rooms, and 0 Space-scoped Projects.
   - **Mechanical Bot isolation across Threebot MCP tools, gateway routes, and `AGENTS.md` snapshots (applies even in single-owner mode whenever a Bot belongs to an `isolateBots: true` Space):**
     - `routine_handoff_send` and `routine_handoff_reply` MCP tools and `threebot_propose_message` (`kind: "bot"`) mechanically block cross-space Bot interactions and log audit events (`routine_handoff.isolated`).
     - `POST /api/rooms` and `PATCH /api/rooms/:id` mechanically block mixing Bots across isolated Space boundaries.
     - `AGENTS.md` snapshots (`readSnapshot` / `renderMemoryBlock` / `renderAgentsMd` / memory watcher), `memory_search` MCP, and `GET/PUT /api/memory` enforce per-Space `sharedMemoryMode` (`"none"` disables shared memory completely; `"space"` scopes to `.botapp/spaces/<id>/shared-memory.md`; `"global"` uses `.botapp/shared-memory.md`).
     - `projects_*` MCP tools mechanically restrict isolated Bots to their Space's `projectAreas` (refusing legacy unscoped tokens when isolated Spaces exist, and blocking cross-space reads, edits, reparenting, area-clearing escapes, deletes, and item/bot/thread cross-links).
     - **Boundary note:** Threebot enforces these controls at the Threebot gateway HTTP/WS/SSE boundary, Threebot MCP server, and rendered `AGENTS.md` snapshots. T3-native thread tools (`t3_thread_send`/`t3_thread_read`) and direct OS filesystem access by a Bot's local harness remain bounded by OS user/sandbox workspace isolation.
   - **Web UI:** Sidebar Space switcher pills (hidden when no Spaces exist) and Settings → Permissions **Team Spaces & Isolation** admin editor.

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
- `server/team-ws-guard.test.mts`: Effect-RPC single & batched WS frame RBAC (`viewer` read allowlist, `member` blocked on runtime approvals, secrets, peer links, runtime-mode escalation, `full-access` launches, `gateScript` routines, `projects.mutate`) and `/t3/*` HTTP guard including path-traversal blocking.
- `server/team-m2a-rbac.test.mts`: route-level RBAC + audit verification for `reviewed-actions` (`send` and `decline` admin-only with `decidedBy` attribution), Vault (`/api/vault*`), and gateway Settings / Access / Telemetry / `POST /api/secrets/reveal`.
- `server/t3-proxy.test.mts`: live WebSocket proxy integration tests confirming non-admin approval frames receive native Effect-RPC `Exit` failures and never reach upstream T3, viewer preview streams are read-only, and unresolved Team Mode upgrades fail closed with `403`.
