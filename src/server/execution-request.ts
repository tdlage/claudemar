import { existsSync } from "node:fs";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import { getAgentPaths } from "../agents/manager.js";
import { planSkillCreation } from "../agents/skill-creation.js";
import { userInvocableSkill } from "../agents/skills.js";
import { config } from "../config.js";
import { executionManager, type ExecutionTargetType } from "../execution-manager.js";
import { automaticEffort } from "../jev/session-complexity.js";
import { loadOrchestratorSettings } from "../orchestrator-settings.js";
import type { AgentRuntime } from "../providers/llm.js";
import { refreshProviderCatalog } from "../provider-catalog.js";
import { commandQueue, type QueueItem } from "../queue.js";
import { drainTargetQueue } from "../queue-drain.js";
import { resolveRepoPath } from "../repositories.js";
import { parseImageBlocks, withText } from "../runtime/message-blocks.js";
import { EFFORTS, type Effort } from "../runtime/types.js";
import { safeProjectPath } from "../session.js";
import { resolveTargetModel } from "../target-model-settings.js";
import type { RequestContext } from "./middleware.js";
import { sessionBelongsToTarget } from "./session-access.js";

const PERMISSION_MODES = ["default", "acceptEdits", "bypassPermissions", "plan"];

export class ExecutionRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface ExecutionRequest {
  targetType?: ExecutionTargetType;
  targetName?: string;
  prompt?: unknown;
  blocks?: unknown;
  resumeSessionId?: string | null;
  repoName?: string;
  planMode?: boolean;
  permissionMode?: unknown;
  effort?: unknown;
  effortAuto?: unknown;
  agentName?: string;
  forceQueue?: boolean;
  skipSystemPrompt?: boolean;
  skipIsolationInstruction?: boolean;
  schedulerMode?: unknown;
  model?: unknown;
  skill?: unknown;
  skillCreation?: unknown;
}

export type ExecutionRequestOutcome =
  | { status: "started"; id: string }
  | { status: "queued"; item: QueueItem };

function assertTargetAccess(ctx: RequestContext, targetType: string, targetName: string | undefined): void {
  if (ctx.role === "admin") return;
  const allowed = targetType === "project" ? ctx.projects : targetType === "agent" ? ctx.agents : [];
  if (!targetName || !allowed.includes(targetName)) throw new ExecutionRequestError(403, "Forbidden");
}

function resolveCwd(targetType: string, targetName: string | undefined, repoName: string | undefined): string {
  if (targetType === "agent") {
    const paths = targetName ? getAgentPaths(targetName) : null;
    if (!paths || !existsSync(paths.root)) throw new ExecutionRequestError(404, "Agent not found");
    return paths.root;
  }
  if (targetType !== "project") return config.orchestratorPath;
  const projectPath = targetName ? safeProjectPath(targetName) : null;
  if (!projectPath || !existsSync(projectPath)) throw new ExecutionRequestError(404, "Project not found");
  if (!repoName) return projectPath;
  const repoPath = resolveRepoPath(projectPath, repoName);
  if (!repoPath) throw new ExecutionRequestError(404, "Repository not found");
  return repoPath;
}

export async function requestExecution(ctx: RequestContext, request: ExecutionRequest): Promise<ExecutionRequestOutcome> {
  if (executionManager.isDraining()) {
    throw new ExecutionRequestError(409, "Serviço em reinício para atualização — tente novamente em instantes");
  }
  const { targetType, targetName, prompt, resumeSessionId, planMode, permissionMode, effort, agentName, model, skill, skillCreation } = request;
  const imageBlocks = parseImageBlocks(request.blocks);
  if (typeof prompt !== "string" || !targetType || (!prompt.trim() && imageBlocks.length === 0)) {
    throw new ExecutionRequestError(400, "prompt and targetType required");
  }
  assertTargetAccess(ctx, targetType, targetName);
  const cwd = resolveCwd(targetType, targetName, request.repoName);

  let finalPrompt = prompt;
  if (targetType === "orchestrator") {
    const settings = loadOrchestratorSettings();
    if (settings.prependPrompt) finalPrompt = `${settings.prependPrompt}\n\n${prompt}`;
  }

  const effectiveTargetName = targetName || "orchestrator";
  const username = ctx.role === "admin" ? "admin" : ctx.name;
  const userId = ctx.role === "user" ? ctx.userId : undefined;
  if (ctx.role === "user" && resumeSessionId && !(await sessionBelongsToTarget({ type: targetType, name: effectiveTargetName }, username, resumeSessionId))) {
    throw new ExecutionRequestError(404, "Sessão não encontrada neste agente ou projeto");
  }
  const requestedMode = typeof permissionMode === "string" && PERMISSION_MODES.includes(permissionMode) ? (permissionMode as PermissionMode) : undefined;

  let selectedModel: string;
  let runtime: AgentRuntime;
  try {
    if (model !== undefined && (typeof model !== "string" || !model)) throw new Error("Modelo inválido");
    await refreshProviderCatalog();
    const resolved = resolveTargetModel(targetType, effectiveTargetName, model);
    selectedModel = resolved.selection;
    runtime = resolved.profile.runtime;
  } catch (err) {
    throw new ExecutionRequestError(400, err instanceof Error ? err.message : String(err));
  }

  if (skill !== undefined) {
    if (targetType !== "agent" || typeof skill !== "string" || !userInvocableSkill(effectiveTargetName, skill)) {
      throw new ExecutionRequestError(400, "Skill indisponível para este agente");
    }
    finalPrompt = `${runtime === "codex" ? "$" : "/"}${skill} ${finalPrompt}`;
  }

  let plugins: string[] | undefined;
  if (skillCreation !== undefined) {
    const sourceSessionId = (skillCreation as { sourceSessionId?: unknown } | null)?.sourceSessionId;
    if (targetType !== "agent" || skill !== undefined || !skillCreation || typeof skillCreation !== "object" || (sourceSessionId !== undefined && typeof sourceSessionId !== "string")) {
      throw new ExecutionRequestError(400, "Pedido de criação de skill inválido");
    }
    if (executionManager.isSessionBusy(targetType, effectiveTargetName, username)) {
      throw new ExecutionRequestError(409, "Este agente está com uma execução sua em andamento. Aguarde terminar ou interrompa antes de criar uma skill.");
    }
    const plan = await planSkillCreation({ agentName: effectiveTargetName, agentRoot: cwd, runtime, request: prompt, sourceSessionId });
    finalPrompt = plan.prompt;
    plugins = plan.plugins;
  }

  const automatic = ctx.role === "user" || effort === "auto";
  const resolvedEffort = automatic
    ? await automaticEffort(prompt, runtime, { targetType, targetName: effectiveTargetName, username })
    : typeof effort === "string" && EFFORTS.includes(effort as Effort) ? (effort as Effort) : undefined;
  const queuePayload = {
    targetType,
    targetName: effectiveTargetName,
    prompt: finalPrompt,
    source: "web" as const,
    cwd,
    resumeSessionId: skillCreation ? null : resumeSessionId,
    planMode,
    permissionMode: requestedMode,
    agentName,
    username,
    userId,
    skipSystemPrompt: request.skipSystemPrompt || false,
    skipIsolationInstruction: request.skipIsolationInstruction === true,
    effort: resolvedEffort,
    effortAuto: resolvedEffort !== undefined && (automatic || request.effortAuto === true),
    model: selectedModel,
  };

  const targetActive = executionManager.isTargetActive(targetType, effectiveTargetName);
  const hasQueuedItems = commandQueue.getByTarget(targetType, effectiveTargetName).length > 0;
  if (request.forceQueue && !skillCreation && (targetActive || hasQueuedItems)) {
    const item = await commandQueue.enqueue({ ...queuePayload, imageBlocks });
    void drainTargetQueue(targetType, effectiveTargetName);
    return { status: "queued", item };
  }

  // A criação de skill sempre abre uma sessão nova: o skill-creator só é carregado quando a sessão nasce.
  if (skillCreation) executionManager.clearSessionId(targetType, effectiveTargetName, username);

  const id = executionManager.startExecution({
    ...queuePayload,
    rawPrompt: prompt,
    blocks: imageBlocks.length > 0 ? withText(imageBlocks, finalPrompt) : undefined,
    plugins,
    schedulerMode: targetType === "agent" && Boolean(request.schedulerMode),
  });
  return { status: "started", id };
}
