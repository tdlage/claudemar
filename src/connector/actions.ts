import { executionManager } from "../execution-manager.js";
import { requestExecution } from "../server/execution-request.js";
import { sendToExecution } from "../server/execution-send.js";
import type { RequestContext } from "../server/middleware.js";
import { modelPreference } from "../server/model-preference.js";
import { ConnectorRequestError } from "./access.js";
import type { ConnectorTarget } from "./store.js";
import { activeExecutionsOf, ownsExecution } from "./target-status.js";

export type SendOutcome = "started" | "sent" | "queued";

export interface WidgetRequest {
  text: string;
  newConversation: boolean;
  autoApprove: boolean;
}

/**
 * Entra na execução em andamento de quem pede; se o alvo está ocupado por outra pessoa, vai para a fila. Uma execução
 * que o dono abriu sem aprovações não recebe pedidos de uma conexão que as exige: eles também esperam na fila.
 */
export async function sendRequest(ctx: RequestContext, target: ConnectorTarget, { text, newConversation, autoApprove }: WidgetRequest): Promise<SendOutcome> {
  const accepts = (id: string) => autoApprove || executionManager.getPermissionMode(id) !== "bypassPermissions";
  const own = newConversation ? undefined : activeExecutionsOf(target).find((info) => ownsExecution(ctx, info) && accepts(info.id));
  if (own) {
    const outcome = await sendToExecution(own.id, { text });
    return outcome.status === "restarted" ? "started" : outcome.status;
  }
  const { model } = await modelPreference(target.type, target.name);
  const outcome = await requestExecution(ctx, {
    targetType: target.type,
    targetName: target.name,
    prompt: text,
    resumeSessionId: newConversation ? null : undefined,
    permissionMode: autoApprove ? "bypassPermissions" : "default",
    effort: "auto",
    model,
    forceQueue: true,
  });
  return outcome.status;
}

export interface QuestionAnswer {
  executionId: string;
  questionId: string;
  answers: string[];
}

export function answerableTarget(ctx: RequestContext, executionId: string): ConnectorTarget | null {
  const info = executionManager.getAllPendingQuestions().find((pending) => pending.execId === executionId)?.info;
  if (!info || info.targetType === "orchestrator" || !ownsExecution(ctx, info)) return null;
  return { type: info.targetType, name: info.targetName };
}

/** O widget pode estar mostrando uma leitura antiga: a resposta só vale para a pergunta que está aberta agora. */
export function answerQuestion({ executionId, questionId, answers }: QuestionAnswer): void {
  const pending = executionManager.getPendingQuestion(executionId);
  if (!pending || pending.toolUseId !== questionId) {
    throw new ConnectorRequestError(409, "Esta pergunta já foi respondida ou mudou. Atualize o widget.");
  }
  if (answers.length !== pending.questions.length || answers.some((answer) => !answer.trim())) {
    throw new ConnectorRequestError(400, `Envie ${pending.questions.length} resposta(s), uma para cada pergunta e na mesma ordem.`);
  }
  const byQuestion = Object.fromEntries(pending.questions.map((item, index) => [item.question, answers[index].trim()]));
  const text = Object.entries(byQuestion).map(([question, answer]) => `${question}\nResposta: ${answer}`).join("\n\n");
  if (!executionManager.submitAnswer(executionId, text, questionId, byQuestion)) {
    throw new ConnectorRequestError(409, "A execução não aceitou a resposta. Atualize o widget e tente de novo.");
  }
}
