import type { ErrorRequestHandler, Request, Response } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const RATE_WINDOW_MS = 60_000;

interface GateUsage {
  running: number;
  window: number[];
}

export class RequestGate {
  private readonly usage = new Map<string, GateUsage>();

  constructor(private readonly maxConcurrent: number, private readonly maxPerMinute: number) {}

  private acquire(key: string): boolean {
    const now = Date.now();
    const entry = this.usage.get(key) ?? { running: 0, window: [] };
    entry.window = entry.window.filter((at) => now - at < RATE_WINDOW_MS);
    if (entry.running >= this.maxConcurrent || entry.window.length >= this.maxPerMinute) return false;
    entry.running += 1;
    entry.window.push(now);
    this.usage.set(key, entry);
    return true;
  }

  private release(key: string): void {
    const entry = this.usage.get(key);
    if (entry) entry.running = Math.max(0, entry.running - 1);
  }

  admit(res: Response, key: string, refusal: string): boolean {
    if (!this.acquire(key)) {
      res.setHeader("Retry-After", "10");
      jsonRpcError(res, 429, refusal);
      return false;
    }
    res.on("close", () => this.release(key));
    return true;
  }
}

export function jsonRpcError(res: Response, status: number, message: string, code = -32000): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

export function acceptsStatelessMcp(req: Request, res: Response): boolean {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    jsonRpcError(res, 405, "use POST (servidor MCP sem estado)");
    return false;
  }
  if (!req.is("application/json")) {
    jsonRpcError(res, 415, "Content-Type deve ser application/json");
    return false;
  }
  return true;
}

/** MCP sem estado: cada POST cria servidor e transporte próprios. */
export async function serveStatelessMcp(req: Request, res: Response, label: string, createServer: () => McpServer): Promise<boolean> {
  const body: unknown = req.body;
  if (Array.isArray(body)) {
    jsonRpcError(res, 400, "lotes JSON-RPC não são aceitos: envie uma mensagem por requisição", -32600);
    return false;
  }
  if (!body || typeof body !== "object") {
    jsonRpcError(res, 400, "corpo JSON-RPC ausente", -32600);
    return false;
  }
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    return true;
  } catch (err) {
    console.error(`[${label}] requisição falhou:`, err instanceof Error ? err.message : String(err));
    if (!res.headersSent) jsonRpcError(res, 500, "erro interno do servidor MCP", -32603);
    return false;
  }
}

export function mcpBodyError(limit: string): ErrorRequestHandler {
  return (err: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if ((err as { status?: number }).status === 413) jsonRpcError(res, 413, `requisição maior que o limite de ${limit}`);
    else jsonRpcError(res, 400, "JSON inválido", -32700);
  };
}
