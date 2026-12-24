import { scryptSync } from "node:crypto";
import { listAgents } from "../agents/manager.js";
import { config } from "../config.js";
import { contextOfOwner, hasProjectTab, type RequestContext } from "../server/middleware.js";
import { listProjects } from "../session.js";
import { usersManager } from "../users-manager.js";
import { hashToken, type ConnectorAccess, type ConnectorGrant, type ConnectorTarget } from "./store.js";

const MAX_TARGETS = 500;
const ADMIN_CREDENTIAL = scryptSync(config.dashboardToken, "claudemar-connector", 32).toString("hex");

export class ConnectorRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function sameTarget(a: ConnectorTarget, b: ConnectorTarget): boolean {
  return a.type === b.type && a.name === b.name;
}

/** Impressão da credencial de quem autorizou: trocar o token de acesso derruba as conexões aprovadas com o antigo. */
export function ownerCredential(ctx: RequestContext): string {
  return ctx.role === "admin" ? ADMIN_CREDENTIAL : hashToken(usersManager.get(ctx.userId)?.token ?? "");
}

/** Contexto atual do dono, ou null quando a conexão venceu, o usuário saiu ou a credencial dele mudou. */
export function grantContext(grant: ConnectorGrant): RequestContext | null {
  const ctx = grant.expiresAt > Date.now() ? contextOfOwner(grant.ownerId) : null;
  return ctx && ownerCredential(ctx) === grant.ownerCredential ? ctx : null;
}

/** O que o dono pode liberar hoje: recalculado a cada uso, para que perder o acesso no painel valha também no widget. */
export function accessibleTargets(ctx: RequestContext): ConnectorTarget[] {
  const agents = listAgents().filter((name) => ctx.role === "admin" || ctx.agents.includes(name));
  const projects = listProjects().filter((name) => ctx.role === "admin" || (ctx.projects.includes(name) && hasProjectTab(ctx, name, "terminal")));
  return [
    ...agents.map((name): ConnectorTarget => ({ type: "agent", name })),
    ...projects.map((name): ConnectorTarget => ({ type: "project", name })),
  ];
}

export function parseAccess(ctx: RequestContext, body: unknown): ConnectorAccess {
  const { targets, canAct, autoApprove } = (body ?? {}) as { targets?: unknown; canAct?: unknown; autoApprove?: unknown };
  if (typeof canAct !== "boolean" || !Array.isArray(targets) || targets.length === 0 || targets.length > MAX_TARGETS) {
    throw new ConnectorRequestError(400, "Escolha pelo menos um agente ou projeto.");
  }
  const allowed = accessibleTargets(ctx);
  const chosen = targets.map((entry) => {
    const { type, name } = (entry ?? {}) as Partial<ConnectorTarget>;
    const match = allowed.find((target) => target.type === type && target.name === name);
    if (!match) throw new ConnectorRequestError(403, "Você não tem acesso a um dos itens escolhidos.");
    return match;
  });
  return { canAct, autoApprove: canAct && autoApprove === true, targets: allowed.filter((target) => chosen.includes(target)) };
}
