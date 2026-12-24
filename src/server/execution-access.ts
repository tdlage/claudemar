import type { ExecutionInfo } from "../execution-manager.js";
import type { QueueItem } from "../queue.js";
import { requesterOf } from "../requester.js";
import type { RequestContext } from "./middleware.js";

type OwnedWork = Pick<ExecutionInfo, "targetType" | "targetName" | "username" | "userId">;

export function canAccessExecution(ctx: RequestContext | undefined, info: OwnedWork | undefined): boolean {
  if (!ctx || !info) return false;
  if (ctx.role === "admin") return true;
  if (info.username && info.username === ctx.name) return true;
  if (info.targetType === "project") return ctx.projects.includes(info.targetName);
  if (info.targetType === "agent") return ctx.agents.includes(info.targetName);
  return false;
}

/**
 * Enviar mensagem, responder pergunta ou aprovar tool faz a sessão agir com a identidade de quem a abriu
 * (conectores do claude.ai, Second Brain, remetentes de e-mail). Ver a execução de um alvo compartilhado
 * não basta: só o dono a comanda. Identidades sintéticas (pipeline, agendamento sem dono) não carregam
 * dados de ninguém e seguem abertas a quem tem acesso ao alvo.
 */
export function canDriveExecution(ctx: RequestContext | undefined, info: OwnedWork | undefined): boolean {
  if (!ctx || !info || !canAccessExecution(ctx, info)) return false;
  if (ctx.role === "admin") return true;
  const owner = requesterOf(info.username, info.userId);
  if (owner.role === "admin") return false;
  return owner.userId === null || owner.userId === ctx.userId;
}

export function canRemoveQueueItem(ctx: RequestContext | undefined, item: QueueItem): boolean {
  if (!ctx) return false;
  return ctx.role === "admin" || item.userId === ctx.userId;
}
