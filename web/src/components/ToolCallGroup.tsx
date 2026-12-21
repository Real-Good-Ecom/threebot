import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronRight,
  Code2,
  Copy,
  FilePenLine,
  FileText,
  Image as ImageIcon,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  formatRawToolItem,
  formatToolGroupSummary,
  orderToolCallsErrorsFirst,
  parseDiffLines,
  safeImageSrc,
  SHELL_OUTPUT_TAIL_LINES,
  tailShellOutput,
  type ToolCallCategory,
  type ToolCallImage,
  type ToolCallSummary,
} from "../lib/toolCalls";
import { copyText } from "../lib/t3";
import { workspaceFilePath } from "../lib/workspaceLinks";
import { useOpenImage, type ViewerImage } from "./ImageViewer";
import "./ToolCallGroup.css";

// The chat builds its tool rows with this parser; both load together, only when tool activity shows.
export { toToolCallSummary } from "../lib/toolCalls";

const DIFF_PREVIEW_LIMIT = 80;

export type ToolCallGroupEntry = {
  kind: "tool-group";
  id: string;
  at?: string;
  runId: string | null;
  calls: ToolCallSummary[];
};

export type ToolImageResolver = (image: Exclude<ToolCallImage, { kind: "url" }>) => Promise<string>;

function CategoryIcon({ category, failed }: { category: ToolCallCategory; failed: boolean }) {
  if (failed) return <AlertCircle size={14} aria-hidden="true" />;
  switch (category) {
    case "read":
      return <FileText size={13} aria-hidden="true" />;
    case "edit":
      return <FilePenLine size={13} aria-hidden="true" />;
    case "command":
      return <Terminal size={13} aria-hidden="true" />;
    case "search":
      return <Search size={13} aria-hidden="true" />;
    case "tool":
      return <Wrench size={13} aria-hidden="true" />;
  }
}

function CommandBlock({
  command,
  exitCode,
  heading = "Command",
}: {
  command: string;
  exitCode?: number | null;
  heading?: string;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    try {
      await copyText(command);
      setCopyState("copied");
      timerRef.current = window.setTimeout(() => setCopyState("idle"), 1800);
    } catch {
      setCopyState("failed");
      timerRef.current = window.setTimeout(() => setCopyState("idle"), 3000);
    }
  };

  const hasExit = typeof exitCode === "number" && Number.isFinite(exitCode);
  const noun = heading.toLowerCase();
  const copyLabel = copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy";
  const copyAria = copyState === "copied" ? `Copied ${noun}` : copyState === "failed" ? `Could not copy ${noun}` : `Copy ${noun}`;

  return (
    <div className="tool-command-wrap" data-command-kind={noun}>
      <div className="tool-command-head">
        <span className="tool-section-label">{heading}</span>
        <div className="tool-command-actions">
          {hasExit && (
            <span
              className={`tool-exit-badge ${exitCode === 0 ? "tool-exit-ok" : "tool-exit-fail"}`}
              data-exit-code={exitCode}
            >
              exit {exitCode}
            </span>
          )}
          <button
            type="button"
            className="tool-copy-btn"
            data-copy-state={copyState}
            aria-label={copyAria}
            onClick={handleCopy}
          >
            {copyState === "copied" ? (
              <Check size={12} aria-hidden="true" />
            ) : copyState === "failed" ? (
              <AlertCircle size={12} aria-hidden="true" />
            ) : (
              <Copy size={12} aria-hidden="true" />
            )}
            <span>{copyLabel}</span>
          </button>
          <span className="sr-only" role="status" aria-live="polite">
            {copyState === "copied" ? `${heading} copied to clipboard.` : copyState === "failed" ? `Could not copy ${noun} to clipboard.` : ""}
          </span>
        </div>
      </div>
      <pre className="tool-command-block scroll-thin" dir="ltr" aria-label={`Full ${noun}`}>
        <code>{command}</code>
      </pre>
    </div>
  );
}

function ToolMetadata({ call }: { call: ToolCallSummary }) {
  const rows = useMemo(() => {
    const list: { label: string; value: string; mono: boolean }[] = [];
    if (call.filePath) {
      list.push({ label: "Path", value: call.filePath, mono: true });
    }
    if (call.target) {
      const label = /^https?:\/\//i.test(call.target)
        ? "URL"
        : call.category === "search"
          ? "Query"
          : "Target";
      const mono = /^https?:\/\//i.test(call.target) || call.target.includes("/");
      list.push({ label, value: call.target, mono });
    }
    const hasSpecificDetail = Boolean(
      call.command ||
      call.filePath ||
      call.target ||
      call.diff ||
      call.output?.trim() ||
      call.images?.length ||
      call.input?.length,
    );
    if (call.category === "tool" || !hasSpecificDetail) {
      list.push({ label: "Tool", value: call.name, mono: true });
    }
    if (call.input?.length) {
      for (const field of call.input) {
        list.push({ label: field.name, value: field.value, mono: true });
      }
    }
    return list;
  }, [call]);

  if (!rows.length) return null;
  return (
    <dl className="tool-meta-list" aria-label="Tool inputs">
      {rows.map((row, index) => (
        <div key={`${row.label}-${index}`} className="tool-meta-item">
          <dt className="tool-meta-key">{row.label}</dt>
          <dd className={`tool-meta-value scroll-thin${row.mono ? " is-mono" : ""}`}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function isRenderableImage(image: ToolCallImage): boolean {
  if (image.kind === "url") return safeImageSrc(image.src) !== null;
  if (image.kind === "workspace") return workspaceFilePath(image.path) !== null;
  return Boolean(image.itemId);
}

function DirectImageThumb({ src, alt }: { src: string; alt: string }) {
  const safeSrc = safeImageSrc(src);
  const viewerImage: ViewerImage | null = useMemo(
    () => (safeSrc ? { key: `tool-url:${safeSrc.length}:${safeSrc.slice(0, 64)}`, alt, src: safeSrc, name: alt } : null),
    [safeSrc, alt],
  );
  const { ref, open, viewer } = useOpenImage(viewerImage);
  if (!safeSrc) return null;
  return (
    <>
      <button
        type="button"
        ref={ref}
        className="tool-image-thumb"
        aria-label={`View image: ${alt}`}
        title={alt}
        onClick={open}
      >
        <img src={safeSrc} alt={alt} className="tool-image-thumb-img" loading="lazy" draggable={false} />
      </button>
      {viewer}
    </>
  );
}

const RASTER_IMAGE_MIME_RE = /^image\/(?:png|jpeg|gif|webp|avif)$/;
const MAX_RESOLVED_IMAGE_BYTES = 16 * 1024 * 1024;
const CANONICAL_ASSET_URL_RE =
  /^(?:\/api\/file-snapshots\/[a-f0-9]{64}\/[^/?#\\]+|\/api\/workspace-file(?:\/[^?#\\]+)?|\/api\/bots\/[^/?#\\]+\/file(?:\/[^?#\\]+)?|\/t3(?:\/environments\/[^/?#\\]+)?\/(?:api\/assets|assets|attachments)\/[^?#\\]+)(?:\?[^#\\]*)?$/i;

/**
 * Accepts only canonical local workspace/attachment/snapshot asset endpoints — never broad `/api/`
 * or `/t3/` prefixes, traversal segments, protocol-relative URLs, or external origins.
 */
export function isCanonicalAssetUrl(url: string): boolean {
  if (!url || /[\x00-\x1f\x7f\\]/.test(url)) return false;
  const pathname = url.split("?", 1)[0];
  if (/(?:^|\/)\.\.(?:\/|$)/.test(pathname) || /%2e/i.test(pathname)) return false;
  return CANONICAL_ASSET_URL_RE.test(url);
}

/**
 * Resolves a thumbnail source without letting the browser follow HTTP redirects:
 * - Raster `data:image/(png|jpeg|jpg|gif|webp|avif);base64,...` URIs render directly.
 * - Trusted same-origin `blob:` URLs from `assetCopies` offline cache render directly without revoking shared handles.
 * - Canonical local asset URLs are fetched with `redirect: "error"`, checked for raster MIME type,
 *   and converted to a same-origin `blob:` object URL that the caller revokes on unmount.
 */
async function loadSafeResolvedImage(
  source: string,
  signal: AbortSignal,
): Promise<{ url: string; revoke: boolean }> {
  const safeData = safeImageSrc(source);
  if (safeData) return { url: safeData, revoke: false };
  if (source.startsWith("blob:")) return { url: source, revoke: false };
  if (!isCanonicalAssetUrl(source)) throw new Error("Non-canonical asset URL rejected");

  const response = await fetch(source, {
    credentials: "same-origin",
    redirect: "error",
    signal,
  });
  if (!response.ok || response.redirected) throw new Error("Asset request failed or redirected");

  const headerType = (response.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
  if (headerType && !RASTER_IMAGE_MIME_RE.test(headerType)) throw new Error("Non-raster content type");

  const blob = await response.blob();
  const mime = (blob.type || headerType).split(";", 1)[0].trim().toLowerCase();
  if (!RASTER_IMAGE_MIME_RE.test(mime) || blob.size === 0 || blob.size > MAX_RESOLVED_IMAGE_BYTES) {
    throw new Error("Invalid raster image payload");
  }
  const safeBlob = blob.type === mime ? blob : new Blob([blob], { type: mime });
  return { url: URL.createObjectURL(safeBlob), revoke: true };
}

function useSafeResolvedImage(
  enabled: boolean,
  resolve: () => Promise<string>,
  deps: readonly unknown[],
): { url: string | null; failed: boolean; markFailed: () => void } {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setUrl(null);
    setFailed(false);
    if (!enabled) return;
    let live = true;
    let ownedUrl: string | null = null;
    const controller = new AbortController();

    resolve()
      .then((source) => loadSafeResolvedImage(source, controller.signal))
      .then(({ url: resolvedUrl, revoke }) => {
        if (!live) {
          if (revoke) URL.revokeObjectURL(resolvedUrl);
          return;
        }
        if (revoke) ownedUrl = resolvedUrl;
        setUrl(resolvedUrl);
      })
      .catch(() => {
        if (live) setFailed(true);
      });

    return () => {
      live = false;
      controller.abort();
      if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...deps]);

  return { url, failed, markFailed: () => setFailed(true) };
}

function WorkspaceImageThumb({
  path,
  alt,
  onOpenFile,
  resolveImage,
}: {
  path: string;
  alt: string;
  onOpenFile?: (path: string) => void;
  resolveImage?: ToolImageResolver;
}) {
  const safePath = workspaceFilePath(path);
  const { url, failed, markFailed } = useSafeResolvedImage(
    Boolean(safePath && resolveImage),
    () => resolveImage!({ kind: "workspace", path: safePath!, alt }),
    [safePath, alt, resolveImage],
  );

  const viewerImage: ViewerImage | null = useMemo(
    () =>
      url && safePath
        ? { key: `tool-workspace:${safePath}`, alt, name: safePath.split("/").at(-1) ?? alt, src: url }
        : null,
    [safePath, alt, url],
  );
  const { ref, open, viewer } = useOpenImage(viewerImage);

  if (!safePath) return null;
  if (!url || failed) {
    return onOpenFile ? (
      <button
        type="button"
        className="tool-image-chip"
        onClick={() => onOpenFile(safePath)}
        title={safePath}
      >
        <ImageIcon size={13} aria-hidden="true" />
        <span>{safePath}</span>
      </button>
    ) : (
      <span className="tool-image-chip" title={safePath}>
        <ImageIcon size={13} aria-hidden="true" />
        <span>{safePath}</span>
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        ref={ref}
        className="tool-image-thumb"
        aria-label={`View image: ${alt}`}
        title={safePath}
        onClick={open}
      >
        <img src={url} alt={alt} className="tool-image-thumb-img" loading="lazy" draggable={false} onError={markFailed} />
      </button>
      {viewer}
    </>
  );
}

function ToolOutputImageThumb({
  itemId,
  index,
  alt,
  resolveImage,
}: {
  itemId: string;
  index: number;
  alt: string;
  resolveImage?: ToolImageResolver;
}) {
  const { url, failed, markFailed } = useSafeResolvedImage(
    Boolean(resolveImage),
    () => resolveImage!({ kind: "tool-output", itemId, index, alt }),
    [itemId, index, alt, resolveImage],
  );

  const viewerImage: ViewerImage | null = useMemo(
    () => (url ? { key: `tool-output:${itemId}:${index}`, alt, src: url, name: alt } : null),
    [url, itemId, index, alt],
  );
  const { ref, open, viewer } = useOpenImage(viewerImage);

  if (!url || failed) {
    return (
      <span className="tool-image-chip" title={alt}>
        <ImageIcon size={13} aria-hidden="true" />
        <span>{alt}</span>
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        ref={ref}
        className="tool-image-thumb"
        aria-label={`View image: ${alt}`}
        title={alt}
        onClick={open}
      >
        <img src={url} alt={alt} className="tool-image-thumb-img" loading="lazy" draggable={false} onError={markFailed} />
      </button>
      {viewer}
    </>
  );
}

function ToolImageGallery({
  images,
  onOpenFile,
  resolveImage,
}: {
  images: readonly ToolCallImage[];
  onOpenFile?: (path: string) => void;
  resolveImage?: ToolImageResolver;
}) {
  const valid = useMemo(() => images.filter(isRenderableImage), [images]);
  if (!valid.length) return null;
  return (
    <div className="tool-images" aria-label="Tool images">
      {valid.map((image, index) => {
        if (image.kind === "url") return <DirectImageThumb key={`url-${index}`} src={image.src} alt={image.alt} />;
        if (image.kind === "workspace") {
          return (
            <WorkspaceImageThumb
              key={`ws-${image.path}`}
              path={image.path}
              alt={image.alt}
              onOpenFile={onOpenFile}
              resolveImage={resolveImage}
            />
          );
        }
        return (
          <ToolOutputImageThumb
            key={`out-${image.itemId}-${image.index}`}
            itemId={image.itemId}
            index={image.index}
            alt={image.alt}
            resolveImage={resolveImage}
          />
        );
      })}
    </div>
  );
}

function DiffPreview({ diff }: { diff: string }) {
  const [showFull, setShowFull] = useState(false);
  const lines = useMemo(() => parseDiffLines(diff), [diff]);
  if (!lines.length) return null;
  const truncated = lines.length > DIFF_PREVIEW_LIMIT;
  const visible = truncated && !showFull ? lines.slice(0, DIFF_PREVIEW_LIMIT) : lines;
  return (
    <div className="tool-diff-wrap">
      <pre className="tool-diff scroll-thin" dir="ltr" aria-label="Diff preview">
        <code>
          {visible.map((line, index) => (
            <span
              key={index}
              className={`tool-diff-line tool-diff-${line.kind}`}
              data-diff-kind={line.kind}
            >
              {line.text}
            </span>
          ))}
        </code>
      </pre>
      {truncated && (
        <button
          type="button"
          className="tool-output-toggle"
          aria-expanded={showFull}
          onClick={() => setShowFull((open) => !open)}
        >
          {showFull ? `Show first ${DIFF_PREVIEW_LIMIT} lines` : `Show full diff (${lines.length} lines)`}
        </button>
      )}
    </div>
  );
}

function ShellOutputPreview({ output }: { output: string }) {
  const [showFull, setShowFull] = useState(false);
  const tailId = useId();
  const sliced = useMemo(() => tailShellOutput(output, SHELL_OUTPUT_TAIL_LINES), [output]);
  if (!sliced.totalLines) return null;
  return (
    <div className="tool-shell-wrap">
      <pre id={tailId} className="tool-shell-output scroll-thin" dir="ltr" data-output-truncated={sliced.truncated && !showFull ? "true" : "false"}>
        <code>{showFull || !sliced.truncated ? sliced.full : sliced.tail}</code>
      </pre>
      {sliced.truncated && (
        <button
          type="button"
          className="tool-output-toggle"
          aria-expanded={showFull}
          aria-controls={tailId}
          onClick={() => setShowFull((open) => !open)}
        >
          {showFull
            ? `Show last ${SHELL_OUTPUT_TAIL_LINES} lines`
            : `Show full output (${sliced.totalLines} lines)`}
        </button>
      )}
    </div>
  );
}

function RawLogSection({ call }: { call: ToolCallSummary }) {
  const [showRaw, setShowRaw] = useState(false);
  const rawId = useId();
  const rawText = useMemo(() => (showRaw ? call.raw ?? formatRawToolItem(call) : null), [showRaw, call]);

  return (
    <div className="tool-raw-wrap">
      <button
        type="button"
        className="tool-raw-toggle"
        aria-expanded={showRaw}
        aria-controls={rawId}
        onClick={() => setShowRaw((open) => !open)}
      >
        <Code2 size={12} aria-hidden="true" />
        <span>{showRaw ? "Hide raw" : "Raw log"}</span>
      </button>
      {showRaw && rawText !== null && (
        <pre id={rawId} className="tool-raw-log scroll-thin" dir="ltr" aria-label="Raw tool log">
          <code>{rawText}</code>
        </pre>
      )}
    </div>
  );
}

function ToolCallRow({
  call,
  defaultDetailOpen,
  onOpenFile,
  resolveImage,
}: {
  call: ToolCallSummary;
  defaultDetailOpen: boolean;
  onOpenFile?: (path: string) => void;
  resolveImage?: ToolImageResolver;
}) {
  const failed = call.status === "failed";
  const hasDiff = Boolean(call.diff && parseDiffLines(call.diff).length > 0);
  const hasOutput = Boolean(call.output && call.output.trim().length > 0);
  const hasError = Boolean(call.error);
  const imageCount = useMemo(() => (call.images ? call.images.filter(isRenderableImage).length : 0), [call.images]);
  const [open, setOpen] = useState(defaultDetailOpen);
  const detailId = useId();

  return (
    <div className="tool-row" data-tool-id={call.id} data-tool-category={call.category} data-tool-status={call.status}>
      <button
        type="button"
        className="tool-row-trigger"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="tool-row-icon">
          <CategoryIcon category={call.category} failed={failed} />
        </span>
        <span className="tool-row-label" title={call.label}>
          {call.label}
        </span>
        {imageCount > 0 && (
          <span className="tool-row-media-badge" aria-label={imageCount === 1 ? "1 image" : `${imageCount} images`}>
            <ImageIcon size={11} aria-hidden="true" />
            {imageCount > 1 ? <span>{imageCount}</span> : null}
          </span>
        )}
        {(call.additions || call.deletions) ? (
          <span className="tool-group-diff-stats" aria-label={`${call.additions ?? 0} additions, ${call.deletions ?? 0} deletions`}>
            {call.additions ? <span className="tool-stat-add">+{call.additions}</span> : null}
            {call.deletions ? <span className="tool-stat-del">-{call.deletions}</span> : null}
          </span>
        ) : null}
        {failed && (
          <span className="tool-row-badge tool-row-badge-failed">
            {typeof call.exitCode === "number" && call.exitCode !== 0 ? `Failed · exit ${call.exitCode}` : "Failed"}
          </span>
        )}
        <span className="tool-group-chevron" aria-hidden="true">
          <ChevronRight size={13} />
        </span>
      </button>
      {open && (
        <div id={detailId} className="tool-row-detail">
          {hasError && <p className="tool-row-error-text" role="status">{call.error}</p>}
          {call.command && <CommandBlock command={call.command} exitCode={call.exitCode} />}
          {call.script && <CommandBlock command={call.script} heading="Script" />}
          <ToolMetadata call={call} />
          {imageCount > 0 && call.images && (
            <ToolImageGallery images={call.images} onOpenFile={onOpenFile} resolveImage={resolveImage} />
          )}
          {hasDiff && call.diff && <DiffPreview diff={call.diff} />}
          {hasOutput && call.output && <ShellOutputPreview output={call.output} />}
          <RawLogSection call={call} />
        </div>
      )}
    </div>
  );
}

/**
 * Compact expandable summary row for consecutive completed/failed tool calls in the transcript.
 * Errors always surface first, visibly badged and expanded rather than buried under a collapsed toggle.
 */
export const ToolCallGroup = memo(function ToolCallGroup({
  entry,
  onOpenFile,
  resolveImage,
  hydrated = false,
}: {
  entry: ToolCallGroupEntry;
  threadId?: string | null;
  onOpenFile?: (path: string) => void;
  resolveImage?: ToolImageResolver;
  /** True when hydrating an already-painted placeholder slot, to omit the opacity-0 entrance animation. */
  hydrated?: boolean;
}) {
  const ordered = useMemo(() => orderToolCallsErrorsFirst(entry.calls), [entry.calls]);
  const failedCalls = useMemo(() => ordered.filter((call) => call.status === "failed"), [ordered]);
  const completedCalls = useMemo(() => ordered.filter((call) => call.status !== "failed"), [ordered]);
  const hasErrors = failedCalls.length > 0;
  const errorsOnly = hasErrors && completedCalls.length === 0;

  // Groups with only failed calls open immediately; mixed groups surface errors immediately
  // while keeping completed steps collapsible under the summary toggle.
  const [expanded, setExpanded] = useState(errorsOnly);
  const listId = useId();

  const summary = useMemo(() => formatToolGroupSummary(entry.calls), [entry.calls]);
  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const call of entry.calls) {
      additions += call.additions ?? 0;
      deletions += call.deletions ?? 0;
    }
    return { additions, deletions };
  }, [entry.calls]);

  if (!entry.calls.length) return null;

  const primaryCategory = ordered[0].category;
  const showMixedErrorSurface = hasErrors && !errorsOnly;
  const showCompleted = expanded && completedCalls.length > 0;
  const showFailedInList = expanded && hasErrors && !showMixedErrorSurface;

  return (
    <section
      className={hydrated ? "tool-call-group" : "tool-call-group fade-up"}
      data-tool-group={entry.id}
      data-tool-group-status={hasErrors ? "error" : "ok"}
      aria-label={hasErrors ? `${summary}, ${failedCalls.length} failed` : summary}
    >
      <button
        type="button"
        className="tool-group-trigger"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="tool-group-icon">
          <CategoryIcon category={primaryCategory} failed={hasErrors} />
        </span>
        <span className="tool-group-summary" title={summary}>
          {summary}
        </span>
        {(totals.additions > 0 || totals.deletions > 0) && (
          <span className="tool-group-diff-stats" aria-label={`${totals.additions} additions, ${totals.deletions} deletions`}>
            {totals.additions > 0 && <span className="tool-stat-add">+{totals.additions}</span>}
            {totals.deletions > 0 && <span className="tool-stat-del">-{totals.deletions}</span>}
          </span>
        )}
        {hasErrors && (
          <span className="tool-error-badge" data-error-count={failedCalls.length}>
            <span className="tool-error-dot" aria-hidden="true" />
            {failedCalls.length} failed
          </span>
        )}
        <span className="tool-group-chevron" aria-hidden="true">
          <ChevronRight size={14} />
        </span>
      </button>

      {/* Mixed group: errors surface first, visibly expanded even while completed steps stay collapsed. */}
      {showMixedErrorSurface && (
        <div className="tool-error-surface" data-tool-error-surface="true">
          {failedCalls.map((call) => (
            <ToolCallRow
              key={call.id}
              call={call}
              defaultDetailOpen={true}
              onOpenFile={onOpenFile}
              resolveImage={resolveImage}
            />
          ))}
        </div>
      )}

      {/* Controlled expandable region for completed steps (or errors-only / placeholder-hydrated groups). */}
      {(showCompleted || showFailedInList) && (
        <div id={listId} className="tool-group-list">
          {showFailedInList &&
            failedCalls.map((call) => (
              <ToolCallRow
                key={call.id}
                call={call}
                defaultDetailOpen={true}
                onOpenFile={onOpenFile}
                resolveImage={resolveImage}
              />
            ))}
          {showCompleted &&
            completedCalls.map((call) => (
              <ToolCallRow
                key={call.id}
                call={call}
                defaultDetailOpen={call.category === "edit" || call.category === "command"}
                onOpenFile={onOpenFile}
                resolveImage={resolveImage}
              />
            ))}
        </div>
      )}
    </section>
  );
});
