import type { HistoryEntry } from "../history.js";
import type { AgentRuntime } from "../providers/llm.js";
import { splitFormattedOutput, type ToolAction, type ToolActionKind } from "../brain/claudemar/actions.js";
import type { TranscriptEntry } from "../brain/claudemar/transcript.js";

export interface SessionRecord {
  agentName: string;
  sessionName: string;
  runtime: AgentRuntime;
  complete: boolean;
  entries: TranscriptEntry[];
}

const MAX_ENTRY_CHARS = 30_000;
const CLIP_HEAD_RATIO = 0.5;

const RUNTIME_LABELS: Record<AgentRuntime, string> = { claude: "Claude", codex: "Codex" };

const ACTION_LABELS: Record<ToolActionKind, string> = {
  write: "Arquivo criado ou reescrito",
  edit: "Arquivo editado",
  delete: "Arquivo removido",
  command: "Comando executado",
  subagent: "Subagente",
  web: "Consulta na web",
  tool: "Ferramenta usada",
  question: "Pergunta ao usuário",
  plan: "Plano apresentado",
};

function clip(text: string): string {
  if (text.length <= MAX_ENTRY_CHARS) return text;
  const head = Math.floor(MAX_ENTRY_CHARS * CLIP_HEAD_RATIO);
  const tail = MAX_ENTRY_CHARS - head;
  return `${text.slice(0, head).trimEnd()}\n\n[… ${text.length - MAX_ENTRY_CHARS} caracteres omitidos …]\n\n${text.slice(text.length - tail).trimStart()}`;
}

function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

function timestamp(at: string | null): string {
  if (!at || Number.isNaN(Date.parse(at))) return "";
  return ` · ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function renderAction(action: ToolAction): string {
  const label = ACTION_LABELS[action.kind];
  const detail = clip(action.detail.trim());
  if (action.kind === "command" || action.kind === "plan" || detail.includes("\n")) return `**${label}**\n\n${fenced(detail)}`;
  return `**${label}:** ${detail.includes("`") ? detail : `\`${detail}\``}`;
}

// Sem o transcript em disco, o registro das execuções ainda traz os pedidos, as respostas e as
// ações; a ordem entre texto e ações dentro de cada execução se perde.
export function historyEntries(history: HistoryEntry[]): TranscriptEntry[] {
  return history.flatMap((entry): TranscriptEntry[] => {
    const { text, actions } = splitFormattedOutput(entry.output ?? "");
    return [
      { kind: "user", at: entry.startedAt, text: entry.prompt },
      ...actions.map((action): TranscriptEntry => ({ kind: "action", at: null, action })),
      ...(text ? [{ kind: "assistant" as const, at: entry.completedAt, text }] : []),
    ];
  });
}

export function renderSessionRecord(record: SessionRecord): string {
  const origin = record.complete
    ? "transcript completo da sessão"
    : "registro das execuções (o transcript original não está mais no servidor, então respostas longas podem estar resumidas)";
  const parts: string[] = [
    `# Histórico da sessão "${record.sessionName}"`,
    [`- Agente: ${record.agentName}`, `- Runtime: ${RUNTIME_LABELS[record.runtime]}`, `- Origem: ${origin}`].join("\n"),
    "Este arquivo registra, em ordem, o que o usuário pediu, o que o agente respondeu e o que o agente executou. " +
      "As saídas dos comandos e o conteúdo dos arquivos não fazem parte do registro.",
    "---",
  ];
  let agentTurn = false;
  for (const entry of record.entries) {
    if (entry.kind === "user") {
      parts.push(`## Usuário${timestamp(entry.at)}`, clip(entry.text.trim()));
      agentTurn = false;
      continue;
    }
    if (!agentTurn) {
      parts.push(`## Agente${timestamp(entry.at)}`);
      agentTurn = true;
    }
    parts.push(entry.kind === "assistant" ? clip(entry.text.trim()) : renderAction(entry.action));
  }
  return `${parts.join("\n\n")}\n`;
}
