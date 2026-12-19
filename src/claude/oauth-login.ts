import { randomBytes, createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { credentialsFile } from "./config-dir.js";

// Constantes do login claude.ai do CLI empacotado no Agent SDK (fonte de verdade). Sobrescrevíveis
// por env caso a Anthropic mude os endpoints numa versão futura do CLI.
const CLIENT_ID = process.env.CLAUDE_OAUTH_CLIENT_ID || "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const AUTHORIZE_URL = process.env.CLAUDE_OAUTH_AUTHORIZE_URL || "https://claude.com/cai/oauth/authorize";
const TOKEN_URL = process.env.CLAUDE_OAUTH_TOKEN_URL || "https://platform.claude.com/v1/oauth/token";
const REDIRECT_URI = process.env.CLAUDE_OAUTH_REDIRECT_URI || "https://platform.claude.com/oauth/code/callback";
const API_BASE_URL = process.env.CLAUDE_OAUTH_API_BASE_URL || "https://api.anthropic.com";
const REFRESH_SCOPES = ["user:profile", "user:inference", "user:sessions:claude_code", "user:mcp_servers", "user:file_upload", "user:plugins"];
const LOGIN_SCOPES = ["org:create_api_key", ...REFRESH_SCOPES];
const OAUTH_BETA = "oauth-2025-04-20";
const USER_AGENT = "claudemar/1.0";
const PENDING_TTL_MS = 15 * 60 * 1000;
const FALLBACK_EXPIRY_MS = 8 * 60 * 60 * 1000;
// Mesma antecedência do CLI: o token é renovado quando faltam 5 minutos para expirar.
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;
const SUBSCRIPTION_BY_ORGANIZATION_TYPE: Record<string, string> = {
  claude_max: "max",
  claude_pro: "pro",
  claude_team: "team",
  claude_enterprise: "enterprise",
};

export class ClaudeAuthError extends Error {}

export interface StoredOAuth {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  scopes: string[];
}

export interface OAuthIdentity {
  accountUuid: string | null;
  organizationUuid: string | null;
  email: string | null;
  organizationName: string | null;
}

export interface OAuthGrant extends OAuthIdentity {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  refreshTokenExpiresAt: number | null;
  scopes: string[];
}

export interface OAuthProfile extends OAuthIdentity {
  subscriptionType: string | null;
  rateLimitTier: string | null;
}

export interface UsageWindow {
  label: string;
  utilization: number;
  resetsAt: string | null;
}

// ownerUserId null = login iniciado pelo admin; só quem iniciou pode concluir ou cancelar.
export interface LoginRequest {
  accountId: string | null;
  ownerUserId: string | null;
}

interface PendingLogin extends LoginRequest {
  verifier: string;
  createdAt: number;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
  account?: { uuid?: string; email_address?: string };
  organization?: { uuid?: string; name?: string };
}

const pending = new Map<string, PendingLogin>();

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function prunePending(): void {
  const now = Date.now();
  for (const [state, login] of pending) {
    if (now - login.createdAt > PENDING_TTL_MS) pending.delete(state);
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function startClaudeLogin(request: LoginRequest): { loginId: string; url: string } {
  prunePending();
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(32));
  pending.set(state, { ...request, verifier, createdAt: Date.now() });

  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("code", "true");
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("scope", LOGIN_SCOPES.join(" "));
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  return { loginId: state, url: url.toString() };
}

async function postToken(body: Record<string, unknown>): Promise<TokenResponse> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => ({})) as TokenResponse;
  if (!response.ok) {
    const detail = text(data.error_description) ?? text(data.error) ?? "";
    const message = `Servidor OAuth recusou o pedido (${response.status})${detail ? `: ${detail}` : "."}`;
    throw response.status === 400 || response.status === 401 ? new ClaudeAuthError(message) : new Error(message);
  }
  if (!data.access_token) throw new Error("Resposta do servidor OAuth sem access_token.");
  return data;
}

function grantFrom(data: TokenResponse, previousRefreshToken: string | null, requestedScopes: string[]): OAuthGrant {
  return {
    accessToken: data.access_token!,
    refreshToken: data.refresh_token ?? previousRefreshToken,
    expiresAt: Date.now() + (data.expires_in ? data.expires_in * 1000 : FALLBACK_EXPIRY_MS),
    refreshTokenExpiresAt: typeof data.refresh_token_expires_in === "number" ? Date.now() + data.refresh_token_expires_in * 1000 : null,
    scopes: data.scope ? data.scope.split(" ").filter(Boolean) : requestedScopes,
    accountUuid: text(data.account?.uuid),
    organizationUuid: text(data.organization?.uuid),
    email: text(data.account?.email_address),
    organizationName: text(data.organization?.name),
  };
}

export async function completeClaudeLogin(loginId: string, rawCode: string, ownerUserId: string | null): Promise<{ grant: OAuthGrant; request: LoginRequest }> {
  prunePending();
  const input = (rawCode || "").trim();
  if (!input) throw new Error("Código vazio.");
  const [code, stateFromCode] = input.split("#");
  const state = stateFromCode || loginId;
  if (state !== loginId) throw new Error("O código colado é de outro login — gere a URL novamente.");
  const login = pending.get(loginId);
  if (!login || login.ownerUserId !== ownerUserId) throw new Error("Login expirado ou inexistente — gere a URL novamente.");

  const data = await postToken({
    grant_type: "authorization_code",
    code,
    state,
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    code_verifier: login.verifier,
  });
  pending.delete(loginId);
  return { grant: grantFrom(data, null, LOGIN_SCOPES), request: { accountId: login.accountId, ownerUserId: login.ownerUserId } };
}

export function cancelClaudeLogin(loginId: string, ownerUserId: string | null): void {
  if (pending.get(loginId)?.ownerUserId === ownerUserId) pending.delete(loginId);
}

function readCredentialsJson(configDir: string): Record<string, unknown> {
  const path = credentialsFile(configDir);
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function readStoredOAuth(configDir: string): StoredOAuth | null {
  const oauth = readCredentialsJson(configDir).claudeAiOauth as Record<string, unknown> | undefined;
  const accessToken = text(oauth?.accessToken);
  if (!accessToken) return null;
  return {
    accessToken,
    refreshToken: text(oauth?.refreshToken),
    expiresAt: typeof oauth?.expiresAt === "number" ? oauth.expiresAt : null,
    scopes: Array.isArray(oauth?.scopes) ? oauth.scopes.filter((s): s is string => typeof s === "string") : [],
  };
}

function writeCredentialsJson(configDir: string, data: Record<string, unknown>): void {
  const path = credentialsFile(configDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

function oauthFields(grant: OAuthGrant): Record<string, unknown> {
  return {
    accessToken: grant.accessToken,
    refreshToken: grant.refreshToken ?? "",
    expiresAt: grant.expiresAt,
    ...(grant.refreshTokenExpiresAt !== null && { refreshTokenExpiresAt: grant.refreshTokenExpiresAt }),
    scopes: grant.scopes,
  };
}

// Login novo substitui o plano gravado: ele é o do perfil consultado agora, e o CLI o reconfirma.
export function storeSignIn(configDir: string, grant: OAuthGrant, profile: OAuthProfile | null): void {
  const existing = readCredentialsJson(configDir);
  writeCredentialsJson(configDir, {
    ...existing,
    claudeAiOauth: {
      ...oauthFields(grant),
      subscriptionType: profile?.subscriptionType ?? null,
      rateLimitTier: profile?.rateLimitTier ?? null,
    },
  });
}

export function isTokenExpiring(oauth: StoredOAuth, now = Date.now()): boolean {
  return oauth.expiresAt !== null && now + REFRESH_MARGIN_MS >= oauth.expiresAt;
}

// Mesmo protocolo do CLI, que divide este arquivo com as sessões: só grava se o refresh token em
// disco ainda for o usado (ou vazio). Se outro processo já renovou, o token dele vale e é devolvido.
export async function refreshStoredOAuth(configDir: string): Promise<string> {
  const stored = readStoredOAuth(configDir);
  if (!stored) throw new ClaudeAuthError("Sem credencial salva para esta conta.");
  if (!isTokenExpiring(stored)) return stored.accessToken;
  if (!stored.refreshToken) throw new ClaudeAuthError("Token expirado e sem refresh token — reconecte a conta.");

  const scopes = stored.scopes.length > 0 ? stored.scopes : REFRESH_SCOPES;
  let grant: OAuthGrant;
  try {
    grant = grantFrom(await postToken({
      grant_type: "refresh_token",
      refresh_token: stored.refreshToken,
      client_id: CLIENT_ID,
      scope: scopes.join(" "),
    }), stored.refreshToken, scopes);
  } catch (err) {
    const latest = readStoredOAuth(configDir);
    if (latest && latest.refreshToken !== stored.refreshToken && !isTokenExpiring(latest)) return latest.accessToken;
    throw err;
  }

  const existing = readCredentialsJson(configDir);
  const current = existing.claudeAiOauth as Record<string, unknown> | undefined;
  const diskRefreshToken = text(current?.refreshToken);
  if (diskRefreshToken && diskRefreshToken !== stored.refreshToken) return grant.accessToken;
  writeCredentialsJson(configDir, { ...existing, claudeAiOauth: { ...current, ...oauthFields(grant) } });
  return grant.accessToken;
}

async function getJson(path: string, accessToken: string, beta: boolean): Promise<Record<string, unknown>> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      ...(beta && { "anthropic-beta": OAUTH_BETA }),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 401) throw new ClaudeAuthError("A API da Anthropic recusou o token da conta (401).");
  if (!response.ok) throw new Error(`A API da Anthropic respondeu ${response.status}.`);
  const data: unknown = await response.json();
  if (!data || typeof data !== "object") throw new Error("Resposta inesperada da API da Anthropic.");
  return data as Record<string, unknown>;
}

export async function fetchOAuthProfile(accessToken: string): Promise<OAuthProfile> {
  const data = await getJson("/api/oauth/profile", accessToken, false);
  const account = (data.account ?? {}) as Record<string, unknown>;
  const organization = (data.organization ?? {}) as Record<string, unknown>;
  const organizationType = text(organization.organization_type);
  return {
    accountUuid: text(account.uuid),
    organizationUuid: text(organization.uuid),
    email: text(account.email) ?? text(account.email_address),
    organizationName: text(organization.name),
    subscriptionType: organizationType ? SUBSCRIPTION_BY_ORGANIZATION_TYPE[organizationType] ?? null : null,
    rateLimitTier: text(organization.rate_limit_tier),
  };
}

// Janela sem uso vem nula da API: equivale a 0% e ainda sem horário de reinício.
function usageWindow(data: Record<string, unknown>, key: string, label: string): UsageWindow {
  const window = (data[key] ?? {}) as { utilization?: unknown; resets_at?: unknown };
  return {
    label,
    utilization: typeof window.utilization === "number" ? window.utilization : 0,
    resetsAt: text(window.resets_at),
  };
}

export async function fetchOAuthUsage(accessToken: string): Promise<UsageWindow[]> {
  const data = await getJson("/api/oauth/usage", accessToken, true);
  return [usageWindow(data, "five_hour", "5h"), usageWindow(data, "seven_day", "7d")];
}
