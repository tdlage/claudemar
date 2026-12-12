import { validateIsolationInstruction } from "../isolation-instruction.js";
import { latestModelActivity, modelFromActivity } from "../../activity-model.js";
import { existsSync } from "node:fs";
import type { Request, Response } from "express";
import { Router } from "express";
import { executionManager } from "../../execution-manager.js";
import { EFFORTS, type Effort, type MessageBlock } from "../../runtime/types.js";
import { MessageBlocksError, parseImageBlocks, withText } from "../../runtime/message-blocks.js";
import { canAccessExecution, canDriveExecution } from "../execution-access.js";
import { ExecutionSendError, sendToExecution } from "../execution-send.js";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import { getAgentPaths } from "../../agents/manager.js";
import { config } from "../../config.js";
import { loadOrchestratorSettings } from "../../orchestrator-settings.js";
import { commandQueue } from "../../queue.js";
import { toQueueItemView } from "../../queue-view.js";
import { resolveRepoPath } from "../../repositories.js";
import { safeProjectPath } from "../../session.js";
import { sessionNamesManager } from "../../session-names-manager.js";
import { loadHistory, loadSessionRefs } from "../../history.js";
import { filterExistingSessions, sessionFileExists } from "../../session-validator.js";
import { inferRuntimeFromModel } from "../../models-discovery.js";
import { refreshProviderCatalog } from "../../provider-catalog.js";
import { resolveTargetModel, targetModelSettings, sessionModelSettings } from "../../target-model-settings.js";
import { isJevConfigured } from "../../jev/client.js";
import type { AgentRuntime } from "../../providers/llm.js";
import { assessSessionComplexity, automaticEffort } from "../../jev/session-complexity.js";
import { userInvocableSkill } from "../../agents/skills.js";
import { planSkillCreation, SkillCreationError } from "../../agents/skill-creation.js";

export const executionsRouter = Router();

function filterExecutionsByAccess(executions: ReturnType<typeof executionManager.getActiveExecutions>, ctx: import("../middleware.js").RequestContext | undefined) {
  if (!ctx || ctx.role === "admin") return executions;
  return executions.filter((e) => {
    if (e.targetType === "project") return ctx.projects.includes(e.targetName);
    if (e.targetType === "agent") return ctx.agents.includes(e.targetName);
    return false;
  });
}

function resolveAccessibleTarget(req: Request, res: Response, targetType: unknown, targetName: unknown): { targetType: string; targetName: string } | null {
  if (typeof targetName !== "string" || typeof targetType !== "string" || !["project", "agent", "orchestrator"].includes(targetType)) {
    res.status(400).json({ error: "Alvo inválido" }); return null;
  }
  if (req.ctx?.role === "user" && (targetType === "orchestrator" || !(targetType === "project" ? req.ctx.projects : req.ctx.agents).includes(targetName))) {
    res.status(403).json({ error: "Forbidden" }); return null;
  }
  const path = targetType === "project" ? safeProjectPath(targetName) : targetType === "agent" ? getAgentPaths(targetName)?.root : config.orchestratorPath;
  if (!path || !existsSync(path)) { res.status(404).json({ error: "Alvo não encontrado" }); return null; }
  return { targetType, targetName };
}

executionsRouter.route("/model-preference")
  .all((req, res, next) => {
    if (resolveAccessibleTarget(req, res, req.query.targetType, req.query.targetName)) next();
  })
  .get(async (req, res) => {
    const models = await refreshProviderCatalog();
    const type = String(req.query.targetType), name = String(req.query.targetName);
    const history = await loadHistory(1, type, name);
    const latest = latestModelActivity([
      ...executionManager.getActiveExecutions(),
      ...executionManager.getRecentExecutions(100).map((entry) => ({ ...entry, sessionId: entry.result?.sessionId })),
      ...history,
    ], type, name);
    if (latest?.sessionId && !latest.modelSelection) {
      latest.modelSelection = sessionModelSettings.get(latest.sessionId);
    }
    let fallbackRuntime = models[0]?.runtime ?? "claude";
    if (!latest) {
      try { fallbackRuntime = resolveTargetModel(type, name).profile.runtime; } catch {}
    }
    res.json({ model: modelFromActivity(latest, models, fallbackRuntime), activityId: latest?.id ?? null });
  })
  .put(async (req, res) => {
    if (typeof req.body?.model !== "string" || !req.body.model) { res.status(400).json({ error: "Modelo obrigatório" }); return; }
    await refreshProviderCatalog();
    const type = String(req.query.targetType), name = String(req.query.targetName);
    try {
      const resolved = resolveTargetModel(type, name, req.body.model);
      targetModelSettings.set(type, name, resolved.selection);
      res.json({ model: resolved.selection });
    } catch (err) { res.status(400).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

executionsRouter.get("/complexity", (_req, res) => {
  res.json({ enabled: isJevConfigured() });
});

executionsRouter.post("/complexity", async (req, res) => {
  if (!isJevConfigured()) { res.status(503).json({ error: "Jev não configurado" }); return; }
  const { prompt, runtime } = req.body ?? {};
  if (typeof prompt !== "string" || !prompt.trim() || (runtime !== "claude" && runtime !== "codex")) {
    res.status(400).json({ error: "prompt e runtime são obrigatórios" }); return;
  }
  const target = resolveAccessibleTarget(req, res, req.body.targetType, req.body.targetName);
  if (!target) return;
  try {
    res.json(await assessSessionComplexity(prompt.trim(), runtime, { ...target, username: reqUsername(req) }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[jev] complexity assessment failed:", message);
    res.status(502).json({ error: message });
  }
});

executionsRouter.get("/", (req, res) => {
  const status = req.query.status as string | undefined;
  const active = filterExecutionsByAccess(executionManager.getActiveExecutions(), req.ctx);
  const recent = filterExecutionsByAccess(executionManager.getRecentExecutions(100), req.ctx);

  if (status === "active") {
    res.json(active);
    return;
  }

  res.json({ active, recent });
});

executionsRouter.post("/", validateIsolationInstruction, async (req, res) => {
  if (executionManager.isDraining()) {
    res.status(409).json({ error: "Serviço em reinício para atualização — tente novamente em instantes" });
    return;
  }
  const { targetType, targetName, prompt, blocks, resumeSessionId, repoName, planMode, permissionMode, effort, effortAuto, agentName, forceQueue, skipSystemPrompt, skipIsolationInstruction, schedulerMode, model, skill, skillCreation } = req.body;

  let imageBlocks: MessageBlock[];
  try {
    imageBlocks = parseImageBlocks(blocks);
  } catch (err) {
    if (!(err instanceof MessageBlocksError)) throw err;
    res.status(err.status).json({ error: err.message });
    return;
  }

  if (typeof prompt !== "string" || !targetType || (!prompt.trim() && imageBlocks.length === 0)) {
    res.status(400).json({ error: "prompt and targetType required" });
    return;
  }

  if (req.ctx?.role === "user") {
    if (targetType === "orchestrator") {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    if (targetType === "project" && !req.ctx.projects.includes(targetName)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    if (targetType === "agent" && !req.ctx.agents.includes(targetName)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
  }

  let cwd: string;
  if (targetType === "agent") {
    const paths = getAgentPaths(targetName);
    if (!paths || !existsSync(paths.root)) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    cwd = paths.root;
  } else if (targetType === "project") {
    const projectPath = safeProjectPath(targetName);
    if (!projectPath || !existsSync(projectPath)) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    if (repoName) {
      const repoPath = resolveRepoPath(projectPath, repoName);
      if (!repoPath) {
        res.status(404).json({ error: "Repository not found" });
        return;
      }
      cwd = repoPath;
    } else {
      cwd = projectPath;
    }
  } else {
    cwd = config.orchestratorPath;
  }

  let finalPrompt = prompt;

  if (targetType === "orchestrator") {
    const settings = loadOrchestratorSettings();
    if (settings.prependPrompt) {
      finalPrompt = `${settings.prependPrompt}\n\n${prompt}`;
    }
  }

  const effectiveTargetName = targetName || "orchestrator";
  const username = req.ctx?.role === "admin" ? "admin" : req.ctx?.name;
  const userId = req.ctx?.role === "user" ? req.ctx.userId : undefined;
  const validModes = ["default", "acceptEdits", "bypassPermissions", "plan"];
  const requestedMode = typeof permissionMode === "string" && validModes.includes(permissionMode) ? (permissionMode as PermissionMode) : undefined;
  let selectedModel: string;
  let runtime: AgentRuntime;
  try {
    if (model !== undefined && (typeof model !== "string" || !model)) throw new Error("Modelo inválido");
    await refreshProviderCatalog();
    const resolved = resolveTargetModel(targetType, effectiveTargetName, model);
    selectedModel = resolved.selection;
    runtime = resolved.profile.runtime;
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) }); return;
  }
  if (skill !== undefined) {
    if (targetType !== "agent" || typeof skill !== "string" || !userInvocableSkill(effectiveTargetName, skill)) {
      res.status(400).json({ error: "Skill indisponível para este agente" }); return;
    }
    finalPrompt = `${runtime === "codex" ? "$" : "/"}${skill} ${finalPrompt}`;
  }
  let plugins: string[] | undefined;
  if (skillCreation !== undefined) {
    const sourceSessionId = (skillCreation as { sourceSessionId?: unknown } | null)?.sourceSessionId;
    if (targetType !== "agent" || skill !== undefined || !skillCreation || typeof skillCreation !== "object" || (sourceSessionId !== undefined && typeof sourceSessionId !== "string")) {
      res.status(400).json({ error: "Pedido de criação de skill inválido" }); return;
    }
    if (executionManager.isSessionBusy(targetType, effectiveTargetName, username)) {
      res.status(409).json({ error: "Este agente está com uma execução sua em andamento. Aguarde terminar ou interrompa antes de criar uma skill." }); return;
    }
    try {
      const plan = await planSkillCreation({ agentName: effectiveTargetName, agentRoot: cwd, runtime, request: prompt, sourceSessionId });
      finalPrompt = plan.prompt;
      plugins = plan.plugins;
    } catch (err) {
      if (!(err instanceof SkillCreationError)) throw err;
      res.status(err.status).json({ error: err.message }); return;
    }
  }
  const execBlocks = imageBlocks.length > 0 ? withText(imageBlocks, finalPrompt) : undefined;
  const automatic = req.ctx?.role === "user";
  const resolvedEffort = req.ctx?.role === "user"
    ? await automaticEffort(prompt, runtime, { targetType, targetName: effectiveTargetName, username: req.ctx.name })
    : typeof effort === "string" && EFFORTS.includes(effort as Effort) ? (effort as Effort) : undefined;
  const resolvedEffortAuto = resolvedEffort !== undefined && (automatic || effortAuto === true);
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
    skipSystemPrompt: skipSystemPrompt || false,
    skipIsolationInstruction: skipIsolationInstruction === true,
    effort: resolvedEffort,
    effortAuto: resolvedEffortAuto,
    model: selectedModel,
  };

  const targetActive = executionManager.isTargetActive(targetType, effectiveTargetName);
  const hasQueuedItems = commandQueue.getByTarget(targetType, effectiveTargetName).length > 0;

  if (forceQueue && !skillCreation && (targetActive || hasQueuedItems)) {
    const item = await commandQueue.enqueue({ ...queuePayload, imageBlocks });
    res.status(202).json({ queued: true, queueItem: { id: item.id, seqId: item.seqId } });
    return;
  }

  // A criação de skill sempre abre uma sessão nova: o skill-creator só é carregado quando a sessão nasce.
  if (skillCreation) executionManager.clearSessionId(targetType, effectiveTargetName, username ?? "admin");

  const id = executionManager.startExecution({
    ...queuePayload,
    rawPrompt: prompt,
    blocks: execBlocks,
    plugins,
    schedulerMode: targetType === "agent" && Boolean(schedulerMode),
  });

  res.status(201).json({ id });
});

executionsRouter.get("/queue", (_req, res) => {
  res.json(commandQueue.getAll().map(toQueueItemView));
});

executionsRouter.delete("/queue/:seqId", async (req, res) => {
  const seqId = parseInt(req.params.seqId, 10);
  if (Number.isNaN(seqId)) {
    res.status(400).json({ error: "Invalid seqId" });
    return;
  }

  const removed = await commandQueue.remove(seqId);
  if (!removed) {
    res.status(404).json({ error: "Queue item not found" });
    return;
  }

  res.json({ removed: true, item: removed });
});

executionsRouter.get("/target-status", (req, res) => {
  const active = filterExecutionsByAccess(executionManager.getActiveExecutions(), req.ctx);
  const recent = filterExecutionsByAccess(executionManager.getRecentExecutions(100), req.ctx);

  const statusMap: Record<string, { running: boolean; lastStatus: "completed" | "error" | "cancelled" | null }> = {};

  for (const exec of recent) {
    const key = `${exec.targetType}:${exec.targetName}`;
    statusMap[key] = {
      running: false,
      lastStatus: exec.status as "completed" | "error" | "cancelled",
    };
  }

  for (const exec of active) {
    const key = `${exec.targetType}:${exec.targetName}`;
    statusMap[key] = {
      running: true,
      lastStatus: statusMap[key]?.lastStatus ?? null,
    };
  }

  res.json(statusMap);
});

executionsRouter.get("/history/:targetType/:targetName", async (req, res) => {
  const { targetType, targetName } = req.params;
  const limit = Math.min(Math.max(1, parseInt(req.query.limit as string, 10) || 50), 500);

  if (req.ctx?.role === "user") {
    if (targetType === "project" && !req.ctx.projects.includes(targetName)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    if (targetType === "agent" && !req.ctx.agents.includes(targetName)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
  }

  const sessionId = req.query.sessionId as string | undefined;
  const search = req.query.search as string | undefined;
  const entries = await loadHistory(limit, targetType, targetName, sessionId || undefined, search || undefined);
  res.json(entries);
});

executionsRouter.get("/session-names", (_req, res) => {
  res.json(sessionNamesManager.getAllNames());
});

function reqUsername(req: Request): string {
  return req.ctx?.role === "admin" ? "admin" : (req.ctx as { name: string })?.name ?? "admin";
}

executionsRouter.get("/session/:targetType/:targetName", async (req, res) => {
  const { targetType, targetName } = req.params;
  const user = reqUsername(req);
  const allRefs = await loadSessionRefs(targetType, targetName);
  const { valid: sessionRefs, removed } = filterExistingSessions(allRefs);
  for (const staleId of removed) {
    sessionNamesManager.deleteName(staleId).catch(() => {});
  }

  const dbHistory = sessionRefs.map((s) => s.sessionId);
  let currentSessionId = executionManager.getLastSessionId(targetType, targetName, user);
  const currentModel = executionManager.getLastSessionModel(targetType, targetName, user);
  const currentRuntime = executionManager.getLastSessionRuntime(targetType, targetName, user);
  if (currentSessionId && !executionManager.isSessionActive(targetType, targetName, user) && !sessionFileExists(currentSessionId, currentRuntime ?? inferRuntimeFromModel(currentModel))) {
    executionManager.clearSessionId(targetType, targetName, user);
    currentSessionId = undefined;
  }
  if (currentSessionId && currentModel && !dbHistory.includes(currentSessionId)) {
    sessionRefs.unshift({
      sessionId: currentSessionId,
      model: currentModel,
      runtime: currentRuntime ?? inferRuntimeFromModel(currentModel),
    });
    dbHistory.unshift(currentSessionId);
  }
  const sessionId = currentSessionId && dbHistory.includes(currentSessionId) ? currentSessionId : null;
  const history = sessionId ? [sessionId, ...dbHistory.filter((s) => s !== sessionId)] : dbHistory;
  const names = sessionNamesManager.getNames([...new Set(history)]);
  const models = Object.fromEntries(sessionRefs.map((s) => [s.sessionId, s.model]));
  const runtimes = Object.fromEntries(sessionRefs.map((s) => [s.sessionId, s.runtime]));
  res.json({ sessionId, history, names, models, runtimes });
});

executionsRouter.put("/session/:targetType/:targetName", (req, res) => {
  const { targetType, targetName } = req.params;
  const { sessionId } = req.body;
  if (!sessionId || typeof sessionId !== "string") {
    res.status(400).json({ error: "sessionId required" });
    return;
  }
  executionManager.setActiveSessionId(targetType, targetName, reqUsername(req), sessionId);
  res.json({ ok: true });
});

executionsRouter.delete("/session/:targetType/:targetName", (req, res) => {
  const { targetType, targetName } = req.params;
  executionManager.clearSessionId(targetType, targetName, reqUsername(req));
  res.json({ ok: true });
});

executionsRouter.delete("/session-entry/:sessionId", async (req, res) => {
  const { sessionId } = req.params;
  if (!sessionId) {
    res.status(400).json({ error: "sessionId required" });
    return;
  }
  await sessionNamesManager.deleteName(sessionId);
  res.json({ ok: true });
});

executionsRouter.patch("/session/:targetType/:targetName/rename", async (req, res) => {
  const { sessionId, name } = req.body;
  if (!sessionId || typeof sessionId !== "string") {
    res.status(400).json({ error: "sessionId required" });
    return;
  }
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name required" });
    return;
  }
  await sessionNamesManager.setName(sessionId, name.trim());
  res.json({ ok: true });
});

executionsRouter.post("/:id/messages", async (req, res) => {
  const id = String(req.params.id);
  const execution = executionManager.getExecution(id);
  if (!canAccessExecution(req.ctx, execution)) {
    res.status(404).json({ error: "Execução não encontrada." });
    return;
  }
  if (!canDriveExecution(req.ctx, execution)) {
    res.status(403).json({ error: "Esta execução é de outro usuário. Aguarde ela terminar para enviar o seu comando." });
    return;
  }
  try {
    res.json(await sendToExecution(id, { text: req.body?.text, blocks: req.body?.blocks }));
  } catch (err) {
    if (!(err instanceof MessageBlocksError) && !(err instanceof ExecutionSendError)) throw err;
    res.status(err.status).json({ error: err.message });
  }
});

executionsRouter.post("/:id/stop", (req, res) => {
  const { id } = req.params;
  const cancelled = executionManager.cancelExecution(id);

  if (!cancelled) {
    res.status(404).json({ error: "Execution not found or already completed" });
    return;
  }

  res.json({ cancelled: true });
});

executionsRouter.post("/:id/answer", (req, res) => {
  const id = String(req.params.id);
  const { answer, toolUseId, answers } = req.body;

  if (typeof answer !== "string" || !answer.trim() || (toolUseId !== undefined && typeof toolUseId !== "string")) {
    res.status(400).json({ error: "answer (string) required" });
    return;
  }
  if (answers !== undefined && (!answers || typeof answers !== "object" || Array.isArray(answers) || Object.values(answers).some((value) => typeof value !== "string"))) {
    res.status(400).json({ error: "answers must map each question to a string" });
    return;
  }

  const pending = executionManager.getAllPendingQuestions().find((q) => q.execId === id);
  if (pending && !canDriveExecution(req.ctx, pending.info)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const newExecId = executionManager.submitAnswer(id, answer, toolUseId, answers);
  if (!newExecId) {
    res.status(404).json({ error: "No pending question for this execution" });
    return;
  }

  res.status(201).json({ id: newExecId });
});

executionsRouter.get("/pending-questions", (req, res) => {
  const questions = executionManager.getAllPendingQuestions()
    .filter(({ info }) => canDriveExecution(req.ctx, info));
  res.json(questions);
});
