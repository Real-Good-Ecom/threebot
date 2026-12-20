// Team Mode WebSocket (Effect RPC) and HTTP RBAC guards for T3 Code and Gateway API traffic.
//
// When Team Mode is off or the caller is an admin, traffic passes through untouched with zero
// parsing overhead. For non-admin callers (member / viewer) in Team Mode, every surface is
// fail-closed by default:
// - Viewers are strictly read-only (explicit read/subscription WS allowlist, explicit `/t3/*`
//   read allowlist, and GET/HEAD-only gateway API access except POST /api/thread-previews).
// - Members use an explicit fail-closed WS allowlist covering normal chat, subscriptions,
//   attachment uploads, and strictly `approval-required` threads (blocking `auto-accept-edits`,
//   `auto`, and `full-access`). All approvals, shell/terminal, file writes,
//   secrets, peer links, guest shares, routines/gates, MCP/provider changes, and admin
//   gateway API routes are denied with native Effect-RPC `TeamPermissionError` or HTTP 403.
import type { TeamUser } from "./team-auth.mts";

export interface DeniedWsRpc {
  tag: string;
  commandType?: string;
  reason: string;
}

export interface WsGuardResult {
  /** Serialized payload to forward upstream, or null if every frame in the message was blocked. */
  forward: string | null;
  /** Serialized Effect-RPC Exit failure frames to return directly to the client. */
  rejections: string[];
  /** Denied operations for audit logging. */
  denied: DeniedWsRpc[];
}

export interface DeniedHttpApi {
  action: string;
  reason: string;
}

/** Space-scoped T3 visibility limits for non-admin callers when Team Spaces are active. */
export interface TeamWsSpaceScope {
  active: boolean;
  threadIds: ReadonlySet<string>;
  projectIds: ReadonlySet<string>;
}

/**
 * Effect-RPC framing control tags scoped strictly to the caller's own WebSocket connection
 * (keepalive, stream backpressure ack, and canceling this connection's own subscription stream).
 */
const CONTROL_TAGS = new Set(["Ping", "Pong", "Ack", "Interrupt"]);

/** Explicit read-only Effect-RPC tags permitted for viewers. Fail-closed for everything else. */
const VIEWER_ALLOWED_TAGS = new Set([
  "server.getConfig",
  "server.getUsageSummary",
  "orchestration.subscribeShell",
  "orchestration.getThreadProjection",
  "orchestration.subscribeThread",
  "orchestration.subscribe",
  "scheduledTasks.subscribe",
  "scheduledTasks.list",
  "threadHandoff.options",
  "assets.createUrl",
  "preview.status",
  "providers.list",
]);

/** Dispatch commands that are purely UI read-markers and safe for viewers. */
const VIEWER_ALLOWED_DISPATCH_TYPES = new Set(["thread.visit"]);

/** Explicit fail-closed Effect-RPC tags permitted for members (superset of viewer reads). */
const MEMBER_ALLOWED_TAGS = new Set([
  ...VIEWER_ALLOWED_TAGS,
  "attachments.createUploadUrl",
  "preview.close",
  "server.setHtmlPreviewTheme",
]);

/** Explicit fail-closed `orchestration.dispatchCommand` types permitted for members. */
const MEMBER_ALLOWED_DISPATCH_TYPES = new Set([
  "thread.visit",
  "message.dispatch",
  "thread.group.set",
  "thread.settle",
  "thread.archive",
  "thread.fork",
  "thread.model-selection.set",
  "thread.user-input.dismiss",
]);

/** Runtime modes safe for non-admin thread creation and messaging (strictly approval-required). */
const MEMBER_SAFE_RUNTIME_MODES = new Set(["approval-required"]);

/** Whether a thread or Room Bot runtimeMode is safe for non-admin members to message or fork. */
export function isMemberSafeRuntimeMode(mode: string | null | undefined): boolean {
  return typeof mode === "string" && MEMBER_SAFE_RUNTIME_MODES.has(mode);
}

/** Dispatch commands that require the target thread to be in a safe runtimeMode for non-admin members. */
const MEMBER_THREAD_SCOPED_DISPATCH_TYPES = new Set([
  "message.dispatch",
  "thread.fork",
  "thread.group.set",
  "thread.settle",
  "thread.archive",
  "thread.model-selection.set",
  "thread.user-input.dismiss",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasPathTraversal(rawPath: string): boolean {
  return rawPath.includes("\\") || rawPath.includes("..") || /%2e|%2f|%5c/i.test(rawPath);
}

function makeEffectExitFailure(requestId: string, message: string): string {
  return JSON.stringify({
    _tag: "Exit",
    requestId,
    exit: {
      _tag: "Failure",
      cause: {
        _tag: "Fail",
        error: {
          _tag: "TeamPermissionError",
          message,
        },
      },
    },
  });
}

function checkRequestFrame(msg: Record<string, unknown>, user: TeamUser): DeniedWsRpc | null {
  const rawTag = typeof msg.tag === "string" ? msg.tag : "";
  const tag = rawTag.trim();
  const payload = isRecord(msg.payload) ? msg.payload : null;
  const commandType = typeof payload?.type === "string" ? payload.type.trim() : undefined;
  const rawId = msg.id !== undefined && msg.id !== null ? String(msg.id) : "";

  if (!tag || rawTag !== tag) {
    return { tag: tag || "<missing>", reason: "Malformed RPC request." };
  }
  if (!rawId.trim()) {
    return { tag, reason: "Malformed RPC request id." };
  }

  if (user.role === "viewer") {
    if (VIEWER_ALLOWED_TAGS.has(tag)) return null;
    if (tag === "orchestration.dispatchCommand" && commandType && VIEWER_ALLOWED_DISPATCH_TYPES.has(commandType)) {
      return null;
    }
    return {
      tag,
      ...(commandType ? { commandType } : {}),
      reason: "Read-only viewer cannot modify sessions or trigger actions.",
    };
  }

  // Member role: strict fail-closed allowlist.
  if (MEMBER_ALLOWED_TAGS.has(tag)) {
    return null;
  }

  if (tag === "orchestration.dispatchCommand") {
    if (!commandType) {
      return { tag, reason: "Admin approval is required for malformed dispatch commands." };
    }
    if (MEMBER_ALLOWED_DISPATCH_TYPES.has(commandType)) {
      return null;
    }
    if (commandType === "thread.create") {
      const mode = typeof payload?.runtimeMode === "string" ? payload.runtimeMode : "";
      if (MEMBER_SAFE_RUNTIME_MODES.has(mode)) return null;
      return {
        tag,
        commandType: `thread.create:${mode || "unspecified"}`,
        reason: "Admin approval is required to create threads above approval-required runtime mode.",
      };
    }
    return {
      tag,
      commandType,
      reason: "Admin approval is required for this action.",
    };
  }

  return {
    tag,
    ...(commandType ? { commandType } : {}),
    reason: "Admin approval is required for this action.",
  };
}

/** Evaluate a client -> upstream T3 WebSocket message under Team Mode RBAC. */
export function evaluateT3WsFrame(rawText: string, user: TeamUser, teamMode: boolean): WsGuardResult {
  if (!teamMode || user.role === "admin") {
    return { forward: rawText, rejections: [], denied: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      forward: null,
      rejections: [],
      denied: [{ tag: "<invalid-json>", reason: "Invalid WebSocket frame dropped for non-admin user." }],
    };
  }

  const isBatch = Array.isArray(parsed);
  const frames: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const allowed: unknown[] = [];
  const rejections: string[] = [];
  const denied: DeniedWsRpc[] = [];

  for (const frame of frames) {
    if (!isRecord(frame)) {
      denied.push({ tag: "<invalid-frame>", reason: "Invalid WebSocket frame dropped for non-admin user." });
      continue;
    }
    const frameTag = typeof frame._tag === "string" ? frame._tag : "";
    if (CONTROL_TAGS.has(frameTag)) {
      allowed.push(frame);
      continue;
    }
    if (frameTag !== "Request") {
      denied.push({ tag: frameTag || "<unknown>", reason: "Unsupported WebSocket frame for non-admin user." });
      continue;
    }
    const refusal = checkRequestFrame(frame, user);
    if (refusal) {
      denied.push(refusal);
      const id = frame.id !== undefined && frame.id !== null ? String(frame.id) : null;
      if (id) rejections.push(makeEffectExitFailure(id, refusal.reason));
      continue;
    }
    allowed.push(frame);
  }

  if (allowed.length === 0) {
    return { forward: null, rejections, denied };
  }
  const forward = denied.length === 0
    ? rawText
    : JSON.stringify(isBatch ? allowed : allowed[0]);
  return { forward, rejections, denied };
}

/**
 * Evaluate a client -> upstream T3 WebSocket message under Team Mode RBAC, additionally verifying
 * live thread `runtimeMode` before allowing a `member` to message, fork, or mutate an existing thread.
 * Fails closed whenever the target thread's mode is above `approval-required` or cannot be verified.
 */
export async function evaluateT3WsFrameLive(
  rawText: string,
  user: TeamUser,
  teamMode: boolean,
  options: {
    resolveThreadRuntimeMode?: (threadId: string) => Promise<string | null>;
    safeCreatedThreads?: Set<string>;
    spaceScope?: TeamWsSpaceScope | null;
  } = {},
): Promise<WsGuardResult> {
  if (!teamMode || user.role === "admin") {
    return { forward: rawText, rejections: [], denied: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      forward: null,
      rejections: [],
      denied: [{ tag: "<invalid-json>", reason: "Invalid WebSocket frame dropped for non-admin user." }],
    };
  }

  const isBatch = Array.isArray(parsed);
  const frames: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const allowed: unknown[] = [];
  const rejections: string[] = [];
  const denied: DeniedWsRpc[] = [];
  const scope = options.spaceScope?.active ? options.spaceScope : null;

  const isThreadInScope = (threadId: string): boolean => {
    if (!scope) return true;
    return scope.threadIds.has(threadId) || Boolean(options.safeCreatedThreads?.has(threadId));
  };

  for (const frame of frames) {
    if (!isRecord(frame)) {
      denied.push({ tag: "<invalid-frame>", reason: "Invalid WebSocket frame dropped for non-admin user." });
      continue;
    }
    const frameTag = typeof frame._tag === "string" ? frame._tag : "";
    if (CONTROL_TAGS.has(frameTag)) {
      allowed.push(frame);
      continue;
    }
    if (frameTag !== "Request") {
      denied.push({ tag: frameTag || "<unknown>", reason: "Unsupported WebSocket frame for non-admin user." });
      continue;
    }
    const refusal = checkRequestFrame(frame, user);
    if (refusal) {
      denied.push(refusal);
      const id = frame.id !== undefined && frame.id !== null ? String(frame.id) : null;
      if (id) rejections.push(makeEffectExitFailure(id, refusal.reason));
      continue;
    }

    // Space-level thread & project isolation for non-admin callers when Spaces are configured.
    if (scope) {
      const tag = typeof frame.tag === "string" ? frame.tag.trim() : "";
      const payload = isRecord(frame.payload) ? frame.payload : {};
      let spaceDenial: DeniedWsRpc | null = null;
      if (tag === "scheduledTasks.list" || tag === "preview.status" || tag === "server.getUsageSummary") {
        spaceDenial = { tag, reason: "Global cross-Space RPCs are restricted to admins when Team Spaces are active." };
      } else if (tag === "assets.createUrl") {
        const resource = isRecord(payload.resource) ? payload.resource : null;
        const targetThreadId = typeof resource?.threadId === "string" ? resource.threadId.trim() : "";
        if (!targetThreadId || !isThreadInScope(targetThreadId)) {
          spaceDenial = { tag, reason: "You do not have access to assets in this thread's Space." };
        }
      } else if (tag === "orchestration.getThreadProjection" || tag === "orchestration.subscribeThread" || tag === "threadHandoff.options") {
        const targetThreadId = typeof payload.threadId === "string" ? payload.threadId.trim() : "";
        if (!targetThreadId || !isThreadInScope(targetThreadId)) {
          spaceDenial = { tag, reason: "You do not have access to this thread's Space." };
        }
      } else if (tag === "attachments.createUploadUrl") {
        const targetThreadId = typeof payload.threadId === "string" ? payload.threadId.trim() : "";
        const targetProjectId = typeof payload.projectId === "string" ? payload.projectId.trim() : "";
        const hasTarget = Boolean(targetThreadId || targetProjectId);
        const threadOk = !targetThreadId || isThreadInScope(targetThreadId);
        const projectOk = !targetProjectId || scope.projectIds.has(targetProjectId);
        if (!hasTarget || !threadOk || !projectOk) {
          spaceDenial = { tag, reason: "You do not have access to upload attachments in this Space." };
        }
      } else if (tag === "orchestration.dispatchCommand") {
        const commandType = typeof payload.type === "string" ? payload.type.trim() : "";
        if (commandType === "thread.create") {
          const targetProjectId = typeof payload.projectId === "string" ? payload.projectId.trim() : "";
          if (!targetProjectId || !scope.projectIds.has(targetProjectId)) {
            spaceDenial = { tag, commandType, reason: "You do not have access to create threads in this Space." };
          }
        } else {
          const rawTarget = commandType === "thread.fork" ? payload.sourceThreadId : payload.threadId;
          const targetThreadId = typeof rawTarget === "string" ? rawTarget.trim() : "";
          if (!targetThreadId || !isThreadInScope(targetThreadId)) {
            spaceDenial = { tag, commandType, reason: "You do not have access to this thread's Space." };
          }
        }
      }
      if (spaceDenial) {
        denied.push(spaceDenial);
        const id = frame.id !== undefined && frame.id !== null ? String(frame.id) : null;
        if (id) rejections.push(makeEffectExitFailure(id, spaceDenial.reason));
        continue;
      }
    }

    if (user.role === "member" && typeof frame.tag === "string" && frame.tag.trim() === "orchestration.dispatchCommand" && isRecord(frame.payload)) {
      const commandType = typeof frame.payload.type === "string" ? frame.payload.type.trim() : "";
      if (commandType === "thread.create") {
        const createdId = typeof frame.payload.threadId === "string" ? frame.payload.threadId.trim() : "";
        if (createdId) options.safeCreatedThreads?.add(createdId);
      } else if (MEMBER_THREAD_SCOPED_DISPATCH_TYPES.has(commandType)) {
        const targetField = commandType === "thread.fork" ? frame.payload.sourceThreadId : frame.payload.threadId;
        const targetThreadId = typeof targetField === "string" ? targetField.trim() : "";
        let threadAllowed = false;
        let reason = "Only an admin can interact with threads running above approval-required mode.";

        if (!targetThreadId) {
          reason = "Missing target thread id.";
        } else {
          const liveMode = options.resolveThreadRuntimeMode
            ? await options.resolveThreadRuntimeMode(targetThreadId).catch(() => null)
            : null;
          if (isMemberSafeRuntimeMode(liveMode)) {
            threadAllowed = true;
          } else if (liveMode === null && options.safeCreatedThreads?.has(targetThreadId)) {
            threadAllowed = true;
          }
        }

        if (!threadAllowed) {
          denied.push({ tag: "orchestration.dispatchCommand", commandType, reason });
          const id = frame.id !== undefined && frame.id !== null ? String(frame.id) : null;
          if (id) rejections.push(makeEffectExitFailure(id, reason));
          continue;
        }
        if (commandType === "thread.fork") {
          const forkedId = typeof frame.payload.targetThreadId === "string" ? frame.payload.targetThreadId.trim() : "";
          if (forkedId) options.safeCreatedThreads?.add(forkedId);
        }
      }
    }

    allowed.push(frame);
  }

  if (allowed.length === 0) {
    return { forward: null, rejections, denied };
  }
  const forward = denied.length === 0
    ? rawText
    : JSON.stringify(isBatch ? allowed : allowed[0]);
  return { forward, rejections, denied };
}

/** Subscription tags whose downstream `Chunk` payloads are tracked and Space-filtered for scoped non-admins. */
export const SPACE_FILTERED_STREAM_TAGS = new Set([
  "orchestration.subscribeShell",
  "orchestration.subscribeThread",
  "orchestration.subscribe",
  "scheduledTasks.subscribe",
]);

/** Sentinel recorded on `Interrupt` so any late-flushed chunks for that requestId are dropped fail-closed. */
export const INTERRUPTED_STREAM_SENTINEL = "__interrupted__";

/**
 * Filter an upstream T3 -> client WebSocket frame for a Space-scoped non-admin user so projects,
 * threads, domain events, and routines belonging to foreign Spaces never reach their browser.
 */
export function filterT3UpstreamWsFrame(
  rawText: string,
  spaceScope: TeamWsSpaceScope | null | undefined,
  trackedStreams: ReadonlyMap<string, string>,
  safeCreatedThreads?: ReadonlySet<string>,
): string | null {
  if (!spaceScope?.active) return rawText;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // Fail-closed: never forward unparseable upstream frames to a Space-scoped non-admin.
    return null;
  }

  const threadAllowed = (threadId: unknown): boolean => {
    const tid = typeof threadId === "string" ? threadId.trim() : "";
    return Boolean(tid && (spaceScope.threadIds.has(tid) || safeCreatedThreads?.has(tid)));
  };

  const projectAllowed = (projectId: unknown): boolean => {
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    return Boolean(pid && spaceScope.projectIds.has(pid));
  };

  const filterShellSnapshot = (snap: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = { ...snap };
    if (Array.isArray(snap.projects)) {
      next.projects = snap.projects.filter((p) => isRecord(p) && projectAllowed(p.id));
    }
    if (Array.isArray(snap.threads)) {
      next.threads = snap.threads.filter((t) => isRecord(t) && threadAllowed(t.id));
    }
    if (Array.isArray(snap.archivedThreads)) {
      next.archivedThreads = snap.archivedThreads.filter((t) => isRecord(t) && threadAllowed(t.id));
    }
    return next;
  };

  const filterValue = (tag: string, value: unknown): { keep: boolean; value: unknown } => {
    if (!isRecord(value)) return { keep: false, value };
    if (tag === "orchestration.subscribeShell") {
      const kind = typeof value.kind === "string" ? value.kind : undefined;
      if (kind === "snapshot") {
        const next = filterShellSnapshot(value);
        if (isRecord(value.snapshot)) next.snapshot = filterShellSnapshot(value.snapshot);
        return { keep: true, value: next };
      }
      if (kind === "thread.updated") {
        const thread = isRecord(value.thread) ? value.thread : null;
        return thread && threadAllowed(thread.id) ? { keep: true, value } : { keep: false, value };
      }
      if (kind === "project.updated") {
        const project = isRecord(value.project) ? value.project : null;
        return project && projectAllowed(project.id) ? { keep: true, value } : { keep: false, value };
      }
      if (kind === "thread.removed") {
        return threadAllowed(value.threadId) ? { keep: true, value } : { keep: false, value };
      }
      if (kind === "project.removed") {
        return projectAllowed(value.projectId) ? { keep: true, value } : { keep: false, value };
      }
      if (kind !== undefined) {
        // Unknown / future shell event kinds fail closed so foreign metadata can never leak.
        return { keep: false, value };
      }
      // Legacy / flat snapshot without explicit `kind`: filter arrays if present, else fail closed.
      if (Array.isArray(value.projects) || Array.isArray(value.threads) || Array.isArray(value.archivedThreads) || isRecord(value.snapshot)) {
        const next = filterShellSnapshot(value);
        if (isRecord(value.snapshot)) next.snapshot = filterShellSnapshot(value.snapshot);
        return { keep: true, value: next };
      }
      return { keep: false, value };
    }
    if (tag === "scheduledTasks.subscribe") {
      if (Array.isArray(value.tasks)) {
        return {
          keep: true,
          value: {
            ...value,
            tasks: value.tasks.filter((task) => {
              if (!isRecord(task)) return false;
              if (typeof task.threadId === "string" && task.threadId.trim()) return threadAllowed(task.threadId);
              return projectAllowed(task.projectId);
            }),
          },
        };
      }
      return { keep: false, value };
    }
    if (tag === "orchestration.subscribe") {
      const payload = isRecord(value.payload) ? value.payload : value;
      const nestedThread = isRecord(payload.thread) ? payload.thread : isRecord(value.thread) ? value.thread : null;
      const nestedProject = isRecord(payload.project) ? payload.project : isRecord(value.project) ? value.project : null;
      const tid = typeof payload.threadId === "string" ? payload.threadId : typeof value.threadId === "string" ? value.threadId : typeof nestedThread?.id === "string" ? nestedThread.id : null;
      const pid = typeof payload.projectId === "string" ? payload.projectId : typeof value.projectId === "string" ? value.projectId : typeof nestedProject?.id === "string" ? nestedProject.id : null;
      if (tid) return { keep: threadAllowed(tid), value };
      if (pid) return { keep: projectAllowed(pid), value };
      // Fail closed on domain events with no recognizable in-scope thread/project.
      return { keep: false, value };
    }
    if (tag === "orchestration.subscribeThread") {
      // Request was already gated to an in-scope threadId; still verify any threadId stamped on chunks.
      const payload = isRecord(value.payload) ? value.payload : value;
      const nestedThread = isRecord(payload.thread) ? payload.thread : isRecord(value.thread) ? value.thread : null;
      const tid = typeof payload.threadId === "string" ? payload.threadId : typeof value.threadId === "string" ? value.threadId : typeof nestedThread?.id === "string" ? nestedThread.id : null;
      if (tid) return { keep: threadAllowed(tid), value };
      return { keep: true, value };
    }
    return { keep: false, value };
  };

  const isBatch = Array.isArray(parsed);
  const frames: unknown[] = isBatch ? (parsed as unknown[]) : [parsed];
  const out: unknown[] = [];
  let changed = false;

  for (const frame of frames) {
    if (!isRecord(frame) || frame._tag !== "Chunk") {
      out.push(frame);
      continue;
    }
    const reqId = frame.requestId !== undefined && frame.requestId !== null ? String(frame.requestId).trim() : "";
    const tag = reqId ? trackedStreams.get(reqId) : undefined;
    // Fail-closed: drop any Chunk with an untracked, unknown, or interrupted requestId.
    if (!tag || tag === INTERRUPTED_STREAM_SENTINEL || !SPACE_FILTERED_STREAM_TAGS.has(tag) || !Array.isArray(frame.values)) {
      changed = true;
      continue;
    }
    const filteredValues: unknown[] = [];
    for (const val of frame.values) {
      const res = filterValue(tag, val);
      if (res.keep) filteredValues.push(res.value);
      if (!res.keep || res.value !== val) changed = true;
    }
    if (filteredValues.length > 0) {
      out.push({ ...frame, values: filteredValues });
    } else {
      changed = true;
    }
  }

  if (out.length === 0) return null;
  if (!changed) return rawText;
  return JSON.stringify(isBatch ? out : out[0]);
}

const T3_THREAD_HISTORY_RE = /^\/api\/orchestration\/threads\/[^/]+\/history$/;
const T3_DEVICE_STREAM_RE = /^\/api\/device-hub\/vendor\/[a-zA-Z0-9_-]+\/helper\/[^/]+\/stream\.mjpeg$/;

/**
 * Check whether an HTTP request proxied to T3 (`/t3/*` or `/t3/environments/:id/*`) is allowed
 * for this Team Mode caller. Fail-closed for both GET/HEAD and mutating methods.
 */
export function isT3HttpAllowed(method: string | undefined, t3Path: string, user: TeamUser, teamMode: boolean): boolean {
  if (!teamMode || user.role === "admin") return true;
  const upper = (method ?? "GET").toUpperCase();
  const cleanPath = t3Path.split(/[?#]/, 1)[0] ?? "";
  if (!cleanPath.startsWith("/") || hasPathTraversal(cleanPath)) return false;

  if (upper === "GET" || upper === "HEAD") {
    return (
      cleanPath === "/.well-known/t3/environment" ||
      cleanPath === "/api/voice/status" ||
      cleanPath.startsWith("/api/assets/") ||
      cleanPath.startsWith("/api/attachments/") ||
      T3_THREAD_HISTORY_RE.test(cleanPath) ||
      T3_DEVICE_STREAM_RE.test(cleanPath)
    );
  }

  if (user.role === "viewer") return false;
  if (upper !== "POST") return false;
  return (
    cleanPath === "/api/attachments" ||
    cleanPath.startsWith("/api/attachments/") ||
    cleanPath === "/api/voice/transcribe"
  );
}

const ROOM_MEMBER_WRITE_RE = /^\/api\/rooms\/[^/]+\/(messages|stop)$/;
const REVIEWED_ACTION_EDIT_RE = /^\/api\/reviewed-actions\/[\da-f-]{36}\/edit$/;

const VIEWER_ALLOWED_API_POSTS = new Set([
  "/api/thread-previews",
  "/api/team/presence",
]);

const MEMBER_ALLOWED_API_POSTS = new Set([
  ...VIEWER_ALLOWED_API_POSTS,
  "/api/reviewed-actions",
  "/api/thread-meta/reactions",
  "/api/read-aloud",
  "/api/voice/read-aloud",
  "/api/voice/cloud/transcribe",
  "/api/voice/custom-transcription/transcribe",
  "/api/push/subscribe",
  "/api/push/unsubscribe",
  "/api/push/presence",
  "/api/push/apns/register",
  "/api/push/apns/unregister",
  "/api/push/apns/presence",
]);

/**
 * Centralized fail-closed Team Mode RBAC gate for authenticated gateway `/api/*` routes.
 * - Admin-only sensitive GETs (Vault, Audit, Guest Shares, Provider Auth, OAuth, Profiles, External Memory) are blocked for all non-admins.
 * - Non-admin writes (POST/PUT/PATCH/DELETE) use explicit per-role allowlists so every other gateway
 *   mutation (bots, skills, routines/gate-test, profiles, external-memory, setup, importers, catalog,
 *   executor, MCP, T3 extensions, machines/cluster/handoff, updates, settings, access, telemetry,
 *   reviewed-action send/decline, secrets reveal) is automatically admin-only.
 */
export function evaluateGatewayApiAccess(
  method: string | undefined,
  pathname: string,
  user: TeamUser,
  teamMode: boolean,
): DeniedHttpApi | null {
  if (!teamMode || user.role === "admin") return null;
  const upper = (method ?? "GET").toUpperCase();
  const cleanPath = pathname.split(/[?#]/, 1)[0] ?? "";
  if (hasPathTraversal(cleanPath)) {
    return { action: "api.access", reason: "Invalid request path." };
  }
  const isRead = upper === "GET" || upper === "HEAD";

  // Admin-only routes (all methods, including GET/HEAD).
  if (cleanPath === "/api/vault" || cleanPath.startsWith("/api/vault/")) {
    return { action: "vault.access", reason: "Only an admin can access the Vault." };
  }
  if (cleanPath === "/api/secrets/reveal") {
    return { action: "secret.reveal", reason: "Only an admin can reveal secrets." };
  }
  if (cleanPath === "/api/audit") {
    return { action: "audit.read", reason: "Only an admin can view the audit log." };
  }
  if (cleanPath === "/api/t3/guest-shares" || cleanPath.startsWith("/api/t3/guest-shares/")) {
    return { action: "t3.guest-share", reason: "Only an admin can manage guest share links." };
  }
  if (cleanPath.startsWith("/api/t3/providers/auth/")) {
    return { action: "t3.provider-auth", reason: "Only an admin can manage provider authentication." };
  }
  if (cleanPath === "/api/oauth" || cleanPath.startsWith("/api/oauth/")) {
    return { action: "oauth.access", reason: "Only an admin can manage OAuth connections." };
  }
  if (cleanPath === "/api/profiles" || cleanPath.startsWith("/api/profiles/")) {
    return { action: "profiles.access", reason: "Only an admin can manage user profiles." };
  }
  if (cleanPath === "/api/memory/external" || cleanPath.startsWith("/api/memory/external/")) {
    return { action: "external-memory.access", reason: "Only an admin can manage external memory." };
  }

  if (isRead) return null;

  // Fail-closed write allowlist for viewers.
  if (user.role === "viewer") {
    if (upper === "POST" && VIEWER_ALLOWED_API_POSTS.has(cleanPath)) return null;
    return { action: "api.viewer-write", reason: "Read-only viewers cannot modify Threebot resources." };
  }

  // Fail-closed write allowlist for members (all other mutations require admin).
  if (upper === "POST") {
    if (
      MEMBER_ALLOWED_API_POSTS.has(cleanPath) ||
      ROOM_MEMBER_WRITE_RE.test(cleanPath) ||
      REVIEWED_ACTION_EDIT_RE.test(cleanPath)
    ) {
      return null;
    }
  }

  return { action: "api.admin-write", reason: "Admin approval is required for this gateway action." };
}
