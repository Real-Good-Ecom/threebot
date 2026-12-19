import { assetUrl } from "../store";
import { workspaceEnvironment } from "./workspaceTransport";
import type { LibraryResource } from "./workspaceLinks";
import { workspaceFileKind } from "./workspaceLinks";

export function workspaceAssetUrl(resource: LibraryResource, scopeThreadId: string | null = null) {
  // Workspace and host files are signed by the machine whose thread they belong to.
  const owner = resource._tag === "attachment" ? scopeThreadId : resource.threadId;
  if (resource._tag === "workspace-file") {
    const kind = workspaceFileKind(resource.path);
    // T3 workspace-file grants cover browser documents and images, not text or
    // audio/video. media-file resolves relative paths in the owning thread.
    // Download disposition permits arbitrary files; fetch can still read text.
    if (["text", "file", "sheet", "doc", "audio", "video"].includes(kind)) {
      return assetUrl({ ...resource, _tag: "media-file", ...(["text", "file", "sheet", "doc"].includes(kind) ? { disposition: "attachment" } : {}) }, workspaceEnvironment(owner));
    }
  }
  return assetUrl(resource, workspaceEnvironment(owner));
}

/**
 * T3's answers that signing this file will never succeed: it isn't there, isn't a type T3 previews,
 * or (an older T3 that only reads workspace files) its path was refused. Anything else (offline, a
 * timeout, a dropped socket) may pass on a retry.
 */
const PERMANENT_ASSET_ERRORS = new Set(["AssetWorkspaceAssetNotFoundError", "AssetPreviewTypeValidationError", "AssetWorkspacePathValidationError"]);

/** Whether a failed `assets.createUrl` call (a T3 RPC error and its Effect cause) is one of those. */
export function isPermanentAssetError(error: unknown): boolean {
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): boolean => {
    if (!value || typeof value !== "object" || depth > 8 || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some((entry) => visit(entry, depth + 1));
    const record = value as Record<string, unknown>;
    if (typeof record._tag === "string" && PERMANENT_ASSET_ERRORS.has(record._tag)) return true;
    // Effect's cause tree: Fail carries `error`; Sequential and Parallel carry `left`/`right` (or `reasons`); errors chain `cause`.
    return [record.error, record.cause, record.left, record.right, record.failures, record.reasons].some((entry) => visit(entry, depth + 1));
  };
  return visit(error, 0);
}
