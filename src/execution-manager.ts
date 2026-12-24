import { resolveTargetModel, sessionModelSettings } from "./target-model-settings.js";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { AgentDefinition, McpServerConfig, PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import type { AgentResult, PendingQuestion } from "./providers/types.js";
import type { AgentSession, Effort, MessageBlock, PendingPermission, PermissionDecision, UsageInfo, TaskEvent } from "./runtime/types.js";
import { createAgentSession } from "./runtime/create-session.js";
import { isUltracode } from "./claude/options.js";
import { resolveBypass, resolveStartPermissionMode } from "./claude/permission.js";
import { compactOutput, formatToolUse } from "./providers/format.js";
import { type HistoryEntry, appendHistory, loadHistory } from "./history.js";
import { buildAgentDefinitions } from "./agents/subagents.js";
import { buildContextFilesHint, buildEmailHint, buildInstructionsBlock, buildProjectSecretsHint, buildSecretsHint, contextFilesSignature } from "./agents/agent-context.js";
import { getAgentPaths } from "./agents/manager.js";
import { buildDriveFoldersHint, driveSessionSignature } from "./google-drive/service.js";
import { DRIVE_INPUT_DIR } from "./google-drive/paths.js";
import { buildIntegrationsHint, integrationSessionSignature } from "./integrations/service.js";
import { agentSkillsSignature, syncCodexSkillLinks } from "./agents/skills.js";
import { projectSecretsDir } from "./secrets-manager.js";
import { existingPromptAttachmentsDir } from "./prompt-attachments.js";
import { config } from "./config.js";
import { safeProjectPath } from "./session.js";
import { inferRuntimeFromModel, DEFAULT_PROJECT_MODEL } from "./models-discovery.js";
import { sessionNamesManager } from "./session-names-manager.js";
import { sessionFileExists } from "./session-validator.js";
import { query } from "./database.js";
import type { RowDataPacket } from "mysql2/promise";
import { isNativeAnthropic, type AgentRuntime, type LlmProfile } from "./providers/llm.js";
import { claudeAccounts, type ClaudeAccount, type ClaudeRateLimit } from "./claude/accounts.js";
import { effortForModel } from "./model-effort.js";
import { emailAccessFor } from "./email-mcp.js";
import { emailSettingsManager } from "./email-settings-manager.js";
import { requesterOf } from "./requester.js";
import { usersManager } from "./users-manager.js";
import { sessionBrain } from "./runtime/session-brain.js";

export type ExecutionSource = "telegram" | "web" | "schedule" | "pipeline";
export type ExecutionTargetType = "orchestrator" | "project" | "agent";
export type ExecutionStatus = "running" | "completed" | "error" | "cancelled";

export type { PendingQuestion } from "./providers/types.js";

export interface ExecutionInfo {
  id: string;
  source: ExecutionSource;
  targetType: ExecutionTargetType;
  targetName: string;
  agentName?: string;
  model?: string;
  runtime: AgentRuntime;
  slashCommands?: string[];
  providerId?: string;
  modelSelection?: string;
  claudeAccountId?: string;
  username?: string;
  userId?: string;
  prompt: string;
  cwd: string;
  status: ExecutionStatus;
  startedAt: Date;
  completedAt: Date | null;
  output: string;
  result: AgentResult | null;
  error: string | null;
  pendingQuestion: PendingQuestion | null;
  planMode: boolean;
  resumeSessionId?: string | null;
  streamOffset: number;
  effort?: Effort;
  effortAuto?: boolean;
}

export interface StartExecutionOpts {
  taskMode?: "commit-push";
  source: ExecutionSource;
  targetType: ExecutionTargetType;
  targetName: string;
  prompt: string;
  rawPrompt?: string;
  cwd: string;
  resumeSessionId?: string | null;
  noResume?: boolean;
  timeoutMs?: number;
  model?: string;
  planMode?: boolean;
  agentName?: string;
  username?: string;
  userId?: string;
  skipSystemPrompt?: boolean;
  skipIsolationInstruction?: boolean;
  blocks?: MessageBlock[];
  effort?: Effort;
  effortAuto?: boolean;
  autoApprove?: boolean;
  permissionMode?: PermissionMode;
  schedulerMode?: boolean;
  skills?: string[];
  // Plugins locais do Claude Code, carregados só quando a sessão é criada.
  plugins?: string[];
  extraMcpServers?: Record<string, McpServerConfig>;
  // Continuações internas de um trabalho já em curso (retry de resume, resposta de pergunta)
  // podem iniciar mesmo com o dreno de restart ativo — são a mesma execução lógica.
  continueDuringDrain?: boolean;
  // Contas do pool que já atingiram o limite nesta execução lógica.
  excludeClaudeAccounts?: string[];
}

const MAX_RECENT = 100;
const MAX_STREAM_OUTPUT = 1024 * 1024;
const MAX_SESSION_HISTORY = 10;
const MAX_PERSISTED_OUTPUT = 50_000;
const MAX_MEMORY_OUTPUT = 200_000;
const DEFAULT_MODEL = DEFAULT_PROJECT_MODEL;

function buildHistoryEntry(info: ExecutionInfo, overrides?: Partial<Pick<HistoryEntry, "costUsd" | "totalTokens" | "durationMs">>): HistoryEntry {
  const durationMs = overrides?.durationMs
    ?? (info.completedAt ? info.completedAt.getTime() - info.startedAt.getTime() : 0);
  const output = compactOutput(info.output, MAX_PERSISTED_OUTPUT);
  return {
    id: info.id,
    prompt: info.prompt,
    targetType: info.targetType,
    targetName: info.targetName,
    agentName: info.agentName || undefined,
    model: info.model || undefined,
    runtime: info.runtime,
    status: info.status,
    startedAt: info.startedAt.toISOString(),
    completedAt: info.completedAt?.toISOString() ?? null,
    costUsd: overrides?.costUsd ?? 0,
    totalTokens: overrides?.totalTokens ?? 0,
    durationMs,
    source: info.source,
    output: output || undefined,
    error: info.error,
    sessionId: info.result?.sessionId || undefined,
    planMode: info.planMode || undefined,
    username: info.username || undefined,
    userId: info.userId || undefined,
    effort: info.effort,
    effortAuto: info.effortAuto || undefined,
  };
}

interface ActiveEntry {
  info: ExecutionInfo;
  session: AgentSession;
  opts: StartExecutionOpts;
  sessionKey: string;
  detach?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  timeoutDeadline?: number;
  timeoutRemainingMs?: number;
  timedOut?: boolean;
  userInterrupted?: boolean;
  toolUsed?: boolean;
}

export class ExecutionManager extends EventEmitter {
  private sessionIsolation = new Map<string, boolean>();
  private sessionDirectories = new Map<string, string>();
  private sessionKnowledge = new Map<string, string>();
  private sessionProfiles = new Map<string, string>();
  private sessionAccounts = new Map<string, string | null>();
  private sessionDedicatedAccounts = new Map<string, boolean>();
  private active = new Map<string, ActiveEntry>();
  private draining = false;
  private recent: ExecutionInfo[] = [];
  private pendingQuestions = new Map<string, { info: ExecutionInfo; opts: StartExecutionOpts }>();
  private sessions = new Map<string, AgentSession>();
  private retiredSessions = new Set<AgentSession>();
  private sessionGen = new Map<string, number>();
  private llmConfigGen = 0;

  private lastSessionMap = new Map<string, string>();
  private lastSessionModelMap = new Map<string, string>();
  private lastSessionRuntimeMap = new Map<string, AgentRuntime>();
  private sessionHistoryMap = new Map<string, string[]>();

  constructor() {
    super();
    this.setMaxListeners(50);
  }

  private targetKey(targetType: string, targetName: string): string {
    return `${targetType}:${targetName}`;
  }

  private userTargetKey(targetType: string, targetName: string, username?: string): string {
    return `${targetType}:${targetName}:${username ?? "admin"}`;
  }

  getLastSessionId(targetType: string, targetName: string, username?: string): string | undefined {
    return this.lastSessionMap.get(this.userTargetKey(targetType, targetName, username));
  }

  getLastSessionModel(targetType: string, targetName: string, username?: string): string | undefined {
    return this.lastSessionModelMap.get(this.userTargetKey(targetType, targetName, username));
  }

  getLastSessionRuntime(targetType: string, targetName: string, username?: string): AgentRuntime | undefined {
    return this.lastSessionRuntimeMap.get(this.userTargetKey(targetType, targetName, username));
  }

  setActiveSessionId(targetType: string, targetName: string, username: string, sessionId: string): void {
    this.lastSessionMap.set(this.userTargetKey(targetType, targetName, username), sessionId);
  }

  isSessionActive(targetType: string, targetName: string, username?: string): boolean {
    return this.sessions.has(this.userTargetKey(targetType, targetName, username));
  }

  hasSession(targetType: string, targetName: string, username: string, sessionId: string): boolean {
    return this.getLastSessionId(targetType, targetName, username) === sessionId
      || (this.sessionHistoryMap.get(this.targetKey(targetType, targetName))?.includes(sessionId) ?? false);
  }

  isSessionBusy(targetType: string, targetName: string, username?: string): boolean {
    const key = this.userTargetKey(targetType, targetName, username);
    for (const entry of this.active.values()) {
      if (entry.sessionKey === key) return true;
    }
    return false;
  }

  clearSessionId(targetType: string, targetName: string, username: string): void {
    const key = this.userTargetKey(targetType, targetName, username);
    this.lastSessionMap.delete(key);
    this.lastSessionModelMap.delete(key);
    this.lastSessionRuntimeMap.delete(key);
    const session = this.sessions.get(key);
    if (session) {
      this.retireSession(session);
      this.sessions.delete(key);
    }
  }

  async restoreLastSessions(): Promise<void> {
    const rows = await query<(RowDataPacket & {
      target_type: string; target_name: string; username: string; session_id: string; model: string | null; runtime: string | null;
    })[]>(
      `SELECT target_type, target_name, username, session_id, model, runtime
       FROM (
         SELECT target_type, target_name, COALESCE(username, 'admin') AS username, session_id, model, runtime,
                ROW_NUMBER() OVER (PARTITION BY target_type, target_name, COALESCE(username, 'admin') ORDER BY started_at DESC) AS rn
         FROM execution_history
         WHERE session_id IS NOT NULL AND status = 'completed'
       ) sub
       WHERE rn = 1`,
    );

    for (const row of rows) {
      const key = this.userTargetKey(row.target_type, row.target_name, row.username);
      this.lastSessionMap.set(key, row.session_id);
      this.lastSessionModelMap.set(key, row.model ?? DEFAULT_MODEL);
      this.lastSessionRuntimeMap.set(key, row.runtime === "codex" || row.runtime === "claude" ? row.runtime : inferRuntimeFromModel(row.model));
    }
  }

  private pushSessionHistory(targetType: string, targetName: string, sessionId: string): void {
    const key = this.targetKey(targetType, targetName);
    const list = this.sessionHistoryMap.get(key) ?? [];
    const filtered = list.filter((s) => s !== sessionId);
    filtered.unshift(sessionId);
    this.sessionHistoryMap.set(key, filtered.slice(0, MAX_SESSION_HISTORY));
  }

  private agentsMdPath(opts: StartExecutionOpts): string | null {
    if (opts.targetType === "orchestrator") return resolve(config.orchestratorPath, "AGENTS.md");
    if (opts.targetType !== "agent") return null;
    const paths = getAgentPaths(opts.targetName);
    return paths ? resolve(paths.root, "AGENTS.md") : null;
  }

  // Codex carrega o AGENTS.md do cwd nativamente; o Claude Agent SDK só carrega CLAUDE.md.
  private buildKnowledge(opts: StartExecutionOpts, profile: LlmProfile): string {
    if (opts.skipSystemPrompt) return "";
    const agentsMdPath = this.agentsMdPath(opts);
    if (!agentsMdPath) return "";
    let knowledge = profile.runtime === "claude"
      ? buildInstructionsBlock(agentsMdPath)
      : `\n[SYSTEM: Before executing, read your AGENTS.md for your role and instructions.]`;
    if (opts.targetType === "orchestrator" && profile.runtime === "claude") {
      knowledge += `\n[SYSTEM: To delegate a task to another agent, invoke it as a subagent via the Agent tool (the available agents are exposed automatically).]`;
    }
    if (opts.targetType === "agent") knowledge += buildContextFilesHint(opts.targetName);
    return knowledge;
  }

  // Barato o bastante para rodar a cada mensagem: só muda quando a sessão precisa ser recriada
  // (instruções editadas, arquivos de contexto adicionados/removidos, pastas do Drive conectadas).
  private knowledgeSignature(opts: StartExecutionOpts, profile: LlmProfile): string {
    const parts: string[] = [profile.runtime];
    const agentsMdPath = opts.skipSystemPrompt ? null : this.agentsMdPath(opts);
    if (agentsMdPath && existsSync(agentsMdPath)) {
      const info = statSync(agentsMdPath);
      parts.push(`${info.mtimeMs}:${info.size}`);
    }
    if (opts.targetType === "agent" && !opts.skipSystemPrompt) parts.push(contextFilesSignature(opts.targetName));
    if (opts.targetType === "agent") {
      syncCodexSkillLinks(opts.targetName);
      parts.push(integrationSessionSignature(opts.targetName), agentSkillsSignature(opts.targetName));
    }
    if (opts.targetType === "agent" || opts.targetType === "project") {
      parts.push(driveSessionSignature({ type: opts.targetType, name: opts.targetName }));
    }
    if (opts.targetType === "agent" || opts.targetType === "orchestrator") {
      parts.push(emailSettingsManager.accessSignature(requesterOf(opts.username, opts.userId)));
      const brain = sessionBrain({ target: { targetType: opts.targetType, targetName: opts.targetName }, username: opts.username, userId: opts.userId });
      parts.push(`brain:${brain?.owner ?? "-"}`);
    }
    return parts.join("\n");
  }

  private buildSystemSuffix(opts: StartExecutionOpts, knowledge: string): string {
    if (opts.skipSystemPrompt) return "";
    let suffix = knowledge;
    if (opts.targetType === "agent") {
      suffix += buildSecretsHint(opts.targetName);
      suffix += buildDriveFoldersHint({ type: "agent", name: opts.targetName });
      suffix += buildIntegrationsHint(opts.targetName);
    }
    if (opts.targetType === "project") {
      const projectPath = safeProjectPath(opts.targetName);
      if (projectPath) {
        suffix += buildProjectSecretsHint(opts.targetName);
        suffix += buildDriveFoldersHint({ type: "project", name: opts.targetName });
        const projectInputDir = resolve(projectPath, ".input");
        if (existsSync(projectInputDir)) {
          try {
            const files = readdirSync(projectInputDir).filter((f) => !f.startsWith(".") && f !== DRIVE_INPUT_DIR);
            if (files.length > 0) {
              suffix += `\n[SYSTEM: You have ${files.length} reference file(s) in ${projectInputDir}/. Check them if relevant to your task.]`;
            }
          } catch { }
        }
        const projectOutputDir = resolve(projectPath, ".output");
        mkdirSync(projectOutputDir, { recursive: true });
        suffix += `\n[SYSTEM: Artifacts that should NOT be committed to git (logs, test output, reports, screenshots, generated files, etc.) must be saved under ${projectOutputDir}/. Code changes belong in the repository; everything else goes there.]`;
      }
    }
    if (opts.targetType === "agent" || opts.targetType === "orchestrator") {
      suffix += buildEmailHint(emailAccessFor(requesterOf(opts.username, opts.userId), opts.cwd, this.buildAdditionalDirectories(opts)));
    }
    if (opts.schedulerMode && opts.targetType === "agent") {
      suffix += `\n[SYSTEM: MODO AGENDAMENTO ATIVO. Quando o usuário pedir uma tarefa recorrente ou para rodar em determinado horário, NÃO edite crontab nem arquivos manualmente: use a tool mcp__scheduler__schedule_task (passe a expressão cron, uma descrição legível do horário, o que a tarefa faz e o prompt completo a ser executado). Use mcp__scheduler__list_schedules e mcp__scheduler__remove_schedule para consultar/remover. Sempre confirme ao usuário o que foi agendado.]`;
    }
    return suffix;
  }

  private buildAdditionalDirectories(opts: StartExecutionOpts): string[] | undefined {
    const dirs: string[] = [];
    const attachmentsDir = existingPromptAttachmentsDir(opts.targetType, opts.targetName, opts.username ?? "admin");
    if (attachmentsDir) dirs.push(attachmentsDir);
    if (opts.targetType === "project" && safeProjectPath(opts.targetName)) {
      const secretsDir = projectSecretsDir(opts.targetName);
      if (existsSync(secretsDir)) dirs.push(secretsDir);
    }
    return dirs.length > 0 ? dirs : undefined;
  }

  // Só o orquestrador (runtime claude) delega a subagentes; agentes executam isolados.
  private buildSubagents(opts: StartExecutionOpts, profile: LlmProfile): Record<string, AgentDefinition> | undefined {
    if (opts.targetType === "orchestrator" && profile.runtime === "claude") return buildAgentDefinitions();
    return undefined;
  }

  private getOrCreateSession(opts: StartExecutionOpts, sessionKey: string, resumeId: string | undefined, model: string, profile: LlmProfile, claudeAccount: ClaudeAccount | null): { session: AgentSession; isNew: boolean } {
    const existing = this.sessions.get(sessionKey);
    const skipIsolationInstruction = opts.skipIsolationInstruction === true && opts.username === "admin";
    const isolationChanged = (this.sessionIsolation.get(sessionKey) ?? false) !== skipIsolationInstruction;
    const additionalDirectories = this.buildAdditionalDirectories(opts);
    const directoriesKey = (additionalDirectories ?? []).join("\n");
    const directoriesChanged = (this.sessionDirectories.get(sessionKey) ?? "") !== directoriesKey;
    const knowledgeKey = this.knowledgeSignature(opts, profile);
    const knowledgeChanged = (this.sessionKnowledge.get(sessionKey) ?? "") !== knowledgeKey;
    if (existing) {
      const planChanged = Boolean(opts.planMode) !== existing.planMode;
      const agentChanged = (opts.agentName ?? "") !== (existing.agentName ?? "");
      const schedulerChanged = Boolean(opts.schedulerMode) !== existing.schedulerMode;
      const resumeChanged = Boolean(resumeId) && resumeId !== existing.getSessionId();
      const llmChanged = this.sessionGen.get(sessionKey) !== this.llmConfigGen;
      const modelChanged = model !== existing.getRequestedModel() || this.sessionProfiles.get(sessionKey) !== profile.id;
      const accountChanged = (this.sessionAccounts.get(sessionKey) ?? null) !== (claudeAccount?.id ?? null)
        || (this.sessionDedicatedAccounts.get(sessionKey) ?? false) !== (claudeAccount !== null && claudeAccount.mode !== "pool");
      // Per-call MCP servers/skills (ex.: pipeline) só se aplicam na criação da sessão; se um caller
      // não-agent traz extraMcpServers, recria para não herdar o MCP/skill da etapa anterior.
      const mcpChanged = opts.targetType !== "agent" && opts.extraMcpServers !== undefined;
      if (!opts.taskMode && existing.isAlive() && !planChanged && !agentChanged && !schedulerChanged && !resumeChanged && !llmChanged && !modelChanged && !accountChanged && !mcpChanged && !isolationChanged && !directoriesChanged && !knowledgeChanged) {
        return { session: existing, isNew: false };
      }
      this.retireSession(existing);
      this.sessions.delete(sessionKey);
    }

    const bypass = resolveBypass(opts);
    const session = createAgentSession({
      taskMode: opts.taskMode,
      profile,
      claudeAccount: claudeAccount ? { configDir: claudeAccounts.prepareConfigDir(claudeAccount), dedicated: claudeAccount.mode !== "pool" } : undefined,
      cwd: opts.cwd,
      model,
      target: { targetType: opts.targetType, targetName: opts.targetName },
      username: opts.username,
      userId: opts.userId,
      agentName: opts.agentName,
      planMode: opts.planMode,
      permissionMode: opts.permissionMode,
      bypassPermissions: bypass,
      resumeSessionId: resumeId ?? null,
      effort: opts.effort,
      systemAppend: this.buildSystemSuffix(opts, this.buildKnowledge(opts, profile)),
      additionalDirectories,
      skipIsolationInstruction,
      subagents: this.buildSubagents(opts, profile),
      extraMcpServers: opts.extraMcpServers,
      skills: opts.skills,
      plugins: opts.plugins,
      schedulerMode: opts.schedulerMode,
      permissionTimeoutMs: config.permissionTimeoutMs,
      inactivityTimeoutMs: config.sessionInactivityTimeoutMs,
      pendingTasksGraceMs: config.pendingTasksGraceMs,
    });
    this.sessions.set(sessionKey, session);
    this.sessionProfiles.set(sessionKey, profile.id);
    this.sessionAccounts.set(sessionKey, claudeAccount?.id ?? null);
    this.sessionDedicatedAccounts.set(sessionKey, claudeAccount !== null && claudeAccount.mode !== "pool");
    this.sessionIsolation.set(sessionKey, skipIsolationInstruction);
    this.sessionDirectories.set(sessionKey, directoriesKey);
    this.sessionKnowledge.set(sessionKey, knowledgeKey);
    this.sessionGen.set(sessionKey, this.llmConfigGen);
    return { session, isNew: true };
  }

  private dropSession(sessionKey: string): void {
    const session = this.sessions.get(sessionKey);
    if (session) {
      this.retireSession(session);
      this.sessions.delete(sessionKey);
    }
  }

  private sessionHasActive(session: AgentSession): boolean {
    for (const entry of this.active.values()) {
      if (entry.session === session) return true;
    }
    return false;
  }

  // Sessões com execução ativa nunca são encerradas na hora — abortar o runner mataria
  // a execução em andamento ("process aborted by user"). O encerramento fica adiado
  // para o finalize da última execução que ainda usa a sessão.
  private retireSession(session: AgentSession): void {
    if (this.sessionHasActive(session)) {
      this.retiredSessions.add(session);
    } else {
      session.end();
    }
  }

  invalidateLlmSessions(): void {
    this.llmConfigGen++;
  }

  releaseClaudeAccount(accountId: string): void {
    for (const [sessionKey, boundAccount] of this.sessionAccounts) {
      if (boundAccount !== accountId) continue;
      this.dropSession(sessionKey);
      this.sessionAccounts.delete(sessionKey);
      this.sessionDedicatedAccounts.delete(sessionKey);
    }
  }

  // Só o perfil Anthropic nativo usa conta Claude; uma sessão viva mantém a sua conta enquanto
  // ela seguir elegível, preservando o processo e o cache de prompt.
  private selectClaudeAccount(opts: StartExecutionOpts, profile: LlmProfile, sessionKey: string): ClaudeAccount | null {
    if (opts.taskMode || !isNativeAnthropic(profile)) return null;
    const preferredId = this.sessions.get(sessionKey)?.isAlive() ? this.sessionAccounts.get(sessionKey) ?? undefined : undefined;
    return claudeAccounts.resolveForSession(
      { type: opts.targetType, name: opts.targetName },
      { profile, preferredId, exclude: opts.excludeClaudeAccounts, personalOwner: this.personalAccountOwner(opts) },
    );
  }

  // A conta pessoal vale quando o próprio usuário (ou um agendamento dele) roda um agente a que tem acesso.
  private personalAccountOwner(opts: StartExecutionOpts): string | undefined {
    if (opts.targetType !== "agent" || !opts.userId) return undefined;
    return usersManager.get(opts.userId)?.agents.includes(opts.targetName) ? opts.userId : undefined;
  }

  // Trava de restart: com o dreno ativo nenhuma execução nova inicia (rotas/fila/pipeline
  // retêm ou rejeitam trabalho novo), então o conjunto ativo só esvazia — o restartService
  // pode reiniciar com segurança quando getActiveExecutions() chegar a zero.
  beginDrain(): void {
    if (this.draining) return;
    this.draining = true;
    console.log("[execution-manager] Dreno ativo: novas execuções bloqueadas (restart pendente)");
  }

  isDraining(): boolean {
    return this.draining;
  }

  startExecution(requested: StartExecutionOpts): string {
    if (this.draining && !requested.continueDuringDrain) {
      throw new Error("Serviço em reinício para atualização — novas execuções estão bloqueadas. Tente novamente em instantes.");
    }
    const id = randomUUID();
    const { profile, model, selection } = resolveTargetModel(requested.targetType, requested.targetName, requested.model);
    const opts: StartExecutionOpts = { ...requested, effort: effortForModel(model, requested.effort) };
    const sessionKey = this.userTargetKey(opts.targetType, opts.targetName, opts.username);
    const claudeAccount = this.selectClaudeAccount(opts, profile, sessionKey);
    const info: ExecutionInfo = {
      id,
      source: opts.source,
      targetType: opts.targetType,
      targetName: opts.targetName,
      agentName: opts.agentName,
      model,
      runtime: profile.runtime,
      providerId: profile.id,
      modelSelection: selection,
      claudeAccountId: claudeAccount?.id,
      username: opts.username,
      userId: opts.userId,
      prompt: opts.prompt,
      cwd: opts.cwd,
      status: "running",
      startedAt: new Date(),
      completedAt: null,
      output: "",
      result: null,
      error: null,
      pendingQuestion: null,
      planMode: opts.planMode ?? false,
      resumeSessionId: null,
      streamOffset: 0,
      effort: opts.effort,
      effortAuto: opts.effort ? opts.effortAuto === true : undefined,
    };

    let resumeId = opts.noResume
      ? undefined
      : opts.resumeSessionId === null
        ? undefined
        : (opts.resumeSessionId ?? this.getLastSessionId(opts.targetType, opts.targetName, opts.username));

    const previousRuntime = this.lastSessionRuntimeMap.get(sessionKey);
    const previousProfile = resumeId ? sessionModelSettings.get(resumeId)?.split("::")[0] : this.sessionProfiles.get(sessionKey);
    if (previousProfile ? previousProfile !== encodeURIComponent(profile.id) : previousRuntime && previousRuntime !== profile.runtime) {
      resumeId = undefined;
    }

    // Transcript que não existe no runtime ativo (ex.: sessão criada em outro runtime) não é
    // retomado: evita um turno inteiro falhando só para cair na retentativa sem resume.
    if (resumeId && !this.isSessionActive(opts.targetType, opts.targetName, opts.username) && !sessionFileExists(resumeId, profile.runtime)) {
      console.log(`[execution] Resume session ${resumeId} not found on disk for ${opts.targetType}:${opts.targetName}, starting fresh`);
      this.lastSessionMap.delete(sessionKey);
      this.lastSessionModelMap.delete(sessionKey);
      this.lastSessionRuntimeMap.delete(sessionKey);
      resumeId = undefined;
    }

    info.resumeSessionId = resumeId ?? null;

    const { session, isNew } = this.getOrCreateSession(opts, sessionKey, resumeId, model, profile, claudeAccount);

    const entry: ActiveEntry = { info, session, opts, sessionKey };
    this.active.set(id, entry);
    if (claudeAccount) claudeAccounts.beginUse(claudeAccount.id);

    this.wireSession(entry);

    const timeout = opts.timeoutMs ?? config.agentTimeoutMs;
    if (timeout > 0) {
      entry.timeoutDeadline = Date.now() + timeout;
      entry.timer = setTimeout(() => {
        entry.timedOut = true;
        entry.session.interrupt().catch(() => {});
      }, timeout);
    }

    const dispatch = async () => {
      // Ultracode also needs workflow flags; reused sessions receive effort updates here.
      if (opts.effort && (!isNew || isUltracode(opts.effort))) {
        await session.setEffort(opts.effort).catch(() => {});
      }

      // Sessão reaproveitada mantém o modo da execução anterior; o modo pedido agora tem que valer.
      if (!isNew) {
        const requestedMode = resolveStartPermissionMode(opts);
        if (requestedMode !== session.getPermissionMode()) {
          await session.setPermissionMode(requestedMode).catch(() => {});
        }
      }

      session.sendUserMessage(opts.blocks ?? opts.prompt, opts.rawPrompt);
      const result = await session.waitForResult();
      if (entry.timedOut) {
        result.isError = true;
        result.errorMessages = [`Timeout após ${Math.round(timeout / 60000)} min.`];
      }
      this.handleResult(entry, result);
    };

    this.emit("start", id, info);
    dispatch().catch((err) => {
      this.handleFailure(entry, err instanceof Error ? err.message : String(err));
    });

    return id;
  }

  private wireSession(entry: ActiveEntry): void {
    const { info, session } = entry;
    let compactAt = MAX_STREAM_OUTPUT;
    const appendOutput = (text: string) => {
      info.output += text;
      if (info.output.length <= compactAt) return;
      info.output = compactOutput(info.output, MAX_STREAM_OUTPUT / 2);
      compactAt = Math.max(MAX_STREAM_OUTPUT, info.output.length + MAX_STREAM_OUTPUT / 2);
    };

    const onChunk = (chunk: string) => {
      const offset = info.streamOffset;
      info.streamOffset += chunk.length;
      appendOutput(chunk);
      this.emit("output", info.id, chunk, offset);
    };
    const onThinking = (chunk: string) => this.emit("thinking", info.id, chunk);
    const onToolUse = (name: string, toolInput: Record<string, unknown>) => {
      entry.toolUsed = true;
      const formatted = formatToolUse(name, toolInput);
      const offset = info.streamOffset;
      info.streamOffset += formatted.length;
      appendOutput(formatted);
      this.emit("output", info.id, formatted, offset);
      this.emit("tool", info.id, name, toolInput, name);
    };
    const onSessionId = (sessionId: string, model: string) => {
      info.model = model || info.model;
      if (info.modelSelection) sessionModelSettings.set(sessionId, info.modelSelection);
      const key = entry.sessionKey;
      this.lastSessionMap.set(key, sessionId);
      this.lastSessionModelMap.set(key, info.model ?? DEFAULT_MODEL);
      this.lastSessionRuntimeMap.set(key, info.runtime);
      this.pushSessionHistory(info.targetType, info.targetName, sessionId);
      if (!sessionNamesManager.getName(sessionId)) {
        sessionNamesManager.getNextAutoName(info.username).then((name) => sessionNamesManager.setName(sessionId, name));
      }
    };
    const onPermission = (p: PendingPermission) => this.emit("permission", info.id, p.reqId, p.toolName, p.input);
    const taskErrors = new Set<string>();
    const onTask = (payload: TaskEvent) => {
      this.emit("task", info.id, payload);
      const detail = payload.error || (payload.status === "failed" ? payload.summary : undefined);
      const key = `${payload.taskId}:${detail}`;
      if (detail && !taskErrors.has(key)) {
        taskErrors.add(key);
        onChunk(`\n[Subagente ${payload.description || payload.taskId}] ${detail}\n`);
      }
    };
    const onUsage = (u: UsageInfo) => this.emit("usage", info.id, u.costUsd, u.tokens, u.contextPct);
    const onRateLimit = (rateLimit: ClaudeRateLimit) => {
      if (info.claudeAccountId) claudeAccounts.recordRateLimit(info.claudeAccountId, rateLimit);
    };
    const onCompact = (trigger: string) => this.emit("compact", info.id, trigger);
    const onCheckpoint = (uuid: string) => this.emit("checkpoint", info.id, uuid);
    const onMode = (mode: PermissionMode) => this.emit("mode", info.id, mode);
    const onSlash = (commands: string[]) => {
      info.slashCommands = commands;
      this.emit("slash-commands", info.id, commands);
    };
    const onMcp = (servers: { name: string; status: string }[]) => this.emit("mcp-status", info.id, servers);
    const onQuestion = (question: PendingQuestion) => {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
        entry.timeoutRemainingMs = Math.max(1, (entry.timeoutDeadline ?? Date.now()) - Date.now());
      }
      info.pendingQuestion = question;
      this.pendingQuestions.set(info.id, { info, opts: entry.opts });
      this.emit("question", info.id, info);
    };
    const onQuestionResolved = (questionId: string) => {
      if (info.pendingQuestion?.toolUseId !== questionId) return;
      this.pendingQuestions.delete(info.id);
      info.pendingQuestion = null;
      this.emit("question:answered", info.id, info, questionId);
      if (info.status === "running" && entry.timeoutRemainingMs !== undefined) {
        entry.timeoutDeadline = Date.now() + entry.timeoutRemainingMs;
        entry.timer = setTimeout(() => {
          entry.timedOut = true;
          entry.session.interrupt().catch(() => {});
        }, entry.timeoutRemainingMs);
        entry.timeoutRemainingMs = undefined;
      }
    };

    session.on("chunk", onChunk);
    session.on("thinking", onThinking);
    session.on("toolUse", onToolUse);
    session.on("sessionId", onSessionId);
    session.on("permission", onPermission);
    session.on("task", onTask);
    session.on("usage", onUsage);
    session.on("rateLimit", onRateLimit);
    session.on("compact", onCompact);
    session.on("checkpoint", onCheckpoint);
    session.on("mode", onMode);
    session.on("slashCommands", onSlash);
    session.on("mcpStatus", onMcp);
    session.on("question", onQuestion);
    session.on("questionResolved", onQuestionResolved);

    entry.detach = () => {
      session.off("chunk", onChunk);
      session.off("thinking", onThinking);
      session.off("toolUse", onToolUse);
      session.off("sessionId", onSessionId);
      session.off("permission", onPermission);
      session.off("task", onTask);
      session.off("usage", onUsage);
      session.off("rateLimit", onRateLimit);
      session.off("compact", onCompact);
      session.off("checkpoint", onCheckpoint);
      session.off("mode", onMode);
      session.off("slashCommands", onSlash);
      session.off("mcpStatus", onMcp);
      session.off("question", onQuestion);
      session.off("questionResolved", onQuestionResolved);
    };
  }

  private handleResult(entry: ActiveEntry, result: AgentResult): void {
    const { info, opts } = entry;
    if (info.status === "cancelled") return;
    if (!info.output) info.output = result.output;

    const resumeId = info.resumeSessionId ?? undefined;

    if (result.isError && resumeId) {
      const isSessionNotFound = result.errorMessages.some(
        (m) => m.includes("No conversation found") || m.includes("not a UUID") || m.includes("no rollout found") || m.includes("session not found"),
      );
      if (isSessionNotFound) {
        console.log(`[execution] Resume session ${resumeId} not found for ${opts.targetType}:${opts.targetName}, retrying without resume`);
        const key = entry.sessionKey;
        this.lastSessionMap.delete(key);
        this.lastSessionModelMap.delete(key);
        this.lastSessionRuntimeMap.delete(key);
        this.dropSession(key);
        this.finalize(entry);

        info.status = "error";
        info.completedAt = new Date();
        info.error = "Session not found, retrying...";
        info.result = result;
        this.emit("error", info.id, info, info.error);

        this.startExecution({ ...opts, resumeSessionId: null, noResume: true, continueDuringDrain: true });
        return;
      }
    }

    if (result.isError && result.limitReached && !entry.userInterrupted && !entry.timedOut && this.retryOnAnotherPoolAccount(entry, result)) return;

    if (result.isError) {
      const cancelled = Boolean(entry.userInterrupted);
      info.status = cancelled ? "cancelled" : "error";
      info.completedAt = new Date();
      info.error = cancelled ? "Cancelado pelo usuário." : (result.errorMessages.join("; ") || result.output || "Unknown error");
      info.result = result;
      if (cancelled && result.sessionId) {
        this.lastSessionMap.set(entry.sessionKey, result.sessionId);
        this.lastSessionModelMap.set(entry.sessionKey, info.model ?? DEFAULT_MODEL);
        this.lastSessionRuntimeMap.set(entry.sessionKey, info.runtime);
        this.pushSessionHistory(opts.targetType, opts.targetName, result.sessionId);
      }
      this.finalize(entry);
      if (cancelled) {
        this.emit("cancel", info.id, info);
      } else {
        this.emit("error", info.id, info, info.error);
      }
      appendHistory(buildHistoryEntry(info, { costUsd: result.costUsd, totalTokens: result.totalTokens, durationMs: result.durationMs }));
      return;
    }

    info.completedAt = new Date();
    info.result = result;

    if (result.sessionId) {
      const key = entry.sessionKey;
      this.lastSessionMap.set(key, result.sessionId);
      this.lastSessionModelMap.set(key, info.model ?? DEFAULT_MODEL);
      this.lastSessionRuntimeMap.set(key, info.runtime);
      this.pushSessionHistory(opts.targetType, opts.targetName, result.sessionId);
      if (!sessionNamesManager.getName(result.sessionId)) {
        sessionNamesManager.getNextAutoName(opts.username).then((name) => sessionNamesManager.setName(result.sessionId, name));
      }
    }

    const askDenial = result.permissionDenials.find((d) => d.tool_name === "AskUserQuestion");

    if (askDenial && !info.pendingQuestion) {
      info.pendingQuestion = { toolUseId: askDenial.tool_use_id, questions: askDenial.tool_input.questions };
      this.pendingQuestions.set(info.id, { info, opts });
    }
    info.status = "completed";
    this.finalize(entry);
    this.emit("complete", info.id, info);
    if (info.pendingQuestion) this.emit("question", info.id, info);

    appendHistory(buildHistoryEntry(info, { costUsd: result.costUsd, totalTokens: result.totalTokens, durationMs: result.durationMs }));
  }

  // Conta do pool no limite antes de qualquer ferramenta rodar: a mesma mensagem segue numa conta
  // livre do pool, retomando a conversa pelo histórico de sessões compartilhado entre as contas.
  private retryOnAnotherPoolAccount(entry: ActiveEntry, result: AgentResult): boolean {
    const { info, opts } = entry;
    const accountId = info.claudeAccountId;
    if (!accountId || entry.toolUsed || !claudeAccounts.isPoolAccount(accountId)) return false;
    const exclude = [...(opts.excludeClaudeAccounts ?? []), accountId];
    if (!claudeAccounts.hasOpenPoolAccount(exclude)) return false;

    const label = claudeAccounts.get(accountId)?.label ?? accountId;
    console.log(`[execution] Conta Claude "${label}" no limite de uso em ${opts.targetType}:${opts.targetName}; repetindo em outra conta do pool`);
    this.dropSession(entry.sessionKey);
    this.finalize(entry);
    info.status = "error";
    info.completedAt = new Date();
    info.error = `A conta Claude "${label}" atingiu o limite de uso. Repetindo em outra conta do pool...`;
    info.result = result;
    this.emit("error", info.id, info, info.error);

    try {
      this.startExecution({ ...opts, model: info.modelSelection ?? opts.model, excludeClaudeAccounts: exclude, continueDuringDrain: true });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[execution] Não foi possível repetir em outra conta do pool: ${reason}`);
      info.error = `${result.errorMessages.join("; ") || "Limite de uso atingido."} Não foi possível repetir em outra conta do pool: ${reason}`;
      appendHistory(buildHistoryEntry(info, { costUsd: result.costUsd, totalTokens: result.totalTokens, durationMs: result.durationMs }));
    }
    return true;
  }

  private handleFailure(entry: ActiveEntry, message: string): void {
    const { info, opts } = entry;
    if (info.status === "cancelled") return;

    const resumeId = info.resumeSessionId ?? undefined;
    if (resumeId && (message.includes("No conversation found") || message.includes("not a UUID") || message.includes("no rollout found"))) {
      console.log(`[execution] Resume session ${resumeId} not found for ${opts.targetType}:${opts.targetName}, retrying without resume`);
      const key = entry.sessionKey;
      this.lastSessionMap.delete(key);
      this.lastSessionModelMap.delete(key);
      this.lastSessionRuntimeMap.delete(key);
      this.dropSession(key);
      this.finalize(entry);

      info.status = "error";
      info.completedAt = new Date();
      info.error = "Session not found, retrying...";
      this.emit("error", info.id, info, info.error);

      this.startExecution({ ...opts, resumeSessionId: null, noResume: true, continueDuringDrain: true });
      return;
    }

    const cancelled = Boolean(entry.userInterrupted);
    info.status = cancelled ? "cancelled" : "error";
    info.completedAt = new Date();
    info.error = cancelled ? "Cancelado pelo usuário." : message;
    const durationMs = info.completedAt.getTime() - info.startedAt.getTime();
    info.result = {
      output: info.output,
      sessionId: resumeId ?? "",
      durationMs,
      costUsd: 0,
      totalTokens: 0,
      isError: !cancelled,
      errorMessages: cancelled ? [] : [message],
      permissionDenials: [],
    };
    this.finalize(entry);
    if (cancelled) {
      this.emit("cancel", info.id, info);
    } else {
      this.emit("error", info.id, info, message);
    }
    appendHistory(buildHistoryEntry(info, { durationMs }));
  }

  sendMessage(id: string, blocksOrText: string | MessageBlock[]): boolean {
    const entry = this.active.get(id);
    if (!entry) return false;
    return entry.session.appendUserMessage(blocksOrText);
  }

  async interrupt(id: string): Promise<boolean> {
    const entry = this.active.get(id);
    if (!entry) return false;
    entry.userInterrupted = true;
    await entry.session.interrupt();
    return true;
  }

  getPermissionMode(id: string): PermissionMode | undefined {
    return this.active.get(id)?.session.getPermissionMode();
  }

  async setPermissionMode(id: string, mode: PermissionMode): Promise<boolean> {
    const entry = this.active.get(id);
    if (!entry) return false;
    await entry.session.setPermissionMode(mode);
    return true;
  }

  async setEffort(id: string, requested: Effort, auto = false): Promise<boolean> {
    const entry = this.active.get(id);
    if (!entry) return false;
    const effort = effortForModel(entry.info.model, requested) ?? requested;
    await entry.session.setEffort(effort);
    entry.info.effort = effort;
    entry.info.effortAuto = auto;
    return true;
  }

  respondPermission(id: string, reqId: string, decision: PermissionDecision): boolean {
    const entry = this.active.get(id);
    if (!entry) return false;
    return entry.session.respondPermission(reqId, decision);
  }

  async rewind(id: string, uuid: string): Promise<boolean> {
    const entry = this.active.get(id);
    if (!entry) return false;
    await entry.session.rewind(uuid);
    this.emit("checkpoint", id, uuid);
    return true;
  }

  submitAnswer(execId: string, answer: string, toolUseId?: string, answers?: Record<string, string>): string | null {
    const pending = this.pendingQuestions.get(execId);
    if (!pending || !answer.trim()) return null;

    const { info, opts } = pending;
    const questionId = info.pendingQuestion?.toolUseId;
    if (toolUseId && toolUseId !== questionId) return null;

    let nextExecId: string;
    const active = this.active.get(execId);
    if (active) {
      return questionId && active.session.respondQuestion(questionId, answer.trim(), answers) ? execId : null;
    } else {
      const sessionId = info.result?.sessionId;
      if (!sessionId) return null;
      nextExecId = this.startExecution({
        ...opts,
        model: info.modelSelection ?? opts.model,
        prompt: answer.trim(),
        rawPrompt: answer.trim(),
        blocks: undefined,
        resumeSessionId: sessionId,
        noResume: false,
        continueDuringDrain: true,
      });
    }

    this.pendingQuestions.delete(execId);
    info.pendingQuestion = null;
    this.emit("question:answered", execId, info, questionId);
    return nextExecId;
  }

  getPendingQuestion(execId: string): PendingQuestion | null {
    return this.pendingQuestions.get(execId)?.info.pendingQuestion ?? null;
  }

  getAllPendingQuestions(): Array<{ execId: string; info: ExecutionInfo }> {
    return Array.from(this.pendingQuestions.entries()).map(([execId, { info }]) => ({ execId, info }));
  }

  cancelExecution(id: string): boolean {
    const entry = this.active.get(id);
    if (entry) {
      entry.info.status = "cancelled";
      entry.info.completedAt = new Date();
      entry.info.error = "Cancelado pelo usuário.";

      const sessionId = entry.session.getSessionId()
        || entry.opts.resumeSessionId
        || this.getLastSessionId(entry.opts.targetType, entry.opts.targetName, entry.opts.username)
        || "";
      if (sessionId) {
        const durationMs = entry.info.completedAt.getTime() - entry.info.startedAt.getTime();
        entry.info.result = {
          output: entry.info.output,
          sessionId,
          durationMs,
          costUsd: 0,
          totalTokens: 0,
          isError: false,
          errorMessages: [],
          permissionDenials: [],
        };
        const key = entry.sessionKey;
        this.lastSessionMap.set(key, sessionId);
        this.lastSessionModelMap.set(key, entry.info.model ?? DEFAULT_MODEL);
        this.lastSessionRuntimeMap.set(key, entry.info.runtime);
        this.pushSessionHistory(entry.opts.targetType, entry.opts.targetName, sessionId);
      }

      entry.session.interrupt().catch(() => {});
      if (entry.info.pendingQuestion) {
        const questionId = entry.info.pendingQuestion.toolUseId;
        this.pendingQuestions.delete(id);
        entry.info.pendingQuestion = null;
        this.emit("question:answered", id, entry.info, questionId);
      }
      this.finalize(entry);
      this.emit("cancel", id, entry.info);
      appendHistory(buildHistoryEntry(entry.info));
      return true;
    }

    const pending = this.pendingQuestions.get(id);
    if (pending) {
      this.pendingQuestions.delete(id);
      pending.info.pendingQuestion = null;
      this.emit("question:answered", id, pending.info);
      return true;
    }

    return false;
  }

  getExecution(id: string): ExecutionInfo | undefined {
    return this.active.get(id)?.info ?? this.recent.find((e) => e.id === id);
  }

  isExecutionActive(id: string): boolean {
    return this.active.has(id);
  }

  getPendingPermissions(id: string): PendingPermission[] {
    return this.active.get(id)?.session.getPendingPermissions() ?? [];
  }

  isTargetActive(targetType: string, targetName: string): boolean {
    for (const entry of this.active.values()) {
      if (entry.info.targetType === targetType && entry.info.targetName === targetName) return true;
    }
    return false;
  }

  getActiveExecutions(): ExecutionInfo[] {
    return Array.from(this.active.values()).map((e) => e.info);
  }

  getRecentExecutions(limit = 50): ExecutionInfo[] {
    return this.recent.slice(-limit);
  }

  async loadRecent(): Promise<void> {
    await this.restoreLastSessions();
    const entries = await loadHistory(MAX_RECENT);
    this.recent = entries.map((e) => ({
      id: e.id,
      source: (e.source as ExecutionSource) || "telegram",
      targetType: (e.targetType as ExecutionTargetType) || "orchestrator",
      targetName: e.targetName || "orchestrator",
      agentName: e.agentName,
      model: e.model,
      runtime: e.runtime ?? inferRuntimeFromModel(e.model),
      prompt: e.prompt,
      cwd: "",
      status: (e.status as ExecutionStatus) || "completed",
      startedAt: new Date(e.startedAt),
      completedAt: e.completedAt ? new Date(e.completedAt) : null,
      output: e.output ?? "",
      result: e.costUsd || e.totalTokens || e.durationMs ? {
        output: e.output ?? "",
        sessionId: e.sessionId ?? "",
        durationMs: e.durationMs,
        costUsd: e.costUsd,
        totalTokens: e.totalTokens,
        isError: e.status === "error",
        errorMessages: [],
        permissionDenials: [],
      } : null,
      error: e.error ?? null,
      pendingQuestion: null,
      planMode: e.planMode ?? false,
      username: e.username,
      userId: e.userId,
      streamOffset: (e.output ?? "").length,
      effort: e.effort,
      effortAuto: e.effortAuto,
    }));

    for (const e of entries) {
      if (e.sessionId && e.status === "completed") {
        this.pushSessionHistory(e.targetType, e.targetName, e.sessionId);
      }
    }
  }

  private finalize(entry: ActiveEntry): void {
    if (!this.active.has(entry.info.id)) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.active.delete(entry.info.id);
    if (entry.info.claudeAccountId) claudeAccounts.endUse(entry.info.claudeAccountId);
    entry.detach?.();
    if (this.retiredSessions.has(entry.session) && !this.sessionHasActive(entry.session)) {
      this.retiredSessions.delete(entry.session);
      entry.session.end();
    }
    entry.info.output = compactOutput(entry.info.output, MAX_MEMORY_OUTPUT);
    this.recent.push(entry.info);
    if (this.recent.length > MAX_RECENT) this.recent.shift();
  }
}

export const executionManager = new ExecutionManager();
