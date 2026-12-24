import type { ConnectorTarget } from "./types";

const CLAUDE_NEW_CHAT_URL = "https://claude.ai/new";

export function claudeRequestUrl(target: ConnectorTarget): string {
  const kind = target.type === "agent" ? "agente" : "projeto";
  const prompt = `Use o conector Claudemar para enviar ao ${kind} ${JSON.stringify(target.name)}, com send_request, este pedido, exatamente como escrevi: `;
  return `${CLAUDE_NEW_CHAT_URL}?q=${encodeURIComponent(prompt)}`;
}
