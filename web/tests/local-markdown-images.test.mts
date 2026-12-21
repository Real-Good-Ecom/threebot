import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, isModule } from "./support.mts";

// Issue #517: a Bot's Markdown image naming a picture by absolute host path (`/tmp/x.png`,
// `file:///tmp/x.png`, `C:\x.png`) draws through T3's signed media-file grant, as T3 Code does, while
// links to host paths stay plain text. The real chat Markdown, image, gallery and viewer run in React DOM;
// T3's signing RPC, the snapshot endpoint and the browser's downloads are the boundaries.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "https://bot.example/chat", settings: { navigation: { disableChildFrameNavigation: true }, enableImageFileLoading: false } }));
for (const key of ["window", "document", "navigator", "history", "location", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "PointerEvent", "IntersectionObserver", "ResizeObserver", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = (path: string) => fileURLToPath(new URL(`../src/${path}`, import.meta.url));
const chat = src("components/Chat.tsx");
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "local-markdown-images-test",
    resolveId: (id) => id.endsWith("virtual:local-images") ? "\0local-images" : undefined,
    load: (id) => id === "\0local-images" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { localImagePath, keepsLocalImageSrc, workspaceLinkPath } from ${JSON.stringify(src("lib/workspaceLinks.ts"))};
      export { isPermanentAssetError, workspaceAssetUrl } from ${JSON.stringify(src("lib/workspaceAssets.ts"))};
      export { assetKey, resetAssetCopies } from ${JSON.stringify(src("lib/assetCopies.ts"))};
      export { resetFileSnapshots } from ${JSON.stringify(src("lib/fileSnapshots.ts"))};
      export { MessageImages } from ${JSON.stringify(src("components/ImageViewer.tsx"))};
      export { WorkspaceFileContext, WorkspaceMessageImage } from ${JSON.stringify(src("components/WorkspaceResource.tsx"))};
      export { RichMarkdown } from ${JSON.stringify(src("components/RichMarkdown.tsx"))};
      export { RoomReplyMarkdown } from ${JSON.stringify(src("components/RoomView.tsx"))};
      export { MessageContent, ReportScope } from ${JSON.stringify(chat)};
      export { useApp } from ${JSON.stringify(src("store.ts"))};
      export { t3, T3Client, T3RpcError, environmentT3, threadKey } from ${JSON.stringify(src("lib/t3.ts"))};` : undefined,
    transform: (code, id) => isModule(id, chat) ? { code: code + "\nexport { MessageContent, ReportScope };", map: null } : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:local-images", write: false, rollupOptions: { output: { entryFileNames: "local-images.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
const directory = await mkdtemp(join(tmpdir(), "bot-local-images-"));
for (const output of bundle.output) {
  const outPath = join(directory, output.fileName);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, output.type === "chunk" ? output.code : output.source);
}
const loaded = await import(pathToFileURL(join(directory, "local-images.mjs")).href);
const {
  createElement: h, act, createRoot, localImagePath, keepsLocalImageSrc, workspaceLinkPath, isPermanentAssetError, workspaceAssetUrl, assetKey, resetAssetCopies,
  resetFileSnapshots, ReportScope, MessageImages, WorkspaceFileContext, WorkspaceMessageImage, RichMarkdown, RoomReplyMarkdown, MessageContent, useApp, t3, T3Client, T3RpcError, environmentT3, threadKey,
} = loaded;
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

const rootPath = "/workspace/bots/example";
const bot = { slug: "example", workspaceRoot: rootPath, name: "Example", mainThreadId: "main", projectId: "project", shape: "blob", color: "teal" };
let root, host, calls, fetches, downloads, rpc, snapshotResponse;
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 2)); };
const render = async (node) => act(async () => { root.render(node); await flush(); });
const buttonByLabel = (label: string) => [...document.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === label);
const buttonByText = (text: string) => [...document.querySelectorAll("button")].find((element) => element.textContent === text);
const click = async (element) => { assert.ok(element, "the control exists"); await act(async () => { element.click(); await flush(); }); };
const viewer = () => document.querySelector<HTMLElement>(".image-viewer");
const signings = () => calls.filter((call) => call.tag === "assets.createUrl").map((call) => call.payload.resource);
/** One Bot message in the chat, as `BotBubble` draws it: its workspace scope, gallery and Markdown. */
const message = (text: string, scope: Record<string, unknown> = {}) => h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile() {}, ...scope } }, h(MessageImages, null, h(MessageContent, { text })));
// A DOM node in a failed assertion would be inspected in full: the tests compare counts and strings instead.
const notFound = () => new T3RpcError("Media file was not found.", { _tag: "Fail", error: { _tag: "AssetWorkspaceAssetNotFoundError", resource: {}, checkedPath: "/tmp/gone.png" } });

beforeEach(() => {
  calls = []; fetches = []; downloads = [];
  resetAssetCopies(); resetFileSnapshots();
  rpc = async () => ({ relativeUrl: `/assets/signed-${calls.length}` });
  snapshotResponse = () => new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  mock.method(t3, "call", async (tag, payload) => { calls.push({ tag, payload }); return rpc(tag, payload); });
  mock.method(t3, "stream", () => ({ cancel() {}, done: Promise.resolve(), live: () => false }));
  // A signed picture's bytes: not a raster this device keeps, so the signed URL itself is drawn.
  mock.method(globalThis, "fetch", async (url, init) => {
    fetches.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    return String(url) === "/api/file-snapshots" ? snapshotResponse() : new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } });
  });
  mock.method(window.HTMLAnchorElement.prototype, "click", function () { downloads.push({ href: this.getAttribute("href"), filename: this.download }); });
  useApp.setState({ bots: { example: bot }, historicalBots: {}, threads: {}, threadData: {}, machines: null });
  history.replaceState({ view: "chat" }, "", "/chat");
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); await flush(); document.body.replaceChildren(); mock.restoreAll(); });

test("localImagePath reads absolute host pictures in every form T3 Code draws", () => {
  for (const [source, expected] of [
    ["/tmp/overview.png", "/tmp/overview.png"],
    ["/tmp/report/Shot.JPG", "/tmp/report/Shot.JPG"],
    ["/tmp/my%20shot.png", "/tmp/my shot.png"],
    ["/tmp/shot.png#zoom", "/tmp/shot.png"],
    ["/tmp/a/../b/./shot.webp", "/tmp/b/shot.webp"],
    ["/tmp/%C3%BC.gif", "/tmp/\u00fc.gif"],
    ["file:///tmp/my%20shot.png#frag", "/tmp/my shot.png"],
    ["file://localhost/tmp/shot.png", "/tmp/shot.png"],
    ["C:%5CUsers%5Cme%5Cshot.png", "C:\\Users\\me\\shot.png"],
    ["C:\\Users\\me\\shot.png", "C:\\Users\\me\\shot.png"],
    ["c:/Users/me/my%20shot.avif", "C:\\Users\\me\\my shot.avif"],
    ["D:%5CShots%5C..%5Cfinal.png#top", "D:\\final.png"],
    ["file:///C:/Users/me/shot.png", "C:\\Users\\me\\shot.png"],
    ["file:///C:%5CUsers%5Cme%5Cmy%20shot.png", "C:\\Users\\me\\my shot.png"],
    // Markdown leaves a `%` that starts no escape as written; only whole escapes decode.
    ["/tmp/50%off.png", "/tmp/50%off.png"],
    ["/tmp/%broken.png", "/tmp/%broken.png"],
    ["/tmp/100%25.png", "/tmp/100%.png"],
  ]) assert.equal(localImagePath(source), expected, source);
});

test("localImagePath refuses anything that isn't a local picture by absolute path", () => {
  for (const source of [
    // Not pictures, or not by absolute path.
    "/etc/passwd", "/tmp/notes.txt", "/tmp/page.html", "/tmp/shot.png.exe", "/tmp/shot.svg.html", "/tmp/clip.mp4", "/tmp/", "/", "",
    "shot.png", "./shot.png", "../shot.png", "charts/weekly.png", "~/shot.png", "~root/shot.png", "C:shot.png",
    // Other hosts and other schemes.
    "file://host/tmp/shot.png", "file://192.168.1.2/tmp/shot.png", "file://user@/tmp/shot.png", "//server/share/shot.png", "%2F%2Fserver/share/shot.png",
    "\\\\server\\share\\shot.png", "%5C%5Cserver%5Cshare%5Cshot.png", "https://example.com/shot.png", "http://example.com/shot.png", "data:image/png;base64,AAAA",
    "blob:https://bot.example/1234", "javascript:alert(1)//.png", "t3-thread:abc.png", "bot:example.png",
    // Queries, control characters, double or broken encodings, escapes above the root, data streams.
    "/tmp/shot.png?size=2", "file:///tmp/shot.png?size=2", "/tmp/sh%3Fot.png", "/tmp/sh\u0000ot.png", "/tmp/sh%00ot.png", "/tmp/sh%0aot.png", "/tmp/sh\u007fot.png",
    "/tmp/a%252e.png", "/tmp/%ff.png", "/../shot.png", "/tmp/../../shot.png", "C:\\..\\shot.png", "C:%5C..%5C..%5Cshot.png", "C:\\Users\\me\\x:stream.png",
    "C:\\\\server\\shot.png", "/tmp/back\\slash.png", "/tmp/back%5Cslash.png",
    // C1 controls, line separators and bidirectional overrides, raw or encoded.
    "/tmp/a\u0085b.png", "/tmp/%C2%85b.png", "/tmp/\u202Egnp.png", "/tmp/%E2%80%AEgnp.png", "/tmp/a\u2028b.png", "file:///tmp/%E2%81%A6x.png", "/tmp/a\u200bb.png", "/tmp/%E2%80%8Fx.png", "/tmp/\ufeffx.png",
    // Absolute only as written: not after decoding, and not a file URL relative to nothing.
    "%2Ftmp%2Fx.png", "C%3A%5Cx.png", "file:tmp/x.png", "file:C:/x.png",
  ]) assert.equal(localImagePath(source), null, JSON.stringify(source));
});

test("only an image's src keeps a host path: never a link's href", () => {
  assert.equal(keepsLocalImageSrc("/tmp/shot.png", "src", "img"), true);
  assert.equal(keepsLocalImageSrc("file:///tmp/shot.png", "src", "img"), true);
  assert.equal(keepsLocalImageSrc("C:%5Cshot.png", "src", "img"), true);
  assert.equal(keepsLocalImageSrc("/tmp/shot.png", "href", "a"), false);
  assert.equal(keepsLocalImageSrc("file:///tmp/shot.png", "href", "a"), false);
  assert.equal(keepsLocalImageSrc("/tmp/shot.png", "src", "video"), false);
  assert.equal(keepsLocalImageSrc("/etc/passwd", "src", "img"), false);
  // The workspace resolver itself is unchanged: host paths outside the workspace are not workspace files.
  assert.equal(workspaceLinkPath("/tmp/shot.png", rootPath), null);
  assert.equal(workspaceLinkPath("C:\\Users\\me\\shot.png", rootPath), null);
  assert.equal(workspaceLinkPath(`${rootPath}/charts/weekly.png`, rootPath), "charts/weekly.png");
});

test("permanent T3 asset refusals are told apart from failures a retry may fix", () => {
  assert.equal(isPermanentAssetError(notFound()), true);
  assert.equal(isPermanentAssetError(new T3RpcError("x", { _tag: "Fail", error: { _tag: "AssetPreviewTypeValidationError" } })), true);
  assert.equal(isPermanentAssetError(new T3RpcError("x", { _tag: "Sequential", left: { _tag: "Interrupt" }, right: { _tag: "Fail", error: { _tag: "AssetWorkspacePathValidationError" } } })), true);
  assert.equal(isPermanentAssetError(new T3RpcError("x", [{ _tag: "Fail", error: { _tag: "AssetWorkspaceAssetNotFoundError" } }])), true);
  assert.equal(isPermanentAssetError(new T3RpcError("x", { reasons: [{ _tag: "Fail", error: { _tag: "AssetWorkspaceAssetNotFoundError" } }] })), true);
  for (const error of [new T3RpcError("connection lost"), new Error("Signing timed out"), new T3RpcError("x", { _tag: "Fail", error: { _tag: "AssetWorkspaceAssetInspectionError" } }), new T3RpcError("x", { _tag: "Die", defect: "boom" }), null, undefined, "AssetWorkspaceAssetNotFoundError"]) {
    assert.equal(isPermanentAssetError(error), false, String(error));
  }
  const loop: Record<string, unknown> = { _tag: "Fail" }; loop.error = loop;
  assert.equal(isPermanentAssetError(loop), false, "a cyclic cause ends");
});

test("host pictures have their own kept-copy key, and are re-signed like workspace files", () => {
  assert.equal(assetKey({ _tag: "media-file", threadId: "main", path: "/tmp/shot.png" }, "main"), "media:main:/tmp/shot.png");
  assert.notEqual(assetKey({ _tag: "media-file", threadId: "main", path: "/tmp/shot.png" }), assetKey({ _tag: "workspace-file", threadId: "main", path: "/tmp/shot.png" }));
});

test("a host picture is signed by its own thread's machine, with the raw thread id", async () => {
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("fixture-remote");
  const signed = [];
  mock.method(remote, "call", async (tag, payload) => { signed.push({ tag, payload }); return { relativeUrl: "/api/assets/fixture?token=a" }; });
  const threadId = threadKey({ environmentId: "fixture-remote", threadId: "same-id" });
  assert.equal(await workspaceAssetUrl({ _tag: "media-file", threadId, path: "C:\\Shots\\a.png" }, "main"), "/t3/environments/fixture-remote/api/assets/fixture?token=a");
  assert.deepEqual(signed, [{ tag: "assets.createUrl", payload: { resource: { _tag: "media-file", threadId: "same-id", path: "C:\\Shots\\a.png" } } }]);
  assert.equal(calls.length, 0, "never the local T3");
});

test("an absolute host picture renders inline through media-file and opens in the viewer", async () => {
  await render(message("Here it is:\n\n![Overview](/tmp/report/overview.png)", { itemId: "reply-1" }));
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "/tmp/report/overview.png" }]);
  assert.equal(fetches.some((entry) => entry.url === "/api/file-snapshots"), false, "outside the workspace there is no message snapshot to ask for");
  const thumbnail = buttonByLabel("Open image: Overview");
  assert.ok(thumbnail, "drawn as a tappable thumbnail, not alt text");
  assert.equal(thumbnail.querySelector("img").getAttribute("src"), "/t3/assets/signed-1");
  assert.equal(thumbnail.querySelector("img").alt, "Overview");

  await click(thumbnail);
  assert.equal(viewer()?.getAttribute("role"), "dialog");
  assert.equal(viewer().querySelector(".image-viewer-caption").textContent, "Overview");
  assert.deepEqual(signings().at(-1), { _tag: "media-file", threadId: "main", path: "/tmp/report/overview.png" }, "the viewer signs it afresh");
  assert.equal(viewer().querySelector("img").getAttribute("src"), `/t3/assets/signed-${signings().length}`);
  await click(buttonByLabel("Download"));
  assert.deepEqual(downloads, [{ href: `/t3/assets/signed-${signings().length}`, filename: "overview.png" }]);
});

test("file:// URLs, encoded spaces, fragments and Windows drive paths all reach T3 as plain host paths", async () => {
  await render(message([
    "![Spaced](file:///tmp/my%20shots/shot%201.png#zoom)",
    "![Bare](</tmp/my shots/bare.png>)",
    "![Win](C:\\Users\\me\\Pictures\\win.png)",
    "![Slash](c:/Users/me/Pictures/slash.jpg)",
    "![Url](file:///C:/Users/me/Pictures/url.webp)",
  ].join("\n\n")));
  assert.deepEqual(signings().map((resource) => resource.path).sort(), [
    "/tmp/my shots/bare.png", "/tmp/my shots/shot 1.png", "C:\\Users\\me\\Pictures\\slash.jpg", "C:\\Users\\me\\Pictures\\url.webp", "C:\\Users\\me\\Pictures\\win.png",
  ]);
  assert.ok(signings().every((resource) => resource._tag === "media-file" && resource.threadId === "main"));
  for (const alt of ["Spaced", "Bare", "Win", "Slash", "Url"]) assert.ok(buttonByLabel(`Open image: ${alt}`), alt);
  // The gallery moves between them in message order.
  await click(buttonByLabel("Open image: Win"));
  assert.equal(viewer().querySelector(".image-viewer-count").textContent, "3 / 5");
});

test("links to host paths stay plain text, pictures or not, and sign nothing", async () => {
  await render(message("See [the shot](/tmp/foo.png), [passwd](/etc/passwd), [url](file:///tmp/foo.png) and [win](C:\\tmp\\foo.png)."));
  assert.equal(host.querySelectorAll("a").length, 0, "no link to a host path");
  assert.equal(host.querySelectorAll("img").length, 0);
  for (const text of ["the shot", "passwd", "url", "win"]) assert.ok(!buttonByText(text), `${text} is not a control`);
  assert.match(host.textContent, /See the shot, passwd, url and win\./);
  assert.equal(calls.length, 0);
});

test("refused image sources show their alt text and never reach T3", async () => {
  // (`~/shot.png` is not here: with an extension it is a workspace-relative reference, as it always was.)
  await render(message("![Secrets](/etc/passwd) ![Other host](file://nas/tmp/shot.png) ![Control](/tmp/a%00b.png) ![Query](/tmp/shot.png?x=1) ![Escape](/../shot.png) ![Stream](C:\\x:y.png)"));
  assert.equal(host.querySelectorAll("img").length, 0);
  assert.equal(calls.length, 0);
  for (const alt of ["Secrets", "Other host", "Control", "Query", "Escape", "Stream"]) assert.ok([...host.querySelectorAll("span")].some((span) => span.textContent === alt), alt);
});

test("an image inside the workspace keeps its message snapshot; one outside it signs live", async () => {
  snapshotResponse = () => new Response(JSON.stringify({ snapshot: { id: "s1", name: "weekly.png", size: 3, mimeType: "image/png", sha256: "x", url: "/api/file-snapshots/s1" } }), { status: 200 });
  await render(message(`![Weekly](${rootPath}/charts/weekly.png) and ![Elsewhere](/tmp/elsewhere.png)`, { itemId: "reply-1" }));
  assert.deepEqual(fetches.filter((entry) => entry.url === "/api/file-snapshots").map((entry) => entry.body), [{ workspaceRoot: rootPath, threadId: "main", itemId: "reply-1", path: "charts/weekly.png" }]);
  assert.equal(buttonByLabel("Open image: Weekly").querySelector("img").getAttribute("src"), "/api/file-snapshots/s1");
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "/tmp/elsewhere.png" }], "only the outside picture is signed");
  await click(buttonByLabel("Open image: Weekly"));
  assert.equal(viewer().querySelector("img").getAttribute("src"), "/api/file-snapshots/s1", "the viewer shows the snapshot the message linked");
});

test("a workspace image without a message scope still signs workspace-file, as before", async () => {
  await render(message(`![Weekly](file://${rootPath}/charts/weekly.png)`));
  assert.deepEqual(signings(), [{ _tag: "workspace-file", threadId: "main", path: "charts/weekly.png" }]);
});

test("a host picture T3 refuses for good says so once, without a retry loop", async () => {
  rpc = async () => { throw notFound(); };
  await render(message("![Overview](/tmp/gone.png)"));
  const status = host.querySelector('[role="status"]');
  assert.equal(status.textContent, "Image unavailable: Overview");
  assert.equal(status.getAttribute("title"), "/tmp/gone.png");
  assert.ok(!buttonByText("Retry"), "nothing to retry");
  await act(async () => { await flush(); await flush(); });
  assert.equal(signings().length, 1, "asked once");
});

test("a failure a retry may fix offers Retry, which signs again and draws the picture", async () => {
  rpc = async () => { throw new T3RpcError("connection lost"); };
  await render(message("![Overview](/tmp/flaky.png)"));
  assert.match(host.textContent, /Couldn't load image/);
  rpc = async () => ({ relativeUrl: "/assets/recovered" });
  await click(buttonByText("Retry"));
  assert.equal(buttonByLabel("Open image: Overview").querySelector("img").getAttribute("src"), "/t3/assets/recovered");
  assert.equal(signings().length, 2);
});

test("a picture that fails to decode offers Retry instead of reloading itself", async () => {
  await render(message("![Overview](/tmp/broken.png)"));
  const image = host.querySelector("img");
  await act(async () => { image.dispatchEvent(new window.Event("error")); await flush(); });
  assert.ok(buttonByText("Retry"));
  assert.equal(signings().length, 1, "no automatic re-sign");
  await click(buttonByText("Retry"));
  assert.equal(signings().length, 2);
  assert.ok(host.querySelector("img"));
});

test("with no thread to sign through, a host picture is its alt text", async () => {
  await render(message("![Overview](/tmp/overview.png)", { threadId: null }));
  assert.equal(host.querySelectorAll("img").length, 0);
  assert.equal(host.textContent, "Overview");
  assert.equal(calls.length, 0);
});

test("a linked thread (no workspace scope) shows host pictures as alt text and web pictures in the viewer", async () => {
  // RemoteThread's Markdown: T3's link can't sign files, and a host path is never requested from this app.
  await render(h(MessageImages, null, h(RichMarkdown, { components: { img: WorkspaceMessageImage } }, "![Local](/tmp/x.png) ![Web](https://example.com/web.png)")));
  assert.equal(host.querySelectorAll("img").length, 1);
  assert.equal(buttonByLabel("Open image: Web").querySelector("img").getAttribute("src"), "https://example.com/web.png");
  assert.ok([...host.querySelectorAll("span")].some((span) => span.textContent === "Local"));
  assert.equal(calls.length, 0);
});

test("a room reply draws its member's pictures from that member's room thread; links stay as before", async () => {
  const member = { slug: "example", name: "Example", label: "", color: "teal", shape: "blob", avatarImage: null, threadId: "room-thread", status: "ready", model: null, runtimeMode: "full-access", lastTurnAt: null };
  await render(h(RoomReplyMarkdown, { roomId: "room-1", member, bots: [{ slug: "example", name: "Example" }] }, `![Host](/tmp/host.png) ![Inside](${rootPath}/charts/inside.png) ![Url](file:///tmp/url.png) [link](file:///tmp/link.png) [shot](/tmp/foo.png) [passwd](/etc/passwd) [inside](${rootPath}/notes.md) [win](C:\\tmp\\a.png) [web](https://example.com/page) [mail](mailto:me@example.com) [section](#notes) [task](/?item=abcd1234) [thread](t3-thread://v1/other) @Example`));
  assert.deepEqual(signings().sort((a, b) => a.path.localeCompare(b.path)), [
    { _tag: "media-file", threadId: "room-thread", path: "/tmp/host.png" },
    { _tag: "media-file", threadId: "room-thread", path: "/tmp/url.png" },
    { _tag: "workspace-file", threadId: "room-thread", path: "charts/inside.png" },
  ]);
  for (const alt of ["Host", "Inside", "Url"]) assert.ok(buttonByLabel(`Open image: ${alt}`), alt);
  assert.deepEqual([...host.querySelectorAll("a")].map((anchor) => anchor.getAttribute("href")), ["https://example.com/page", "mailto:me@example.com", "#notes", "/?item=abcd1234", "t3-thread://v1/other"], "host and workspace paths are text, not links into this app; web, mail, anchor, app and thread links stay links");
  assert.match(host.textContent, /link shot passwd inside win web mail section task thread/);
  assert.ok(host.querySelector(".bot-mention"), "Bot mentions still draw as chips");
  await click(buttonByLabel("Open image: Host"));
  assert.equal(viewer().querySelector(".image-viewer-count").textContent, "1 / 3", "one gallery per reply");
});

test("a room member with no thread yet shows pictures as alt text", async () => {
  const member = { slug: "example", name: "Example", label: "", color: "teal", shape: "blob", avatarImage: null, threadId: null, status: "pending", model: null, runtimeMode: "full-access", lastTurnAt: null };
  await render(h(RoomReplyMarkdown, { roomId: "room-1", member, bots: [] }, "![Host](/tmp/host.png)"));
  assert.equal(host.querySelectorAll("img").length, 0);
  assert.equal(calls.length, 0);
});

test("the viewer says a host picture T3 refuses for good is gone, with no retry", async () => {
  await render(message("![Overview](/tmp/overview.png)"));
  rpc = async () => { throw notFound(); };
  await click(buttonByLabel("Open image: Overview"));
  assert.match(viewer().querySelector('[role="alert"]').textContent, /This image isn't available/);
  assert.ok(!viewer().querySelector(".image-viewer-retry"), "nothing to retry");
});

test("a report from another machine signs its pictures there and resolves no paths against this workspace", async () => {
  mock.method(T3Client.prototype, "connect", () => {});
  const remote = environmentT3("fixture-remote");
  const signed = [];
  mock.method(remote, "call", async (tag, payload) => { signed.push(payload.resource); return { relativeUrl: "/api/assets/remote" }; });
  useApp.setState({ machines: [{ environmentId: "fixture-remote", route: "direct" }] });
  let opened = null;
  await render(h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile: (path) => { opened = path; } } },
    h(ReportScope, { sender: { threadId: "worker", environmentId: "fixture-remote" } }, h(MessageImages, null, h(MessageContent, { text: `![Shot](/tmp/shot.png) [Notes](${rootPath}/notes.md)` })))));
  assert.deepEqual(signed, [{ _tag: "media-file", threadId: "worker", path: "/tmp/shot.png" }]);
  assert.equal(calls.length, 0, "never this machine");
  assert.equal(buttonByLabel("Open image: Shot").querySelector("img").getAttribute("src"), "/t3/environments/fixture-remote/api/assets/remote");
  assert.ok(!buttonByText("Notes"), "this Bot's workspace path is not that machine's file");
  assert.equal(opened, null);
});

test("on a Windows host, a picture inside the workspace keeps its message snapshot; one outside it signs live", async () => {
  snapshotResponse = () => new Response(JSON.stringify({ snapshot: { id: "s1", name: "weekly.png", size: 3, mimeType: "image/png", sha256: "x", url: "/api/file-snapshots/s1" } }), { status: 200 });
  const workspaceRoot = "C:\\Users\\me\\bot";
  await render(message("![Chart](C:\\Users\\me\\bot\\charts\\weekly.png) and ![Sibling](C:\\Users\\me\\bot2\\charts\\weekly.png)", { workspaceRoot, itemId: "reply-1" }));
  assert.deepEqual(fetches.filter((entry) => entry.url === "/api/file-snapshots").map((entry) => entry.body), [{ workspaceRoot, threadId: "main", itemId: "reply-1", path: "charts/weekly.png" }]);
  assert.equal(buttonByLabel("Open image: Chart").querySelector("img").getAttribute("src"), "/api/file-snapshots/s1");
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "C:\\Users\\me\\bot2\\charts\\weekly.png" }], "a sibling folder is not the workspace");
});

test("a report from a machine reached only through T3's link shows its pictures as alt text", async () => {
  for (const route of ["linked", "none", undefined]) {
    useApp.setState({ machines: route ? [{ environmentId: "fixture-linked", route }] : null });
    await render(h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile() {} } },
      h(ReportScope, { sender: { threadId: "worker", environmentId: "fixture-linked" } }, h(MessageImages, null, h(MessageContent, { text: "![Shot](/tmp/shot.png)" })))));
    assert.equal(host.querySelectorAll("img").length, 0, String(route));
    assert.equal(host.textContent, "Shot", String(route));
  }
  assert.equal(calls.length, 0);
});

test("a report from this machine keeps the conversation's workspace scope", async () => {
  let opened = null;
  await render(h(WorkspaceFileContext, { value: { workspaceRoot: rootPath, threadId: "main", openFile: (path) => { opened = path; } } },
    h(ReportScope, { sender: null }, h(MessageImages, null, h(MessageContent, { text: `![Shot](/tmp/shot.png) [Notes](${rootPath}/notes.md)` })))));
  assert.deepEqual(signings(), [{ _tag: "media-file", threadId: "main", path: "/tmp/shot.png" }]);
  await click(buttonByText("Notes"));
  assert.equal(opened, "notes.md");
});
