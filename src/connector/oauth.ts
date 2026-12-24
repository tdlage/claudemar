import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  AccessDeniedError,
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthMetadata, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { contextOfOwner, ownerIdOf, type RequestContext } from "../server/middleware.js";
import { passkeyManager } from "../server/passkey-manager.js";
import { accessibleTargets, ConnectorRequestError, grantContext, ownerCredential, parseAccess } from "./access.js";
import { ACT_SCOPE, CONNECTOR_MCP_PATH, CONNECTOR_OAUTH_PATH, connectorBaseUrl, connectorUrl, CONSENT_PAGE_PATH, READ_SCOPE } from "./endpoint.js";
import { connectorStore, hashToken, type ConnectorClient, type ConnectorGrant, type ConnectorTarget, type NewGrant, type NewToken, type TokenRotation } from "./store.js";

/** Só o Claude hospedado pode receber códigos: um cliente registrado por terceiros não tem para onde desviar a autorização. */
const ALLOWED_REDIRECT_URIS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];

const AUTHORIZATION_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 2 * 60_000;
const ACCESS_TOKEN_TTL_MS = 60 * 60_000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;
const GRANT_TTL_MS = 90 * 24 * 60 * 60_000;
const ROTATION_GRACE_MS = 2 * 60_000;
const MAX_CLIENT_NAME = 120;

export const CONNECTOR_SCOPES = [READ_SCOPE, ACT_SCOPE];

interface PendingAuthorization {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  mayAct: boolean;
  expiresAt: number;
}

interface AuthorizationCode {
  redirectUri: string;
  codeChallenge: string;
  grant: NewGrant;
  expiresAt: number;
  used: boolean;
  grantId: string | null;
}

export interface AuthorizationView {
  clientName: string;
  redirectHost: string;
  identity: string;
  admin: boolean;
  mayAct: boolean;
  passkeyRequired: boolean;
  targets: ConnectorTarget[];
}

interface TokenPair {
  access: NewToken;
  refresh: NewToken;
}

function secret(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

function assertResource(resource: URL | undefined): void {
  if (resource && resource.href.replace(/\/$/, "") !== connectorUrl(CONNECTOR_MCP_PATH).href) {
    throw new InvalidTargetError("resource não corresponde a este servidor");
  }
}

function scopesOf(canAct: boolean): string[] {
  return canAct ? CONNECTOR_SCOPES : [READ_SCOPE];
}

function newRotation(): TokenRotation {
  return { seed: randomBytes(32).toString("base64url"), at: Date.now() };
}

/** Derivar os tokens da rotação permite repetir a mesma resposta a um reenvio, sem guardar tokens em claro. */
function tokensFrom(source: string, rotation: TokenRotation, grantExpiresAt: number): TokenPair {
  const derive = (prefix: string) => `${prefix}_${createHmac("sha256", rotation.seed).update(`${prefix}:${source}`).digest("base64url")}`;
  return {
    access: { value: derive("cmwa"), kind: "access", expiresAt: Math.min(rotation.at + ACCESS_TOKEN_TTL_MS, grantExpiresAt) },
    refresh: { value: derive("cmwr"), kind: "refresh", expiresAt: Math.min(rotation.at + REFRESH_TOKEN_TTL_MS, grantExpiresAt) },
  };
}

function tokenResponse(tokens: TokenPair, canAct: boolean): OAuthTokens {
  return {
    access_token: tokens.access.value,
    token_type: "Bearer",
    expires_in: Math.max(0, Math.floor((tokens.access.expiresAt - Date.now()) / 1000)),
    refresh_token: tokens.refresh.value,
    scope: scopesOf(canAct).join(" "),
  };
}

function toClientInformation(client: ConnectorClient): OAuthClientInformationFull {
  return {
    client_id: client.id,
    client_name: client.name,
    redirect_uris: client.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

class ExpiringMap<T extends { expiresAt: number }> {
  private readonly entries = new Map<string, T>();

  set(key: string, value: T): void {
    const now = Date.now();
    for (const [entryKey, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(entryKey);
    this.entries.set(key, value);
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    return entry && entry.expiresAt > Date.now() ? entry : undefined;
  }

}

/** O pedido viaja assinado no link em vez de ocupar memória: quem não entrou no painel não tem o que esgotar. */
class SignedRequests {
  private readonly key = randomBytes(32);
  private readonly decided = new ExpiringMap<{ expiresAt: number }>();

  private sign(payload: string): Buffer {
    return createHmac("sha256", this.key).update(payload).digest();
  }

  seal(request: PendingAuthorization): string {
    const payload = Buffer.from(JSON.stringify(request)).toString("base64url");
    return `${payload}.${this.sign(payload).toString("base64url")}`;
  }

  open(sealed: string): PendingAuthorization {
    const [payload, signature = ""] = sealed.split(".");
    const expected = this.sign(payload);
    const received = Buffer.from(signature, "base64url");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw expiredAuthorization();
    const request = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as PendingAuthorization;
    if (request.expiresAt <= Date.now() || this.decided.get(request.id)) throw expiredAuthorization();
    return request;
  }

  close({ id, expiresAt }: PendingAuthorization): void {
    this.decided.set(id, { expiresAt });
  }
}

class ConnectorClients implements OAuthRegisteredClientsStore {
  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const client = await connectorStore.getClient(clientId);
    return client ? toClientInformation(client) : undefined;
  }

  /** Todo cliente vira público: a posse do código é provada por PKCE e nenhum client_secret precisa ser guardado. */
  async registerClient(information: OAuthClientInformationFull): Promise<OAuthClientInformationFull> {
    const redirectUris = ALLOWED_REDIRECT_URIS.filter((uri) => information.redirect_uris.includes(uri));
    if (redirectUris.length === 0) throw new InvalidClientMetadataError("redirect_uris: só o callback oficial do Claude é aceito");
    const client: ConnectorClient = {
      id: information.client_id,
      name: information.client_name?.trim().slice(0, MAX_CLIENT_NAME) || "Claude",
      redirectUris,
    };
    await connectorStore.saveClient(client);
    return toClientInformation(client);
  }
}

class ConnectorOAuthProvider implements OAuthServerProvider {
  readonly clientsStore = new ConnectorClients();
  private readonly requests = new SignedRequests();
  private readonly codes = new ExpiringMap<AuthorizationCode>();

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    assertResource(params.resource);
    const request = this.requests.seal({
      id: randomBytes(16).toString("base64url"),
      clientId: client.client_id,
      clientName: client.client_name ?? "Claude",
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      mayAct: !params.scopes?.length || params.scopes.includes(ACT_SCOPE),
      expiresAt: Date.now() + AUTHORIZATION_TTL_MS,
    });
    const consent = connectorUrl(CONSENT_PAGE_PATH);
    consent.searchParams.set("request", request);
    res.redirect(302, consent.href);
  }

  view(ctx: RequestContext, sealed: string): AuthorizationView {
    const pending = this.requests.open(sealed);
    return {
      clientName: pending.clientName,
      redirectHost: new URL(pending.redirectUri).host,
      identity: ctx.role === "admin" ? "Administrador" : ctx.name,
      admin: ctx.role === "admin",
      mayAct: pending.mayAct,
      passkeyRequired: requiresPasskey(ctx),
      targets: accessibleTargets(ctx),
    };
  }

  approve(ctx: RequestContext, sealed: string, body: unknown): string {
    const pending = this.requests.open(sealed);
    const access = parseAccess(ctx, body);
    if (access.canAct && !pending.mayAct) throw beyondGrantedScope();
    this.requests.close(pending);
    const code = secret("cmwc");
    this.codes.set(hashToken(code), {
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      grant: {
        ...access,
        ownerId: ownerIdOf(ctx),
        ownerCredential: ownerCredential(ctx),
        clientId: pending.clientId,
        mayAct: pending.mayAct,
        expiresAt: Date.now() + GRANT_TTL_MS,
      },
      expiresAt: Date.now() + CODE_TTL_MS,
      used: false,
      grantId: null,
    });
    return this.callback(pending, { code });
  }

  deny(sealed: string): string {
    const pending = this.requests.open(sealed);
    this.requests.close(pending);
    const denial = new AccessDeniedError("O usuário não autorizou o acesso");
    return this.callback(pending, { error: denial.errorCode, error_description: denial.message });
  }

  private callback(pending: PendingAuthorization, params: Record<string, string>): string {
    const url = new URL(pending.redirectUri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (pending.state !== undefined) url.searchParams.set("state", pending.state);
    return url.href;
  }

  private codeOf(client: OAuthClientInformationFull, code: string): AuthorizationCode {
    const record = this.codes.get(hashToken(code));
    if (!record || record.grant.clientId !== client.client_id) throw new InvalidGrantError("código inválido ou expirado");
    return record;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.codeOf(client, code).codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    assertResource(resource);
    const record = this.codeOf(client, code);
    if (redirectUri !== undefined && redirectUri !== record.redirectUri) throw new InvalidGrantError("redirect_uri diferente do autorizado");
    if (record.used) {
      if (record.grantId) await connectorStore.revokeGrant(record.grantId);
      throw new InvalidGrantError("código já utilizado");
    }
    record.used = true;
    if (!contextOfOwner(record.grant.ownerId)) throw new InvalidGrantError("usuário removido");
    const tokens = tokensFrom(secret("cmwc"), newRotation(), record.grant.expiresAt);
    record.grantId = await connectorStore.createGrant(record.grant, [tokens.access, tokens.refresh]);
    return tokenResponse(tokens, record.grant.canAct);
  }

  /** Reapresentar um refresh token já trocado indica cópia: passada a folga para reenvios da rede, a conexão inteira cai. */
  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    assertResource(resource);
    const stored = await connectorStore.findToken(refreshToken, "refresh");
    const grant = stored ? await connectorStore.getGrant(stored.grantId) : null;
    if (!stored || !grant || grant.clientId !== client.client_id || !grantContext(grant)) {
      throw new InvalidGrantError("refresh token inválido ou expirado");
    }
    if (stored.rotatedAt !== null && Date.now() - stored.rotatedAt > ROTATION_GRACE_MS) {
      console.warn(`[connector] refresh token reutilizado; conexão ${grant.id} revogada`);
      await connectorStore.revokeGrant(grant.id);
      throw new InvalidGrantError("refresh token já utilizado");
    }
    const proposed = newRotation();
    const successors = tokensFrom(refreshToken, proposed, grant.expiresAt);
    const rotation = await connectorStore.rotateRefreshToken(refreshToken, grant.id, proposed, [successors.access, successors.refresh]);
    if (!rotation) throw new InvalidGrantError("conexão revogada");
    return tokenResponse(tokensFrom(refreshToken, rotation, grant.expiresAt), grant.canAct);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const stored = await connectorStore.findToken(token, "access");
    const grant = stored ? await connectorStore.getGrant(stored.grantId) : null;
    if (!stored || !grant || !grantContext(grant)) throw new InvalidTokenError("token inválido, expirado ou revogado");
    await connectorStore.touchGrant(grant);
    return {
      token,
      clientId: grant.clientId,
      scopes: scopesOf(grant.canAct),
      expiresAt: Math.floor(stored.expiresAt / 1000),
      extra: { grant },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const stored = await connectorStore.findToken(request.token, "refresh") ?? await connectorStore.findToken(request.token, "access");
    const grant = stored ? await connectorStore.getGrant(stored.grantId) : null;
    if (grant?.clientId === client.client_id) await connectorStore.revokeGrant(grant.id);
  }
}

function expiredAuthorization(): ConnectorRequestError {
  return new ConnectorRequestError(404, "Este pedido de conexão expirou. Volte ao Claude e toque em Conectar de novo.");
}

export function beyondGrantedScope(): ConnectorRequestError {
  return new ConnectorRequestError(403, "Esta conexão foi pedida só para acompanhar. Para agir, conecte o Claude de novo.");
}

/** Um token de administrador vazado não pode, sozinho, virar uma conexão duradoura. */
export function requiresPasskey(ctx: RequestContext): boolean {
  return ctx.role === "admin" && passkeyManager.hasCredentials();
}

export function grantOf(auth: AuthInfo | undefined): ConnectorGrant {
  return auth!.extra!.grant as ConnectorGrant;
}

export function connectorOAuthMetadata(): OAuthMetadata {
  const endpoint = (name: string) => connectorUrl(`${CONNECTOR_OAUTH_PATH}/${name}`).href;
  return {
    issuer: connectorBaseUrl!.origin,
    authorization_endpoint: endpoint("authorize"),
    token_endpoint: endpoint("token"),
    registration_endpoint: endpoint("register"),
    revocation_endpoint: endpoint("revoke"),
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: CONNECTOR_SCOPES,
  };
}

export const connectorOAuth = new ConnectorOAuthProvider();
