import { CLAUDE_OPUS_MODEL, CLAUDE_SONNET_MODEL, CODEX_ASTRA_MODEL, currentClaudeModel, currentCodexModel, currentZaiModel, isNativeAnthropic, type LlmProfile } from "./providers/llm.js";

export const DEFAULT_OPUS_DISPLAY = "Opus 5.6";

interface DiscoveredModel {
  id: string;
  displayName: string;
  createdAt: string;
  provider: "claude";
}

const CLAUDE_DEFAULT_MODELS: DiscoveredModel[] = [
  { id: CLAUDE_OPUS_MODEL, displayName: "Opus 5.6", createdAt: "", provider: "claude" },
  { id: "claude-fable-5-2", displayName: "Fable 5.2", createdAt: "", provider: "claude" },
  { id: CLAUDE_SONNET_MODEL, displayName: "Sonnet 5.6", createdAt: "", provider: "claude" },
];

// Modelos Claude escolhíveis por projeto (só se aplicam ao provider nativo "anthropic").
// Usamos ids explícitos aceitos diretamente pelo Agent SDK, nunca aliases como "opus",
// cuja expansão depende da versão instalada do SDK.
export const PROJECT_SELECTABLE_MODELS = [
  { model: CLAUDE_OPUS_MODEL, displayName: "Opus 5.6" },
  { model: "claude-fable-5-2", displayName: "Fable 5.2" },
] as const;

export function getNativeClaudeModels(): SelectableProjectModel[] {
  return CLAUDE_DEFAULT_MODELS.map(({ id, displayName }) => ({ model: id, displayName }));
}

export const DEFAULT_PROJECT_MODEL = CLAUDE_OPUS_MODEL;

const CODEX_CHATGPT_MODELS = [CODEX_ASTRA_MODEL] as const;

export interface SelectableProjectModel {
  model: string;
  displayName: string;
}

// Valores legados já persistidos (alias "opus", Opus anteriores ao 5.6, Fable 5/5.1, Sonnet anteriores ao 5.6 e Haiku 4.5)
// apontam para os modelos atuais.
const LEGACY_MODELS: Record<string, string> = {
  opus: DEFAULT_PROJECT_MODEL,
  "claude-opus-5": DEFAULT_PROJECT_MODEL,
  "claude-opus-4-8": DEFAULT_PROJECT_MODEL,
  "claude-sonnet-4-6": CLAUDE_SONNET_MODEL,
  "claude-sonnet-5": CLAUDE_SONNET_MODEL,
  "claude-haiku-4-5-20251001": CLAUDE_SONNET_MODEL,
  "claude-fable-5": "claude-fable-5-2",
  "claude-fable-5-1": "claude-fable-5-2",
};

export function normalizeModel(model: string): string {
  return LEGACY_MODELS[model] ?? currentClaudeModel(currentCodexModel(currentZaiModel(model)));
}

export function inferRuntimeFromModel(model?: string | null): "claude" | "codex" {
  return /^(?:gpt-|chatgpt-|codex(?:-|$)|o\d)/i.test(model?.trim() ?? "") ? "codex" : "claude";
}

export function getSelectableProjectModels(profile?: LlmProfile): SelectableProjectModel[] {
  if (!profile || isNativeAnthropic(profile)) return [...PROJECT_SELECTABLE_MODELS];
  if (profile.runtime !== "codex") return [];

  const chatGptModels = profile.baseUrl.trim() ? [] : CODEX_CHATGPT_MODELS;
  const models = [profile.opusModel.trim(), ...chatGptModels, profile.haikuModel.trim()].filter(Boolean);
  return [...new Set(models)].map((model) => ({ model, displayName: getModelDisplayName(model) }));
}

export function getDefaultProjectModel(profile?: LlmProfile): string {
  if (!profile || isNativeAnthropic(profile)) return DEFAULT_PROJECT_MODEL;
  return profile.opusModel.trim() || DEFAULT_PROJECT_MODEL;
}

export function isSelectableProjectModel(model: unknown, profile?: LlmProfile): model is string {
  return typeof model === "string" && getSelectableProjectModels(profile).some((item) => item.model === model);
}

// Regra única de resolução do modelo de uma execução. Override explícito sempre vence.
// Para projetos com um modelo válido no runtime ativo, usa a preferência do projeto.
// Para qualquer outro alvo ou provider sem seletor, usa o modelo principal do perfil ativo.
export function resolveExecutionModel(params: {
  explicitModel?: string;
  targetType: string;
  activeProfile: LlmProfile;
  projectModel: string;
}): string {
  if (params.explicitModel) return normalizeModel(params.explicitModel);
  if (params.targetType === "project" && isSelectableProjectModel(params.projectModel, params.activeProfile)) {
    return normalizeModel(params.projectModel);
  }
  return getDefaultProjectModel(params.activeProfile);
}

function formatDisplayName(id: string): string {
  const gpt = id.match(/^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/i);
  if (gpt) {
    const variant = gpt[2]?.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
    return `GPT-${gpt[1]}${variant ? ` ${variant}` : ""}`;
  }
  const versioned = id.match(/^claude-(\w+)-(\d+)-(\d+)/);
  if (versioned) {
    const [, tier, major, minor] = versioned;
    return `${tier.charAt(0).toUpperCase() + tier.slice(1)} ${major}.${minor}`;
  }
  const dateless = id.match(/^claude-(\w+)-(\d+)$/);
  if (dateless) {
    const [, tier, version] = dateless;
    return `${tier.charAt(0).toUpperCase() + tier.slice(1)} ${version}`;
  }
  return id;
}

export function getModelDisplayName(id: string): string {
  if (!id || id === "opus") return DEFAULT_OPUS_DISPLAY;
  const known = CLAUDE_DEFAULT_MODELS.find((m) => m.id === id);
  if (known) return known.displayName;
  return formatDisplayName(id);
}
