import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Download, ZoomIn, ZoomOut } from "lucide-react";
import { workspaceAssetUrl } from "../lib/workspaceAssets";
import { workspaceFileKind, type LibraryResource } from "../lib/workspaceLinks";
import { workspaceClient } from "../lib/workspaceTransport";
import { BOT_PAGE_SANDBOX, themedWorkspacePage } from "../lib/workspacePage";
import { buildHtmlLinkBridgeScript, parseHtmlRenderMessage } from "../lib/htmlRenderProtocol";
import { parseCsv } from "../lib/vaultCsv";
import { useVisualViewport } from "../lib/useVisualViewport";
import { useApp } from "../store";
import { IconButton, Modal } from "./ui";
import { ResourceComposer, WorkspaceFileContext, type ResourceViewerProps } from "./WorkspaceResource";
import { useHtmlRenderLinks } from "./HtmlRenderLinkPrompt";
import PdfDocument from "./PdfDocument";
import OfficeDocument from "./OfficeDocument";

const PAGE_LINK_BRIDGE_ID = "workspace-page";
const PAGE_LINK_BRIDGE = buildHtmlLinkBridgeScript(PAGE_LINK_BRIDGE_ID);

type ResourceState = { kind: "loading" } | { kind: "error"; url?: string } | { kind: "unavailable" } | { kind: "ready"; url: string; content: string | null; bytes?: ArrayBuffer };

/** Diagnose the failing boundary without logging signed URLs or file contents. */
function reportResourceFailure(stage: string, resource: LibraryResource | null, fileKind: string, error: unknown) {
  const message = error instanceof Error ? error.message.replace(/\?[^\s]*/g, "?[redacted]") : "Unknown resource error";
  console.error("[workspace-resource]", { stage, resourceType: resource?._tag, fileKind, message });
}

const PDF_ZOOM_PERCENT = { min: 50, max: 200, step: 25 };

export default function ResourceSheet({ resource, title, fileKind, onClose, renderText, scopeThreadId, loadSnapshot, onAsk }: ResourceViewerProps) {
  const sidebarWidth = useApp(s => s.sidebarCompact ? 72 : s.sidebarWidth);
  const workspaceContext = useContext(WorkspaceFileContext);
  const ownerThreadId = scopeThreadId ?? workspaceContext?.threadId ?? null;
  const viewport = useVisualViewport();
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  useEffect(() => { const observer = new window.MutationObserver(() => setDark(document.documentElement.classList.contains("dark"))); observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] }); return () => observer.disconnect(); }, []);
  const [state, setState] = useState<ResourceState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [rowCount, setRowCount] = useState<{ count: number; truncated: boolean } | null>(null);
  const reportRows = useCallback((count: number, truncated: boolean) => setRowCount({ count, truncated }), []);
  const resolvedFileKind = fileKind ?? workspaceFileKind(resource?._tag === "workspace-file" ? resource.path : title);
  const resourceKey = JSON.stringify(resource);
  // An HTML page's frame is sandboxed without popups, so its links ask this sheet to open them in a new tab.
  // (The page scrolls itself to `#anchors`: its frame fills the sheet, unlike a card sized to its content.)
  const pageFrame = useRef<HTMLIFrameElement>(null);
  // Inline: the sheet's focus trap keeps Tab inside its panel, so the prompt must live there too.
  // A prompt belongs to one page: another resource, a retry, or the page reloading itself drops it.
  const { openLink, clearPrompt: clearLinkPrompt, prompt: linkPrompt } = useHtmlRenderLinks(pageFrame, {
    inline: true,
    resetKey: `${resourceKey}\u0000${resolvedFileKind}\u0000${attempt}`,
  });
  useEffect(() => {
    if (resolvedFileKind !== "html") return;
    const onMessage = (event: MessageEvent<unknown>) => {
      const parsed = parseHtmlRenderMessage(event, pageFrame.current?.contentWindow, PAGE_LINK_BRIDGE_ID);
      if (parsed?.kind === "open-link") openLink(parsed);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [resolvedFileKind, openLink]);
  useEffect(() => {
    if (!resource) { setState({ kind: "error" }); return; }
    let live = true;
    const controller = new AbortController();
    let stage = "sign";
    setState({ kind: "loading" });
    setRowCount(null);
    setZoomPercent(100);
    (async () => {
      let url: string | null = null;
      // Opened from a chat message: show the bytes that message linked, not today's file.
      if (loadSnapshot) {
        stage = "snapshot";
        const result = await loadSnapshot();
        if (result.kind === "ready") url = result.snapshot.url;
        else if (result.kind === "missing" || result.kind === "unavailable") {
          if (live) setState({ kind: "unavailable" });
          return;
        }
      }
      if (!url) {
        stage = "sign";
        if (resource._tag !== "attachment") workspaceClient(resource.threadId);
        url = await workspaceAssetUrl(resource, ownerThreadId);
        if (!url.startsWith("/t3/")) throw new Error("Invalid asset response");
      }
      // Media elements report HTTP/decode failures themselves and support
      // streaming/range requests. Do not prefetch or buffer the complete file.
      if (["image", "video", "audio"].includes(resolvedFileKind)) {
        if (live) setState({ kind: "ready", url, content: null });
        return;
      }
      // An iframe load event also fires for HTTP error pages; verify documents.
      stage = "fetch";
      const response = await fetch(url, { signal: controller.signal, redirect: "error" });
      if (!response.ok) throw new Error(`Asset HTTP ${response.status}`);
      if (["pdf", "sheet", "doc"].includes(resolvedFileKind)) {
        const bytes = await response.arrayBuffer();
        if (live) setState({ kind: "ready", url, content: null, bytes });
        return;
      }
      const content = (resolvedFileKind === "text" || resolvedFileKind === "html") ? await response.text() : null;
      if (content === null) await response.body?.cancel();
      if (live) setState({ kind: "ready", url, content });
    })().catch((error: unknown) => {
      if (!live) return;
      reportResourceFailure(stage, resource, resolvedFileKind, error);
      setState({ kind: "error" });
    });
    return () => { live = false; controller.abort(); };
  // Resource identity is stable even when callers construct a fresh object on render.
  // A different message remounts the sheet (its key carries the item id), so only presence matters here.
  }, [resourceKey, resolvedFileKind, attempt, ownerThreadId, Boolean(loadSnapshot)]);
  const failed = (error: unknown) => { reportResourceFailure("render", resource, resolvedFileKind, error); setState((current) => ({ kind: "error", url: current.kind === "ready" ? current.url : undefined })); };
  const original = state.kind === "ready" ? state.url : state.kind === "error" ? state.url : undefined;
  const rowsLabel = rowCount && (rowCount.truncated ? "1,000+ rows" : `${rowCount.count.toLocaleString("en-US")} ${rowCount.count === 1 ? "row" : "rows"}`);
  const headerActions = <div className="workspace-file-actions">
    {resolvedFileKind === "pdf" && state.kind === "ready" && (
      <div role="group" aria-label="Zoom" className="workspace-zoom-pill">
        <IconButton className="size-7" aria-label="Zoom out" disabled={zoomPercent <= PDF_ZOOM_PERCENT.min} onClick={() => setZoomPercent((value) => Math.max(PDF_ZOOM_PERCENT.min, value - PDF_ZOOM_PERCENT.step))}><ZoomOut size={15} /></IconButton>
        <span aria-live="polite">{zoomPercent}%</span>
        <IconButton className="size-7" aria-label="Zoom in" disabled={zoomPercent >= PDF_ZOOM_PERCENT.max} onClick={() => setZoomPercent((value) => Math.min(PDF_ZOOM_PERCENT.max, value + PDF_ZOOM_PERCENT.step))}><ZoomIn size={15} /></IconButton>
      </div>
    )}
    {resolvedFileKind === "sheet" && rowsLabel && <span className="workspace-file-rows">{rowsLabel}</span>}
    {original && resolvedFileKind !== "html" && <a href={original} target="_blank" rel="noreferrer" aria-label="Download original file" title="Download original file" className="grid size-8 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"><Download size={16} /></a>}
  </div>;
  return <Modal backdropClassName="workspace-page-backdrop" backdropStyle={{ left: sidebarWidth, ...(viewport ? { top: viewport.top, bottom: "auto", height: viewport.height } : {}) }} title={<span className="workspace-file-chip" title={title}>{title}</span>} onClose={onClose} headerActions={headerActions} className={`workspace-resource-sheet workspace-page-sheet ${resolvedFileKind === "html" || /\.csv$/i.test(title) ? "workspace-document-sheet" : ""}`}>
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Room under the floating composer, so the end of a file (and a sheet's row note) can scroll clear of it. */}
      <div className="scroll-thin min-h-0 flex-1 overflow-auto">
      {state.kind === "loading" && <p role="status" className="p-6 text-center text-[14px] text-muted">Loading file…</p>}
      {state.kind === "unavailable" && <div role="alert" className="p-6 text-center text-[14px] text-muted"><p>This file's saved snapshot is no longer available.</p></div>}
      {state.kind === "error" && <div role="alert" className="p-6 text-center text-[14px] text-muted"><p>{navigator.onLine === false ? "You're offline. Reload to open this file once you're back online." : "Couldn't open this file. It may be unavailable or access may have expired."}</p><button className="mt-3 rounded-full bg-active px-4 py-2 text-fg" onClick={() => setAttempt((value) => value + 1)}>Retry</button></div>}
      {state.kind === "ready" && <>
        {resolvedFileKind === "audio" && <audio src={state.url} preload="metadata" controls aria-label={title} className="mx-auto my-6 max-w-full" onError={(event) => failed(new Error(`Media error ${event.currentTarget.error?.code ?? "unknown"}`))} />}
        {resolvedFileKind === "video" && <video src={state.url} preload="metadata" controls className="mx-auto max-h-full max-w-full" onError={(event) => failed(new Error(`Media error ${event.currentTarget.error?.code ?? "unknown"}`))} />}
        {resolvedFileKind === "pdf" && state.bytes && <PdfDocument data={state.bytes} title={title} zoomPercent={zoomPercent} onError={failed} />}
        {(resolvedFileKind === "sheet" || resolvedFileKind === "doc") && state.bytes && <OfficeDocument data={state.bytes} kind={resolvedFileKind} onError={failed} onRows={reportRows} />}
        {resolvedFileKind === "html" && <iframe ref={pageFrame} src={state.url} srcDoc={state.content !== null ? themedWorkspacePage(state.content, dark, PAGE_LINK_BRIDGE) : undefined} title={title} sandbox={BOT_PAGE_SANDBOX} className="size-full border-0 bg-white" onLoad={clearLinkPrompt} onError={failed} />}
        {resolvedFileKind === "text" && state.content !== null && <div className="chat-file-content md mx-auto max-w-[760px] px-6 py-6 text-[14.5px] leading-[1.6]">{renderText ? renderText(state.content) : /\.csv$/i.test(title) ? <CsvPreview text={state.content} /> : <pre className="whitespace-pre-wrap break-words">{state.content}</pre>}</div>}
        {resolvedFileKind === "file" && <p className="p-6 text-center text-[14px] text-muted">Preview isn't available for this file.</p>}
      </>}
      </div>
      {linkPrompt}
      {onAsk && <ResourceComposer title={title} draftKey={JSON.stringify([ownerThreadId, resource?._tag === "workspace-file" ? resource.path : resourceKey])} onAsk={onAsk} />}
    </div>
  </Modal>;
}

function CsvPreview({ text }: { text: string }) {
  const rows = parseCsv(text);
  const [header = [], ...body] = rows;
  return <div className="csv-preview"><table><thead><tr>{header.map((value, i) => <th key={i}>{value}</th>)}</tr></thead><tbody>{body.slice(0, 500).map((row, i) => <tr key={i}>{row.map((value, j) => <td key={j}>{value}</td>)}</tr>)}</tbody></table>{body.length > 500 && <p role="status">Preview shows the first 500 rows. Open the original for all rows.</p>}</div>;
}
