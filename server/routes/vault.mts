import type { IncomingMessage } from "node:http";
import type { AuditInput } from "../db.mts";
import { canApprove, type TeamUser } from "../team-auth.mts";
import { cleanSourceToken, type Vault, type VaultInput } from "../vault.mts";
import { listVaults, pullVault, type OnePasswordVault, type PullResult } from "../vault-1password.mts";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";

/** The 1Password calls, so a test can answer them without the CLI. */
export type OnePasswordSource = {
  listVaults: (options: { token: string }) => Promise<OnePasswordVault[]>;
  pull: (options: { token: string; vaultId: string }) => Promise<PullResult>;
};

const defaultSource: OnePasswordSource = {
  listVaults: (options) => listVaults(options),
  pull: (options) => pullVault(options),
};

/** Nothing about a connected source is cacheable: it holds a credential's status and counts. */
const NO_STORE = { "cache-control": "no-store" };

type HttpError = Error & { status?: number };

export function createVaultRoutes({ vault, send, readBody, requireJson, onePassword = defaultSource, teamMode = false, resolveUser, recordAudit }: {
  vault: Vault;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<VaultInput>;
  requireJson: (req: IncomingMessage) => void;
  onePassword?: OnePasswordSource;
  teamMode?: boolean;
  resolveUser?: (req: IncomingMessage) => Promise<TeamUser | null>;
  recordAudit?: (entry: AuditInput) => void;
}) {
  const router = createRouter();
  const itemPath = /^\/api\/vault\/([\w-]+)$/;
  // One pull at a time: a double-click must not spend the service account's read limit twice.
  let pulling = false;

  const requireAdmin = async ({ req, res, path }: RouteContext): Promise<boolean> => {
    if (!teamMode) return true;
    const caller = resolveUser ? await resolveUser(req) : null;
    if (caller && canApprove(caller)) return true;
    recordAudit?.({ action: "vault.access", target: path, status: "denied", details: { method: req.method, userId: caller?.id ?? "unknown", role: caller?.role ?? "unknown" } });
    send(res, 403, { error: "Only an admin can access the Vault." }, NO_STORE);
    return false;
  };

  /** The token to use: the one just pasted, else the saved one, checked before it reaches the CLI. */
  async function tokenFor(body: VaultInput): Promise<string | null> {
    const submitted = typeof body.token === "string" && body.token.trim() ? cleanSourceToken(body.token) : "";
    return submitted || (await vault.sourceToken());
  }

  /**
   * Source routes enforce Team Mode admin RBAC and answer their own failures with no-store,
   * so even an error body never lands in a cache.
   */
  function guarded(handler: (ctx: RouteContext) => Promise<unknown>) {
    return async (ctx: RouteContext) => {
      if (!(await requireAdmin(ctx))) return;
      try {
        return await handler(ctx);
      } catch (error) {
        const status = (error as HttpError).status ?? 500;
        return send(ctx.res, status, { error: String((error as HttpError)?.message ?? error) }, NO_STORE);
      }
    };
  }

  // Sources come before the item routes: "sources" is not an item id.
  router.get("/api/vault/sources", guarded(async ({ res }) => send(res, 200, await vault.sources(), NO_STORE)));
  router.put("/api/vault/sources/1password", guarded(async ({ req, res }) => {
    requireJson(req);
    return send(res, 200, await vault.setSource(await readBody(req)), NO_STORE);
  }));
  router.delete("/api/vault/sources/1password", guarded(async ({ res }) => send(res, 200, await vault.clearSource(), NO_STORE)));

  router.post("/api/vault/1password/vaults", guarded(async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    const token = await tokenFor(body);
    if (!token) return send(res, 400, { error: "Paste a 1Password service-account token first." }, NO_STORE);
    const vaults = await onePassword.listVaults({ token });
    return send(res, 200, { vaults }, NO_STORE);
  }));

  router.post("/api/vault/1password/pull", guarded(async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req);
    const token = await tokenFor(body);
    if (!token) return send(res, 400, { error: "Paste a 1Password service-account token first." }, NO_STORE);
    const saved = (await vault.sources()).onepassword;
    const vaultId = String(body.vaultId ?? saved?.vaultId ?? "").trim();
    if (!vaultId) return send(res, 400, { error: "Pick a 1Password vault first." }, NO_STORE);
    if (pulling) return send(res, 409, { error: "A pull from 1Password is already running. Wait for it to finish." }, NO_STORE);
    // Taken here, with no await between the check above and this line, so two requests can't both run.
    pulling = true;
    try {
      // Read before the pull: a disconnect while it runs bumps this, and the pull then leaves the
      // connection alone instead of writing the deleted token back.
      const revision = vault.sourceRevision();
      const { items, ignored } = await onePassword.pull({ token, vaultId });
      const vaultName = typeof body.vaultName === "string" && body.vaultName ? body.vaultName : saved?.vaultId === vaultId ? saved.vaultName ?? "" : "";
      const { counts, source } = await vault.commitPull({ items, token, revision, vaultId, vaultName, lastPullAt: new Date().toISOString() });
      console.log(`vault: pulled 1Password vault ${vaultId}: ${counts.added} added, ${counts.updated} updated, ${counts.skipped} unchanged, ${ignored} ignored`);
      return send(res, 200, { ...counts, ignored, source }, NO_STORE);
    } finally {
      pulling = false;
    }
  }));

  router.get("/api/vault", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    return send(ctx.res, 200, { items: await vault.list() }, NO_STORE);
  });
  router.post("/api/vault", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    requireJson(ctx.req);
    return send(ctx.res, 200, await vault.create(await readBody(ctx.req)));
  });
  router.post("/api/vault/import", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    requireJson(ctx.req);
    const body = await readBody(ctx.req, 8 << 20);
    const result = await vault.importItems(body.items);
    console.log(`vault: imported ${result.added} added, ${result.updated} updated, ${result.skipped} skipped`);
    return send(ctx.res, 200, result);
  });
  router.get("/api/vault/export.csv", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const type = ctx.url.searchParams.get("type") === "contact" ? "contact" : "login";
    console.log(`vault: exported ${type}s as CSV`);
    const name = type === "contact" ? "bot-vault-contacts.csv" : "bot-vault-logins.csv";
    return send(ctx.res, 200, await vault.exportCsv(type), { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" });
  });
  router.get(itemPath, async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const reveal = ctx.url.searchParams.get("reveal") === "1";
    const item = await vault.get(ctx.match![1], { reveal });
    if (!item) return send(ctx.res, 404, { error: "not found" });
    if (reveal) console.log(`vault: revealed item ${ctx.match![1]} in the app`);
    return send(ctx.res, 200, item, NO_STORE);
  });
  router.put(itemPath, async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    requireJson(ctx.req);
    return send(ctx.res, 200, await vault.update(ctx.match![1], await readBody(ctx.req)));
  });
  router.delete(itemPath, async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    return send(ctx.res, 200, await vault.remove(ctx.match![1]));
  });
  router.any(/^\/api\/vault(?:\/|$)/, async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    return send(ctx.res, 404, { error: "not found" });
  });
  return { handle: router.handle };
}
