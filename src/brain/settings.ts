import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "../config.js";
import { JsonPersister } from "../json-persister.js";
import { DEFAULT_HALF_LIFE_DAYS, DEFAULT_SALIENCE_BONUS, DEFAULT_TYPE_WEIGHTS } from "./ranking.js";
import { SCHEDULER_NAMES } from "./types.js";
import { ROOT_TENANT } from "./tenants.js";
import { slugify } from "./text.js";
import { parseTargetKey } from "./claudemar/managed.js";
import { adminBrain, onBrainScopeForgotten, type BrainScope } from "./scope.js";
import { CLAUDE_SONNET_MODEL, currentClaudeModel, currentZaiModel } from "../providers/llm.js";
import type {
  BrainAccount,
  BrainLlmProvider,
  BrainOwnerSettings,
  BrainSettings,
  BrainStageLlm,
  BrainSystemSettings,
  BrainTenant,
  BrainWhatsappChat,
  WikiPageType,
} from "./types.js";

export const DEFAULT_TRIAGE_MODEL = "claude-haiku-4-5-20251001";
export const DEFAULT_COMPILE_MODEL = CLAUDE_SONNET_MODEL;
export const DEFAULT_SELECTOR_MODEL = "claude-haiku-4-5-20251001";
export const DEFAULT_DISTILL_MODEL = CLAUDE_SONNET_MODEL;
export const DEFAULT_LINT_MODEL = CLAUDE_SONNET_MODEL;

function defaultProviders(): BrainLlmProvider[] {
  return [
    {
      id: "anthropic",
      label: "Anthropic",
      baseUrl: "",
      apiKeyEnv: "BRAIN_ANTHROPIC_API_KEY",
      features: { batch: true, caching: true, structuredOutputs: true },
    },
    {
      id: "kimi",
      label: "Kimi Code",
      baseUrl: "https://api.kimi.com/coding",
      apiKeyEnv: "KIMI_API_KEY",
      features: { batch: false, caching: false, structuredOutputs: false },
    },
    {
      id: "zai",
      label: "z.ai (GLM)",
      baseUrl: "https://api.z.ai/api/anthropic",
      apiKeyEnv: "ZAI_API_KEY",
      features: { batch: false, caching: false, structuredOutputs: false },
    },
  ];
}

function defaults(): BrainSettings {
  return {
    schedulers: {
      gmail: true,
      calendar: true,
      ingest: true,
      triage: false,
      compile: false,
      index: true,
      digest: true,
      whatsapp: false,
      slack: false,
      distill: false,
      lint: false,
      freshness: true,
      claudemar: false,
    },
    cadences: {
      gmailMs: 120_000,
      calendarMs: 300_000,
      ingestMs: 5_000,
      triageMs: 60_000,
      compileMs: 300_000,
      indexMs: 300_000,
      whatsappMs: 300_000,
      slackMs: 60_000,
      freshnessMs: 3_600_000,
      claudemarMs: 120_000,
    },
    chatter: { minChars: 12, extraConfirmations: [], samplePerWeek: 20 },
    llm: {
      providers: defaultProviders(),
      triage: { providerId: "anthropic", model: DEFAULT_TRIAGE_MODEL },
      compile: { providerId: "anthropic", model: DEFAULT_COMPILE_MODEL },
      selector: { providerId: "anthropic", model: DEFAULT_SELECTOR_MODEL },
      distill: { providerId: "anthropic", model: DEFAULT_DISTILL_MODEL },
      lint: { providerId: "anthropic", model: DEFAULT_LINT_MODEL },
      chat: { providerId: "anthropic", model: DEFAULT_COMPILE_MODEL },
    },
    compile: { minRelevance: 2, maxSectionChars: 4000, contextPages: 6, batchSize: 20, maxPerTick: 100 },
    accounts: [],
    emailFilter: { skipCategories: ["promotions", "social"], blockedSenders: [], bulkAsNoise: true },
    gmailQuery: "",
    backfill: { monthsRaw: 12, monthsCompile: 3 },
    retrieval: {
      rerankMinScore: config.rerankMinScore,
      businessRanking: false,
      typeWeights: { ...DEFAULT_TYPE_WEIGHTS },
      halfLifeDays: { ...DEFAULT_HALF_LIFE_DAYS },
      salienceBonus: DEFAULT_SALIENCE_BONUS,
    },
    jev: { triagePrefilter: true, triageMinConfidence: 0.8, selector: true, selectorThreshold: 0.5 },
    claudemar: {
      tenants: {},
      excludedTargets: [],
      transcripts: true,
      orphanSessions: false,
      pipeline: true,
      commits: true,
    },
    whatsapp: { chats: [] },
  };
}

function bool(raw: unknown, fallback: boolean): boolean {
  return typeof raw === "boolean" ? raw : fallback;
}

function num(raw: unknown, fallback: number, min = 0): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= min ? raw : fallback;
}

function ratio(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : fallback;
}

function str(raw: unknown, fallback: string): string {
  return typeof raw === "string" ? raw : fallback;
}

function strArr(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
}

function tenant(raw: unknown): BrainTenant {
  return typeof raw === "string" && raw.trim() ? slugify(raw, 48) : ROOT_TENANT;
}

function sanitizeProviders(raw: unknown): BrainLlmProvider[] {
  if (!Array.isArray(raw)) return defaultProviders();
  const seen = new Set<string>();
  const providers: BrainLlmProvider[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const id = str(e.id, "").trim();
    const apiKeyEnv = str(e.apiKeyEnv, "").trim();
    if (!id || !apiKeyEnv || seen.has(id) || !/^[A-Z][A-Z0-9_]*$/.test(apiKeyEnv)) continue;
    seen.add(id);
    const features = (e.features ?? {}) as Record<string, unknown>;
    providers.push({
      id,
      label: str(e.label, id),
      baseUrl: str(e.baseUrl, "").trim(),
      apiKeyEnv,
      features: {
        batch: bool(features.batch, false),
        caching: bool(features.caching, false),
        structuredOutputs: bool(features.structuredOutputs, false),
      },
    });
  }
  return providers.length > 0 ? providers : defaultProviders();
}

function sanitizeStage(raw: unknown, providers: BrainLlmProvider[], fallback: BrainStageLlm): BrainStageLlm {
  const e = (raw ?? {}) as Record<string, unknown>;
  const providerId = str(e.providerId, fallback.providerId);
  const model = currentClaudeModel(currentZaiModel(str(e.model, fallback.model).trim() || fallback.model));
  const valid = providers.some((p) => p.id === providerId);
  return { providerId: valid ? providerId : (providers[0]?.id ?? fallback.providerId), model };
}

function sanitizeAccounts(raw: unknown): BrainAccount[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const accounts: BrainAccount[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const email = str(e.email, "").trim().toLowerCase();
    if (!email || !email.includes("@") || seen.has(email)) continue;
    seen.add(email);
    accounts.push({ email, label: str(e.label, email), tenant: tenant(e.tenant) });
  }
  return accounts;
}

const PAGE_TYPES: WikiPageType[] = ["person", "org", "project", "topic", "thread", "lesson", "procedure", "decision"];

function sanitizeTypeWeights(raw: unknown, fallback: Record<WikiPageType, number>): Record<WikiPageType, number> {
  const e = (raw ?? {}) as Record<string, unknown>;
  const out = { ...fallback };
  for (const type of PAGE_TYPES) {
    const value = e[type];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[type] = value;
  }
  return out;
}

function sanitizeHalfLives(
  raw: unknown,
  fallback: Record<WikiPageType, number | null>,
): Record<WikiPageType, number | null> {
  const e = (raw ?? {}) as Record<string, unknown>;
  const out = { ...fallback };
  for (const type of PAGE_TYPES) {
    const value = e[type];
    if (value === null) out[type] = null;
    else if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[type] = value;
  }
  return out;
}

const validTargetKey = (key: string): boolean => parseTargetKey(key) !== null;

function sanitizeTargetTenants(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!validTargetKey(key) || typeof value !== "string" || !value.trim()) continue;
    out[key] = slugify(value, 48);
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(base: Record<string, unknown>, patch: unknown): Record<string, unknown> {
  if (!isPlainObject(patch)) return { ...base };
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const current = out[key];
    out[key] = isPlainObject(value) && isPlainObject(current) ? deepMerge(current, value) : value;
  }
  return out;
}

const WHATSAPP_JID_RE = /^[0-9A-Za-z._:-]{1,64}@(s\.whatsapp\.net|g\.us|lid|c\.us)$/;
const MAX_WHATSAPP_CHATS = 1000;

function sanitizeWhatsappChats(raw: unknown): BrainWhatsappChat[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const chats: BrainWhatsappChat[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const jid = str(entry.jid, "").trim().toLowerCase();
    if (!WHATSAPP_JID_RE.test(jid) || seen.has(jid)) continue;
    seen.add(jid);
    const kind = jid.endsWith("@g.us") ? "group" : "contact";
    chats.push({ jid, name: str(entry.name, "").trim().slice(0, 200) || jid.split("@")[0], kind });
    if (chats.length >= MAX_WHATSAPP_CHATS) break;
  }
  return chats;
}

export const SYSTEM_SECTIONS = ["cadences", "llm", "compile", "retrieval", "jev"] as const satisfies readonly (keyof BrainSystemSettings)[];

function pickSystem(settings: BrainSettings): BrainSystemSettings {
  return {
    cadences: settings.cadences,
    llm: settings.llm,
    compile: settings.compile,
    retrieval: settings.retrieval,
    jev: settings.jev,
  };
}

function pickOwner(settings: BrainSettings): BrainOwnerSettings {
  return {
    schedulers: settings.schedulers,
    chatter: settings.chatter,
    accounts: settings.accounts,
    emailFilter: settings.emailFilter,
    gmailQuery: settings.gmailQuery,
    backfill: settings.backfill,
    claudemar: settings.claudemar,
    whatsapp: settings.whatsapp,
  };
}

function withoutSystemSections(patch: unknown): Record<string, unknown> {
  if (!isPlainObject(patch)) return {};
  const out: Record<string, unknown> = { ...patch };
  for (const section of SYSTEM_SECTIONS) delete out[section];
  return out;
}

function onlySystemSections(patch: unknown): Record<string, unknown> {
  if (!isPlainObject(patch)) return {};
  const out: Record<string, unknown> = {};
  for (const section of SYSTEM_SECTIONS) if (section in patch) out[section] = patch[section];
  return out;
}

function sanitize(raw: unknown): BrainSettings {
  const d = defaults();
  if (!raw || typeof raw !== "object") return d;
  const r = raw as Record<string, unknown>;
  const sch = (r.schedulers ?? {}) as Record<string, unknown>;
  const cad = (r.cadences ?? {}) as Record<string, unknown>;
  const chat = (r.chatter ?? {}) as Record<string, unknown>;
  const llm = (r.llm ?? {}) as Record<string, unknown>;
  const comp = (r.compile ?? {}) as Record<string, unknown>;
  const ef = (r.emailFilter ?? {}) as Record<string, unknown>;
  const bf = (r.backfill ?? {}) as Record<string, unknown>;
  const ret = (r.retrieval ?? {}) as Record<string, unknown>;
  const jev = (r.jev ?? {}) as Record<string, unknown>;
  const cm = (r.claudemar ?? {}) as Record<string, unknown>;
  const wa = (r.whatsapp ?? {}) as Record<string, unknown>;
  const providers = sanitizeProviders(llm.providers);
  return {
    schedulers: Object.fromEntries(
      SCHEDULER_NAMES.map((name) => [name, bool(sch[name], d.schedulers[name])]),
    ) as BrainSettings["schedulers"],
    cadences: {
      gmailMs: num(cad.gmailMs, d.cadences.gmailMs, 15_000),
      calendarMs: num(cad.calendarMs, d.cadences.calendarMs, 15_000),
      ingestMs: num(cad.ingestMs, d.cadences.ingestMs, 1_000),
      triageMs: num(cad.triageMs, d.cadences.triageMs, 15_000),
      compileMs: num(cad.compileMs, d.cadences.compileMs, 30_000),
      indexMs: num(cad.indexMs, d.cadences.indexMs, 60_000),
      whatsappMs: num(cad.whatsappMs, d.cadences.whatsappMs, 60_000),
      slackMs: num(cad.slackMs, d.cadences.slackMs, 15_000),
      freshnessMs: num(cad.freshnessMs, d.cadences.freshnessMs, 300_000),
      claudemarMs: num(cad.claudemarMs, d.cadences.claudemarMs, 30_000),
    },
    chatter: {
      minChars: num(chat.minChars, d.chatter.minChars),
      extraConfirmations: strArr(chat.extraConfirmations),
      samplePerWeek: num(chat.samplePerWeek, d.chatter.samplePerWeek),
    },
    llm: {
      providers,
      triage: sanitizeStage(llm.triage, providers, d.llm.triage),
      compile: sanitizeStage(llm.compile, providers, d.llm.compile),
      selector: sanitizeStage(llm.selector, providers, d.llm.selector),
      distill: sanitizeStage(llm.distill, providers, d.llm.distill),
      lint: sanitizeStage(llm.lint, providers, d.llm.lint),
      // Instalação anterior ao chat herda o provedor já configurado para a compilação.
      chat: sanitizeStage(llm.chat ?? llm.compile, providers, d.llm.chat),
    },
    compile: {
      minRelevance: num(comp.minRelevance, d.compile.minRelevance),
      maxSectionChars: num(comp.maxSectionChars, d.compile.maxSectionChars, 200),
      contextPages: num(comp.contextPages, d.compile.contextPages),
      batchSize: num(comp.batchSize, d.compile.batchSize, 1),
      maxPerTick: num(comp.maxPerTick, d.compile.maxPerTick, 1),
    },
    accounts: sanitizeAccounts(r.accounts),
    emailFilter: {
      skipCategories: (Array.isArray(ef.skipCategories)
        ? strArr(ef.skipCategories)
        : d.emailFilter.skipCategories
      ).filter((c) => ["promotions", "social", "updates", "forums"].includes(c)),
      blockedSenders: strArr(ef.blockedSenders),
      bulkAsNoise: bool(ef.bulkAsNoise, d.emailFilter.bulkAsNoise),
    },
    gmailQuery: str(r.gmailQuery, d.gmailQuery),
    backfill: {
      monthsRaw: num(bf.monthsRaw, d.backfill.monthsRaw, 1),
      monthsCompile: num(bf.monthsCompile, d.backfill.monthsCompile, 1),
    },
    retrieval: {
      rerankMinScore: num(ret.rerankMinScore, d.retrieval.rerankMinScore),
      businessRanking: bool(ret.businessRanking, d.retrieval.businessRanking),
      typeWeights: sanitizeTypeWeights(ret.typeWeights, d.retrieval.typeWeights),
      halfLifeDays: sanitizeHalfLives(ret.halfLifeDays, d.retrieval.halfLifeDays),
      salienceBonus: num(ret.salienceBonus, d.retrieval.salienceBonus),
    },
    jev: {
      triagePrefilter: bool(jev.triagePrefilter, d.jev.triagePrefilter),
      triageMinConfidence: ratio(jev.triageMinConfidence, d.jev.triageMinConfidence),
      selector: bool(jev.selector, d.jev.selector),
      selectorThreshold: ratio(jev.selectorThreshold, d.jev.selectorThreshold),
    },
    claudemar: {
      tenants: sanitizeTargetTenants(cm.tenants),
      excludedTargets: [...new Set(strArr(cm.excludedTargets).filter(validTargetKey))],
      transcripts: bool(cm.transcripts, d.claudemar.transcripts),
      orphanSessions: bool(cm.orphanSessions, d.claudemar.orphanSessions),
      pipeline: bool(cm.pipeline, d.claudemar.pipeline),
      commits: bool(cm.commits, d.claudemar.commits),
    },
    whatsapp: { chats: sanitizeWhatsappChats(wa.chats) },
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
  }
  return value;
}

/**
 * O arquivo do admin guarda as duas partes (sistema e dono); o de um usuário só a parte de dono.
 * A parte de sistema — provedores e modelos de LLM, cadências, compilação, ranking e Jev — é única e
 * só o admin a altera: chaves de API e custo são da instalação, não de cada usuário.
 */
class BrainSettingsManager {
  private data: BrainSettings;
  private snapshot: BrainSettings;
  private merged: { systemVersion: number; version: number; value: BrainSettings } | null = null;
  private persister: JsonPersister;
  version = 0;

  constructor(private readonly scope: BrainScope) {
    this.persister = new JsonPersister(scope.settingsFile, scope.isAdmin ? "brain-settings" : `brain-settings:${scope.owner}`);
    const raw = this.persister.readSync();
    this.data = raw ? sanitize(raw) : defaults();
    this.snapshot = deepFreeze(clone(this.data));
  }

  private touched(): void {
    this.version += 1;
    this.snapshot = deepFreeze(clone(this.data));
    if (!this.scope.isAdmin) mkdirSync(dirname(this.scope.settingsFile), { recursive: true, mode: 0o700 });
    this.persister.scheduleWrite(() => (this.scope.isAdmin ? this.data : pickOwner(this.data)));
  }

  /** Visão completa usada pelo pipeline: parte de dono deste brain + parte de sistema do admin. */
  get(): BrainSettings {
    if (this.scope.isAdmin) return this.snapshot;
    const system = brainSettings(adminBrain());
    if (!this.merged || this.merged.systemVersion !== system.version || this.merged.version !== this.version) {
      this.merged = {
        systemVersion: system.version,
        version: this.version,
        value: deepFreeze({ ...clone(this.snapshot), ...clone(pickSystem(system.get())) }),
      };
    }
    return this.merged.value;
  }

  getOwner(): BrainOwnerSettings {
    return pickOwner(this.get());
  }

  getSystem(): BrainSystemSettings {
    return pickSystem(this.get());
  }

  /** Mapeamento de contexto e exclusão de alvos só mudam pela rota dedicada, que também re-contextualiza e expurga. */
  updateOwner(patch: unknown): BrainOwnerSettings {
    const merged = deepMerge(this.data as unknown as Record<string, unknown>, withoutSystemSections(patch));
    merged.claudemar = {
      ...(merged.claudemar as Record<string, unknown>),
      tenants: this.data.claudemar.tenants,
      excludedTargets: this.data.claudemar.excludedTargets,
    };
    this.data = sanitize(merged);
    this.touched();
    return clone(pickOwner(this.get()));
  }

  updateSystem(patch: unknown): BrainSystemSettings {
    if (!this.scope.isAdmin) throw new Error("só o brain do admin guarda as configurações de sistema");
    this.data = sanitize(deepMerge(this.data as unknown as Record<string, unknown>, onlySystemSections(patch)));
    this.touched();
    return clone(pickSystem(this.snapshot));
  }

  upsertAccount(email: string, patch?: Partial<BrainAccount>): void {
    const normalized = email.trim().toLowerCase();
    const existing = this.data.accounts.find((a) => a.email === normalized);
    if (existing) {
      if (patch?.label !== undefined) existing.label = patch.label;
      if (patch?.tenant !== undefined) existing.tenant = patch.tenant;
    } else {
      this.data.accounts.push({
        email: normalized,
        label: patch?.label ?? normalized,
        tenant: patch?.tenant ?? ROOT_TENANT,
      });
    }
    this.touched();
  }

  removeAccount(email: string): void {
    const normalized = email.trim().toLowerCase();
    this.data.accounts = this.data.accounts.filter((a) => a.email !== normalized);
    this.touched();
  }

  setClaudemarTenant(targetKey: string, tenantId: string | null): void {
    if (!validTargetKey(targetKey)) throw new Error(`alvo inválido: ${targetKey}`);
    const tenants = { ...this.data.claudemar.tenants };
    if (tenantId && tenantId.trim()) tenants[targetKey] = slugify(tenantId, 48);
    else delete tenants[targetKey];
    this.data.claudemar.tenants = tenants;
    this.touched();
  }

  setClaudemarExcluded(targetKey: string, excluded: boolean): void {
    if (!validTargetKey(targetKey)) throw new Error(`alvo inválido: ${targetKey}`);
    const rest = this.data.claudemar.excludedTargets.filter((key) => key !== targetKey);
    this.data.claudemar.excludedTargets = excluded ? [...rest, targetKey] : rest;
    this.touched();
  }

  setScheduler(name: keyof BrainSettings["schedulers"], enabled: boolean): void {
    this.data.schedulers[name] = enabled;
    this.touched();
  }

  setWhatsappChats(chats: unknown): BrainWhatsappChat[] {
    this.data.whatsapp = { chats: sanitizeWhatsappChats(chats) };
    this.touched();
    return clone(this.snapshot).whatsapp.chats;
  }

  flush(): void {
    this.persister.flushSync(this.scope.isAdmin ? this.data : pickOwner(this.data));
  }

  discard(): void {
    this.persister.cancel();
  }
}

const managers = new Map<string, BrainSettingsManager>();

onBrainScopeForgotten((owner) => {
  managers.get(owner)?.discard();
  managers.delete(owner);
});

export function brainSettings(scope: BrainScope): BrainSettingsManager {
  let manager = managers.get(scope.owner);
  if (!manager) {
    manager = new BrainSettingsManager(scope);
    managers.set(scope.owner, manager);
  }
  return manager;
}

/** Provedores, modelos, cadências, compilação, ranking e Jev: únicos na instalação e mantidos pelo admin. */
export function systemSettings(): BrainSystemSettings {
  return brainSettings(adminBrain()).getSystem();
}

export function flushBrainSettings(): void {
  for (const manager of managers.values()) manager.flush();
}
