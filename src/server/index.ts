import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import express from "express";
import rateLimit from "express-rate-limit";
import { Server as SocketServer } from "socket.io";
import { authMiddleware, requireAdmin, securityHeaders } from "./middleware.js";
import { tokenManager } from "./token-manager.js";
import { config } from "../config.js";
import { setupWebSocket } from "./websocket.js";
import { EVIDENCE_DIR, EVIDENCE_FILE_PREFIX, EVIDENCE_ROUTE, LEGACY_EVIDENCE_ROUTE, verifyUploadSignature } from "../upload-signer.js";
import { agentsRouter } from "./routes/agents.js";
import { projectsRouter } from "./routes/projects.js";
import { executionsRouter } from "./routes/executions.js";
import { filesRouter } from "./routes/files.js";
import { confidentialAttachmentsRouter } from "./routes/confidential-attachments.js";
import { promptAttachmentsRouter } from "./routes/prompt-attachments.js";
import { orchestratorRouter } from "./routes/orchestrator.js";
import { systemCatalogRouter, systemRouter } from "./routes/system.js";
import { runConfigsRouter } from "./routes/run-configs.js";
import { transcriptionRouter } from "./routes/transcription.js";
import { usersRouter } from "./routes/users.js";
import { authRouter, authPublicRouter } from "./routes/auth.js";
import { settingsRouter } from "./routes/settings.js";
import { pipelineRouter } from "./routes/pipeline.js";
import { webhooksRouter } from "./routes/webhooks.js";
import { brainRouter, brainPublicRouter, whatsappWebhookHandler } from "./routes/brain.js";
import { brainMcpRoute } from "../brain/external-mcp.js";
import { googleDrivePublicRouter, googleDriveRouter } from "./routes/google-drive.js";
import { integrationsPublicRouter, integrationsRouter } from "./routes/integrations.js";
import { gameRouter } from "./routes/game.js";
import { claudeAccountsRouter } from "./routes/claude-accounts.js";
import { personalClaudeAccountRouter } from "./routes/personal-claude-account.js";
import { spanishRouter } from "./routes/spanish.js";
import { connectorRouter, mountConnectorPublicRoutes } from "./routes/connector.js";
import { CONNECTOR_API_PATH } from "../connector/endpoint.js";
import { INTEGRATIONS_API_PATH } from "../integrations/providers.js";
import { PROMPT_BODY_LIMIT_BYTES } from "../runtime/message-blocks.js";
import { httpErrorHandler } from "./error-handler.js";

export function createDashboardServer() {
  const app = express();
  app.set("trust proxy", 1);
  const httpServer = createServer(app);

  const io = new SocketServer(httpServer, {
    cors: { origin: false },
  });

  app.use(securityHeaders);

  const apiLimiter = rateLimit({
    windowMs: 60_000,
    limit: 1200,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later" },
  });

  const authLimiter = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later" },
  });

  app.get(`${EVIDENCE_ROUTE}/:filename`, (req, res) => {
    const { exp, sig } = req.query as { exp?: string; sig?: string };
    if (!exp || !sig || !verifyUploadSignature(req.params.filename, exp, sig)) {
      res.status(403).json({ error: "Invalid or expired signature" });
      return;
    }
    const filePath = resolve(EVIDENCE_DIR, req.params.filename);
    if (!filePath.startsWith(EVIDENCE_DIR + sep) || !existsSync(filePath)) {
      res.status(404).json({ error: "File not found" });
      return;
    }
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.sendFile(filePath, { dotfiles: "allow" }, (err) => {
      if (err && !res.headersSent) {
        console.error("[files] sendFile error:", err);
        res.status(500).json({ error: "Failed to serve file" });
      }
    });
  });

  app.get(`${LEGACY_EVIDENCE_ROUTE}/:filename`, (req, res) => {
    const filename = req.params.filename;
    if (!filename.startsWith(EVIDENCE_FILE_PREFIX)) {
      res.status(404).json({ error: "File not found" });
      return;
    }
    const query = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
    res.redirect(308, `${EVIDENCE_ROUTE}/${encodeURIComponent(filename)}${query}`);
  });

  app.use("/webhooks", express.raw({ type: "application/json" }), webhooksRouter);

  app.use("/api/auth", authLimiter);
  app.use("/api", apiLimiter);

  const jsonParser = express.json({ limit: "5mb" });

  const brainJsonParser = express.json({ limit: "60mb" });

  app.use("/api/auth", jsonParser, authPublicRouter);
  app.post("/api/brain/whatsapp/webhook", express.raw({ type: "*/*", limit: "2mb" }), whatsappWebhookHandler);
  app.use("/api/brain", brainPublicRouter);
  app.use("/api/google-drive", googleDrivePublicRouter);
  app.use(INTEGRATIONS_API_PATH, integrationsPublicRouter);
  app.all("/api/brain/mcp", ...brainMcpRoute);
  mountConnectorPublicRoutes(app);
  app.get("/api/legal", (_req, res) => {
    res.json({ operator: config.legalOperatorName, contactEmail: config.legalContactEmail, publicBaseUrl: config.publicBaseUrl });
  });
  app.use("/api", authMiddleware);

  app.use("/api/auth", jsonParser, authRouter);
  app.use("/api/agents", express.json({ limit: "15mb" }), agentsRouter);
  app.use("/api/projects", express.json({ limit: "15mb" }), projectsRouter);
  app.use("/api/executions", express.json({ limit: PROMPT_BODY_LIMIT_BYTES }), executionsRouter);
  app.use("/api/files", jsonParser, filesRouter);
  app.use("/api/confidential-attachments", confidentialAttachmentsRouter);
  app.use("/api/prompt-attachments", promptAttachmentsRouter);
  app.use("/api/orchestrator", jsonParser, requireAdmin, orchestratorRouter);
  app.use("/api/system/claude-accounts", jsonParser, requireAdmin, claudeAccountsRouter);
  app.use("/api/claude-account", jsonParser, personalClaudeAccountRouter);
  app.use("/api/system", jsonParser, systemCatalogRouter);
  app.use("/api/system", jsonParser, requireAdmin, systemRouter);
  app.use("/api/run-configs", jsonParser, runConfigsRouter);
  app.use("/api/users", jsonParser, requireAdmin, usersRouter);
  app.use("/api/settings", jsonParser, requireAdmin, settingsRouter);
  app.post("/api/brain/whatsapp/import", brainJsonParser);
  app.use("/api/brain", jsonParser, brainRouter);
  app.use("/api/google-drive", jsonParser, googleDriveRouter);
  app.use(INTEGRATIONS_API_PATH, jsonParser, integrationsRouter);
  app.use(CONNECTOR_API_PATH, jsonParser, connectorRouter);
  app.use("/api/transcribe", transcriptionRouter);
  app.use("/api/game", jsonParser, gameRouter);
  app.use("/api/spanish", jsonParser, requireAdmin, spanishRouter);
  // Acesso por projeto (admin ou user com a aba "pipeline" habilitada) é validado nos
  // param middlewares do próprio pipelineRouter.
  app.use("/api/pipeline", express.json({ limit: "150mb" }), pipelineRouter);

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  const dashboardDist = resolve(process.cwd(), "dashboard/dist");

  if (existsSync(dashboardDist)) {
    app.use(express.static(dashboardDist));
    app.get("/{*path}", (_req, res) => {
      res.sendFile(resolve(dashboardDist, "index.html"));
    });
  }

  app.use(httpErrorHandler);

  setupWebSocket(io);
  tokenManager.start();

  return httpServer;
}
