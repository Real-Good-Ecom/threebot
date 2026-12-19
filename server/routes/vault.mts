import type { IncomingMessage } from "node:http";
import type { AuditInput } from "../db.mts";
import { canApprove, type TeamUser } from "../team-auth.mts";
import type { Vault, VaultInput } from "../vault.mts";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";

export function createVaultRoutes({ vault, send, readBody, requireJson, teamMode = false, resolveUser, recordAudit }: {
  vault: Vault;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<VaultInput>;
  requireJson: (req: IncomingMessage) => void;
  teamMode?: boolean;
  resolveUser?: (req: IncomingMessage) => Promise<TeamUser | null>;
  recordAudit?: (entry: AuditInput) => void;
}) {
  const router = createRouter();
  const itemPath = /^\/api\/vault\/([\w-]+)$/;
  const requireAdmin = async ({ req, res, path }: RouteContext): Promise<boolean> => {
    if (!teamMode) return true;
    const caller = resolveUser ? await resolveUser(req) : null;
    if (caller && canApprove(caller)) return true;
    recordAudit?.({ action: "vault.access", target: path, status: "denied", details: { method: req.method, userId: caller?.id ?? "unknown", role: caller?.role ?? "unknown" } });
    send(res, 403, { error: "Only an admin can access the Vault." }, { "cache-control": "no-store" });
    return false;
  };
  router.get("/api/vault", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    return send(ctx.res, 200, { items: await vault.list() }, { "cache-control": "no-store" });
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
    return send(ctx.res, 200, item, { "cache-control": "no-store" });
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
