import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config } from "../config.js";
import { parseExtraEnv, type LlmProfile } from "../providers/llm.js";
import { defaultClaudeConfigDir, hasEnvClaudeCredential, prepareAccountConfigDir } from "./config-dir.js";
import {
  ClaudeAuthError,
  fetchOAuthProfile,
  fetchOAuthUsage,
  isTokenExpiring,
  readStoredOAuth,
  refreshStoredOAuth,
  storeSignIn,
  type OAuthGrant,
  type OAuthIdentity,
  type OAuthProfile,
  type UsageWindow,
} from "./oauth-login.js";

export type ClaudeAccountMode = "pool" | "dedicated" | "personal";
export type ClaudeAccountTargetType = "project" | "agent";

export interface ClaudeAccountTarget {
  type: ClaudeAccountTargetType;
  name: string;
}

// Conta do pool atende qualquer alvo sem conta dedicada; conta dedicada atende só os seus alvos,
// e esses alvos nunca recorrem ao pool. Conta pessoal pertence a um usuário e atende só as execuções
// dele nos agentes a que tem acesso, com prioridade sobre as demais.
export interface ClaudeAccount extends OAuthIdentity {
  id: string;
  label: string;
  usesDefaultDir: boolean;
  mode: ClaudeAccountMode;
  targets: ClaudeAccountTarget[];
  ownerUserId: string | null;
  subscriptionType: string | null;
  createdAt: string;
}

export interface ClaudeRateLimit {
  status: "allowed" | "allowed_warning" | "rejected";
  resetsAt?: number;
  rateLimitType?: string;
}

export interface ClaudeAccountStatus {
  credential: { present: boolean; expiresAt: number | null; refreshable: boolean };
  authError: { at: number; message: string } | null;
  limitedUntil: number | null;
  running: number;
}

export interface ClaudeAccountUsage {
  windows: UsageWindow[];
  error: string | null;
  fetchedAt: number | null;
}

interface AccountRuntime {
  usage: UsageWindow[] | null;
  usageAt: number;
  usageError: string | null;
  usageInflight: Promise<void> | null;
  limitedUntil: number | null;
  authError: { at: number; message: string } | null;
  running: number;
  lastPickedAt: number;
}

export class ClaudeAccountUnavailableError extends Error {
  readonly status = 409;
  readonly expose = true;
}

const DEFAULT_ACCOUNT_ID = "default";
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const MAX_LABEL_LENGTH = 80;
const USAGE_TTL_MS = 60_000;
const USAGE_POLL_MS = 5 * 60_000;
const TARGET_TYPES: readonly string[] = ["project", "agent"];
const TARGET_LABEL: Record<ClaudeAccountTargetType, string> = { project: "projeto", agent: "agente" };

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function targetKey(target: ClaudeAccountTarget): string {
  return `${target.type}:${target.name}`;
}

export function sanitizeTargets(raw: unknown): ClaudeAccountTarget[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const targets: ClaudeAccountTarget[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const type = (entry as { type?: unknown }).type;
    const name = text((entry as { name?: unknown }).name);
    if (!name || typeof type !== "string" || !TARGET_TYPES.includes(type)) continue;
    const target = { type: type as ClaudeAccountTargetType, name };
    if (seen.has(targetKey(target))) continue;
    seen.add(targetKey(target));
    targets.push(target);
  }
  return targets;
}

function sanitizeAccount(raw: unknown): ClaudeAccount | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = text(r.id);
  if (!id || !ACCOUNT_ID_PATTERN.test(id)) return null;
  const ownerUserId = text(r.ownerUserId);
  const mode: ClaudeAccountMode = ownerUserId ? "personal" : r.mode === "dedicated" ? "dedicated" : "pool";
  return {
    id,
    label: text(r.label)?.slice(0, MAX_LABEL_LENGTH) ?? id,
    usesDefaultDir: !ownerUserId && r.usesDefaultDir === true,
    mode,
    targets: mode === "dedicated" ? sanitizeTargets(r.targets) : [],
    ownerUserId,
    accountUuid: text(r.accountUuid),
    organizationUuid: text(r.organizationUuid),
    email: text(r.email),
    organizationName: text(r.organizationName),
    subscriptionType: text(r.subscriptionType),
    createdAt: text(r.createdAt) ?? new Date().toISOString(),
  };
}

function sameLogin(account: OAuthIdentity, identity: OAuthIdentity): boolean {
  return account.accountUuid !== null
    && account.accountUuid === identity.accountUuid
    && account.organizationUuid === identity.organizationUuid;
}

function conflictingLogin(account: OAuthIdentity, identity: OAuthIdentity): boolean {
  if (account.accountUuid && identity.accountUuid && account.accountUuid !== identity.accountUuid) return true;
  return Boolean(account.organizationUuid && identity.organizationUuid && account.organizationUuid !== identity.organizationUuid);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ClaudeAccounts {
  private accounts: ClaudeAccount[] = [];
  private loadError: string | null = null;
  private runtime = new Map<string, AccountRuntime>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly file = resolve(config.dataPath, "claude-accounts.json"),
    private readonly accountsRoot = resolve(config.dataPath, "claude-accounts"),
  ) {
    this.load();
  }

  reload(): void {
    this.load();
  }

  // Arquivo ilegível não derruba o serviço nem é sobrescrito: as contas ficam indisponíveis
  // com o motivo exposto até o arquivo ser corrigido e recarregado.
  private load(): void {
    this.loadError = null;
    if (!existsSync(this.file)) {
      this.accounts = this.adoptDefaultLogin();
      if (this.accounts.length > 0) this.persist();
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf-8"));
    } catch (err) {
      this.accounts = [];
      this.loadError = `O arquivo de contas Claude (${this.file}) está inválido: ${errorMessage(err)}. Corrija-o e recarregue as configurações.`;
      console.error(`[claude-accounts] ${this.loadError}`);
      return;
    }
    const entries = (raw as { accounts?: unknown })?.accounts;
    const accounts: ClaudeAccount[] = [];
    const claimed = new Set<string>();
    for (const entry of Array.isArray(entries) ? entries : []) {
      const account = sanitizeAccount(entry);
      if (!account || accounts.some((a) => a.id === account.id)) continue;
      account.targets = account.targets.filter((t) => !claimed.has(targetKey(t)));
      for (const target of account.targets) claimed.add(targetKey(target));
      accounts.push(account);
    }
    this.accounts = accounts;
  }

  // O login que já existia no diretório padrão do CLI vira a primeira conta do pool.
  private adoptDefaultLogin(): ClaudeAccount[] {
    if (!readStoredOAuth(defaultClaudeConfigDir())) return [];
    return [{
      id: DEFAULT_ACCOUNT_ID,
      label: "Conta principal",
      usesDefaultDir: true,
      mode: "pool",
      targets: [],
      ownerUserId: null,
      accountUuid: null,
      organizationUuid: null,
      email: null,
      organizationName: null,
      subscriptionType: null,
      createdAt: new Date().toISOString(),
    }];
  }

  private persist(): void {
    if (this.loadError) throw new Error(this.loadError);
    mkdirSync(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ accounts: this.accounts }, null, 2), { mode: 0o600 });
    renameSync(temporary, this.file);
  }

  private state(id: string): AccountRuntime {
    let state = this.runtime.get(id);
    if (!state) {
      state = { usage: null, usageAt: 0, usageError: null, usageInflight: null, limitedUntil: null, authError: null, running: 0, lastPickedAt: 0 };
      this.runtime.set(id, state);
    }
    return state;
  }

  private find(id: string): ClaudeAccount | undefined {
    return this.accounts.find((a) => a.id === id);
  }

  private require(id: string): ClaudeAccount {
    const account = this.find(id);
    if (!account) throw new Error("Conta Claude não encontrada.");
    return account;
  }

  configDirOf(account: ClaudeAccount): string {
    return account.usesDefaultDir ? defaultClaudeConfigDir() : resolve(this.accountsRoot, account.id);
  }

  // null = diretório padrão do CLI, sem CLAUDE_CONFIG_DIR próprio.
  prepareConfigDir(account: ClaudeAccount): string | null {
    if (account.usesDefaultDir) return null;
    const configDir = this.configDirOf(account);
    prepareAccountConfigDir(configDir);
    return configDir;
  }

  list(): ClaudeAccount[] {
    return this.accounts.map((a) => ({ ...a, targets: a.targets.map((t) => ({ ...t })) }));
  }

  getLoadError(): string | null {
    return this.loadError;
  }

  get(id: string): ClaudeAccount | undefined {
    const account = this.find(id);
    return account ? { ...account, targets: account.targets.map((t) => ({ ...t })) } : undefined;
  }

  statusOf(id: string): ClaudeAccountStatus {
    const account = this.require(id);
    const stored = readStoredOAuth(this.configDirOf(account));
    const state = this.state(id);
    return {
      credential: { present: Boolean(stored), expiresAt: stored?.expiresAt ?? null, refreshable: Boolean(stored?.refreshToken) },
      authError: state.authError,
      limitedUntil: this.isLimited(state, Date.now()) ? state.limitedUntil : null,
      running: state.running,
    };
  }

  usageOf(id: string): ClaudeAccountUsage {
    const state = this.state(id);
    return { windows: state.usage ?? [], error: state.usageError, fetchedAt: state.usageAt || null };
  }

  private usable(account: ClaudeAccount): boolean {
    const stored = readStoredOAuth(this.configDirOf(account));
    return Boolean(stored && (stored.refreshToken || !isTokenExpiring(stored)));
  }

  hasUsableAccount(): boolean {
    return this.accounts.some((a) => this.usable(a));
  }

  isPoolAccount(id: string): boolean {
    return this.find(id)?.mode === "pool";
  }

  personalOf(userId: string): ClaudeAccount | undefined {
    return this.accounts.find((a) => a.mode === "personal" && a.ownerUserId === userId);
  }

  dedicatedTo(type: string, name: string): ClaudeAccount | undefined {
    return this.accounts.find((a) => a.mode === "dedicated" && a.targets.some((t) => t.type === type && t.name === name));
  }

  private isLimited(state: AccountRuntime, now: number): boolean {
    return state.limitedUntil !== null && state.limitedUntil > now;
  }

  hasOpenPoolAccount(exclude: string[]): boolean {
    const now = Date.now();
    return this.accounts.some((a) => a.mode === "pool" && !exclude.includes(a.id) && this.usable(a) && !this.isLimited(this.state(a.id), now));
  }

  private utilization(id: string): number {
    return Math.max(0, ...(this.state(id).usage ?? []).map((w) => w.utilization));
  }

  private compareLoad(a: ClaudeAccount, b: ClaudeAccount): number {
    const sa = this.state(a.id);
    const sb = this.state(b.id);
    return this.utilization(a.id) - this.utilization(b.id) || sa.running - sb.running || sa.lastPickedAt - sb.lastPickedAt;
  }

  private chosen(account: ClaudeAccount): ClaudeAccount {
    this.state(account.id).lastPickedAt = Date.now();
    return { ...account, targets: account.targets.map((t) => ({ ...t })) };
  }

  // personalOwner: usuário que executa um agente a que tem acesso. A conta pessoal dele vence a
  // dedicada e o pool e nunca é trocada por elas, nem quando está desconectada ou no limite.
  // Sem conta do admin cadastrada, uma credencial de ambiente (API key ou token) mantém o
  // comportamento anterior: a sessão usa o ambiente e não há conta a escolher.
  resolveForSession(
    target: { type: string; name: string } | null,
    options: { profile: LlmProfile; preferredId?: string; exclude?: string[]; personalOwner?: string },
  ): ClaudeAccount | null {
    if (this.loadError) throw new ClaudeAccountUnavailableError(this.loadError);
    const personal = options.personalOwner ? this.personalOf(options.personalOwner) : undefined;
    if (personal) {
      if (!this.usable(personal)) {
        throw new ClaudeAccountUnavailableError(`Sua conta Claude (${personal.label}) não está conectada. Reconecte-a em "Minha conta Claude" (ícone de chave no rodapé do menu lateral).`);
      }
      return this.chosen(personal);
    }
    if (this.accounts.every((a) => a.mode === "personal") && hasEnvClaudeCredential({ ...process.env, ...Object.fromEntries(parseExtraEnv(options.profile.extraEnv)) })) return null;
    return this.pick(target, options.preferredId, options.exclude ?? []);
  }

  private pick(target: { type: string; name: string } | null, preferredId: string | undefined, exclude: string[]): ClaudeAccount {
    const dedicated = target ? this.dedicatedTo(target.type, target.name) : undefined;
    if (dedicated) {
      if (!this.usable(dedicated)) {
        throw new ClaudeAccountUnavailableError(`A conta Claude "${dedicated.label}", dedicada a este ${TARGET_LABEL[target!.type as ClaudeAccountTargetType]}, não está conectada. Reconecte-a em Configurações.`);
      }
      return this.chosen(dedicated);
    }

    const pool = this.accounts.filter((a) => a.mode === "pool" && !exclude.includes(a.id) && this.usable(a));
    if (pool.length === 0) {
      throw new ClaudeAccountUnavailableError(this.accounts.some((a) => a.mode === "pool")
        ? "Nenhuma conta Claude do pool compartilhado está conectada. Reconecte uma conta em Configurações."
        : "Não há conta Claude no pool compartilhado. Adicione uma conta ou devolva uma conta dedicada ao pool em Configurações.");
    }

    // O limite registrado é só indicativo (pode valer para um único modelo): sem conta livre,
    // tenta a que libera primeiro e o CLI informa o limite real.
    const now = Date.now();
    const open = pool.filter((a) => !this.isLimited(this.state(a.id), now));
    if (open.length === 0) {
      return this.chosen(pool.reduce((soonest, a) => (this.state(a.id).limitedUntil! < this.state(soonest.id).limitedUntil! ? a : soonest)));
    }
    const healthy = open.filter((a) => !this.state(a.id).authError);
    const candidates = healthy.length > 0 ? healthy : open;
    const preferred = candidates.find((a) => a.id === preferredId);
    return this.chosen(preferred ?? [...candidates].sort((a, b) => this.compareLoad(a, b))[0]);
  }

  beginUse(id: string): void {
    this.state(id).running++;
  }

  endUse(id: string): void {
    const state = this.state(id);
    state.running = Math.max(0, state.running - 1);
  }

  recordRateLimit(id: string, info: ClaudeRateLimit): void {
    if (!this.find(id)) return;
    const state = this.state(id);
    if (info.status !== "rejected") {
      state.limitedUntil = null;
      return;
    }
    if (typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt)) {
      state.limitedUntil = info.resetsAt * 1000;
      return;
    }
    state.limitedUntil = Date.now() + USAGE_TTL_MS;
    void this.refreshUsage(id, true);
  }

  recordAuthFailure(id: string, message: string): void {
    if (!this.find(id)) return;
    this.state(id).authError = { at: Date.now(), message: message.slice(0, 300) };
  }

  clearAuthFailure(id: string): void {
    const state = this.runtime.get(id);
    if (state) state.authError = null;
  }

  private assignIdentity(account: ClaudeAccount, identity: OAuthIdentity, subscriptionType: string | null): void {
    account.accountUuid = identity.accountUuid ?? account.accountUuid;
    account.organizationUuid = identity.organizationUuid ?? account.organizationUuid;
    account.email = identity.email ?? account.email;
    account.organizationName = identity.organizationName ?? account.organizationName;
    account.subscriptionType = subscriptionType ?? account.subscriptionType;
  }

  private async identifyLegacyAccounts(): Promise<void> {
    await Promise.all(this.accounts.filter((a) => !a.accountUuid).map(async (account) => {
      const stored = readStoredOAuth(this.configDirOf(account));
      if (!stored || isTokenExpiring(stored)) return;
      const profile = await fetchOAuthProfile(stored.accessToken).catch(() => null);
      if (profile) this.assignIdentity(account, profile, profile.subscriptionType);
    }));
  }

  // ownerUserId null = login feito pelo admin; senão é a conta pessoal (única) daquele usuário.
  async completeLogin(grant: OAuthGrant, request: { accountId: string | null; ownerUserId: string | null; ownerName?: string }): Promise<{ account: ClaudeAccount; existing: boolean }> {
    const profile: OAuthProfile | null = await fetchOAuthProfile(grant.accessToken).catch((err) => {
      console.warn(`[claude-accounts] perfil indisponível após o login: ${errorMessage(err)}`);
      return null;
    });
    const identity: OAuthIdentity = {
      accountUuid: profile?.accountUuid ?? grant.accountUuid,
      organizationUuid: profile?.organizationUuid ?? grant.organizationUuid,
      email: profile?.email ?? grant.email,
      organizationName: profile?.organizationName ?? grant.organizationName,
    };
    await this.identifyLegacyAccounts();

    let account: ClaudeAccount | undefined;
    let existing = true;
    if (request.ownerUserId) {
      account = this.personalOf(request.ownerUserId);
      if (this.accounts.some((a) => a.id !== account?.id && sameLogin(a, identity))) {
        throw new Error(`A conta ${identity.email ?? "Claude"} já está cadastrada no Claudemar. Entre com outra conta ou fale com o administrador.`);
      }
      if (account && conflictingLogin(account, identity)) {
        account.accountUuid = null;
        account.organizationUuid = null;
        account.email = null;
        account.organizationName = null;
        account.subscriptionType = null;
        account.label = (identity.email ?? request.ownerName ?? account.label).slice(0, MAX_LABEL_LENGTH);
      }
    } else if (request.accountId) {
      account = this.require(request.accountId);
      if (account.mode === "personal") throw new Error("A conta pessoal de um usuário só pode ser reconectada por ele.");
      if (conflictingLogin(account, identity)) {
        throw new Error(`O login foi feito com ${identity.email ?? "outra conta"}${identity.organizationName ? ` (${identity.organizationName})` : ""}, mas esta conta é ${account.email ?? account.label}. Para cadastrar outra conta, use "Adicionar conta".`);
      }
    } else {
      const duplicate = this.accounts.find((a) => sameLogin(a, identity));
      if (duplicate?.mode === "personal") {
        throw new Error(`A conta ${identity.email ?? "Claude"} já está conectada como conta pessoal de um usuário.`);
      }
      account = duplicate;
    }

    if (!account) {
      existing = false;
      account = {
        id: randomUUID(),
        label: (identity.email ?? request.ownerName ?? `Conta ${this.accounts.length + 1}`).slice(0, MAX_LABEL_LENGTH),
        usesDefaultDir: false,
        mode: request.ownerUserId ? "personal" : "pool",
        targets: [],
        ownerUserId: request.ownerUserId,
        accountUuid: null,
        organizationUuid: null,
        email: null,
        organizationName: null,
        subscriptionType: null,
        createdAt: new Date().toISOString(),
      };
      prepareAccountConfigDir(this.configDirOf(account));
    }

    storeSignIn(this.configDirOf(account), grant, profile);
    this.assignIdentity(account, identity, profile?.subscriptionType ?? null);
    if (!existing) this.accounts.push(account);
    this.persist();

    const state = this.state(account.id);
    state.authError = null;
    state.limitedUntil = null;
    state.usageAt = 0;
    void this.refreshUsage(account.id, true);
    return { account: this.get(account.id)!, existing };
  }

  update(id: string, patch: { label?: string; mode?: Exclude<ClaudeAccountMode, "personal">; targets?: ClaudeAccountTarget[] }): ClaudeAccount {
    const account = this.require(id);
    if (account.mode === "personal" && (patch.mode !== undefined || patch.targets !== undefined)) {
      throw new Error("A conta pessoal de um usuário vale só para os agentes dele e não pode ir para o pool nem ser dedicada.");
    }
    if (patch.label !== undefined) {
      const label = patch.label.trim();
      if (!label) throw new Error("Informe um nome para a conta.");
      account.label = label.slice(0, MAX_LABEL_LENGTH);
    }
    if (patch.mode !== undefined) account.mode = patch.mode;
    if (account.mode === "pool") {
      account.targets = [];
    } else if (patch.targets !== undefined) {
      const targets = sanitizeTargets(patch.targets);
      const moved = new Set(targets.map(targetKey));
      for (const other of this.accounts) {
        if (other.id !== id) other.targets = other.targets.filter((t) => !moved.has(targetKey(t)));
      }
      account.targets = targets;
    }
    this.persist();
    return this.get(id)!;
  }

  // force: usuário removido — a conta pessoal sai mesmo com execução dele em andamento.
  remove(id: string, force = false): void {
    const account = this.require(id);
    const running = this.state(id).running;
    if (running > 0 && !force) {
      throw new Error(`A conta está em uso por ${running} execução(ões). Aguarde terminarem ou cancele-as antes de remover.`);
    }
    this.accounts = this.accounts.filter((a) => a.id !== id);
    this.persist();
    this.runtime.delete(id);
    if (!account.usesDefaultDir) rmSync(this.configDirOf(account), { recursive: true, force: true });
  }

  removeTarget(type: ClaudeAccountTargetType, name: string): void {
    let changed = false;
    for (const account of this.accounts) {
      const kept = account.targets.filter((t) => !(t.type === type && t.name === name));
      if (kept.length === account.targets.length) continue;
      account.targets = kept;
      changed = true;
    }
    if (changed) this.persist();
  }

  async refreshUsage(id: string, force = false): Promise<void> {
    const account = this.find(id);
    if (!account) return;
    const state = this.state(id);
    if (state.usageInflight) return state.usageInflight;
    if (!force && state.usageAt > 0 && Date.now() - state.usageAt < USAGE_TTL_MS) return;
    state.usageInflight = this.loadUsage(account, state).finally(() => {
      state.usageInflight = null;
    });
    return state.usageInflight;
  }

  async refreshAllUsage(force = false): Promise<void> {
    await Promise.all(this.accounts.map((a) => this.refreshUsage(a.id, force)));
  }

  // Com execução em andamento, quem renova o token é o próprio CLI da sessão.
  private async accessToken(account: ClaudeAccount, state: AccountRuntime): Promise<string | null> {
    const configDir = this.configDirOf(account);
    const stored = readStoredOAuth(configDir);
    if (!stored) throw new ClaudeAuthError("Sem credencial salva — reconecte a conta.");
    if (!isTokenExpiring(stored)) return stored.accessToken;
    if (state.running > 0) return null;
    return refreshStoredOAuth(configDir);
  }

  private async loadUsage(account: ClaudeAccount, state: AccountRuntime): Promise<void> {
    try {
      const token = await this.accessToken(account, state);
      if (!token) {
        state.usageError = "Token em renovação pela execução em andamento.";
        return;
      }
      let windows: UsageWindow[];
      try {
        windows = await fetchOAuthUsage(token);
      } catch (err) {
        const latest = readStoredOAuth(this.configDirOf(account));
        if (!(err instanceof ClaudeAuthError) || !latest || latest.accessToken === token) throw err;
        windows = await fetchOAuthUsage(latest.accessToken);
      }
      state.usage = windows;
      state.usageError = null;
      state.authError = null;
      this.applyUsageLimits(state, windows);
      const current = this.find(account.id);
      if (current && !current.accountUuid) {
        const profile = await fetchOAuthProfile(token).catch(() => null);
        if (profile) {
          this.assignIdentity(current, profile, profile.subscriptionType);
          this.persist();
        }
      }
    } catch (err) {
      const message = errorMessage(err);
      state.usageError = message;
      if (err instanceof ClaudeAuthError) state.authError = { at: Date.now(), message };
    } finally {
      state.usageAt = Date.now();
    }
  }

  private applyUsageLimits(state: AccountRuntime, windows: UsageWindow[]): void {
    const saturated = windows
      .filter((w) => w.utilization >= 100 && w.resetsAt)
      .map((w) => Date.parse(w.resetsAt!))
      .filter((at) => Number.isFinite(at) && at > Date.now());
    if (saturated.length > 0) {
      state.limitedUntil = Math.max(...saturated, state.limitedUntil ?? 0);
    } else if (state.limitedUntil !== null && state.limitedUntil <= Date.now()) {
      state.limitedUntil = null;
    }
  }

  startUsagePolling(): void {
    if (this.pollTimer) return;
    void this.refreshAllUsage();
    this.pollTimer = setInterval(() => void this.refreshAllUsage(), USAGE_POLL_MS);
    this.pollTimer.unref();
  }
}

export const claudeAccounts = new ClaudeAccounts();
