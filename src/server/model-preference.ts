import { latestModelActivity, modelFromActivity } from "../activity-model.js";
import { executionManager } from "../execution-manager.js";
import { loadHistory } from "../history.js";
import { refreshProviderCatalog } from "../provider-catalog.js";
import { resolveTargetModel, sessionModelSettings } from "../target-model-settings.js";

export interface ModelPreference {
  model: string;
  activityId: string | null;
}

export async function modelPreference(type: string, name: string): Promise<ModelPreference> {
  const models = await refreshProviderCatalog();
  const history = await loadHistory(1, type, name);
  const latest = latestModelActivity([
    ...executionManager.getActiveExecutions(),
    ...executionManager.getRecentExecutions(100).map((entry) => ({ ...entry, sessionId: entry.result?.sessionId })),
    ...history,
  ], type, name);
  if (latest?.sessionId && !latest.modelSelection) {
    latest.modelSelection = sessionModelSettings.get(latest.sessionId);
  }
  let fallbackRuntime = models[0]?.runtime ?? "claude";
  if (!latest) {
    try { fallbackRuntime = resolveTargetModel(type, name).profile.runtime; } catch {}
  }
  return { model: modelFromActivity(latest, models, fallbackRuntime), activityId: latest?.id ?? null };
}
