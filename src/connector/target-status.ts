import { z } from "zod";
import { executionManager, type ExecutionInfo } from "../execution-manager.js";
import { loadHistory, loadLastExecutions, type LastExecution } from "../history.js";
import { summarizeOutput } from "../providers/format.js";
import { commandQueue } from "../queue.js";
import { requesterOf } from "../requester.js";
import type { RequestContext } from "../server/middleware.js";
import { connectorUrl } from "./endpoint.js";
import type { ConnectorTarget } from "./store.js";

const MAX_REQUEST_CHARS = 240;
const MAX_MESSAGE_CHARS = 1500;
const MAX_DETAIL_CHARS = 80;
const RECENT_EXECUTIONS = 100;

/** Comandos de shell e parâmetros de outras ferramentas podem carregar segredos: só estes detalhes vão para a tela do celular. */
const TOOLS_WITH_DETAIL = new Set(["Read", "Write", "Edit", "Glob", "Grep", "Task", "Agent", "Skill"]);

const STATE_LABELS = {
  running: "Trabalhando",
  waiting_answer: "Esperando resposta",
  waiting_approval: "Esperando aprovação",
  completed: "Concluído",
  error: "Falhou",
  cancelled: "Cancelado",
  idle: "Sem execuções",
} as const;

type TargetState = keyof typeof STATE_LABELS;

export const targetSchema = z.object({ type: z.enum(["agent", "project"]), name: z.string() });

const overviewShape = {
  target: targetSchema,
  state: z.enum(Object.keys(STATE_LABELS) as [TargetState, ...TargetState[]]),
  state_label: z.string().describe("Estado em português, pronto para exibir"),
  started_at: z.string().nullable().describe("ISO 8601"),
  finished_at: z.string().nullable().describe("ISO 8601; null enquanto roda"),
  queued: z.number().int().describe("Pedidos aguardando na fila"),
  open_url: z.string().describe("Conversa ao vivo no painel do Claudemar"),
};

export const targetOverviewSchema = z.object(overviewShape);

export const targetStatusSchema = z.object({
  ...overviewShape,
  updated_at: z.string().describe("Momento desta leitura, ISO 8601"),
  request: z.string().nullable().describe("Início do pedido em andamento ou do último"),
  requested_by: z.string().nullable(),
  step: z.string().nullable().describe("Última ferramenta usada; só durante a execução"),
  message: z.string().nullable().describe("Última fala do agente, ou o erro quando falhou"),
  question: z.object({
    execution_id: z.string(),
    question_id: z.string(),
    items: z.array(z.object({
      header: z.string(),
      question: z.string(),
      multi_select: z.boolean(),
      options: z.array(z.object({ label: z.string(), description: z.string() })),
    })),
  }).nullable().describe("Pergunta que você pode responder com answer_question"),
  request_url: z.string().nullable().describe("Abre uma conversa nova no Claude, pronta para o usuário escrever ou ditar um pedido a este alvo"),
  can_act: z.boolean().describe("Se esta conexão pode enviar pedidos e respostas"),
});

const CLAUDE_NEW_CHAT_URL = "https://claude.ai/new";

function requestUrl(target: ConnectorTarget): string {
  const kind = target.type === "agent" ? "agente" : "projeto";
  const url = new URL(CLAUDE_NEW_CHAT_URL);
  url.searchParams.set("q", `Use o conector Claudemar para enviar ao ${kind} ${JSON.stringify(target.name)}, com send_request, este pedido, exatamente como escrevi: `);
  return url.href.replaceAll("+", "%20");
}

type TargetOverview = z.infer<typeof targetOverviewSchema>;
type TargetStatus = z.infer<typeof targetStatusSchema>;

type OverviewExecution = Pick<LastExecution, "id" | "status" | "startedAt" | "completedAt"> & Pick<ExecutionInfo, "pendingQuestion">;
type StatusExecution = OverviewExecution & Pick<ExecutionInfo, "prompt" | "output" | "error" | "username" | "userId">;

export function ownsExecution(ctx: RequestContext, info: Pick<ExecutionInfo, "username" | "userId">): boolean {
  const owner = requesterOf(info.username, info.userId);
  return ctx.role === "admin" ? owner.role === "admin" : owner.role === "user" && owner.userId === ctx.userId;
}

export function activeExecutionsOf(target: ConnectorTarget): ExecutionInfo[] {
  return executionManager.getActiveExecutions()
    .filter((info) => info.targetType === target.type && info.targetName === target.name)
    .sort(byLatestStart);
}

function fromInfo(info: ExecutionInfo): StatusExecution {
  return {
    ...info,
    output: info.output || info.result?.output || "",
    startedAt: info.startedAt.toISOString(),
    completedAt: info.completedAt?.toISOString() ?? null,
  };
}

function byLatestStart(a: ExecutionInfo, b: ExecutionInfo): number {
  return b.startedAt.getTime() - a.startedAt.getTime();
}

/** A execução de quem olha vem primeiro. Uma já encerrada, mesmo com pergunta em aberto, só aparece se nada rodou depois dela. */
function executionInMemory(ctx: RequestContext, target: ConnectorTarget): ExecutionInfo | undefined {
  const active = activeExecutionsOf(target);
  const own = active.filter((info) => ownsExecution(ctx, info));
  const finished = [...executionManager.getRecentExecutions(RECENT_EXECUTIONS), ...executionManager.getAllPendingQuestions().map(({ info }) => info)]
    .filter((info) => info.targetType === target.type && info.targetName === target.name)
    .sort(byLatestStart);
  return own.find((info) => info.pendingQuestion) ?? own[0] ?? active[0] ?? finished[0];
}

async function currentExecution(ctx: RequestContext, target: ConnectorTarget): Promise<StatusExecution | null> {
  const current = executionInMemory(ctx, target);
  if (current) return fromInfo(current);
  const [entry] = await loadHistory(1, target.type, target.name);
  return entry ? { ...entry, output: entry.output ?? "", error: entry.error ?? null, pendingQuestion: null } : null;
}

function stateOf(execution: OverviewExecution | null): TargetState {
  if (!execution) return "idle";
  if (execution.pendingQuestion) return "waiting_answer";
  if (executionManager.isExecutionActive(execution.id)) {
    return executionManager.getPendingPermissions(execution.id).length > 0 ? "waiting_approval" : "running";
  }
  return execution.status === "error" || execution.status === "cancelled" ? execution.status : "completed";
}

function overviewOf(target: ConnectorTarget, execution: OverviewExecution | null): TargetOverview {
  const state = stateOf(execution);
  return {
    target,
    state,
    state_label: STATE_LABELS[state],
    started_at: execution?.startedAt ?? null,
    finished_at: execution?.completedAt ?? null,
    queued: commandQueue.getByTarget(target.type, target.name).length,
    open_url: connectorUrl(`/${target.type === "agent" ? "agents" : "projects"}/${encodeURIComponent(target.name)}`).href,
  };
}

function clipStart(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()}…`;
}

function clipEnd(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(-max).trimStart()}`;
}

function stepOf(tool: { name: string; detail: string } | null): string | null {
  if (!tool) return null;
  if (!tool.detail || !TOOLS_WITH_DETAIL.has(tool.name)) return tool.name;
  return `${tool.name} ${clipStart(tool.detail.split("/").slice(-2).join("/"), MAX_DETAIL_CHARS)}`;
}

export async function targetOverviews(ctx: RequestContext, targets: ConnectorTarget[]): Promise<TargetOverview[]> {
  const current = targets.map((target) => ({ target, info: executionInMemory(ctx, target) }));
  const stored = await loadLastExecutions(current.filter(({ info }) => !info).map(({ target }) => target));
  return current.map(({ target, info }) => {
    if (info) return overviewOf(target, fromInfo(info));
    const last = stored.find((entry) => entry.targetType === target.type && entry.targetName === target.name);
    return overviewOf(target, last ? { ...last, pendingQuestion: null } : null);
  });
}

export async function targetStatus(ctx: RequestContext, target: ConnectorTarget, canAct: boolean): Promise<TargetStatus> {
  const execution = await currentExecution(ctx, target);
  const overview = overviewOf(target, execution);
  const live = execution !== null && executionManager.isExecutionActive(execution.id);
  const { lastMessage, lastTool } = summarizeOutput(execution?.output ?? "");
  const clippedMessage = live ? clipEnd(lastMessage, MAX_MESSAGE_CHARS) : clipStart(lastMessage, MAX_MESSAGE_CHARS);
  const message = overview.state === "error" && execution?.error ? clipStart(execution.error, MAX_MESSAGE_CHARS) : clippedMessage;
  const pending = execution?.pendingQuestion;
  const answerable = pending && ownsExecution(ctx, execution);
  return {
    ...overview,
    updated_at: new Date().toISOString(),
    request: execution ? clipStart(execution.prompt.trim(), MAX_REQUEST_CHARS) : null,
    requested_by: execution ? execution.username ?? "admin" : null,
    step: live ? stepOf(lastTool) : null,
    message: message || null,
    question: answerable ? {
      execution_id: execution.id,
      question_id: pending.toolUseId,
      items: pending.questions.map((item) => ({
        header: item.header,
        question: item.question,
        multi_select: item.multiSelect,
        options: item.options.map((option) => ({ label: option.label, description: option.description })),
      })),
    } : null,
    request_url: canAct ? requestUrl(target) : null,
    can_act: canAct,
  };
}
