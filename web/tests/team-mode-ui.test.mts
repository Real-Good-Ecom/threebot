import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};

const window = domWindow(new Window({ url: "https://team-mode.test", width: 1200, height: 800 }));
for (const key of [
  "window", "document", "navigator", "HTMLElement", "Element", "Node", "Event",
  "MouseEvent", "KeyboardEvent", "StorageEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "team-mode-ui-test-entry",
    resolveId: (id) => id.endsWith("virtual:team-mode-ui") ? "\0team-mode-ui" : undefined,
    load: (id) => id === "\0team-mode-ui" ? `
      export { createElement as h, act } from "react";
      export { createRoot } from "react-dom/client";
      export { TeamRoleBanner } from ${JSON.stringify(`${src}components/TeamRoleBanner.tsx`)};
      export { ReviewSheet } from ${JSON.stringify(`${src}components/ReviewSheet.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:team-mode-ui", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "bot-team-mode-ui-"));
const entryFile = join(dir, "entry.mjs");
await writeFile(entryFile, entryChunk(bundle).code);
const { h, act, createRoot, TeamRoleBanner, ReviewSheet, useApp } = await import(pathToFileURL(entryFile).href);

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  localStorage.clear();
  useApp.setState({ teamMode: false, teamUser: null, teamRoster: [], bots: {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

test("TeamRoleBanner renders nothing in single-owner mode and displays role-specific copy in Team Mode", async () => {
  await act(async () => { root.render(h(TeamRoleBanner)); });
  assert.equal(host.querySelector("[data-testid='team-role-banner']"), null);

  await act(async () => {
    useApp.setState({
      teamMode: true,
      teamUser: { id: "cloudflare:guest@example.com", email: "guest@example.com", name: "Guest", role: "viewer", source: "cloudflare" },
    });
  });
  const viewerBanner = host.querySelector("[data-testid='team-role-banner']");
  assert.ok(viewerBanner);
  assert.equal(viewerBanner.getAttribute("data-team-role"), "viewer");
  assert.match(viewerBanner.textContent ?? "", /Viewer/);
  assert.match(viewerBanner.textContent ?? "", /Read-only access/);

  await act(async () => {
    useApp.setState({
      teamMode: true,
      teamUser: { id: "tailscale:alex@example.com", email: "alex@example.com", name: "Alex", role: "member", source: "tailscale" },
    });
  });
  const memberBanner = host.querySelector("[data-testid='team-role-banner']");
  assert.ok(memberBanner);
  assert.equal(memberBanner.getAttribute("data-team-role"), "member");
  assert.match(memberBanner.textContent ?? "", /admin approval is required/i);
});

test("ReviewSheet disables Send & Decline for members, keeps Edit enabled, hides controls for viewers, and renders decidedBy attribution", async () => {
  const baseDraft = {
    id: "11111111-1111-1111-1111-111111111111",
    source: { threadId: "home", environmentId: "local" },
    itemId: "m1",
    revision: 1,
    state: "draft" as const,
    sender: "sender@example.org",
    content: { kind: "email" as const, to: "client@example.org", cc: "", subject: "Update", text: "Ready to ship" },
    createdAt: "2026-12-19T12:00:00.000Z",
    updatedAt: "2026-12-19T12:00:00.000Z",
  };
  const props = {
    editor: { draft: baseDraft },
    latest: baseDraft,
    list: { actions: [baseDraft], senders: { email: "sender@example.org", sms: null } },
    api: { source: baseDraft.source, list: async () => ({ actions: [], senders: { email: null, sms: null } }), create: async () => baseDraft, decide: async () => baseDraft },
    readOnly: false,
    record: () => {},
    open: () => {},
    refresh: async () => {},
  };

  // Member: Send & Decline disabled, Edit enabled, admin-required note shown.
  await act(async () => {
    useApp.setState({
      teamMode: true,
      teamUser: { id: "tailscale:alex@example.com", email: "alex@example.com", name: "Alex", role: "member", source: "tailscale" },
    });
    root.render(h(ReviewSheet, props));
  });
  assert.ok(document.body.querySelector("[data-testid='draft-admin-required']"));
  const memberButtons = [...document.body.querySelectorAll("button")];
  const sendBtn = memberButtons.find((b) => /send/i.test(b.textContent ?? ""));
  const declineBtn = memberButtons.find((b) => /decline/i.test(b.textContent ?? ""));
  const editBtn = memberButtons.find((b) => /edit/i.test(b.textContent ?? ""));
  assert.equal(sendBtn?.disabled, true);
  assert.equal(declineBtn?.disabled, true);
  assert.equal(editBtn?.disabled, false);

  // Viewer: no Send/Decline/Edit buttons shown.
  await act(async () => {
    useApp.setState({
      teamMode: true,
      teamUser: { id: "cloudflare:guest@example.com", email: "guest@example.com", name: "Guest", role: "viewer", source: "cloudflare" },
    });
  });
  const viewerButtons = [...document.body.querySelectorAll("button")];
  assert.equal(viewerButtons.find((b) => /send/i.test(b.textContent ?? "")), undefined);
  assert.equal(viewerButtons.find((b) => /decline/i.test(b.textContent ?? "")), undefined);
  assert.equal(viewerButtons.find((b) => /edit/i.test(b.textContent ?? "")), undefined);

  // Admin: Send & Decline enabled.
  await act(async () => {
    useApp.setState({
      teamMode: true,
      teamUser: { id: "tailscale:sam@example.com", email: "sam@example.com", name: "Sam", role: "admin", source: "tailscale" },
    });
  });
  assert.equal(document.body.querySelector("[data-testid='draft-admin-required']"), null);
  const adminButtons = [...document.body.querySelectorAll("button")];
  assert.equal(adminButtons.find((b) => /send/i.test(b.textContent ?? ""))?.disabled, false);
  assert.equal(adminButtons.find((b) => /decline/i.test(b.textContent ?? ""))?.disabled, false);

  // Settled draft with decidedBy attribution renders Approver name.
  const sentDraft = { ...baseDraft, state: "sent" as const, decidedBy: { id: "tailscale:sam@example.com", name: "Sam", role: "admin" as const } };
  await act(async () => { root.render(h(ReviewSheet, { ...props, editor: { draft: sentDraft }, latest: sentDraft })); });
  const decidedBy = document.body.querySelector("[data-testid='draft-decided-by']");
  assert.ok(decidedBy);
  assert.match(decidedBy.textContent ?? "", /Approved by Sam \(admin\)/);
});
