const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  green: "\x1b[32m",
  magenta: "\x1b[35m",
  gray: "\x1b[90m",
};

const TOOL_LINE_PREFIX = `${ANSI.cyan}${ANSI.bold}> `;

export function formatToolUse(name: string, input: Record<string, unknown>): string {
  const label = `${TOOL_LINE_PREFIX}${name}${ANSI.reset}`;
  let detail = "";

  switch (name) {
    case "Read":
      detail = `${ANSI.gray}${withoutEscapes(input.file_path)}${ANSI.reset}`;
      break;
    case "Write":
    case "Edit":
      detail = `${ANSI.yellow}${withoutEscapes(input.file_path)}${ANSI.reset}`;
      break;
    case "Bash":
      detail = `${ANSI.dim}${withoutEscapes(input.command).slice(0, 120)}${ANSI.reset}`;
      break;
    case "Glob":
    case "Grep":
      detail = `${ANSI.gray}${withoutEscapes(input.pattern)}${ANSI.reset}`;
      break;
    case "Task":
    case "Agent":
      detail = `${ANSI.magenta}${withoutEscapes(input.description ?? input.subagent_type)}${ANSI.reset}`;
      break;
    case "Skill":
      detail = `${ANSI.magenta}/${withoutEscapes(input.skill)}${ANSI.reset}`;
      break;
    case "AskUserQuestion": {
      const qs = input.questions as Array<{ question: string }> | undefined;
      detail = `${ANSI.yellow}${withoutEscapes(qs?.[0]?.question).slice(0, 100)}${ANSI.reset}`;
      break;
    }
    default:
      detail = `${ANSI.dim}${JSON.stringify(input).slice(0, 100)}${ANSI.reset}`;
  }

  return `\n${label} ${detail}\n`;
}

function withoutEscapes(value: unknown): string {
  return String(value ?? "").replaceAll("\x1b", "");
}

const TOOL_BLOCK = /\x1b\[36m\x1b\[1m> (.+?)\x1b\[0m ([\s\S]*?)\x1b\[0m/g;
const OMITTED_TOOLS = /\x1b\[2m\.\.\.\(\d+ tool calls omitted\)\x1b\[0m/g;
const ANSI_CODE = /\x1b\[[0-9;]*m/g;

/** O bloco sai inteiro: o comando pode ter várias linhas, e um pedaço solto passaria por fala do agente. */
export function compactOutput(output: string, max: number): string {
  if (output.length <= max) return output;

  const budget = max - 64;
  const kept: string[] = [];
  let length = output.length;
  let omitted = 0;
  let firstDropped = 0;
  let position = 0;
  for (const match of output.matchAll(TOOL_BLOCK)) {
    if (length <= budget) break;
    if (match.index > 0 && output[match.index - 1] !== "\n") continue;
    let end = match.index + match[0].length;
    for (let line = 0; line < 2 && output[end] === "\n"; line++) end++;
    kept.push(output.slice(position, match.index));
    if (omitted === 0) firstDropped = kept.length;
    length -= end - match.index;
    position = end;
    omitted++;
  }
  if (omitted === 0) return output;
  kept.splice(firstDropped, 0, `${ANSI.dim}...(${omitted} tool calls omitted)${ANSI.reset}\n`);
  kept.push(output.slice(position));
  return kept.join("");
}

const SUMMARY_WINDOW = 64 * 1024;

export interface OutputSummary {
  lastMessage: string;
  lastTool: { name: string; detail: string } | null;
}

/** Um fim de bloco sem o começo é resto de ferramenta cortada: tudo até ele fica fora da fala do agente. */
function spokenText(text: string): string {
  const spoken = text.replace(OMITTED_TOOLS, "");
  const cut = spoken.lastIndexOf(ANSI.reset);
  return (cut < 0 ? spoken : spoken.slice(cut + ANSI.reset.length)).replace(ANSI_CODE, "").trim();
}

/** Última fala do agente e última ferramenta usada, sem os códigos de terminal nem as linhas de ferramenta. */
export function summarizeOutput(output: string): OutputSummary {
  const tail = output.slice(-SUMMARY_WINDOW);
  let lastTool: OutputSummary["lastTool"] = null;
  let lastMessage = "";
  let position = 0;
  for (const match of tail.matchAll(TOOL_BLOCK)) {
    lastMessage = spokenText(tail.slice(position, match.index)) || lastMessage;
    lastTool = { name: match[1], detail: match[2].replace(ANSI_CODE, "").trim() };
    position = match.index + match[0].length;
  }
  return { lastMessage: spokenText(tail.slice(position)) || lastMessage, lastTool };
}
