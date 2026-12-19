import { randomUUID } from "node:crypto";
import { query, type Query, type SDKMessage, type SDKUserMessage, type PermissionMode, type PermissionResult, type CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import type { AgentResult, AskQuestion, PermissionDenial } from "../providers/types.js";
import { buildOptions, effortToFlagLevel, isUltracode } from "./options.js";
import { decideImmediatePermission } from "./permission.js";
import { resolveInitialPermissionMode } from "../runtime/permission-mode.js";
import { BaseAgentSession, DEFAULT_CONTEXT_WINDOW, blocksToText, contextPercent } from "../runtime/base-session.js";
import type { AgentSessionInit, Effort, MessageBlock, PendingPermission, PermissionDecision, TaskEvent, UsageInfo } from "../runtime/types.js";

interface PushableQueue {
  iterable: AsyncIterable<SDKUserMessage>;
  push: (msg: SDKUserMessage) => void;
  end: () => void;
}

function createPushableQueue(): PushableQueue {
  const buffer: SDKUserMessage[] = [];
  let resolveNext: ((value: IteratorResult<SDKUserMessage>) => void) | null = null;
  let done = false;

  const iterator: AsyncIterator<SDKUserMessage> = {
    next(): Promise<IteratorResult<SDKUserMessage>> {
      if (buffer.length > 0) {
        return Promise.resolve({ value: buffer.shift()!, done: false });
      }
      if (done) {
        return Promise.resolve({ value: undefined as unknown as SDKUserMessage, done: true });
      }
      return new Promise((resolve) => {
        resolveNext = resolve;
      });
    },
    return(): Promise<IteratorResult<SDKUserMessage>> {
      done = true;
      return Promise.resolve({ value: undefined as unknown as SDKUserMessage, done: true });
    },
  };

  return {
    iterable: { [Symbol.asyncIterator]: () => iterator },
    push(msg) {
      if (done) return;
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: msg, done: false });
      } else {
        buffer.push(msg);
      }
    },
    end() {
      done = true;
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: undefined as unknown as SDKUserMessage, done: true });
      }
    },
  };
}

function mergeResults(previous: AgentResult, next: AgentResult): AgentResult {
  return {
    ...next,
    output: [previous.output, next.output].filter((text) => text.trim()).join("\n\n"),
    sessionId: next.sessionId || previous.sessionId,
    durationMs: previous.durationMs + next.durationMs,
    totalTokens: previous.totalTokens + next.totalTokens,
    permissionDenials: [...previous.permissionDenials, ...next.permissionDenials],
  };
}

export class ClaudeSession extends BaseAgentSession {
  private queue = createPushableQueue();
  private abortController = new AbortController();
  private runner: Query | null = null;
  private permissionResolvers = new Map<string, { settle: (result: PermissionResult) => void; toolName: string; input: Record<string, unknown> }>();
  private handledQuestions = new Set<string>();
  private permissionTimeoutMs: number;
  private bypass: boolean;
  private currentPermissionMode: PermissionMode;
  private activeTasks = new Map<string, { description: string; subagentType?: string }>();
  private backgroundTasks = new Set<string>();
  private runnerState: Extract<SDKMessage, { subtype: "session_state_changed" }>["state"] | null = null;
  private pendingResult: AgentResult | null = null;
  private taskFailures = new Map<string, string>();
  private executionMessageIds = new Set<string>();
  private turnPrompts: string[] = [];
  private interrupted = false;
  private limitReached = false;
  private pendingTasksGraceMs: number;
  private pendingTasksTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(init: AgentSessionInit) {
    super(init);
    this.permissionTimeoutMs = init.permissionTimeoutMs ?? 0;
    this.bypass = Boolean(init.bypassPermissions);
    this.currentPermissionMode = resolveInitialPermissionMode(init);
    this.pendingTasksGraceMs = init.pendingTasksGraceMs ?? 0;

    const options = buildOptions({
      ...init,
      abortController: this.abortController,
      canUseTool: (toolName, input, context) => this.handlePermission(toolName, input, context),
      stderr: init.stderr ?? ((data: string) => this.emit("stderr", data)),
    });

    this.runner = query({ prompt: this.queue.iterable, options });
    void this.consume(this.runner);
    this.startInactivityTimer();
  }

  protected onInactivity(): void {
    this.abortController.abort();
    this.queue.end();
    if (!this.settled) {
      this.drainPendingResult("Sessão interrompida pelo limite configurado de tempo sem eventos do runner (SESSION_INACTIVITY_TIMEOUT_MS).");
    }
  }

  private startPendingTasksTimer(): void {
    if (this.questions.waiting || this.pendingTasksGraceMs <= 0 || this.dead || this.settled) return;
    this.clearPendingTasksTimer();
    this.pendingTasksTimer = setTimeout(() => {
      if (!this.pendingResult) return;
      this.dead = true;
      this.abortController.abort();
      this.queue.end();
      this.drainPendingResult("Sessão interrompida pelo limite configurado de espera por tarefas em background (PENDING_TASKS_GRACE_MS), sem confirmação de término.");
    }, this.pendingTasksGraceMs);
  }

  private clearPendingTasksTimer(): void {
    if (this.pendingTasksTimer) {
      clearTimeout(this.pendingTasksTimer);
      this.pendingTasksTimer = null;
    }
  }

  private flushLostTasks(reason: string): void {
    for (const [taskId, task] of this.activeTasks) {
      this.emit("task", {
        phase: "done",
        taskId,
        description: task.description,
        subagentType: task.subagentType,
        status: "failed",
        summary: `Tarefa sem confirmação de término. ${reason}`,
      } satisfies TaskEvent);
    }
    this.activeTasks.clear();
  }

  private async handlePermission(toolName: string, input: Record<string, unknown>, context: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    if (toolName === "AskUserQuestion") {
      const questions = input.questions as AskQuestion[] | undefined;
      if (!Array.isArray(questions) || !questions.length) return { behavior: "deny", message: "Perguntas inválidas." };
      this.handledQuestions.add(context.toolUseID);
      this.clearPendingTasksTimer();
      try {
        const answers = await this.questions.request({ toolUseId: context.toolUseID, questions }, context.signal);
        return { behavior: "allow", updatedInput: { ...input, answers } };
      } catch (err) {
        return { behavior: "deny", message: err instanceof Error ? err.message : "Pergunta cancelada.", interrupt: true };
      } finally {
        if (this.pendingResult && !this.questions.waiting) this.startPendingTasksTimer();
      }
    }
    const immediate = decideImmediatePermission(toolName, input, {
      bypass: this.bypass,
      currentPermissionMode: this.currentPermissionMode,
    });
    if (immediate) return Promise.resolve(immediate);

    const reqId = `${Date.now()}-${randomUUID()}`;
    return new Promise<PermissionResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const settle = (result: PermissionResult) => {
        if (timer) clearTimeout(timer);
        this.permissionResolvers.delete(reqId);
        resolve(result);
      };
      this.permissionResolvers.set(reqId, { settle, toolName, input });
      this.emit("permission", { reqId, toolName, input } satisfies PendingPermission);

      if (this.permissionTimeoutMs > 0) {
        timer = setTimeout(() => {
          settle({ behavior: "deny", message: "Tempo de aprovação esgotado." });
        }, this.permissionTimeoutMs);
      }
    });
  }

  getPendingPermissions(): PendingPermission[] {
    return [...this.permissionResolvers.entries()].map(([reqId, e]) => ({ reqId, toolName: e.toolName, input: e.input }));
  }

  respondPermission(reqId: string, decision: PermissionDecision): boolean {
    const entry = this.permissionResolvers.get(reqId);
    if (!entry) return false;
    if (decision === "deny") {
      entry.settle({ behavior: "deny", message: "Negado pelo usuário." });
    } else if (decision === "always") {
      const updatedPermissions = [{
        type: "addRules",
        rules: [{ toolName: entry.toolName }],
        behavior: "allow",
        destination: "session",
      }] as never;
      entry.settle({ behavior: "allow", updatedPermissions });
    } else {
      entry.settle({ behavior: "allow" });
    }
    return true;
  }

  private async consume(runner: Query): Promise<void> {
    try {
      for await (const message of runner) {
        this.handleMessage(message);
      }
      this.dead = true;
      if (!this.settled) this.drainPendingResult("Sessão encerrada sem resultado.");
    } catch (err) {
      this.dead = true;
      if (!this.settled) this.drainPendingResult(err instanceof Error ? err.message : String(err));
    }
  }

  // O stream terminou (fim natural, abort/timeout ou erro) antes de assentar. Se o turno
  // principal já produziu um resultado que ficou retido aguardando subagentes em background,
  // usa esse resultado; caso contrário, encerra o turno como falha.
  private drainPendingResult(fallbackMessage: string): void {
    if (this.pendingResult) {
      const result = this.pendingResult;
      const reason = fallbackMessage || "Sessão encerrada sem confirmação de término das tarefas em background.";
      result.isError = true;
      result.errorMessages = [...result.errorMessages, reason];
      this.flushLostTasks(reason);
      this.settleTurn(result);
    } else {
      this.resetExecution();
      this.failTurn(fallbackMessage);
    }
  }

  private resetExecution(): void {
    this.clearPendingTasksTimer();
    this.activeTasks.clear();
    this.taskFailures.clear();
    this.executionMessageIds.clear();
    this.turnPrompts = [];
    this.pendingResult = null;
    this.interrupted = false;
    this.limitReached = false;
  }

  private settleTurn(result: AgentResult): void {
    if (this.interrupted && !result.isError) {
      result.isError = true;
      result.errorMessages = ["Execução interrompida."];
    }
    if (!result.output.trim() && result.permissionDenials.length === 0) {
      result.isError = true;
      result.errorMessages = [...new Set([...result.errorMessages, ...this.taskFailures.values()])];
      if (result.errorMessages.length === 0) result.errorMessages.push("Claude encerrou o turno sem retornar uma resposta. O provedor não informou a causa.");
    }
    this.resetExecution();
    this.settleResult(result);
  }

  private handleMessage(message: SDKMessage): void {
    this.resetInactivityTimer();
    this.touchPendingTasks();
    switch (message.type) {
      case "system":
        this.handleSystem(message);
        break;
      case "assistant":
        this.handleAssistant(message);
        break;
      case "result":
        this.handleResult(message);
        break;
      case "rate_limit_event":
        if (message.rate_limit_info.status === "rejected") this.limitReached = true;
        this.emit("rateLimit", message.rate_limit_info);
        break;
      default:
        break;
    }
  }

  private handleSystem(message: Extract<SDKMessage, { type: "system" }>): void {
    if (message.subtype === "init") {
      this.sessionId = message.session_id;
      this.model = message.model;
      this.currentPermissionMode = this.bypass ? "bypassPermissions" : message.permissionMode;
      this.emit("sessionId", message.session_id, message.model);
      this.emit("slashCommands", message.slash_commands ?? []);
      this.emit("mcpStatus", message.mcp_servers ?? []);
    } else if (message.subtype === "compact_boundary") {
      this.emit("compact", message.compact_metadata?.trigger ?? "auto");
    } else if (message.subtype === "files_persisted") {
      for (const f of (message as { files?: { file_id: string }[] }).files ?? []) {
        this.emit("checkpoint", f.file_id);
      }
    } else if (message.subtype === "task_started") {
      this.handleTaskStarted(message);
    } else if (message.subtype === "task_progress") {
      this.handleTaskProgress(message);
    } else if (message.subtype === "task_updated") {
      this.handleTaskUpdated(message);
    } else if (message.subtype === "task_notification") {
      this.handleTaskNotification(message);
    } else if (message.subtype === "background_tasks_changed") {
      this.backgroundTasks = new Set(message.tasks.filter((task) => !task.ambient).map((task) => task.task_id));
      if (this.interrupted) this.maybeSettle();
    } else if (message.subtype === "session_state_changed") {
      this.runnerState = message.state;
      if (message.state === "idle") this.maybeSettle();
    }
  }

  private touchPendingTasks(): void {
    if (this.pendingResult) this.startPendingTasksTimer();
  }

  // Skills com contexto bifurcado (ex.: /code-review) rodam como task skip_transcript e o SDK
  // não emite nada delas até o fim; só a do comando enviado pelo usuário vira atividade visível.
  private isForkedCommand(message: Extract<SDKMessage, { subtype: "task_started" }>): boolean {
    const command = message.description.trim();
    if (message.task_type !== "local_agent" || !command.startsWith("/")) return false;
    return this.turnPrompts.some((prompt) => prompt === command || prompt.startsWith(`${command} `) || prompt.startsWith(`${command}\n`));
  }

  private handleTaskStarted(message: Extract<SDKMessage, { subtype: "task_started" }>): void {
    if (message.skip_transcript) {
      if (!this.isForkedCommand(message)) return;
      this.emit("toolUse", "Skill", { skill: message.description.trim().slice(1) });
    }
    this.activeTasks.set(message.task_id, { description: message.description, subagentType: message.subagent_type });
    this.emit("task", {
      phase: "started",
      taskId: message.task_id,
      description: message.description,
      subagentType: message.subagent_type,
      taskType: message.task_type,
      workflowName: message.workflow_name,
      status: "running",
    } satisfies TaskEvent);
  }

  private handleTaskProgress(message: Extract<SDKMessage, { subtype: "task_progress" }>): void {
    if (!this.activeTasks.has(message.task_id)) return;
    this.emit("task", {
      phase: "progress",
      taskId: message.task_id,
      description: message.description,
      subagentType: message.subagent_type,
      tokens: message.usage.total_tokens,
      toolUses: message.usage.tool_uses,
      durationMs: message.usage.duration_ms,
      lastToolName: message.last_tool_name,
      summary: message.summary,
      status: "running",
    } satisfies TaskEvent);
  }

  private handleTaskUpdated(message: Extract<SDKMessage, { subtype: "task_updated" }>): void {
    const status = message.patch.status;
    if (status === "failed" || status === "killed") {
      this.taskFailures.set(message.task_id, message.patch.error || `Subagente ${this.activeTasks.get(message.task_id)?.description || message.task_id}: ${status}.`);
    }
    this.emit("task", {
      phase: "updated",
      taskId: message.task_id,
      description: message.patch.description ?? this.activeTasks.get(message.task_id)?.description,
      subagentType: this.activeTasks.get(message.task_id)?.subagentType,
      status: status === "pending" || status === "paused" ? "running" : status,
      error: message.patch.error,
    } satisfies TaskEvent);
    if (status === "completed" || status === "failed" || status === "killed") {
      this.activeTasks.delete(message.task_id);
    }
  }

  private handleTaskNotification(message: Extract<SDKMessage, { subtype: "task_notification" }>): void {
    if (message.status === "failed" || message.status === "stopped") {
      this.taskFailures.set(message.task_id, message.summary || this.taskFailures.get(message.task_id) || `Subagente ${message.task_id}: ${message.status}.`);
    }
    this.emit("task", {
      phase: "done",
      taskId: message.task_id,
      description: this.activeTasks.get(message.task_id)?.description,
      subagentType: this.activeTasks.get(message.task_id)?.subagentType,
      status: message.status,
      summary: message.summary,
      tokens: message.usage?.total_tokens,
      toolUses: message.usage?.tool_uses,
      durationMs: message.usage?.duration_ms,
    } satisfies TaskEvent);
    this.activeTasks.delete(message.task_id);
  }

  // Cada "result" fecha só um turno: com tarefas em background o runner segue ativo e cada
  // notificação de término vira um novo turno do modelo. A execução só termina quando o runner
  // fica idle sem tarefas em background (ou, após interrupt, assim que as tarefas param).
  private maybeSettle(): void {
    if (!this.pendingResult || this.backgroundTasks.size > 0) return;
    if (!this.interrupted && (this.runnerState === "running" || this.runnerState === "requires_action")) return;
    this.settleTurn(this.pendingResult);
  }

  private handleAssistant(message: Extract<SDKMessage, { type: "assistant" }>): void {
    if (message.error === "rate_limit") this.limitReached = true;
    const content = (message.message as { content?: unknown[] }).content;
    if (!Array.isArray(content)) return;

    for (const raw of content) {
      const block = raw as { type: string; text?: string; thinking?: string; name?: string; input?: Record<string, unknown> };
      if (block.type === "text" && block.text) {
        this.assistantBuffer += block.text;
        this.emit("chunk", block.text);
      } else if (block.type === "thinking" && block.thinking) {
        this.emit("thinking", block.thinking);
      } else if (block.type === "tool_use" && block.name) {
        this.emit("toolUse", block.name, block.input ?? {});
      }
    }
  }

  private async emitUsage(costUsd: number, tokens: number, contextTokens = 0): Promise<void> {
    let contextPct = 0;
    try {
      const ctx = await this.runner?.getContextUsage();
      const max = ctx?.maxTokens || ctx?.rawMaxTokens || DEFAULT_CONTEXT_WINDOW;
      contextPct = contextPercent(ctx?.totalTokens || contextTokens, max);
    } catch {
      contextPct = contextPercent(contextTokens, DEFAULT_CONTEXT_WINDOW);
    }
    this.emit("usage", { costUsd, tokens, contextPct } satisfies UsageInfo);
  }

  // Sem eco de uuid, só pertencem à execução as falhas de entrega e os turnos disparados por
  // notificações de tarefas em background depois do primeiro resultado dela.
  private belongsToExecution(message: Extract<SDKMessage, { type: "result" }>): boolean {
    const messageIds = message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : []);
    if (messageIds.length > 0) return messageIds.some((id) => this.executionMessageIds.has(id));
    return this.pendingResult !== null || message.is_error || message.subtype !== "success";
  }

  private handleResult(message: Extract<SDKMessage, { type: "result" }>): void {
    const turnText = this.assistantBuffer;
    this.assistantBuffer = "";
    if (this.settled || !this.belongsToExecution(message)) return;

    const usage = message.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | undefined;
    const totalTokens = (usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0);
    // Tokens "em contexto" no fim do turno ≈ tamanho do contexto usado (entrada + cache).
    const contextTokens = (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0);

    void this.emitUsage(message.total_cost_usd ?? 0, totalTokens, contextTokens);

    const denials: PermissionDenial[] = [];
    for (const d of message.permission_denials ?? []) {
      if (d.tool_name === "AskUserQuestion" && !this.handledQuestions.has(d.tool_use_id)) {
        const input = d.tool_input as { questions?: AskQuestion[] };
        if (input?.questions) {
          denials.push({ tool_name: d.tool_name, tool_use_id: d.tool_use_id, tool_input: { questions: input.questions } });
        }
      }
    }

    const isError = message.is_error || message.subtype !== "success";
    const output = message.subtype === "success" ? message.result : turnText;
    const errorMessages = message.subtype !== "success"
      ? (message.errors?.length ? message.errors : [message.subtype])
      : message.is_error
        ? [message.result?.trim() || `A API do Claude retornou um erro${message.api_error_status ? ` (HTTP ${message.api_error_status})` : ""}, sem detalhes.`]
        : [];

    const apiErrorStatus = message.subtype === "success" ? message.api_error_status : undefined;
    const result: AgentResult = {
      output: output || turnText,
      sessionId: message.session_id || this.sessionId,
      durationMs: message.duration_ms ?? 0,
      costUsd: message.total_cost_usd ?? 0,
      totalTokens,
      isError,
      errorMessages,
      permissionDenials: denials,
      limitReached: isError && (this.limitReached || apiErrorStatus === 429),
    };

    this.ingestResult(result);
    this.pendingResult = this.pendingResult ? mergeResults(this.pendingResult, result) : result;
    this.maybeSettle();
    if (!this.settled) this.startPendingTasksTimer();
  }

  sendUserMessage(blocksOrText: string | MessageBlock[], ingestText?: string): void {
    if (!this.isAlive()) throw new Error("Runner encerrado. Retome a conversa em uma nova instância da sessão.");
    const stored = (ingestText ?? blocksToText(blocksOrText)).trim();
    this.pendingUserText = stored ? stored : null;
    this.settled = false;
    this.resetExecution();
    this.startInactivityTimer();
    this.pushUserMessage(blocksOrText);
  }

  appendUserMessage(blocksOrText: string | MessageBlock[]): boolean {
    if (!this.isAlive() || this.settled) return false;
    const stored = blocksToText(blocksOrText).trim();
    if (stored) this.pendingUserText = this.pendingUserText ? `${this.pendingUserText}\n\n${stored}` : stored;
    this.pushUserMessage(blocksOrText);
    return true;
  }

  private pushUserMessage(blocksOrText: string | MessageBlock[]): void {
    let content: SDKUserMessage["message"]["content"];
    if (typeof blocksOrText === "string") {
      content = blocksOrText;
    } else {
      content = blocksOrText.map((b) =>
        b.type === "image" && b.source
          ? { type: "image" as const, source: b.source }
          : { type: "text" as const, text: b.text ?? "" },
      ) as SDKUserMessage["message"]["content"];
    }

    const uuid = randomUUID();
    this.executionMessageIds.add(uuid);
    this.turnPrompts.push(blocksToText(blocksOrText).trimStart());
    this.queue.push({ type: "user", uuid, parent_tool_use_id: null, message: { role: "user", content } });
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    this.questions.cancelAll();
    await Promise.all([...this.backgroundTasks].map((taskId) => this.runner?.stopTask(taskId).catch(() => {})));
    try {
      await this.runner?.interrupt();
    } catch {
      this.abortController.abort();
    }
    this.maybeSettle();
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.currentPermissionMode = mode;
    this.bypass = mode === "bypassPermissions";
    if (this.bypass) {
      for (const { settle } of this.permissionResolvers.values()) {
        settle({ behavior: "allow" });
      }
      this.permissionResolvers.clear();
    }
    try {
      await this.runner?.setPermissionMode(mode);
    } catch {}
    this.emit("mode", mode);
  }

  async setModel(id?: string): Promise<void> {
    try {
      await this.runner?.setModel(id);
    } catch {}
  }

  async setEffort(effort: Effort): Promise<void> {
    try {
      if (isUltracode(effort)) {
        await this.runner?.applyFlagSettings({ enableWorkflows: true, ultracode: true, effortLevel: "xhigh" });
      } else {
        await this.runner?.applyFlagSettings({ ultracode: false, effortLevel: effortToFlagLevel(effort) });
      }
    } catch {}
  }

  async rewind(uuid: string): Promise<void> {
    try {
      await (this.runner as unknown as { rewindFiles?: (u: string) => Promise<void> })?.rewindFiles?.(uuid);
    } catch {}
  }

  getPermissionMode(): PermissionMode {
    return this.currentPermissionMode;
  }

  end(): void {
    this.dead = true;
    this.questions.cancelAll("Sessão encerrada.");
    this.clearInactivityTimer();
    for (const { settle } of this.permissionResolvers.values()) {
      settle({ behavior: "deny", message: "Sessão encerrada." });
    }
    this.permissionResolvers.clear();
    this.resetExecution();
    this.queue.end();
    this.abortController.abort();
  }
}
