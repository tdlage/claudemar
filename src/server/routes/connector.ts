import { Router, type Express, type Request, type RequestHandler, type Response } from "express";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { mcpAuthMetadataRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { accessibleTargets, ConnectorRequestError, grantContext, parseAccess } from "../../connector/access.js";
import { CONNECTOR_MCP_PATH, CONNECTOR_OAUTH_PATH, connectorBaseUrl, connectorSetupIssue, connectorUrl } from "../../connector/endpoint.js";
import { connectorMcpRoute } from "../../connector/mcp.js";
import { beyondGrantedScope, connectorOAuth, connectorOAuthMetadata, CONNECTOR_SCOPES, requiresPasskey } from "../../connector/oauth.js";
import { connectorStore, type ConnectorGrant } from "../../connector/store.js";
import { ownerIdOf } from "../middleware.js";
import { reauthLimiter, verifyReauthentication } from "../reauth.js";

const RECENT_ACTIONS = 20;

/** Descoberta, OAuth e MCP ficam fora do authMiddleware: quem autentica aqui é o token do conector, nunca o do painel. */
export function mountConnectorPublicRoutes(app: Express): void {
  if (!connectorBaseUrl) {
    console.warn("[connector] desligado: PUBLIC_BASE_URL precisa ser https");
    return;
  }
  app.use(mcpAuthMetadataRouter({
    oauthMetadata: connectorOAuthMetadata(),
    resourceServerUrl: connectorUrl(CONNECTOR_MCP_PATH),
    scopesSupported: CONNECTOR_SCOPES,
    resourceName: "Claudemar",
  }));
  app.use("/.well-known", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });
  app.use(`${CONNECTOR_OAUTH_PATH}/authorize`, authorizationHandler({ provider: connectorOAuth }));
  app.use(`${CONNECTOR_OAUTH_PATH}/token`, tokenHandler({ provider: connectorOAuth }));
  app.use(`${CONNECTOR_OAUTH_PATH}/register`, clientRegistrationHandler({ clientsStore: connectorOAuth.clientsStore }));
  app.use(`${CONNECTOR_OAUTH_PATH}/revoke`, revocationHandler({ provider: connectorOAuth }));
  app.all(CONNECTOR_MCP_PATH, ...connectorMcpRoute());
}

function connectorRoute(handler: (req: Request, res: Response) => Promise<void> | void): RequestHandler {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (!(err instanceof ConnectorRequestError)) throw err;
      res.status(err.status).json({ error: err.message });
    }
  };
}

function connectionView(grant: ConnectorGrant) {
  const { id, clientName, mayAct, canAct, autoApprove, targets, createdAt, lastUsedAt } = grant;
  return { id, clientName, mayAct, canAct, autoApprove, targets, createdAt, lastUsedAt, expiresAt: new Date(grant.expiresAt).toISOString() };
}

const limitPasskeyAttempts: RequestHandler = (req, res, next) => {
  if (requiresPasskey(req.ctx!)) return reauthLimiter(req, res, next);
  next();
};

export const connectorRouter = Router();

connectorRouter.get("/", connectorRoute(async (req, res) => {
  const ownerId = ownerIdOf(req.ctx!);
  const [connections, actions] = await Promise.all([connectorStore.grantsOf(ownerId), connectorStore.actionsOf(ownerId, RECENT_ACTIONS)]);
  res.json({
    mcpUrl: connectorBaseUrl ? connectorUrl(CONNECTOR_MCP_PATH).href : null,
    setupIssue: connectorSetupIssue(),
    targets: accessibleTargets(req.ctx!),
    connections: connections.filter((grant) => grantContext(grant) !== null).map(connectionView),
    actions,
  });
}));

connectorRouter.get("/authorizations/:id", connectorRoute((req, res) => {
  res.json(connectorOAuth.view(req.ctx!, String(req.params.id)));
}));

connectorRouter.post("/authorizations/:id/approve", limitPasskeyAttempts, connectorRoute(async (req, res) => {
  if (requiresPasskey(req.ctx!) && !(req.body?.method === "passkey" && await verifyReauthentication(req))) {
    throw new ConnectorRequestError(403, "Confirme com a sua passkey para liberar o acesso de administrador.");
  }
  res.json({ redirectUrl: connectorOAuth.approve(req.ctx!, String(req.params.id), req.body) });
}));

connectorRouter.post("/authorizations/:id/deny", connectorRoute((req, res) => {
  res.json({ redirectUrl: connectorOAuth.deny(String(req.params.id)) });
}));

connectorRouter.put("/connections/:id", connectorRoute(async (req, res) => {
  const ownerId = ownerIdOf(req.ctx!);
  const grant = await connectorStore.getGrant(String(req.params.id));
  if (grant?.ownerId !== ownerId) throw new ConnectorRequestError(404, "Conexão não encontrada.");
  const access = parseAccess(req.ctx!, req.body);
  if (access.canAct && !grant.mayAct) throw beyondGrantedScope();
  if (!(await connectorStore.updateAccess(ownerId, grant.id, access))) throw new ConnectorRequestError(404, "Conexão não encontrada.");
  res.json({ updated: true });
}));

connectorRouter.delete("/connections/:id", connectorRoute(async (req, res) => {
  if (!(await connectorStore.revokeOwnGrant(ownerIdOf(req.ctx!), String(req.params.id)))) throw new ConnectorRequestError(404, "Conexão não encontrada.");
  res.json({ revoked: true });
}));
