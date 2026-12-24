import { executionManager } from "../execution-manager.js";
import { loadTargetSessionIds, type TargetRef } from "../history.js";

/** Uma sessão recém-aberta ainda não está no histórico, que só é gravado quando a execução termina. */
export async function sessionBelongsToTarget(target: TargetRef, username: string, sessionId: string): Promise<boolean> {
  return executionManager.hasSession(target.type, target.name, username, sessionId) || (await loadTargetSessionIds([target])).has(sessionId);
}
