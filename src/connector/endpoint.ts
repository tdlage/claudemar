import { config } from "../config.js";

export const CONNECTOR_API_PATH = "/api/connector";
export const CONNECTOR_MCP_PATH = `${CONNECTOR_API_PATH}/mcp`;
export const CONNECTOR_OAUTH_PATH = `${CONNECTOR_API_PATH}/oauth`;
export const CONSENT_PAGE_PATH = "/connect/claude";
export const REQUEST_PAGE_PATH = "/connect/request";

export const READ_SCOPE = "claudemar.read";
export const ACT_SCOPE = "claudemar.act";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

function parseBaseUrl(): URL | null {
  const raw = config.publicBaseUrl || `http://localhost:${config.dashboardPort}`;
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.protocol === "https:" || LOCAL_HOSTS.has(url.hostname) ? url : null;
}

/** null quando PUBLIC_BASE_URL não serve de emissor OAuth: o conector fica desligado em vez de aceitar HTTP aberto. */
export const connectorBaseUrl = parseBaseUrl();

export function connectorUrl(path: string): URL {
  if (!connectorBaseUrl) throw new Error("PUBLIC_BASE_URL precisa ser um endereço https");
  return new URL(path, connectorBaseUrl);
}

/** O Claude chama o conector pela nuvem da Anthropic, só por HTTPS e na porta padrão. */
export function connectorSetupIssue(): string | null {
  if (connectorBaseUrl?.protocol === "https:" && !connectorBaseUrl.port) return null;
  return "Este servidor precisa de um endereço https público, sem porta, em PUBLIC_BASE_URL para o Claude conseguir conectar.";
}
