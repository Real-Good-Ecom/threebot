import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ArrowUp } from "lucide-react";
import { isPermanentAssetError, workspaceAssetUrl } from "../lib/workspaceAssets";
import { assetKey, assetSource, dropAsset, isAssetSource } from "../lib/assetCopies";
import { workspaceFileSnapshot, type WorkspaceSnapshotResult } from "../lib/fileSnapshots";
import { localImagePath, workspaceFileKind, workspaceLinkPath, type LibraryResource, type MediaFileResource, type WorkspaceResource } from "../lib/workspaceLinks";
import { workspaceClient } from "../lib/workspaceTransport";
import { IconButton, Modal } from "./ui";
import { optionalView } from "./optionalView";
import { ImageViewer, useOpenImage, type ViewerImage } from "./ImageViewer";
import "./PageCard.css";

/** `assetOwner`: whose deletion takes the pictures this scope keeps (default: the conversation, `view:<thread>`). */
export const WorkspaceFileContext = createContext<{ workspaceRoot: string; threadId: string | null; itemId?: string; fromPath?: string; assetOwner?: string; openFile: (path: string, options?: { itemId?: string }) => void } | null>(null);

export function WorkspaceMessageImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  const workspace = useContext(WorkspaceFileContext);
  const path = typeof src === "string" && workspace ? workspaceLinkPath(src, workspace.workspaceRoot, workspace.fromPath) : null;
  const threadId = workspace?.threadId;
  const itemId = workspace?.itemId;
  const assetOwner = workspace?.assetOwner;
  // A picture elsewhere on the host (a screenshot in /tmp, say) is read through T3's media-file grant,
  // as T3 Code draws it. It has no message snapshot: T3 only keeps those for workspace files.
  const hostPath = !path && typeof src === "string" && threadId ? localImagePath(src) : null;
  const resource: WorkspaceResource | MediaFileResource | null = !threadId ? null
    : path ? { _tag: "workspace-file", threadId, path }
    : hostPath ? { _tag: "media-file", threadId, path: hostPath } : null;
  const remote = !path && !hostPath && typeof src === "string" && /^(https?:)?\/\//i.test(src) ? src : null;
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<false | "error" | "unavailable" | "missing">(false);
  const [attempt, setAttempt] = useState(0);
  const snapshot = path && workspace && threadId && itemId && !threadId.startsWith("environment:") ? { workspaceRoot: workspace.workspaceRoot, threadId, itemId } : undefined;
  const name = (path ?? hostPath)?.split(/[\\/]/).at(-1);
  const viewerImage: ViewerImage | null = path && resource ? { key: `workspace:${itemId ?? "live"}:${path}`, alt: alt ?? "", name, resource, snapshot }
    : hostPath && resource ? { key: `media:${hostPath}`, alt: alt ?? "", name, resource }
    : remote ? { key: `remote:${remote}`, alt: alt ?? "", src: remote } : null;
  const { ref, open, viewer } = useOpenImage(viewerImage);
  useEffect(() => {
    setUrl(null); setError(false);
    if (!path && !hostPath) return;
    if (!threadId) { setError("error"); return; }
    let live = true;
    let signFailure: unknown;
    Promise.resolve().then(async () => {
      if (path && snapshot) {
        const result = await workspaceFileSnapshot(snapshot.workspaceRoot, snapshot.threadId, snapshot.itemId, path);
        if (result.kind === "ready") return result.snapshot.url;
        if (result.kind === "missing" || result.kind === "unavailable") throw Object.assign(new Error("unavailable"), { unavailable: true });
      }
      workspaceClient(threadId);
      // An inline picture is kept on sight: one request, and it is there on the next cold start.
      const resource = path ? { _tag: "workspace-file" as const, threadId, path } : { _tag: "media-file" as const, threadId, path: hostPath! };
      const sign = () => workspaceAssetUrl(resource).catch((err: unknown) => { signFailure = err; throw err; });
      return assetSource(sign, assetKey(resource, threadId), { owner: assetOwner ?? `view:${threadId}` });
    }).then((source) => {
      if (!isAssetSource(source)) throw new Error("Invalid asset response");
      if (live) setUrl(source);
    }).catch((err: unknown) => {
      if (!live) return;
      // A host file T3 refused for good (gone, not a picture) says so instead of offering a retry that can't pass.
      setError((err as { unavailable?: boolean })?.unavailable ? "unavailable" : hostPath && isPermanentAssetError(signFailure) ? "missing" : "error");
    });
    return () => { live = false; };
  }, [path, hostPath, threadId, itemId, workspace?.workspaceRoot, assetOwner, attempt]);
  if ((!path && !hostPath) || !workspace) {
    if (!remote) return <span>{alt ?? "Image unavailable"}</span>;
    return <InlineImage buttonRef={ref} src={remote} alt={alt} onOpen={open} viewer={viewer} />;
  }
  if (error === "unavailable") return <span role="status">This image's saved snapshot is no longer available.</span>;
  if (error === "missing") return <span role="status" title={hostPath ?? undefined}>{alt ? `Image unavailable: ${alt}` : `Image unavailable: ${name ?? "file not found"}`}</span>;
  if (error) return <span role="status">Couldn't load image. <button className="underline" onClick={() => setAttempt((value) => value + 1)}>Retry</button></span>;
  if (!url) return <span role="status">Loading image…</span>;
  return <InlineImage buttonRef={ref} src={url} alt={alt} onOpen={open} viewer={viewer} onError={() => { const key = resource ? assetKey(resource, threadId ?? undefined) : null; if (key) void dropAsset(key); setError("error"); }} />;
}

/** The tappable thumbnail of a chat image. Enter and Space open it, as on any button. */
function InlineImage({ buttonRef, src, alt, onOpen, onError, viewer }: { buttonRef: (element: HTMLElement | null) => void; src: string; alt?: string; onOpen: () => void; onError?: () => void; viewer: ReactNode }) {
  return <>
    <button type="button" ref={buttonRef} className="chat-inline-image" onClick={onOpen} aria-label={alt ? `Open image: ${alt}` : "Open image"} title={alt || undefined}>
      <img src={src} alt={alt ?? ""} onError={onError} draggable={false} />
    </button>
    {viewer}
  </>;
}

export type ResourceViewerProps = { scopeThreadId?: string | null; itemId?: string; loadSnapshot?: () => Promise<WorkspaceSnapshotResult>; resource: LibraryResource | null; title: string; fileKind?: ReturnType<typeof workspaceFileKind>; onClose: () => void; renderText?: (text: string) => ReactNode; onAsk?: (text: string) => Promise<void> };

// Documents (PDF, Office, CSV, HTML, text) open in a sheet that loads with its first file.
const ResourceSheet = optionalView(() => import("./ResourceSheet").then((module) => module.default));

/** Use T3's signed resource endpoint for live Library/browser files, or a message-scoped snapshot when `itemId` is set. */
export function WorkspaceResourceViewer(props: ResourceViewerProps) {
  const workspaceContext = useContext(WorkspaceFileContext);
  const { resource, title, fileKind, onClose, scopeThreadId, itemId } = props;
  const kind = fileKind ?? workspaceFileKind(resource?._tag === "workspace-file" ? resource.path : title);
  // The lazy sheet gets the snapshot lookup from here rather than importing it: a value import from the
  // sheet would make the snapshot client a chunk shared across the split.
  const loadSnapshot = itemId && workspaceContext?.workspaceRoot && resource?._tag === "workspace-file" && !resource.threadId.startsWith("environment:")
    ? () => workspaceFileSnapshot(workspaceContext.workspaceRoot, resource.threadId, itemId, resource.path)
    : undefined;
  if (kind !== "image" || !resource) return <ResourceSheet {...props} loadSnapshot={loadSnapshot} failed={<Modal title={title} onClose={onClose}><p role="alert" className="p-6 text-center text-[14px] text-muted">{navigator.onLine === false ? "You're offline. Reload to open this file once you're back online." : "Couldn't open this file. Try again in a moment."}</p></Modal>} />;
  const snapshot = itemId && workspaceContext?.workspaceRoot && resource._tag === "workspace-file" && !resource.threadId.startsWith("environment:")
    ? { workspaceRoot: workspaceContext.workspaceRoot, threadId: resource.threadId, itemId }
    : undefined;
  return <ImageViewer images={[{ key: JSON.stringify(resource), alt: title, name: title, resource, snapshot }]} initialIndex={0} onClose={onClose} scopeThreadId={scopeThreadId ?? workspaceContext?.threadId ?? null} />;
}

const resourceDrafts = new Map<string, string>();

export function ResourceComposer({ title, draftKey, onAsk }: { title: string; draftKey: string; onAsk: (text: string) => Promise<void> }) {
  const [text, setText] = useState(() => resourceDrafts.get(draftKey) ?? "");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(0);
  const [error, setError] = useState("");
  const placeholder = `Message about “${title}”`;
  // A send keeps the viewer open, so say so briefly instead of leaving the composer silent.
  useEffect(() => {
    if (!sent) return;
    const timer = window.setTimeout(() => setSent(0), 2500);
    return () => window.clearTimeout(timer);
  }, [sent]);
  const send = async () => {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true); setError(""); setSent(0);
    try {
      await onAsk(value);
      const current = resourceDrafts.get(draftKey) ?? "";
      if (current.trim() === value) { resourceDrafts.set(draftKey, ""); setText(""); }
      setSent((count) => count + 1);
    } catch { setError(navigator.onLine === false ? "You're offline. Try again when connected." : "Couldn't send your message. Try again."); }
    finally { setSending(false); }
  };
  return <footer className="resource-composer">
    <div className="resource-composer-input">
      <textarea rows={1} value={text} placeholder={placeholder} aria-label={placeholder}
        onChange={(event) => { setText(event.target.value); setSent(0); resourceDrafts.set(draftKey, event.target.value); }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); }
          else if (event.key === "Escape" && text) event.stopPropagation();
        }}
        className="max-h-40 min-w-0 flex-1 resize-none bg-transparent py-1 text-[15px] leading-5 outline-none placeholder:text-muted" />
      <IconButton aria-label="Send" title="Send" disabled={!text.trim() || sending} onClick={() => void send()} className="size-11 shrink-0 rounded-full bg-active text-fg hover:opacity-90 disabled:opacity-40"><ArrowUp size={16} aria-hidden="true" /></IconButton>
    </div>
    <div className="resource-composer-status">
      <span role="status" className="resource-composer-note">{sending ? "Sending…" : sent ? "Sent" : null}</span>
      {error && <span role="alert" className="resource-composer-note text-danger">{error}</span>}
    </div>
  </footer>;
}
