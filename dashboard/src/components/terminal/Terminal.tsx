import { useMobile } from "../../hooks/useMobile";
import { ConfidentialAttachment, type ConfidentialFile } from "./ConfidentialAttachment";
import { Modal } from "../shared/Modal";
import { getMe } from "../../hooks/useAuth";
import { useModelSelection } from "../../hooks/useModelSelection";
import { ModelSelector } from "./ModelSelector";
import { useContext, useEffect, useRef, useState, useCallback, useId, useMemo } from "react";
import {
  Send, Square, Brain, ChevronDown, History, Wrench, AlertTriangle, Paperclip, FileText, X, Slash, Zap,
  Loader2, CheckCircle2, XCircle, Users, SlidersHorizontal, MessageCircle,
} from "lucide-react";
import { getSocket } from "../../lib/socket";
import { getOutput, setOutput, appendOutput } from "../../lib/outputBuffer";
import { extractMdPaths, renderOutputHtml } from "../../lib/ansi";
import { useCurrentModel } from "../../hooks/useCurrentModel";
import { useCachedState } from "../../hooks/useCachedState";
import { getCached } from "../../lib/stateCache";
import { useToast } from "../shared/Toast";
import { formatToolDetail } from "../../lib/toolDetail";
import { formatBytes, formatTokens, formatDuration } from "../../lib/format";
import { fileToImageBlock, isVisionImage, totalImageBytes, MAX_IMAGES_PER_MESSAGE, MAX_MESSAGE_IMAGE_BYTES, type ImageBlock } from "../../lib/imageBlock";
import { draftStorageAvailable, loadDraft, saveDraftPart, type ComposerDraft } from "../../lib/draftStore";
import { api } from "../../lib/api";
import { unsentMessage } from "../../lib/unsentMessage";
import { MAX_PROMPT_ATTACHMENT_BYTES, removePromptAttachment, uploadPromptAttachment, type PromptAttachment } from "../../lib/promptAttachment";
import { getSlashCache, setSlashCache, slashCacheKey } from "../../lib/slashCache";
import { MdLinksBar } from "./MdLinksBar";
import { PermissionPrompt, type PermissionRequest } from "./PermissionPrompt";
import { SelectionSafeHtml } from "../shared/SelectionSafeHtml";
import { VoiceInput } from "../shared/VoiceInput";
import { EffortSelector } from "./EffortSelector";
import { ConversationOverlayContext } from "./conversationOverlay";
import { defaultEffortFor, effortLabel, normalizeEffortSelection, type Effort, type EffortSelection } from "./effortOptions";
import { assessComplexity, useComplexityEnabled, type ComplexityAssessment } from "./complexity";
import { EffortRecommendationDialog, type EffortRecommendation } from "./EffortRecommendationDialog";
import { executionTargetFromBase, type ExecutionTarget } from "../../lib/target";
import { runtimeLabel } from "../../lib/runtime";
import { GameLauncher } from "../game/GameLauncher";
import type { AgentRuntime } from "../../lib/types";

export type PermissionMode = "default" | "auto" | "plan" | "acceptEdits" | "bypassPermissions";

const MODE_LABELS: Record<PermissionMode, string> = {
  default: "Padrão",
  auto: "Auto",
  plan: "Plano",
  acceptEdits: "Aceitar edições",
  bypassPermissions: "Bypass",
};

const MODE_ORDER: PermissionMode[] = ["default", "plan", "acceptEdits"];

const MAX_COMPOSER_HEIGHT = 160;

function fitComposer(field: HTMLTextAreaElement): void {
  field.style.height = "auto";
  field.style.height = `${Math.min(field.scrollHeight, MAX_COMPOSER_HEIGHT)}px`;
}

interface ThinkingBlock {
  id: number;
  text: string;
}

interface ToolEvent {
  id: number;
  name: string;
  input: Record<string, unknown>;
}

interface CheckpointEntry {
  uuid: string;
  ts: number;
}

type SubagentStatus = "running" | "completed" | "failed" | "stopped" | "killed";

interface SubagentTask {
  taskId: string;
  description: string;
  subagentType?: string;
  status: SubagentStatus;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
  lastToolName?: string;
  summary?: string;
  error?: string;
}

interface TaskEventPayload {
  id: string;
  phase: "started" | "progress" | "updated" | "done";
  taskId: string;
  description?: string;
  subagentType?: string;
  status?: SubagentStatus;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
  lastToolName?: string;
  summary?: string;
  error?: string;
}


export interface StartOpts {
  skipIsolationInstruction?: boolean;
  model?: string;
  planMode: boolean;
  permissionMode: PermissionMode;
  effort?: Effort;
  effortAuto?: boolean;
}

interface ExecutionSendOutcome {
  status: "sent" | "queued" | "restarted";
}

interface UserMessage {
  id: number;
  text: string;
  imageCount: number;
  effortNote?: string;
}

interface TerminalProps {
  executionId: string | null;
  base?: string;
  controls?: React.ReactNode;
  configurationSummary?: string;
  inputControls?: React.ReactNode;
  startPlaceholder?: string;
  queueMode?: boolean;
  isLive?: boolean;
  runtime?: AgentRuntime;
  sessionRuntime?: AgentRuntime;
  sessionModel?: string;
  showModelBadge?: boolean;
  onStart?: (text: string, images: ImageBlock[], opts: StartOpts) => Promise<void | boolean> | void | boolean;
}

const DRAFT_TEXT_SAVE_DELAY_MS = 300;
const DRAFT_PARTS = ["text", "images", "files"] as const;

function startPermissionMode(mode: PermissionMode): PermissionMode {
  return mode === "plan" ? "default" : mode;
}

export function Terminal({ executionId, base, controls, configurationSummary, inputControls, startPlaceholder, queueMode, isLive, runtime, sessionRuntime, sessionModel, showModelBadge = true, onStart }: TerminalProps) {
  const mobile = useMobile();
  const overlay = useContext(ConversationOverlayContext);
  const optionsId = useId();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [sendingPrivate, setSendingPrivate] = useState(false);
  const [privateFile, setPrivateFile] = useState<{ base: string; file: ConfidentialFile } | null>(null);
  const confidentialFile = privateFile && privateFile.base === base ? privateFile.file : null;
  const admin = getMe()?.role === "admin";
  const [skipIsolationInstruction, setSkipIsolationInstruction] = useState(false);
  useEffect(() => { setSkipIsolationInstruction(false); }, [base]);
  const containerRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const currentModel = useCurrentModel();
  const modelSelection = useModelSelection(base, executionId);
  const selectableModels = useMemo(
    () => (sessionRuntime ? modelSelection.models.filter((model) => model.runtime === sessionRuntime) : modelSelection.models),
    [modelSelection.models, sessionRuntime],
  );
  const selectedOutsideSession = !!sessionRuntime && !!modelSelection.selected && modelSelection.selected.runtime !== sessionRuntime;
  const { ready: modelsReady, saving: modelSaving, select: selectModel, model: currentSelection } = modelSelection;
  const sessionModelSwitch = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedOutsideSession || !modelsReady || modelSaving || !selectableModels.length) return;
    const attempt = `${sessionRuntime}:${currentSelection}`;
    if (sessionModelSwitch.current === attempt) return;
    sessionModelSwitch.current = attempt;
    const preferred = selectableModels.find((model) => model.modelId === sessionModel || model.model === sessionModel) ?? selectableModels[0];
    void selectModel(preferred.model).catch(() => {});
  }, [selectedOutsideSession, modelsReady, modelSaving, selectableModels, sessionModel, sessionRuntime, currentSelection, selectModel]);
  const [executionRuntime, setExecutionRuntime] = useState<{ id: string; runtime: AgentRuntime } | null>(null);
  const { addToast } = useToast();
  const cacheKey = base ?? "default";

  const [html, setHtml] = useState("");
  const [mdPaths, setMdPaths] = useState<string[]>([]);

  const draftCacheKey = `term:${cacheKey}:draft`;
  const imagesCacheKey = `term:${cacheKey}:images`;
  const [input, setInput] = useCachedState<string>(draftCacheKey, "");
  const [pendingImages, setPendingImages] = useCachedState<ImageBlock[]>(imagesCacheKey, []);
  const pendingFilesKey = `term:${cacheKey}:files`;
  const [pendingFiles, setPendingFiles] = useCachedState<PromptAttachment[]>(pendingFilesKey, []);
  const [uploadingFiles, setUploadingFiles] = useState(0);
  const [preparingImages, setPreparingImages] = useState(0);
  const [sending, setSending] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const pendingImagesRef = useRef(pendingImages);
  useEffect(() => { pendingImagesRef.current = pendingImages; }, [pendingImages]);
  const me = getMe();
  const draftKey = `${me?.role === "user" ? me.id : "admin"}:${cacheKey}`;
  const pendingImagesBytes = useMemo(() => totalImageBytes(pendingImages), [pendingImages]);
  const [restoredDraftKey, setRestoredDraftKey] = useState<string | null>(draftStorageAvailable ? null : draftKey);
  const draftWarnedRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const persistedDraftRef = useRef<Partial<ComposerDraft>>({});
  useEffect(() => {
    if (!draftStorageAvailable) return;
    let active = true;
    loadDraft(draftKey)
      .then((draft) => {
        if (!active) return;
        persistedDraftRef.current = draft;
        const { text, images, files } = draft;
        if (text) setInput((current) => current || text);
        if (images?.length) setPendingImages((current) => (current.length > 0 ? current : images));
        if (files?.length) setPendingFiles((current) => (current.length > 0 ? current : files));
      })
      .catch(() => {})
      .finally(() => { if (active) setRestoredDraftKey(draftKey); });
    return () => { active = false; };
  }, [draftKey, setInput, setPendingImages, setPendingFiles]);

  const persistDraft = useCallback(<P extends keyof ComposerDraft>(part: P, value: ComposerDraft[P]) => {
    if (persistedDraftRef.current[part] === value) return;
    persistedDraftRef.current = { ...persistedDraftRef.current, [part]: value };
    saveDraftPart(draftKey, part, value).catch(() => {
      if (draftWarnedRef.current) return;
      draftWarnedRef.current = true;
      addToast("error", "Este navegador não permitiu salvar o rascunho. Se a página recarregar, o texto e os anexos não enviados serão perdidos.");
    });
  }, [draftKey, addToast]);

  const draftRestored = restoredDraftKey === draftKey;
  useEffect(() => {
    if (!draftRestored) return;
    const timer = setTimeout(() => persistDraft("text", input), DRAFT_TEXT_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draftRestored, input, persistDraft]);
  useEffect(() => { if (draftRestored) persistDraft("images", pendingImages); }, [draftRestored, pendingImages, persistDraft]);
  useEffect(() => { if (draftRestored) persistDraft("files", pendingFiles); }, [draftRestored, pendingFiles, persistDraft]);
  const [running, setRunning] = useState(false);
  const [messages, setMessages] = useState<UserMessage[]>([]);

  const live = isLive ?? running;
  const liveRuntime = live && executionRuntime?.id === executionId ? executionRuntime.runtime : undefined;
  const composingForQueue = live && queueMode === true;
  const activeRuntime = (!composingForQueue && liveRuntime) || (modelSelection.selected?.runtime ?? runtime ?? currentModel.runtime);

  const onStartRef = useRef<TerminalProps["onStart"]>(onStart);
  const modeRef = useRef<PermissionMode>("default");

  const [thinking, setThinking] = useState<ThinkingBlock[]>([]);
  const [thinkingCollapsed, setThinkingCollapsed] = useState(true);
  const [tools, setTools] = useState<ToolEvent[]>([]);
  const [tasks, setTasks] = useState<Map<string, SubagentTask>>(new Map());
  const [permissions, setPermissions] = useState<PermissionRequest[]>([]);
  const [checkpoints, setCheckpoints] = useState<CheckpointEntry[]>([]);
  const [mode, setMode] = useState<PermissionMode>("bypassPermissions");
  const [claudeEffort, setClaudeEffort] = useCachedState<EffortSelection>(`term:${cacheKey}:effort:claude`, "auto");
  const [codexEffort, setCodexEffort] = useCachedState<EffortSelection>(`term:${cacheKey}:effort:codex`, "auto");
  const complexityEnabled = useComplexityEnabled();
  const autoEffortAvailable = complexityEnabled && executionTargetFromBase(base) !== null;
  const automaticEffortOnly = getMe()?.role === "user";
  const activeModel = modelSelection.selected?.modelId;
  const effort = normalizeEffortSelection(activeRuntime, activeRuntime === "codex" ? codexEffort : claudeEffort, autoEffortAvailable, activeModel);
  const effortSummary = automaticEffortOnly ? (complexityEnabled ? "auto" : "padrão") : effort;
  const [assessing, setAssessing] = useState(false);
  const [effortRecommendation, setEffortRecommendation] = useState<(EffortRecommendation & { resolve: (effort: Effort | null) => void }) | null>(null);
  const slashRuntime = liveRuntime ?? activeRuntime;
  const slashKey = slashCacheKey(cacheKey, slashRuntime);
  const [receivedCommands, setReceivedCommands] = useState<{ key: string; commands: string[] } | null>(null);
  const slashCommands = receivedCommands?.key === slashKey ? receivedCommands.commands : getSlashCache(cacheKey, slashRuntime);
  const receiveSlashCommands = useCallback((data: { id: string; runtime?: AgentRuntime; commands?: string[] }) => {
    if (data.runtime !== "claude" && data.runtime !== "codex") return;
    setExecutionRuntime({ id: data.id, runtime: data.runtime });
    if (!data.commands) return;
    setSlashCache(cacheKey, data.runtime, data.commands);
    setReceivedCommands({ key: slashCacheKey(cacheKey, data.runtime), commands: data.commands });
  }, [cacheKey]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const slashInputRef = useRef<HTMLTextAreaElement>(null);
  const [compactNotice, setCompactNotice] = useState<string | null>(null);

  useEffect(() => {
    setSlashIndex(0);
    setSlashDismissed(false);
  }, [slashKey]);

  const counterRef = useRef(0);
  const prevExecIdRef = useRef<string | null>(null);

  useEffect(() => {
    onStartRef.current = onStart;
    modeRef.current = mode;
  });

  const render = useCallback((text: string) => {
    setHtml(renderOutputHtml(text || "(sem output)"));
    const paths = extractMdPaths(text);
    if (paths.length > 0) setMdPaths(paths);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !autoScrollRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [html, thinking, tools, tasks, permissions]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onScroll = () => {
      const threshold = 40;
      autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
    };
    el.addEventListener("scroll", onScroll);
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    setHtml("");
    setMdPaths([]);
    setThinking([]);
    setTools([]);
    setTasks(new Map());
    setPermissions([]);
    setCheckpoints([]);
    setCompactNotice(null);
    autoScrollRef.current = true;

    const prevExecId = prevExecIdRef.current;
    prevExecIdRef.current = executionId;
    if (prevExecId && prevExecId !== executionId) {
      setMessages([]);
    }

    if (!executionId) {
      setRunning(false);
      return;
    }

    setRunning(true);

    const buffered = getOutput(executionId);
    if (buffered) render(buffered);

    const socket = getSocket();
    const resubscribe = () => socket.emit("subscribe:execution", executionId);
    resubscribe();

    const matches = (id: string) => id === executionId;
    let allowGap = false;

    const catchupHandler = (data: { id: string; output: string; running?: boolean; truncated?: boolean; runtime?: AgentRuntime; slashCommands?: string[] }) => {
      if (!matches(data.id)) return;
      receiveSlashCommands({ id: data.id, runtime: data.runtime, commands: data.slashCommands });
      allowGap = data.truncated === true;
      const current = getOutput(executionId);
      if (data.output.length > current.length) {
        setOutput(executionId, data.output);
        render(data.output);
      }
      if (data.running === false) {
        setRunning(false);
        setPermissions([]);
        setMessages([]);
      }
    };

    const chunkHandler = (data: { id: string; chunk: string; offset?: number }) => {
      if (!matches(data.id)) return;
      const current = getOutput(executionId);
      const offset = data.offset ?? current.length;
      if (offset + data.chunk.length <= current.length) return;
      if (offset > current.length && !allowGap) {
        socket.emit("subscribe:execution", executionId);
        return;
      }
      const unseen = offset < current.length ? data.chunk.slice(current.length - offset) : data.chunk;
      appendOutput(data.id, unseen);
      render(getOutput(executionId));
    };

    const thinkingHandler = (data: { id: string; chunk: string }) => {
      if (!matches(data.id)) return;
      setThinking((prev) => {
        const last = prev[prev.length - 1];
        if (last) {
          const updated = [...prev];
          updated[updated.length - 1] = { ...last, text: last.text + data.chunk };
          return updated;
        }
        return [{ id: counterRef.current++, text: data.chunk }];
      });
    };

    const toolHandler = (data: { id: string; name: string; input: Record<string, unknown> }) => {
      if (!matches(data.id)) return;
      setTools((prev) => [...prev.slice(-30), { id: counterRef.current++, name: data.name, input: data.input }]);
    };

    const taskHandler = (data: TaskEventPayload) => {
      if (!matches(data.id)) return;
      setTasks((prev) => {
        const next = new Map(prev);
        const existing = next.get(data.taskId);
        const merged: SubagentTask = {
          taskId: data.taskId,
          description: data.description ?? existing?.description ?? "Subagent",
          subagentType: data.subagentType ?? existing?.subagentType,
          status: data.phase === "done" ? (data.status ?? "completed") : (data.status ?? existing?.status ?? "running"),
          tokens: data.tokens ?? existing?.tokens,
          toolUses: data.toolUses ?? existing?.toolUses,
          durationMs: data.durationMs ?? existing?.durationMs,
          lastToolName: data.lastToolName ?? existing?.lastToolName,
          summary: data.summary ?? existing?.summary,
          error: data.error ?? existing?.error,
        };
        next.set(data.taskId, merged);
        return next;
      });
    };

    const permissionHandler = (data: { id: string; reqId: string; toolName: string; input: Record<string, unknown> }) => {
      if (!matches(data.id)) return;
      setPermissions((prev) => [...prev.filter((p) => p.reqId !== data.reqId), { reqId: data.reqId, toolName: data.toolName, input: data.input }]);
    };

    const modeHandler = (data: { id: string; mode: PermissionMode }) => {
      if (!matches(data.id)) return;
      setMode(data.mode);
    };

    const slashHandler = (data: { id: string; commands: string[]; runtime?: AgentRuntime }) => {
      if (!matches(data.id)) return;
      receiveSlashCommands(data);
    };

    const compactHandler = (data: { id: string; trigger: string }) => {
      if (!matches(data.id)) return;
      setCompactNotice(data.trigger === "auto" ? "Contexto compactado automaticamente" : "Contexto compactado");
    };

    const checkpointHandler = (data: { id: string; uuid: string }) => {
      if (!matches(data.id)) return;
      setCheckpoints((prev) => [...prev.filter((c) => c.uuid !== data.uuid), { uuid: data.uuid, ts: Date.now() }]);
    };

    const completeHandler = (data: { id: string; info?: { output?: string } }) => {
      if (!matches(data.id)) return;
      if (data.info?.output && data.info.output.length > getOutput(executionId).length) {
        setOutput(executionId, data.info.output);
        render(data.info.output);
      }
      setRunning(false);
      setPermissions([]);
      setMessages([]);
    };

    const stopHandler = (data: { id: string; info?: { output?: string } }) => {
      if (!matches(data.id)) return;
      if (data.info?.output && data.info.output.length > getOutput(executionId).length) {
        setOutput(executionId, data.info.output);
        render(data.info.output);
      }
      setRunning(false);
      setPermissions([]);
      setMessages([]);
    };

    const onVisible = () => {
      if (document.visibilityState === "visible") resubscribe();
    };
    document.addEventListener("visibilitychange", onVisible);

    socket.on("connect", resubscribe);
    socket.on("execution:catchup", catchupHandler);
    socket.on("execution:output", chunkHandler);
    socket.on("execution:thinking", thinkingHandler);
    socket.on("execution:tool", toolHandler);
    socket.on("execution:task", taskHandler);
    socket.on("execution:permission", permissionHandler);
    socket.on("execution:mode", modeHandler);
    socket.on("execution:slash-commands", slashHandler);
    socket.on("execution:compact", compactHandler);
    socket.on("execution:checkpoint", checkpointHandler);
    socket.on("execution:complete", completeHandler);
    socket.on("execution:error", stopHandler);
    socket.on("execution:cancel", stopHandler);

    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      socket.off("connect", resubscribe);
      socket.off("execution:catchup", catchupHandler);
      socket.off("execution:output", chunkHandler);
      socket.off("execution:thinking", thinkingHandler);
      socket.off("execution:tool", toolHandler);
      socket.off("execution:task", taskHandler);
      socket.off("execution:permission", permissionHandler);
      socket.off("execution:mode", modeHandler);
      socket.off("execution:slash-commands", slashHandler);
      socket.off("execution:compact", compactHandler);
      socket.off("execution:checkpoint", checkpointHandler);
      socket.off("execution:complete", completeHandler);
      socket.off("execution:error", stopHandler);
      socket.off("execution:cancel", stopHandler);
      socket.emit("unsubscribe:execution", executionId);
    };
  }, [executionId, render, receiveSlashCommands]);

  const recommendEffort = useCallback(async (prompt: string, target: ExecutionTarget, manual: Effort | null): Promise<{ effort: Effort; auto: boolean; note?: string } | null> => {
    const runtime = activeRuntime;
    const fallback = manual ?? defaultEffortFor(runtime);
    let assessment: ComplexityAssessment;
    try {
      assessment = await assessComplexity(prompt, runtime, target);
    } catch (err) {
      addToast("error", `Não foi possível avaliar a complexidade (${err instanceof Error ? err.message : String(err)}). Usando ${effortLabel(runtime, fallback)}.`);
      return { effort: fallback, auto: false };
    }
    const chosen = manual === null || manual === assessment.effort
      ? assessment.effort
      : await new Promise<Effort | null>((resolve) => setEffortRecommendation({ assessment, selected: manual, runtime, resolve }));
    if (!chosen) return null;
    return { effort: chosen, auto: manual === null, note: `Complexidade ${assessment.complexity}/5 · ${effortLabel(runtime, chosen)}${manual === null ? " (auto)" : ""}` };
  }, [activeRuntime, addToast]);

  const submit = useCallback(() => {
    if (sending || sendingPrivate || assessing || voiceBusy) return;
    const visibleText = input.trim();
    if (uploadingFiles > 0 || preparingImages > 0) {
      addToast("error", "Aguarde o processamento dos anexos.");
      return;
    }
    const files = pendingFiles;
    const text = [visibleText, ...files.map((f) => f.instruction), confidentialFile?.instruction].filter(Boolean).join("\n\n");
    const images = pendingImages;
    if (!text && images.length === 0) return;

    const injectIntoRunning = live && executionId !== null && !queueMode;
    const willQueue = live && executionId !== null && queueMode;
    if (!injectIntoRunning && modelSelection.supported && (!modelSelection.selected || !modelSelection.ready || modelSelection.saving || selectedOutsideSession)) {
      addToast("error", modelSelection.saving ? "Aguarde salvar o modelo." : selectedOutsideSession ? `Esta sessão é ${runtimeLabel(sessionRuntime!)}. Escolha um modelo ${runtimeLabel(sessionRuntime!)} ou inicie uma nova sessão.` : "Escolha um modelo de um provider autenticado.");
      return;
    }

    const dispatch = (chosenEffort: Effort | undefined, effortAuto = false, effortNote?: string) => {
      const msgId = willQueue ? null : counterRef.current++;
      if (msgId !== null) {
        setMessages((prev) => [...prev.slice(-29), { id: msgId, text: [visibleText, ...files.map((f) => `[Anexo: ${f.name}]`), confidentialFile ? "[Arquivo confidencial anexado]" : ""].filter(Boolean).join("\n"), imageCount: images.length, effortNote }]);
      }
      const privateFile = confidentialFile;
      const failed = () => {
        if (msgId !== null) setMessages((prev) => prev.filter((message) => message.id !== msgId));
      };
      const sent = () => {
        setInput((current) => (current.trim() === visibleText ? "" : current));
        setPendingImages((current) => current.filter((image) => !images.includes(image)));
        setPendingFiles((current) => current.filter((file) => !files.includes(file)));
        if (privateFile) setPrivateFile((current) => (current?.file.id === privateFile.id ? null : current));
        const remaining: ComposerDraft = {
          text: getCached<string>(draftCacheKey) ?? "",
          images: getCached<ImageBlock[]>(imagesCacheKey) ?? [],
          files: getCached<PromptAttachment[]>(pendingFilesKey) ?? [],
        };
        persistedDraftRef.current = remaining;
        for (const part of DRAFT_PARTS) void saveDraftPart(draftKey, part, remaining[part]).catch(() => {});
      };

      if (injectIntoRunning) {
        setSending(true);
        api.post<ExecutionSendOutcome>(`/executions/${encodeURIComponent(executionId)}/messages`, images.length > 0 ? { text, blocks: images } : { text })
          .then((outcome) => {
            if (outcome.status === "queued") addToast("info", "A execução anterior já havia terminado — comando enfileirado.");
            if (outcome.status === "restarted") addToast("info", "A execução anterior já havia terminado — comando enviado como nova execução.");
            sent();
          })
          .catch((err: unknown) => {
            failed();
            addToast("error", unsentMessage(err));
          })
          .finally(() => setSending(false));
        return;
      }

      const start = onStartRef.current;
      if (!start) return;
      const m = modeRef.current;
      const opts: StartOpts = { planMode: m === "plan", permissionMode: startPermissionMode(m), effort: chosenEffort, effortAuto, model: modelSelection.selected?.model, skipIsolationInstruction: admin && skipIsolationInstruction };
      const settle = (outcome: void | boolean) => {
        if (outcome === false) {
          failed();
          return;
        }
        sent();
        setSkipIsolationInstruction(false);
        if (m === "plan") setMode("default");
      };
      const rejected = (err: unknown) => {
        failed();
        addToast("error", unsentMessage(err));
      };
      let result: ReturnType<typeof start>;
      try {
        result = start(text, images, opts);
      } catch (err) {
        rejected(err);
        return;
      }
      if (!(result instanceof Promise)) {
        settle(result);
        return;
      }
      setSending(true);
      if (privateFile) setSendingPrivate(true);
      result.then(settle, rejected).finally(() => {
        setSending(false);
        if (privateFile) setSendingPrivate(false);
      });
    };

    if (automaticEffortOnly || injectIntoRunning) {
      dispatch(undefined);
      return;
    }
    const manualEffort = effort === "auto" ? null : effort;
    const target = executionTargetFromBase(base);
    if (!complexityEnabled || !target || !visibleText || visibleText.startsWith("/")) {
      dispatch(manualEffort ?? defaultEffortFor(activeRuntime, activeModel));
      return;
    }
    setAssessing(true);
    void recommendEffort(visibleText, target, manualEffort)
      .then((choice) => { if (choice) dispatch(choice.effort, choice.auto, choice.note); })
      .finally(() => setAssessing(false));
  }, [sending, sendingPrivate, assessing, voiceBusy, uploadingFiles, preparingImages, pendingFiles, setPendingFiles, confidentialFile, admin, skipIsolationInstruction, input, setInput, pendingImages, setPendingImages, live, executionId, queueMode, effort, automaticEffortOnly, base, complexityEnabled, activeRuntime, activeModel, recommendEffort, modelSelection.selected, modelSelection.supported, modelSelection.ready, modelSelection.saving, selectedOutsideSession, sessionRuntime, draftKey, draftCacheKey, imagesCacheKey, pendingFilesKey, addToast]);

  const handleInterrupt = useCallback(() => {
    if (!executionId) return;
    getSocket().emit("execution:interrupt", { id: executionId });
  }, [executionId]);

  const handleSetMode = useCallback((next: PermissionMode) => {
    setMode(next);
    if (executionId) getSocket().emit("execution:set-mode", { id: executionId, mode: next });
  }, [executionId]);

  const handleSetEffort = useCallback((next: EffortSelection) => {
    if (activeRuntime === "codex") setCodexEffort(next);
    else setClaudeEffort(next);
    if (executionId && next !== "auto" && (!liveRuntime || liveRuntime === activeRuntime)) getSocket().emit("execution:set-effort", { id: executionId, effort: next });
  }, [activeRuntime, liveRuntime, executionId, setClaudeEffort, setCodexEffort]);

  const handlePermissionDecision = useCallback((reqId: string, decision: "allow" | "always" | "deny") => {
    if (!executionId) return;
    getSocket().emit("execution:permission:decision", { id: executionId, reqId, decision });
    setPermissions((prev) => prev.filter((p) => p.reqId !== reqId));
  }, [executionId]);

  const handleRewind = useCallback((uuid: string) => {
    if (!executionId) return;
    getSocket().emit("execution:rewind", { id: executionId, uuid });
  }, [executionId]);

  const attachImages = useCallback(async (images: File[]) => {
    const rejected: string[] = [];
    setPreparingImages((n) => n + images.length);
    for (const image of images) {
      try {
        const block = await fileToImageBlock(image);
        const current = pendingImagesRef.current;
        if (current.length >= MAX_IMAGES_PER_MESSAGE || totalImageBytes(current) + block.source.data.length > MAX_MESSAGE_IMAGE_BYTES) {
          rejected.push(image.name || "imagem colada");
          continue;
        }
        const next = [...current, block];
        pendingImagesRef.current = next;
        setPendingImages(next);
        if (!mountedRef.current) void saveDraftPart(draftKey, "images", next).catch(() => {});
      } catch {
        addToast("error", `Não foi possível ler a imagem ${image.name || "colada"}.`);
      } finally {
        setPreparingImages((n) => n - 1);
      }
    }
    if (rejected.length > 0) {
      addToast("error", `Limite por mensagem: ${MAX_IMAGES_PER_MESSAGE} imagens ou ${formatBytes(MAX_MESSAGE_IMAGE_BYTES)}. Não anexadas: ${rejected.join(", ")}. Envie essas imagens em outra mensagem.`);
    }
  }, [draftKey, setPendingImages, addToast]);

  const attachFiles = useCallback(async (files: File[]) => {
    const images = files.filter(isVisionImage);
    const others = files.filter((file) => !isVisionImage(file));
    if (images.length > 0) void attachImages(images);
    if (others.length === 0) return;
    if (!base) {
      addToast("error", "Este terminal aceita apenas imagens PNG, JPEG, GIF ou WebP.");
      return;
    }
    const tooLarge = others.filter((file) => file.size > MAX_PROMPT_ATTACHMENT_BYTES);
    if (tooLarge.length > 0) addToast("error", `Arquivo maior que ${MAX_PROMPT_ATTACHMENT_BYTES / (1024 * 1024)} MB: ${tooLarge.map((f) => f.name).join(", ")}`);
    const accepted = others.filter((file) => file.size <= MAX_PROMPT_ATTACHMENT_BYTES);
    setUploadingFiles((n) => n + accepted.length);
    await Promise.all(accepted.map(async (file) => {
      try {
        const attachment = await uploadPromptAttachment(base, file);
        setPendingFiles((prev) => [...prev, attachment]);
        if (!mountedRef.current) void saveDraftPart(draftKey, "files", getCached<PromptAttachment[]>(pendingFilesKey) ?? []).catch(() => {});
      } catch (err) {
        addToast("error", `Não foi possível anexar ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setUploadingFiles((n) => n - 1);
      }
    }));
  }, [base, pendingFilesKey, draftKey, addToast, attachImages, setPendingFiles]);

  const removePendingFile = useCallback((attachment: PromptAttachment) => {
    setPendingFiles((prev) => prev.filter((f) => f.id !== attachment.id));
    if (base) void removePromptAttachment(base, attachment.id).catch(() => {});
  }, [base, setPendingFiles]);

  // Planilhas e editores colocam no clipboard o texto e uma "foto" do mesmo conteúdo:
  // com texto presente, imagens são só renderização e ficam de fora.
  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const hasText = e.clipboardData.getData("text/plain").length > 0;
    const files = Array.from(e.clipboardData.files).filter((file) => !hasText || !file.type.startsWith("image/"));
    if (files.length === 0) return;
    e.preventDefault();
    void attachFiles(files);
  }, [attachFiles]);

  const selectSlash = useCallback((cmd: string) => {
    setInput(`/${cmd} `);
    setSlashIndex(0);
    setSlashDismissed(false);
    slashInputRef.current?.focus();
  }, []);

  const appendTranscription = useCallback((text: string) => {
    setInput((current) => (current.trim() ? `${current.trimEnd()} ${text}` : text));
    requestAnimationFrame(() => { if (slashInputRef.current) fitComposer(slashInputRef.current); });
  }, [setInput]);
  const nothingToSend = !input.trim() && pendingImages.length === 0 && pendingFiles.length === 0 && !confidentialFile;

  const slashActive = input.startsWith("/") && !input.slice(1).includes(" ") && !slashDismissed;
  const slashMatches = slashActive
    ? slashCommands.filter((c) => c.toLowerCase().startsWith(input.slice(1).toLowerCase()))
    : [];
  const slashSel = Math.min(slashIndex, Math.max(0, slashMatches.length - 1));

  const modelControl = onStart && modelSelection.supported ? (
    <ModelSelector models={selectableModels} value={modelSelection.model} disabled={(live && !composingForQueue) || modelSelection.saving || !modelSelection.ready}
      onChange={(model) => { void modelSelection.select(model).catch((err) => addToast("error", err instanceof Error ? err.message : "Falha ao salvar modelo")); }} />
  ) : showModelBadge ? <span className="text-sm text-text-secondary">{currentModel.displayName}</span> : null;

  const conversationOptions = (
      <div className="terminal-options flex items-center gap-2 flex-wrap text-xs shrink-0">
        {mobile && inputControls && <div className="terminal-option-group"><span className="terminal-option-label">Sessão e envio</span>{inputControls}</div>}
        {mobile && modelControl && <div className="terminal-option-group"><span className="terminal-option-label">Modelo</span>{modelControl}</div>}
        {controls && <div className="terminal-option-group"><span className="terminal-option-label">Personalizar a execução</span>{controls}</div>}
        <div className="terminal-option-group"><span className="terminal-option-label">Permissões de execução</span>
        <button
          type="button"
          aria-pressed={mode === "bypassPermissions"}
          onClick={() => handleSetMode(mode === "bypassPermissions" ? "default" : "bypassPermissions")}
          title="Permissões automáticas: executa tudo sem pedir aprovação. Pode ligar/desligar durante o processamento (equivalente ao Shift+Tab do CLI)."
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium border transition-colors ${
            mode === "bypassPermissions"
              ? "bg-warning/20 text-warning border-warning/40"
              : "text-text-muted border-border hover:text-text-secondary"
          }`}
        >
          <Zap size={12} /> {`Aprovação automática ${mode === "bypassPermissions" ? "ligada" : "desligada"}`}
        </button>
        <div className="flex items-center gap-1">
          {MODE_ORDER.map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => handleSetMode(m)}
              className={`px-1.5 py-0.5 rounded text-[11px] font-medium transition-colors ${
                mode === m
                  ? "bg-accent/20 text-accent border border-accent/40"
                  : "text-text-muted hover:text-text-secondary border border-transparent"
              }`}
            >
              {MODE_LABELS[m]}
            </button>
          ))}
        </div>
            {admin && (!live || queueMode) && (
              <label className="flex items-center gap-1.5 text-xs text-text-muted" title="Omite a instrução que limita o acesso à pasta do projeto neste envio">
                <input type="checkbox" checked={skipIsolationInstruction} onChange={(e) => setSkipIsolationInstruction(e.target.checked)} />
                Não enviar isolamento
              </label>
            )}
        </div>
        <div className="terminal-option-group"><span className="terminal-option-label">Esforço do modelo</span>{automaticEffortOnly
          ? <span className="text-xs text-text-secondary capitalize" title="O esforço é definido automaticamente pela complexidade de cada prompt">{effortSummary}</span>
          : <EffortSelector runtime={activeRuntime} model={activeModel} value={effort} autoAvailable={autoEffortAvailable} onChange={handleSetEffort} />}</div>
      </div>
  );

  return (
    <div className="terminal flex flex-col w-full h-full min-h-0 gap-2">
      {compactNotice && (
        <div className="flex items-center gap-1.5 text-xs text-warning bg-warning/10 border border-warning/30 rounded-md px-2 py-1 shrink-0">
          <AlertTriangle size={12} />
          {compactNotice}
        </div>
      )}

      <div className="terminal-output-frame">
      <div
        ref={containerRef}
        className="terminal-output activity-output flex-1 rounded-md overflow-auto bg-bg p-3 md:p-4 text-sm text-text-primary min-h-0 space-y-2"
      >
        {!html && !live && !messages.length && onStart && <div className="terminal-empty flex h-full flex-col justify-center items-start gap-3 p-2 md:p-6">
          <MessageCircle size={28} className="text-accent" />
          <h2 className="text-xl font-semibold">O que vamos fazer?</h2>
          <p className="text-sm text-text-secondary max-w-sm">Envie uma mensagem para começar ou abra o histórico para consultar o trabalho anterior.</p>
        </div>}
        <SelectionSafeHtml html={html} />

        {thinking.length > 0 && (
          <div className="border border-border/60 rounded-md p-2 bg-surface/40">
            <button
              type="button"
              onClick={() => setThinkingCollapsed((v) => !v)}
              className="flex items-center gap-1 text-xs text-text-muted hover:text-text-secondary transition-colors"
            >
              <Brain size={12} />
              <ChevronDown size={12} className={`transition-transform ${thinkingCollapsed ? "-rotate-90" : ""}`} />
              Pensamento ({thinking.length})
            </button>
            {!thinkingCollapsed && (
              <div className="mt-1 space-y-1.5">
                {thinking.map((t) => (
                  <p key={t.id} className="text-xs italic text-text-muted whitespace-pre-wrap break-words">{t.text}</p>
                ))}
              </div>
            )}
          </div>
        )}

        {tools.length > 0 && (
          <div className="space-y-1">
            {tools.map((t) => {
              const detail = formatToolDetail(t.name, t.input);
              return (
                <div key={t.id} className="flex items-start gap-1.5 text-xs min-w-0">
                  <Wrench size={12} className="text-accent mt-0.5 shrink-0" />
                  <span className="font-mono text-accent shrink-0">{t.name}</span>
                  {detail && (
                    <span className="font-mono text-text-muted truncate" title={detail}>{detail}</span>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {tasks.size > 0 && (
          <div className="border border-border/60 rounded-md p-2 bg-surface/40 space-y-1">
            <div className="flex items-center gap-1.5 text-xs text-text-muted">
              <Users size={12} />
              Subagentes ({[...tasks.values()].filter((t) => t.status === "running").length} ativos / {tasks.size})
            </div>
            {[...tasks.values()].map((t) => {
              const meta = [
                t.toolUses != null ? `${t.toolUses} tools` : null,
                t.tokens != null ? `${formatTokens(t.tokens)} tok` : null,
                t.durationMs != null ? formatDuration(t.durationMs) : null,
              ].filter(Boolean).join(" · ");
              return (
                <div key={t.taskId} className="flex items-start gap-1.5 text-xs min-w-0">
                  {t.status === "running" ? (
                    <Loader2 size={12} className="text-accent mt-0.5 shrink-0 animate-spin" />
                  ) : t.status === "completed" ? (
                    <CheckCircle2 size={12} className="text-green-500 mt-0.5 shrink-0" />
                  ) : (
                    <XCircle size={12} className="text-red-500 mt-0.5 shrink-0" />
                  )}
                  {t.subagentType && <span className="font-mono text-accent shrink-0">{t.subagentType}</span>}
                  <div className="min-w-0 flex-1">
                    <div className="text-text-secondary break-words">{t.description}</div>
                    {(t.status === "failed" || t.status === "killed" || t.status === "stopped") && (
                      <div className="text-red-400 whitespace-pre-wrap break-words mt-1">
                        {t.status === "failed" ? "Falhou" : "Interrompido"}: {t.error || t.summary || `O provedor não enviou detalhes (tarefa ${t.taskId}).`}
                      </div>
                    )}
                  </div>
                  {t.status === "running" && t.lastToolName && (
                    <span className="font-mono text-text-muted shrink-0">{t.lastToolName}</span>
                  )}
                  {meta && <span className="text-text-muted shrink-0 ml-auto">{meta}</span>}
                </div>
              );
            })}
          </div>
        )}

        {checkpoints.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {checkpoints.map((c) => (
              <button
                key={c.uuid}
                type="button"
                onClick={() => handleRewind(c.uuid)}
                title="Reverter para este ponto"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-text-muted border border-border hover:border-accent hover:text-accent transition-colors"
              >
                <History size={11} />
                Reverter
              </button>
            ))}
          </div>
        )}
          {messages.length > 0 && (
            <div className="space-y-2 pt-3">
              {messages.slice(-6).map((m) => (
                <div key={m.id} className="flex items-start gap-2 text-sm bg-surface rounded-xl p-3 ml-6">
                  <span className="text-text-muted shrink-0">›</span>
                  <span className="flex-1 text-text-secondary whitespace-pre-wrap break-words min-w-0 max-h-20 overflow-y-auto">
                    {m.text || (m.imageCount > 0 ? `(${m.imageCount} imagem${m.imageCount > 1 ? "s" : ""})` : "")}
                    {m.text && m.imageCount > 0 ? ` (+${m.imageCount} img)` : ""}
                  </span>
                  {m.effortNote && <span className="shrink-0 text-[11px] text-text-muted">{m.effortNote}</span>}
                </div>
              ))}
            </div>
          )}

      </div>
      {overlay && <div className="conversation-question-overlay">{overlay}</div>}
      <GameLauncher executionId={executionId} live={live} awaitingInput={permissions.length > 0 || Boolean(overlay)} activity={tools[tools.length - 1]?.name} />
      </div>

      {permissions.length > 0 && (
        <div className="space-y-2 shrink-0">
          {permissions.map((p) => (
            <PermissionPrompt key={p.reqId} request={p} onDecision={handlePermissionDecision} />
          ))}
        </div>
      )}

      {base && <MdLinksBar paths={mdPaths} base={base} />}

      {mobile ? (
        <div className="terminal-mobile-options flex items-center justify-between gap-2 px-1">
          <span className="text-xs text-text-secondary truncate">{modelSelection.selected?.displayName ?? currentModel.displayName} · {mode === "bypassPermissions" ? "Automático" : MODE_LABELS[mode]}</span>
          <button type="button" onClick={() => setOptionsOpen(true)} aria-label="Opções da conversa" className="flex shrink-0 items-center gap-2 text-sm text-text-secondary"><SlidersHorizontal size={18} />Opções</button>
          <Modal open={optionsOpen} onClose={() => setOptionsOpen(false)} title="Opções da conversa">{conversationOptions}</Modal>
        </div>
      ) : (
        <div className="conversation-toolbar">
          <div className="conversation-toolbar-main">
            {inputControls && <div className="conversation-session"><span className="terminal-option-label">Sessão</span><div className="conversation-session-controls">{inputControls}</div></div>}
            <div className="conversation-model"><span className="terminal-option-label">Modelo</span>{modelControl}</div>
            <button type="button" aria-label="Opções da conversa" aria-expanded={optionsOpen} aria-controls={optionsId}
              onClick={() => setOptionsOpen((open) => !open)} className={`conversation-configure ${optionsOpen ? "text-accent border-accent/50" : "text-text-secondary border-border"}`}>
              <SlidersHorizontal size={16} />Configurar<ChevronDown size={14} className={optionsOpen ? "rotate-180" : ""} />
            </button>
          </div>
          <div className="conversation-summary">
            <span className={mode === "bypassPermissions" ? "text-warning" : ""}>{mode === "bypassPermissions" ? "Aprovação automática ligada" : MODE_LABELS[mode]}</span>
            <span>Esforço: <span className="capitalize">{effortSummary}</span></span>
            {configurationSummary && <span>{configurationSummary}</span>}
          </div>
          {optionsOpen && <div id={optionsId} role="region" aria-label="Configurações da conversa" className="conversation-settings">{conversationOptions}</div>}
        </div>
      )}

      {onStart && (
        <div
          className="terminal-composer shrink-0 space-y-1.5"
          onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
          onDrop={(e) => {
            if (e.dataTransfer.files.length === 0) return;
            e.preventDefault();
            void attachFiles(Array.from(e.dataTransfer.files));
          }}
        >
          {(pendingFiles.length > 0 || uploadingFiles > 0) && (
            <div className="flex flex-wrap gap-1.5">
              {pendingFiles.map((file) => (
                <div key={file.id} className="inline-flex items-center gap-1.5 max-w-full rounded border border-border bg-surface px-2 py-1 text-xs" title={`${file.name} · ${file.mediaType}`}>
                  <FileText size={12} className="shrink-0 text-text-muted" aria-hidden="true" />
                  <span className="truncate text-text-primary">{file.name}</span>
                  <span className="shrink-0 text-text-muted">{formatBytes(file.size)}</span>
                  <button type="button" onClick={() => removePendingFile(file)} aria-label={`Remover ${file.name}`} className="shrink-0 text-text-muted hover:text-danger">
                    <X size={12} />
                  </button>
                </div>
              ))}
              {uploadingFiles > 0 && (
                <div className="inline-flex items-center gap-1.5 rounded border border-border px-2 py-1 text-xs text-text-muted">
                  <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                  Enviando {uploadingFiles} arquivo{uploadingFiles > 1 ? "s" : ""}…
                </div>
              )}
            </div>
          )}
          {(pendingImages.length > 0 || preparingImages > 0) && (
            <div className="space-y-1">
              <div className={`flex flex-wrap items-center gap-2 text-[11px] ${pendingImagesBytes > MAX_MESSAGE_IMAGE_BYTES * 0.8 ? "text-warning" : "text-text-muted"}`}>
                <span>{pendingImages.length} {pendingImages.length === 1 ? "imagem" : "imagens"} · {formatBytes(pendingImagesBytes)} de {formatBytes(MAX_MESSAGE_IMAGE_BYTES)} por mensagem</span>
                {preparingImages > 0 && (
                  <span className="inline-flex items-center gap-1 text-text-muted">
                    <Loader2 size={11} className="animate-spin" aria-hidden="true" />
                    Preparando {preparingImages} {preparingImages === 1 ? "imagem" : "imagens"}…
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {pendingImages.map((img, idx) => (
                  <div key={idx} className="relative">
                    <img
                      src={`data:${img.source.media_type};base64,${img.source.data}`}
                      alt={`Imagem anexada ${idx + 1}`}
                      className="h-12 w-12 object-cover rounded border border-border"
                    />
                    <button
                      type="button"
                      aria-label={`Remover imagem ${idx + 1}`}
                      onClick={() => setPendingImages((prev) => prev.filter((_, i) => i !== idx))}
                      className="absolute -top-1 -right-1 bg-bg border border-border rounded-full w-4 h-4 flex items-center justify-center text-[10px] text-text-muted hover:text-danger"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="composer-row relative flex items-end gap-2">
            {slashMatches.length > 0 && (
              <div className="absolute bottom-full left-0 mb-1 w-72 max-w-full max-h-56 overflow-auto rounded-md border border-border bg-surface shadow-lg z-20 py-1">
                {slashMatches.map((cmd, i) => (
                  <button
                    key={cmd}
                    type="button"
                    onMouseDown={(e) => { e.preventDefault(); selectSlash(cmd); }}
                    onMouseEnter={() => setSlashIndex(i)}
                    className={`flex items-center gap-1.5 w-full text-left px-3 py-1.5 text-xs ${
                      i === slashSel ? "bg-accent/15 text-accent" : "text-text-secondary hover:bg-surface-hover"
                    }`}
                  >
                    <Slash size={11} className="shrink-0 opacity-60" />
                    /{cmd}
                  </button>
                ))}
              </div>
            )}
            <textarea
              ref={slashInputRef}
              aria-label="Mensagem"
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                setSlashIndex(0);
                setSlashDismissed(false);
                fitComposer(e.target);
              }}
              onKeyDown={(e) => {
                if (slashMatches.length > 0) {
                  if (e.key === "ArrowDown") { e.preventDefault(); setSlashIndex((slashSel + 1) % slashMatches.length); return; }
                  if (e.key === "ArrowUp") { e.preventDefault(); setSlashIndex((slashSel - 1 + slashMatches.length) % slashMatches.length); return; }
                  if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); selectSlash(slashMatches[slashSel]); return; }
                  if (e.key === "Escape") { e.preventDefault(); setSlashDismissed(true); return; }
                }
                if (e.key === "Enter" && !e.shiftKey && !mobile && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
              onPaste={handlePaste}
              readOnly={assessing || sending}
              placeholder={mobile ? (live && queueMode ? "Na fila…" : "Mensagem…") : live ? (queueMode ? "Mensagem... (vai pra fila durante a execução)" : "Mensagem... (enviada na hora durante a execução)") : (startPlaceholder ?? "Mensagem... (Enter envia, / para comandos, cole ou arraste arquivos)")}
              rows={1}
              className="composer-input min-w-0 flex-1 bg-surface border border-border rounded-xl md:rounded-md px-3 py-2 md:py-1.5 text-base md:text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent resize-none overflow-y-auto"
              style={{ maxHeight: MAX_COMPOSER_HEIGHT }}
            />

            <label
              title={base ? "Anexar arquivo" : "Anexar imagem"}
              className="composer-attachment flex items-center justify-center h-11 w-11 md:h-auto md:w-auto shrink-0 p-1.5 rounded-xl text-text-muted hover:text-text-secondary hover:bg-surface-hover transition-colors cursor-pointer"
            >
              <Paperclip size={mobile ? 20 : 14} aria-hidden="true" />
              <span className="sr-only">{base ? "Anexar arquivo" : "Anexar imagem"}</span>
              <input
                type="file"
                accept={base ? undefined : "image/png,image/jpeg,image/gif,image/webp"}
                multiple
                className="sr-only"
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = "";
                  if (files.length > 0) void attachFiles(files);
                }}
              />
            </label>
            {base && <ConfidentialAttachment key={base} base={base} attachment={confidentialFile} disabled={sendingPrivate} onChange={(file) => setPrivateFile(file ? { base, file } : null)} />}
            {(!mobile || voiceBusy || !input.trim()) && (
              <VoiceInput key={draftKey} onTranscription={appendTranscription} onBusyChange={setVoiceBusy} disabled={assessing || sending} iconSize={mobile ? 20 : 14} />
            )}
            {(!mobile || (!voiceBusy && !nothingToSend)) && <button
              type="button"
              onClick={submit}
              aria-label="Enviar mensagem"
              title={assessing ? "Avaliando complexidade…" : sending ? "Enviando…" : undefined}
              disabled={assessing || sending || sendingPrivate || uploadingFiles > 0 || preparingImages > 0 || voiceBusy || nothingToSend || (modelSelection.supported && modelSelection.saving)}
              className="inline-flex items-center justify-center shrink-0 h-11 w-11 md:h-auto md:w-auto p-1.5 rounded-xl md:rounded-md bg-accent hover:bg-accent-hover text-white transition-colors disabled:opacity-50 disabled:pointer-events-none"
            >
              {assessing || sending ? <Loader2 size={mobile ? 20 : 14} className="animate-spin" /> : <Send size={mobile ? 20 : 14} />}
            </button>}
            {live && (
              <button
                type="button"
                onClick={handleInterrupt}
                title="Interromper"
                className="inline-flex items-center justify-center shrink-0 h-11 w-11 md:h-auto md:w-auto p-1.5 rounded-xl md:rounded-md bg-danger/15 text-danger hover:bg-danger/25 transition-colors"
              >
                <Square size={14} />
              </button>
            )}
          </div>
        </div>
      )}
      <EffortRecommendationDialog
        recommendation={effortRecommendation}
        onChoose={(chosen) => { effortRecommendation?.resolve(chosen); setEffortRecommendation(null); }}
      />
    </div>
  );
}
