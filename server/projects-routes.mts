// HTTP routes for the Projects page. The caller has already checked the user is signed in.
//   GET    /api/projects          the whole board, its version and recent activity
//   POST   /api/projects/items    {items:[...]} create or change items (same rules as the Bots' tool)
//   POST   /api/projects/delete   {ids:[...]} delete for good
//   GET    /api/projects/events   a live stream (Server-Sent Events) of every change, from anyone

import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import type { ProjectStore, ProjectsError } from "./projects.mts";
import type { TeamUser } from "./team-auth.mts";
import { allowedBotSlugsForUser, allowedProjectAreasForUser, filterProjectsForAreas, type TeamSpace } from "./team-spaces.mts";

const HEARTBEAT_MS = 25_000;

/** What the routes read from a request (an http.IncomingMessage, or a test double). */
export type ProjectsRequest = { method?: string; headers: IncomingHttpHeaders; on(event: "close", listener: () => void): unknown };
/** What the live stream writes to (an http.ServerResponse, or a test double). */
export type ProjectsResponse = {
  writeHead(status: number, headers?: OutgoingHttpHeaders): unknown;
  write(chunk: string): unknown;
  end(): unknown;
  on(event: "error", listener: () => void): unknown;
};

/** A write must come from this app's own page, never another website using the user's session. */
export function sameOrigin(req: { headers: IncomingHttpHeaders }): boolean {
  const origin = req.headers.origin;
  if (!origin) return req.headers["sec-fetch-site"] ? req.headers["sec-fetch-site"] === "same-origin" : true;
  let host: string;
  try { host = new URL(origin).host; } catch { return false; }
  const forwarded = String(req.headers["x-forwarded-host"] ?? "").split(",")[0].trim();
  return host === req.headers.host || (forwarded !== "" && host === forwarded);
}

/**
 * `checkOrigin` lets the gateway use its own origin policy when it has one.
 * `enabled` is the Settings → Labs switch: while it's off every /api/projects route answers 404.
 */
export function createProjectRoutes<Req extends ProjectsRequest, Res extends ProjectsResponse>({ projects, send, readBody, requireJson, heartbeatMs = HEARTBEAT_MS, log = () => {}, checkOrigin = sameOrigin, enabled = async () => true, teamMode = false, resolveUser, getSpaces, resolveUserLinkScope }: {
  projects: ProjectStore;
  send: (res: Res, status: number, body: unknown, headers?: Record<string, string>) => void;
  readBody: (req: Req, limit?: number) => Promise<unknown>;
  requireJson: (req: Req) => void;
  heartbeatMs?: number;
  log?: (line: string) => void;
  checkOrigin?: (req: Req) => boolean;
  enabled?: () => Promise<boolean>;
  teamMode?: boolean;
  resolveUser?: (req: Req) => Promise<TeamUser | null> | TeamUser | null;
  getSpaces?: () => Promise<TeamSpace[]>;
  resolveUserLinkScope?: (user: TeamUser) => Promise<{ threadIds: ReadonlySet<string>; projectIds: ReadonlySet<string> } | null>;
}) {
  const streams = new Set<{ res: Res; user: TeamUser | null }>();
  const closers = new Map<Res, () => void>();

  const scopeFor = async (user: TeamUser | null): Promise<{ areas: Set<string>; bots: Set<string> | null; threads: ReadonlySet<string> | null; projects: ReadonlySet<string> | null } | null> => {
    if (!teamMode || !user || user.role === "admin" || !getSpaces) return null;
    const spaces = await getSpaces();
    const areas = allowedProjectAreasForUser(spaces, user, true);
    if (areas === null) return null;
    const linkScope = resolveUserLinkScope ? await resolveUserLinkScope(user).catch(() => null) : null;
    return {
      areas,
      bots: allowedBotSlugsForUser(spaces, user, true),
      threads: linkScope?.threadIds ?? null,
      projects: linkScope?.projectIds ?? null,
    };
  };

  projects.subscribe((event) => {
    const rawData = `event: change\ndata: ${JSON.stringify(event)}\n\n`;
    const minimalData = `event: change\ndata: ${JSON.stringify({ version: event.version })}\n\n`;
    for (const entry of streams) {
      if (!teamMode || !entry.user || entry.user.role === "admin" || !getSpaces) {
        entry.res.write(rawData);
        continue;
      }
      // When Spaces are configured, emit only a minimal refresh signal (version) without leaking foreign item payloads.
      // When 0 Spaces exist, preserve flat Team Mode behavior unchanged.
      void getSpaces()
        .then((spaces) => {
          if (!streams.has(entry)) return;
          entry.res.write(spaces.length > 0 ? minimalData : rawData);
        })
        .catch(() => {
          if (streams.has(entry)) entry.res.write(minimalData);
        });
    }
  });

  function openStream(req: Req, res: Res, user: TeamUser | null) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      // Proxies must pass each event through as it happens.
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    res.write(`retry: 3000\n\n`);
    const entry = { res, user };
    streams.add(entry);
    const beat = setInterval(() => res.write(`: keep-alive\n\n`), heartbeatMs);
    beat.unref?.();
    const close = () => { clearInterval(beat); streams.delete(entry); closers.delete(res); };
    req.on("close", close);
    res.on("error", close);
    closers.set(res, () => { close(); res.end(); });
    // Tell the page which version it's now following, so it can tell whether it missed anything.
    void projects.snapshot().then((snap) => res.write(`event: hello\ndata: ${JSON.stringify({ version: snap.version })}\n\n`)).catch(() => {});
  }

  async function handle(req: Req, res: Res, url: URL): Promise<boolean> {
    const p = url.pathname;
    if (p !== "/api/projects" && !p.startsWith("/api/projects/")) return false;
    if (!(await enabled())) { send(res, 404, { error: "not found" }); return true; }
    if (p === "/api/projects" && req.method === "GET") {
      const snap = await projects.snapshot();
      if (teamMode && resolveUser && getSpaces) {
        const caller = await resolveUser(req);
        if (!caller) { send(res, 403, { error: "Unable to verify team caller." }, { "cache-control": "no-store" }); return true; }
        const scope = await scopeFor(caller);
        if (scope) {
          const visibleItems = filterProjectsForAreas(snap.items, scope.areas, scope.bots, scope.threads, scope.projects);
          const visibleIds = new Set(visibleItems.map((item) => item.id));
          const filteredActivity = snap.activity.filter((entry) => visibleIds.has(entry.itemId));
          send(res, 200, { ...snap, items: visibleItems, activity: filteredActivity }, { "cache-control": "no-store" });
          return true;
        }
      }
      send(res, 200, snap, { "cache-control": "no-store" });
      return true;
    }
    if (p === "/api/projects/events" && req.method === "GET") {
      let caller: TeamUser | null = null;
      if (teamMode && resolveUser) {
        caller = await resolveUser(req);
        if (!caller) { send(res, 403, { error: "Unable to verify team caller." }, { "cache-control": "no-store" }); return true; }
      }
      openStream(req, res, caller);
      return true;
    }
    if ((p === "/api/projects/items" || p === "/api/projects/delete") && req.method === "POST") {
      if (!checkOrigin(req)) { send(res, 403, { error: "This change didn't come from the app." }); return true; }
      requireJson(req);
      // The page's JSON; save() and remove() check what is in it.
      const body = (await readBody(req, 4 << 20)) as { items?: unknown; ids?: unknown } | null | undefined;
      try {
        if (p === "/api/projects/items") {
          const result = await projects.save(body?.items, { type: "user" });
          send(res, 200, result, { "cache-control": "no-store" });
        } else {
          const result = await projects.remove(body?.ids, { type: "user" });
          log(`projects: deleted ${result.removed.length} item(s) in the app`);
          send(res, 200, result, { "cache-control": "no-store" });
        }
      } catch (error) {
        if ((error as ProjectsError).expose) { send(res, (error as ProjectsError).status ?? 400, { error: (error as ProjectsError).message }); return true; }
        throw error;
      }
      return true;
    }
    send(res, 404, { error: "not found" });
    return true;
  }

  /** End every open live stream, e.g. when the board is switched off. */
  function closeStreams() {
    for (const close of [...closers.values()]) close();
  }

  return { handle, closeStreams, streamCount: () => streams.size };
}
