import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type { RowDataPacket } from "mysql2/promise";
import { config } from "../config.js";
import { query } from "../database.js";
import { loadHistory } from "../history.js";
import { inferRuntimeFromModel } from "../models-discovery.js";
import type { AgentRuntime } from "../providers/llm.js";
import { sessionNamesManager } from "../session-names-manager.js";
import { readClaudeTranscript } from "../brain/claudemar/claude-transcript.js";
import { readCodexTranscript } from "../brain/claudemar/codex-transcript.js";
import { createRedactor, redactDeep } from "../brain/claudemar/redact.js";
import type { Transcript } from "../brain/claudemar/transcript.js";
import { ensureSkillCreator, SKILL_CREATOR_NAME, SKILL_CREATOR_PLUGIN } from "./skill-creator.js";
import { historyEntries, renderSessionRecord } from "./skill-session-record.js";
import { agentSkillNames } from "./skills.js";

export class SkillCreationError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface SkillSourceSession {
  sessionId: string;
  name: string;
  runtime: AgentRuntime;
  startedAt: string;
  lastActivityAt: string;
  executions: number;
  firstPrompt: string;
}

export interface SkillCreationSource {
  sessionName: string;
  path: string;
}

export interface SkillCreationPromptInput {
  runtime: AgentRuntime;
  request: string;
  agentRoot: string;
  skillDir: string;
  existingSkills: string[];
  source: SkillCreationSource | null;
}

export interface SkillCreationInput {
  agentName: string;
  agentRoot: string;
  runtime: AgentRuntime;
  request: string;
  sourceSessionId?: string;
}

export interface SkillCreationPlan {
  prompt: string;
  plugins: string[];
}

const MAX_SOURCE_SESSIONS = 100;
const MAX_SOURCE_EXECUTIONS = 500;
const PROMPT_PREVIEW_CHARS = 240;
const SOURCES_DIR = join(".claude", "skill-sources");
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_ID_RE = /^[0-9a-fA-F-]{8,64}$/;

const QUESTION_TOOLS: Record<AgentRuntime, string> = {
  claude: "AskUserQuestion",
  codex: "mcp__user_input__request_user_input",
};

interface SourceSessionRow extends RowDataPacket {
  session_id: string;
  executions: number;
  first_at: Date | string;
  last_at: Date | string;
  first_prompt: string | null;
  model: string | null;
  runtime: string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(`${String(value).replace(" ", "T")}Z`).toISOString();
}

function runtimeOf(runtime: string | null | undefined, model: string | null | undefined): AgentRuntime {
  return runtime === "codex" || runtime === "claude" ? runtime : inferRuntimeFromModel(model ?? undefined);
}

function sessionLabel(sessionId: string): string {
  return sessionNamesManager.getName(sessionId) ?? sessionId.slice(0, 8);
}

export async function listSkillSourceSessions(agentName: string): Promise<SkillSourceSession[]> {
  const rows = await query<SourceSessionRow[]>(
    `SELECT s.session_id, s.executions, s.first_at, s.last_at, LEFT(f.prompt, ${PROMPT_PREVIEW_CHARS}) AS first_prompt, f.model, f.runtime
     FROM (
       SELECT session_id, COUNT(*) AS executions, MIN(started_at) AS first_at, MAX(started_at) AS last_at
       FROM execution_history
       WHERE target_type = 'agent' AND target_name = ? AND session_id IS NOT NULL AND session_id <> ''
       GROUP BY session_id
       ORDER BY last_at DESC
       LIMIT ${MAX_SOURCE_SESSIONS}
     ) s
     JOIN (
       SELECT session_id, prompt, model, runtime,
              ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY started_at ASC, id ASC) AS rn
       FROM execution_history
       WHERE target_type = 'agent' AND target_name = ? AND session_id IS NOT NULL
     ) f ON f.session_id = s.session_id AND f.rn = 1
     ORDER BY s.last_at DESC`,
    [agentName, agentName],
  );
  return rows.map((row) => ({
    sessionId: row.session_id,
    name: sessionLabel(row.session_id),
    runtime: runtimeOf(row.runtime, row.model),
    startedAt: iso(row.first_at),
    lastActivityAt: iso(row.last_at),
    executions: Number(row.executions),
    firstPrompt: (row.first_prompt ?? "").replace(/\s+/g, " ").trim(),
  }));
}

async function readTranscript(runtime: AgentRuntime, sessionId: string): Promise<Transcript | null> {
  try {
    return await (runtime === "codex" ? readCodexTranscript(sessionId) : readClaudeTranscript(sessionId));
  } catch (err) {
    console.warn(`[skills] transcript da sessão ${sessionId} indisponível:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

async function sweepExpiredSources(dir: string): Promise<void> {
  if (config.promptAttachmentRetentionDays <= 0) return;
  const cutoff = Date.now() - config.promptAttachmentRetentionDays * DAY_MS;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(dir, entry.name);
    if ((await stat(path)).mtimeMs < cutoff) await rm(path, { force: true });
  }
}

// O histórico fica dentro do agente: os dois runtimes leem sem sair do diretório de trabalho, que é
// o limite que as instruções da sessão impõem. Vale o mesmo prazo de retenção dos anexos de prompt.
export async function exportSessionForSkill(agentName: string, agentRoot: string, sessionId: string): Promise<SkillCreationSource> {
  if (!SESSION_ID_RE.test(sessionId)) throw new SkillCreationError(400, "Sessão inválida.");
  const history = await loadHistory(MAX_SOURCE_EXECUTIONS, "agent", agentName, sessionId);
  if (history.length === 0) throw new SkillCreationError(404, "Essa sessão não pertence a este agente ou não tem histórico.");
  const last = history[history.length - 1];
  const runtime = runtimeOf(last.runtime, last.model);
  const transcript = await readTranscript(runtime, sessionId);
  const complete = Boolean(transcript && transcript.entries.length > 0);
  const redact = await createRedactor();
  const sessionName = sessionLabel(sessionId);
  const markdown = renderSessionRecord({
    agentName,
    sessionName,
    runtime,
    complete,
    entries: redactDeep(complete ? transcript!.entries : historyEntries(history), redact),
  });
  const dir = resolve(agentRoot, SOURCES_DIR);
  await mkdir(dir, { recursive: true });
  await sweepExpiredSources(dir);
  const path = join(dir, `sessao-${sessionId.toLowerCase()}.md`);
  const staging = `${path}.${randomUUID()}.tmp`;
  await writeFile(staging, markdown);
  await rename(staging, path);
  return { sessionName, path };
}

function sourceParagraph(source: SkillCreationSource): string {
  return (
    `A sessão "${source.sessionName}" deste agente já fez o trabalho que a skill deve reproduzir. ` +
    `O histórico dela está em ${source.path}: são os pedidos do usuário, as respostas do agente, os comandos executados e os arquivos criados ou alterados, em ordem. ` +
    "Leia o arquivo inteiro antes da entrevista e tire dele o fluxo, as ferramentas usadas, as correções que o usuário fez e os formatos de entrada e saída. " +
    "Pergunte ao usuário só o que o histórico não responde e confirme com ele o que você entendeu antes de escrever a skill. " +
    "Os arquivos citados no histórico podem ainda estar no diretório do agente."
  );
}

function environmentNotes(input: SkillCreationPromptInput): string[] {
  const skillsDir = `${input.agentRoot}/.claude/skills`;
  const workDir = `${input.agentRoot}/output/${SKILL_CREATOR_NAME}`;
  const taken = input.existingSkills.length > 0 ? ` Estes nomes já estão em uso neste agente: ${input.existingSkills.join(", ")}.` : "";
  const notes = [
    `O usuário conversa com você por um painel web e não tem terminal nem navegador neste servidor. Faça a entrevista com a ferramenta ${QUESTION_TOOLS[input.runtime]}, agrupando as perguntas relacionadas em cada chamada, e espere as respostas antes de escrever a skill.`,
    `Salve a skill em ${skillsDir}/<nome-da-skill>/. É dessa pasta que o agente carrega as skills: ela passa a valer assim que o SKILL.md é gravado e não precisa ser empacotada em .skill.`,
    `O nome da pasta e o campo name do frontmatter são iguais e usam letras minúsculas, números e hífens, com até 64 caracteres.${taken}`,
    `Guarde casos de teste, resultados e relatórios em ${workDir}/<nome-da-skill>/, fora da pasta da skill. O usuário abre e baixa esses arquivos pela aba Saídas do painel.`,
    "Para a revisão dos resultados, gere o visualizador com --static nessa pasta de saída e peça a avaliação do usuário aqui na conversa.",
    "Converse e escreva a skill no idioma do pedido do usuário.",
  ];
  if (input.runtime === "codex") {
    notes.push(
      "Neste runtime não há subagentes nem o comando claude: rode os casos de teste você mesmo, um de cada vez, e deixe de fora a comparação com linha de base, o benchmark quantitativo e a otimização de descrição, como o SKILL.md orienta para ambientes sem subagentes.",
    );
  }
  return notes;
}

// No Claude a skill é invocada pelo plugin carregado na sessão. No Codex ela é indicada pelo caminho,
// porque o Codex já traz uma skill embutida com o mesmo nome.
export function buildSkillCreationPrompt(input: SkillCreationPromptInput): string {
  const lead = input.runtime === "claude"
    ? `/${SKILL_CREATOR_PLUGIN}:${SKILL_CREATOR_NAME} Crie uma skill nova para este agente a partir do pedido abaixo.`
    : `Use a skill ${SKILL_CREATOR_NAME} da Anthropic, que está em ${input.skillDir}. Leia ${input.skillDir}/SKILL.md inteiro antes de começar e siga o processo descrito nele; os caminhos relativos que ele cita (agents/, scripts/, references/, eval-viewer/, assets/) partem dessa pasta. Não use a skill ${SKILL_CREATOR_NAME} embutida do Codex.\n\nCrie uma skill nova para este agente a partir do pedido abaixo.`;
  const sections = [lead, `Pedido do usuário:\n${input.request.trim()}`];
  if (input.source) sections.push(sourceParagraph(input.source));
  sections.push(`Sobre este ambiente (Claudemar):\n${environmentNotes(input).map((note) => `- ${note}`).join("\n")}`);
  return sections.join("\n\n");
}

export async function planSkillCreation(input: SkillCreationInput): Promise<SkillCreationPlan> {
  const request = input.request.trim();
  if (!request) throw new SkillCreationError(400, "Descreva o que a skill deve fazer.");
  let install;
  try {
    install = await ensureSkillCreator(input.agentRoot);
  } catch (err) {
    throw new SkillCreationError(502, err instanceof Error ? err.message : String(err));
  }
  const source = input.sourceSessionId ? await exportSessionForSkill(input.agentName, input.agentRoot, input.sourceSessionId) : null;
  return {
    prompt: buildSkillCreationPrompt({
      runtime: input.runtime,
      request,
      agentRoot: input.agentRoot,
      skillDir: install.skillDir,
      existingSkills: agentSkillNames(input.agentName),
      source,
    }),
    plugins: input.runtime === "claude" ? [install.pluginDir] : [],
  };
}
