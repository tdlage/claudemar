import { strict as assert } from "node:assert";
import { test } from "node:test";
import { defaultLlmProfiles, applyProfile } from "../src/providers/llm.js";
import { modelsForProfiles, modelSelection, normalizeSelection, resolveModelSelection } from "../src/model-routing.js";

const profiles = defaultLlmProfiles();

test("catalog includes models from every provider with explicit runtime and identity", () => {
  const models = modelsForProfiles(profiles);
  assert.deepEqual(new Set(models.map((m) => m.providerId)), new Set(profiles.map((p) => p.id)));
  assert.ok(models.some((m) => m.modelId === "gpt-6.2-astra" && m.runtime === "codex"));
  assert.ok(models.some((m) => m.modelId === "claude-sonnet-5-6" && m.runtime === "claude"));
  assert.ok(models.some((m) => m.modelId === "glm-5.4" && m.runtime === "claude"));
  assert.ok(!models.some((m) => m.modelId.startsWith("glm-5.3")));
  assert.equal(new Set(models.map((m) => m.model)).size, models.length);
});

test("selection routes using the provider even when model names overlap or look like another runtime", () => {
  const first = { ...profiles[1], id: "custom-a", opusModel: "gpt-custom", sonnetModel: "gpt-custom", haikuModel: "gpt-custom" };
  const second = { ...first, id: "custom-b", runtime: "codex" as const };
  const custom = [first, second];
  assert.equal(resolveModelSelection(modelSelection(first.id, first.opusModel), custom).profile.runtime, "claude");
  assert.equal(resolveModelSelection(modelSelection(second.id, second.opusModel), custom).profile.runtime, "codex");
  assert.throws(() => resolveModelSelection("gpt-custom", custom), /ambíguo/);
  assert.throws(() => resolveModelSelection("unknown::gpt-custom", custom), /indisponível/);
  assert.throws(() => resolveModelSelection("custom-a::missing", custom), /indisponível/);
});

test("legacy model ids resolve without choosing a global provider", () => {
  assert.equal(resolveModelSelection("gpt-6-astra", profiles).profile.id, "codex");
  assert.equal(normalizeSelection("codex::gpt-6-astra"), "codex::gpt-6.2-astra");
  assert.equal(resolveModelSelection("claude-opus-5", profiles).profile.id, "anthropic");
  assert.equal(resolveModelSelection("k3", profiles).profile.id, "kimi");
});

test("stored selections of retired Sonnet and Haiku versions resolve to Sonnet 5.6", () => {
  const models = modelsForProfiles(profiles).filter((m) => m.providerId === "anthropic").map((m) => m.modelId);
  assert.deepEqual(models, ["claude-opus-5-6", "claude-fable-5-2", "claude-sonnet-5-6"]);
  for (const selection of ["anthropic::claude-sonnet-5-5", "anthropic::claude-sonnet-4-6", "anthropic::claude-haiku-4-5-20251001", "claude-sonnet-5-5"]) {
    assert.equal(resolveModelSelection(selection, profiles).selection, "anthropic::claude-sonnet-5-6");
  }
});

test("stored selections of retired Opus versions resolve to Opus 5.6", () => {
  const models = modelsForProfiles(profiles).filter((m) => m.providerId === "anthropic").map((m) => m.modelId);
  assert.ok(models.includes("claude-opus-5-6"));
  assert.ok(!models.includes("claude-opus-5-5") && !models.includes("claude-opus-5") && !models.includes("claude-opus-4-8"));
  for (const selection of ["anthropic::claude-opus-5-5", "anthropic::claude-opus-5", "anthropic::claude-opus-4-8", "claude-opus-5-5", "claude-opus-5"]) {
    const resolved = resolveModelSelection(selection, profiles);
    assert.equal(resolved.selection, "anthropic::claude-opus-5-6");
    assert.equal(resolved.model, "claude-opus-5-6");
  }
});

test("per-execution profile and credentials remain independent", () => {
  const kimi = resolveModelSelection("kimi::k3", profiles);
  const zai = resolveModelSelection("zai::glm-5.4", profiles);
  const base = { KIMI_API_KEY: "kimi-token", ZAI_API_KEY: "zai-token", ANTHROPIC_AUTH_TOKEN: "native-token" };
  const first = applyProfile(base, kimi.profile);
  const second = applyProfile(base, zai.profile);
  assert.equal(first.ANTHROPIC_AUTH_TOKEN, "kimi-token");
  assert.equal(second.ANTHROPIC_AUTH_TOKEN, "zai-token");
  assert.notEqual(first.ANTHROPIC_BASE_URL, second.ANTHROPIC_BASE_URL);
  assert.equal(base.ANTHROPIC_AUTH_TOKEN, "native-token");
  kimi.profile.opusModel = "changed";
  assert.equal(profiles[1].opusModel, "k3");
});

test("seleções salvas com GLM-5.3 ou 5.3-flash passam a rodar no GLM-5.4", () => {
  for (const legacy of ["zai::glm-5.3", "zai::glm-5.3-flash", "glm-5.3-flash"]) {
    const resolved = resolveModelSelection(legacy, profiles);
    assert.equal(resolved.profile.id, "zai", legacy);
    assert.equal(resolved.model, "glm-5.4", legacy);
    assert.equal(resolved.selection, "zai::glm-5.4", legacy);
  }
  assert.equal(normalizeSelection("zai::glm-5.3-flash"), "zai::glm-5.4");
  assert.equal(normalizeSelection("kimi::k3"), "kimi::k3");
});
