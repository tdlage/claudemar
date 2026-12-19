import { useState, useEffect, useCallback } from "react";
import { Plus, Pencil, Trash2, X, Save, Send, Settings, KeyRound, Cpu, Fingerprint } from "lucide-react";
import { api } from "../lib/api";
import { OPEN_API_KEYS_EVENT } from "../components/layout/ApiKeysSetup";
import { ClaudeAccountsSection } from "../components/layout/ClaudeAccountsSection";
import { CodexAccountSection } from "../components/layout/CodexAccountSection";
import { AutoEffortSection } from "../components/layout/AutoEffortSection";
import { ObscuraSection } from "../components/layout/ObscuraSection";
import { isAdmin } from "../hooks/useAuth";
import { registerPasskey, getPasskeyCredentials, deletePasskey, isPasskeySupported } from "../lib/passkey";
import type { RuntimeSettings, EmailProfileMasked, EmailAudience, LlmProfile, AgentRuntime, AutoEffortOffset } from "../lib/types";

interface ProfileFormState {
  awsAccessKeyId: string;
  awsSecretAccessKey: string;
  region: string;
  from: string;
  senderName: string;
  audience: EmailAudience;
  userId: string;
}

interface UserOption {
  id: string;
  name: string;
}

const EMPTY_PROFILE_FORM: ProfileFormState = { awsAccessKeyId: "", awsSecretAccessKey: "", region: "", from: "", senderName: "", audience: "admin", userId: "" };

function audienceLabel(profile: Pick<EmailProfileMasked, "audience" | "userId">, users: UserOption[]): string {
  if (profile.audience === "all") return "All agents";
  if (profile.audience === "admin") return "Admin only";
  return `User: ${users.find((u) => u.id === profile.userId)?.name ?? "(removed)"}`;
}

function AudienceSelect({ form, users, onChange, className }: {
  form: Pick<ProfileFormState, "audience" | "userId">;
  users: UserOption[];
  onChange: (next: Pick<ProfileFormState, "audience" | "userId">) => void;
  className: string;
}) {
  const value = form.audience === "user" ? `user:${form.userId}` : form.audience;
  const missingUser = form.audience === "user" && !users.some((u) => u.id === form.userId);
  return (
    <select
      value={value}
      onChange={(e) => {
        const next = e.target.value;
        onChange(next.startsWith("user:") ? { audience: "user", userId: next.slice(5) } : { audience: next as EmailAudience, userId: "" });
      }}
      className={className}
    >
      <option value="all">All agents and users</option>
      <option value="admin">Admin only</option>
      {users.map((u) => (
        <option key={u.id} value={`user:${u.id}`}>User: {u.name}</option>
      ))}
      {missingUser && <option value={value}>User: (removed)</option>}
    </select>
  );
}

export function SettingsPage() {
  const [settings, setSettings] = useState<RuntimeSettings>({ sesFrom: "", adminEmail: "", llmProfiles: [], activeProfileId: "", autoEffortOffset: 0 });
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const [effortSaving, setEffortSaving] = useState(false);
  const [effortMsg, setEffortMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const [llmDirty, setLlmDirty] = useState(false);
  const [llmSaving, setLlmSaving] = useState(false);
  const [llmMsg, setLlmMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);

  const [profiles, setProfiles] = useState<EmailProfileMasked[]>([]);
  const [editingProfile, setEditingProfile] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<ProfileFormState>(EMPTY_PROFILE_FORM);
  const [users, setUsers] = useState<UserOption[]>([]);
  const [profileError, setProfileError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createForm, setCreateForm] = useState<ProfileFormState>(EMPTY_PROFILE_FORM);
  const [createCredentialsFrom, setCreateCredentialsFrom] = useState("");

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [testMsg, setTestMsg] = useState<{ profile: string; type: "ok" | "err"; text: string } | null>(null);

  const [passkeys, setPasskeys] = useState<Array<{ id: string; name: string; createdAt: string }>>([]);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [passkeyMsg, setPasskeyMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [passkeySupported, setPasskeySupported] = useState(false);
  const [addingPasskey, setAddingPasskey] = useState(false);
  const [newPasskeyName, setNewPasskeyName] = useState("");
  const showPasskeys = isAdmin();

  const loadPasskeys = useCallback(() => {
    if (!showPasskeys) return;
    getPasskeyCredentials().then(setPasskeys).catch(() => {});
  }, [showPasskeys]);

  useEffect(() => {
    setPasskeySupported(isPasskeySupported());
    loadPasskeys();
  }, [loadPasskeys]);

  const handleRegisterPasskey = async () => {
    if (!newPasskeyName.trim() || passkeyLoading) return;
    setPasskeyLoading(true);
    setPasskeyMsg(null);
    try {
      await registerPasskey(newPasskeyName.trim());
      setNewPasskeyName("");
      setAddingPasskey(false);
      setPasskeyMsg({ type: "ok", text: "Passkey registered" });
      loadPasskeys();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Registration failed";
      if (msg.toLowerCase().includes("rp id") || msg.toLowerCase().includes("origin")) {
        setPasskeyMsg({
          type: "err",
          text: `Domínio inválido para passkey. Acesse pelo hostname configurado ou defina WEBAUTHN_RP_ID no .env para "${window.location.hostname}" e reinicie o servidor.`,
        });
      } else {
        setPasskeyMsg({ type: "err", text: msg });
      }
    } finally {
      setPasskeyLoading(false);
      setTimeout(() => setPasskeyMsg(null), 6000);
    }
  };

  const handleDeletePasskey = async (id: string) => {
    try {
      await deletePasskey(id);
      loadPasskeys();
    } catch {
    }
  };

  const loadProfiles = useCallback(() => {
    api.get<EmailProfileMasked[]>("/settings/email/profiles").then(setProfiles).catch(() => {});
  }, []);

  useEffect(() => {
    api.get<RuntimeSettings>("/settings").then(setSettings).catch(() => {});
    api.get<UserOption[]>("/users").then(setUsers).catch(() => {});
    loadProfiles();
  }, [loadProfiles]);

  const handleAutoEffortChange = async (autoEffortOffset: AutoEffortOffset) => {
    const previous = settings.autoEffortOffset;
    setSettings((current) => ({ ...current, autoEffortOffset }));
    setEffortSaving(true);
    setEffortMsg(null);
    try {
      const updated = await api.put<RuntimeSettings>("/settings", { autoEffortOffset });
      setSettings((current) => ({ ...current, autoEffortOffset: updated.autoEffortOffset }));
      setEffortMsg({ type: "ok", text: "Salvo" });
      setTimeout(() => setEffortMsg(null), 3000);
    } catch (err) {
      setSettings((current) => ({ ...current, autoEffortOffset: previous }));
      setEffortMsg({ type: "err", text: err instanceof Error ? err.message : "Falha ao salvar" });
    } finally {
      setEffortSaving(false);
    }
  };

  const handleSaveLlm = async () => {
    setLlmSaving(true);
    setLlmMsg(null);
    try {
      const updated = await api.put<RuntimeSettings>("/settings", settings);
      setSettings(updated);
      setEditingProfileId(null);
      setLlmDirty(false);
      setLlmMsg({ type: "ok", text: "Salvo" });
      setTimeout(() => setLlmMsg(null), 3000);
    } catch (err) {
      setLlmMsg({ type: "err", text: err instanceof Error ? err.message : "Falha ao salvar" });
    } finally {
      setLlmSaving(false);
    }
  };

  const newProfileId = () => `p-${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`;

  const patchProfile = (id: string, patch: Partial<LlmProfile>) => {
    setSettings((s) => ({ ...s, llmProfiles: s.llmProfiles.map((p) => (p.id === id ? { ...p, ...patch } : p)) }));
    setLlmDirty(true);
  };

  const addProfile = () => {
    const profile: LlmProfile = {
      id: newProfileId(),
      label: "Novo provedor",
      runtime: "claude",
      baseUrl: "",
      tokenEnv: "",
      opusModel: "",
      sonnetModel: "",
      haikuModel: "",
      timeoutMs: "3000000",
      autoCompactWindow: "",
      extraEnv: "",
    };
    setSettings((s) => ({ ...s, llmProfiles: [...s.llmProfiles, profile] }));
    setEditingProfileId(profile.id);
    setLlmDirty(true);
  };

  const removeProfile = (id: string) => {
    setSettings((s) => {
      const llmProfiles = s.llmProfiles.filter((p) => p.id !== id);
      const activeProfileId = s.activeProfileId === id ? (llmProfiles[0]?.id ?? "") : s.activeProfileId;
      return { ...s, llmProfiles, activeProfileId };
    });
    if (editingProfileId === id) setEditingProfileId(null);
    setLlmDirty(true);
  };

  const handleSaveSettings = async () => {
    setSettingsSaving(true);
    setSettingsMsg(null);
    try {
      const updated = await api.put<RuntimeSettings>("/settings", settings);
      setSettings(updated);
      setSettingsDirty(false);
      setSettingsMsg({ type: "ok", text: "Saved" });
      setTimeout(() => setSettingsMsg(null), 3000);
    } catch {
      setSettingsMsg({ type: "err", text: "Failed to save" });
    } finally {
      setSettingsSaving(false);
    }
  };

  const resetCreateForm = () => {
    setCreating(false);
    setCreateName("");
    setCreateForm(EMPTY_PROFILE_FORM);
    setCreateCredentialsFrom("");
    setProfileError(null);
  };

  const handleCreateProfile = async () => {
    if (!createName.trim() || saving) return;
    setSaving(true);
    setProfileError(null);
    try {
      await api.post("/settings/email/profiles", { name: createName.trim(), ...createForm, credentialsFrom: createCredentialsFrom || undefined });
      resetCreateForm();
      loadProfiles();
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : "Failed to create profile");
    } finally {
      setSaving(false);
    }
  };

  const handleEditStart = (profile: EmailProfileMasked) => {
    setEditingProfile(profile.name);
    setProfileError(null);
    setEditForm({ awsAccessKeyId: profile.awsAccessKeyId, awsSecretAccessKey: "", region: profile.region, from: profile.from, senderName: profile.senderName, audience: profile.audience, userId: profile.userId });
  };

  const handleEditSave = async (name: string) => {
    if (saving) return;
    setSaving(true);
    setProfileError(null);
    try {
      await api.put(`/settings/email/profiles/${encodeURIComponent(name)}`, editForm);
      setEditingProfile(null);
      loadProfiles();
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : "Failed to save profile");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (name: string) => {
    try {
      await api.delete(`/settings/email/profiles/${encodeURIComponent(name)}`);
      if (editingProfile === name) setEditingProfile(null);
      loadProfiles();
    } catch {
    }
  };

  const handleTest = async (name: string) => {
    const to = settings.adminEmail;
    if (!to) {
      setTestMsg({ profile: name, type: "err", text: "Set Admin Email first" });
      setTimeout(() => setTestMsg(null), 4000);
      return;
    }
    setTesting(name);
    setTestMsg(null);
    try {
      await api.post(`/settings/email/profiles/${encodeURIComponent(name)}/test`, { to });
      setTestMsg({ profile: name, type: "ok", text: `Sent to ${to}` });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Test failed";
      setTestMsg({ profile: name, type: "err", text: msg });
    } finally {
      setTesting(null);
      setTimeout(() => setTestMsg(null), 5000);
    }
  };

  const inputClass = "w-full bg-bg border border-border rounded-md px-3 py-1.5 text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent";
  const inputMonoClass = `${inputClass} font-mono`;
  const btnAccent = "flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md bg-accent text-white hover:bg-accent-hover disabled:opacity-50 disabled:pointer-events-none transition-colors";
  const btnCancel = "px-3 py-1.5 text-xs rounded-md text-text-muted hover:text-text-primary hover:bg-surface-hover transition-colors";
  const iconBtn = "p-1.5 rounded text-text-muted hover:bg-accent/10 transition-colors";

  return (
    <div className="p-4 md:p-6 max-w-3xl mx-auto space-y-8">
      <div className="flex items-center gap-3">
        <Settings size={20} className="text-text-muted" />
        <h1 className="text-lg font-semibold text-text-primary">Configurações</h1>
      </div>

      <ClaudeAccountsSection />

      <CodexAccountSection />

      <section className="space-y-4">
        <h2 className="text-sm font-semibold text-text-primary border-b border-border pb-2 flex items-center gap-2">
          <Cpu size={14} className="text-text-muted" /> Provedores de LLM
        </h2>
        <p className="text-sm text-text-muted">
          Cada perfil define o runtime das execuções — <strong>Claude Agent SDK</strong> para APIs compatíveis com a Anthropic ou <strong>Codex SDK</strong> para os modelos OpenAI — além do endpoint, do token e dos modelos. Todos os perfis autenticados ficam disponíveis. Escolha o modelo no terminal do projeto ou do agente para definir o provider de cada execução. Com a Base URL vazia, o runtime Claude usa as contas Claude (subscription) acima, conforme o pool ou a conta dedicada de cada projeto ou agente, e o runtime Codex usa a assinatura do ChatGPT. As chaves dos demais provedores ficam em <strong>Chaves de API</strong>.
        </p>

        <div className="space-y-2">
          {settings.llmProfiles.map((p) => {
            const isEditing = editingProfileId === p.id;
            return (
              <div key={p.id} className="bg-surface border border-border rounded-lg overflow-hidden">
                <div className="flex items-center gap-3 px-4 py-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-text-primary truncate">{p.label || p.id}</span>
                      <span className="text-xs px-1.5 py-0.5 rounded bg-surface-hover text-text-muted">{p.runtime === "codex" ? "Codex SDK" : "Claude SDK"}</span>
                    </div>
                    <div className="text-xs text-text-muted font-mono truncate">
                      {p.opusModel || "—"}{p.baseUrl ? "" : p.runtime === "codex" ? " · ChatGPT" : " · nativo"}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => setEditingProfileId(isEditing ? null : p.id)}
                      className={`${iconBtn} hover:text-accent`}
                      title="Editar"
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      onClick={() => removeProfile(p.id)}
                      disabled={settings.llmProfiles.length <= 1}
                      className={`${iconBtn} hover:text-danger disabled:opacity-40 disabled:pointer-events-none`}
                      title="Remover"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                {isEditing && (
                  <div className="border-t border-border px-4 py-4 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">Nome</label>
                        <input type="text" value={p.label} onChange={(e) => patchProfile(p.id, { label: e.target.value })} className={inputClass} />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">Runtime</label>
                        <select value={p.runtime} onChange={(e) => patchProfile(p.id, { runtime: e.target.value as AgentRuntime })} className={inputClass}>
                          <option value="claude">Claude Agent SDK (API compatível com Anthropic)</option>
                          <option value="codex">Codex SDK (OpenAI / ChatGPT)</option>
                        </select>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">Base URL</label>
                        <input type="text" value={p.baseUrl} onChange={(e) => patchProfile(p.id, { baseUrl: e.target.value })} placeholder={p.runtime === "codex" ? "vazio = assinatura do ChatGPT" : "https://api.kimi.com/coding — vazio = Anthropic nativo"} className={inputMonoClass} />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">Token (env var)</label>
                        <input type="text" value={p.tokenEnv} onChange={(e) => patchProfile(p.id, { tokenEnv: e.target.value })} placeholder={p.runtime === "codex" ? "só para provedor OpenAI-compatible customizado" : "KIMI_API_KEY"} className={inputMonoClass} />
                      </div>
                    </div>
                    {p.runtime === "codex" ? (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-xs font-medium text-text-muted mb-1">Modelo principal</label>
                          <input type="text" value={p.opusModel} onChange={(e) => patchProfile(p.id, { opusModel: e.target.value })} placeholder="gpt-6.2-sol" className={inputMonoClass} />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-text-muted mb-1">Modelo leve</label>
                          <input type="text" value={p.haikuModel} onChange={(e) => patchProfile(p.id, { haikuModel: e.target.value })} placeholder="gpt-6-luna" className={inputMonoClass} />
                        </div>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="block text-xs font-medium text-text-muted mb-1">Modelo opus</label>
                          <input type="text" value={p.opusModel} onChange={(e) => patchProfile(p.id, { opusModel: e.target.value })} placeholder="k3" className={inputMonoClass} />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-text-muted mb-1">Modelo sonnet</label>
                          <input type="text" value={p.sonnetModel} onChange={(e) => patchProfile(p.id, { sonnetModel: e.target.value })} placeholder="k3" className={inputMonoClass} />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-text-muted mb-1">Modelo haiku</label>
                          <input type="text" value={p.haikuModel} onChange={(e) => patchProfile(p.id, { haikuModel: e.target.value })} placeholder="k3" className={inputMonoClass} />
                        </div>
                      </div>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {p.runtime === "claude" && (
                        <div>
                          <label className="block text-xs font-medium text-text-muted mb-1">Timeout (ms)</label>
                          <input type="text" value={p.timeoutMs} onChange={(e) => patchProfile(p.id, { timeoutMs: e.target.value })} placeholder="3000000" className={inputMonoClass} />
                        </div>
                      )}
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">{p.runtime === "codex" ? "Janela de contexto (tokens)" : "Auto-compact window"}</label>
                        <input type="text" value={p.autoCompactWindow} onChange={(e) => patchProfile(p.id, { autoCompactWindow: e.target.value })} placeholder="vazio = janela do modelo" className={inputMonoClass} />
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-text-muted mb-1">Env extra (KEY=VALUE por linha)</label>
                      <textarea value={p.extraEnv} onChange={(e) => patchProfile(p.id, { extraEnv: e.target.value })} placeholder={p.runtime === "codex" ? "CODEX_HOME=/caminho/alternativo" : "CLAUDE_CODE_SUBAGENT_MODEL=k3\nENABLE_TOOL_SEARCH=false"} rows={3} className={`${inputMonoClass} resize-y`} />
                    </div>
                    <p className="text-xs text-text-muted font-mono">id: {p.id}</p>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="flex items-center justify-between gap-3">
          <button onClick={addProfile} className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md border border-border text-text-secondary hover:bg-surface-hover transition-colors">
            <Plus size={14} /> Adicionar provedor
          </button>
          <div className="flex items-center gap-3">
            {llmMsg && (
              <span className={`text-xs ${llmMsg.type === "ok" ? "text-success" : "text-danger"}`}>{llmMsg.text}</span>
            )}
            <button onClick={handleSaveLlm} disabled={llmSaving || !llmDirty} className={btnAccent}>
              <Save size={12} />
              {llmSaving ? "Saving..." : "Save"}
            </button>
          </div>
        </div>
      </section>

      <AutoEffortSection value={settings.autoEffortOffset} saving={effortSaving} message={effortMsg} onChange={(value) => void handleAutoEffortChange(value)} />

      <ObscuraSection />

      <section className="space-y-4">
        <h2 className="text-sm font-semibold text-text-primary border-b border-border pb-2">Chaves de API</h2>
        <div className="flex items-center justify-between gap-4">
          <p className="text-sm text-text-muted">
            Configure as chaves (Voyage, Qdrant, OpenAI) gravadas no <code>.env</code> do servidor, sem acessar a máquina.
          </p>
          <button
            type="button"
            onClick={() => window.dispatchEvent(new Event(OPEN_API_KEYS_EVENT))}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium bg-accent hover:bg-accent-hover text-white transition-colors shrink-0"
          >
            <KeyRound size={14} /> Configurar chaves
          </button>
        </div>
      </section>

      {showPasskeys && (
        <section className="space-y-4">
          <h2 className="text-sm font-semibold text-text-primary border-b border-border pb-2 flex items-center gap-2">
            <Fingerprint size={14} className="text-text-muted" /> Admin Passkeys
          </h2>
          <p className="text-sm text-text-muted">
            Cadastre credenciais WebAuthn para login com Touch ID / Face ID / senha do sistema. Funciona apenas para admin e apenas sobre HTTPS ou <code>localhost</code>.
          </p>

          {!passkeySupported && (
            <p className="text-xs text-danger">Passkeys não são suportados neste navegador.</p>
          )}

          {passkeyMsg && (
            <p className={`text-xs ${passkeyMsg.type === "ok" ? "text-success" : "text-danger"}`}>{passkeyMsg.text}</p>
          )}

          {addingPasskey ? (
            <div className="bg-surface border border-border rounded-lg p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-text-primary">Register new passkey</span>
                <button
                  onClick={() => { setAddingPasskey(false); setNewPasskeyName(""); }}
                  className="text-text-muted hover:text-text-primary"
                >
                  <X size={14} />
                </button>
              </div>
              <div>
                <label className="block text-xs font-medium text-text-muted mb-1">Name</label>
                <input
                  type="text"
                  value={newPasskeyName}
                  onChange={(e) => setNewPasskeyName(e.target.value)}
                  placeholder="MacBook Touch ID"
                  autoFocus
                  className={inputClass}
                />
              </div>
              <div className="flex justify-end gap-2">
                <button onClick={() => { setAddingPasskey(false); setNewPasskeyName(""); }} className={btnCancel}>
                  Cancel
                </button>
                <button
                  onClick={handleRegisterPasskey}
                  disabled={passkeyLoading || !newPasskeyName.trim()}
                  className={btnAccent}
                >
                  {passkeyLoading ? "Registering..." : "Register"}
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setAddingPasskey(true)}
              disabled={!passkeySupported}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md border border-border text-text-secondary hover:bg-surface-hover disabled:opacity-40 disabled:pointer-events-none transition-colors"
            >
              <Plus size={14} /> Add passkey
            </button>
          )}

          <div className="space-y-2">
            {passkeys.map((pk) => (
              <div key={pk.id} className="bg-surface border border-border rounded-lg px-4 py-3 flex items-center justify-between">
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-text-primary truncate">{pk.name}</div>
                  <div className="text-xs text-text-muted font-mono truncate">{pk.id}</div>
                  <div className="text-xs text-text-muted">{new Date(pk.createdAt).toLocaleString()}</div>
                </div>
                <button
                  onClick={() => handleDeletePasskey(pk.id)}
                  className={`${iconBtn} hover:text-danger`}
                  title="Delete"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
            {passkeys.length === 0 && (
              <div className="text-center py-8 text-text-muted text-sm">
                No passkeys registered. Add one to enable biometric login.
              </div>
            )}
          </div>
        </section>
      )}

      <section className="space-y-4">
        <h2 className="text-sm font-semibold text-text-primary border-b border-border pb-2">Email</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-text-muted mb-1">Default Sender</label>
            <input
              type="email"
              value={settings.sesFrom}
              onChange={(e) => { setSettings({ ...settings, sesFrom: e.target.value }); setSettingsDirty(true); }}
              placeholder="noreply@example.com"
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-text-muted mb-1">Admin Email</label>
            <input
              type="email"
              value={settings.adminEmail}
              onChange={(e) => { setSettings({ ...settings, adminEmail: e.target.value }); setSettingsDirty(true); }}
              placeholder="admin@example.com"
              className={inputClass}
            />
          </div>
        </div>
        <div className="flex items-center justify-end gap-3">
          {settingsMsg && (
            <span className={`text-xs ${settingsMsg.type === "ok" ? "text-success" : "text-danger"}`}>
              {settingsMsg.text}
            </span>
          )}
          <button
            onClick={handleSaveSettings}
            disabled={settingsSaving || !settingsDirty}
            className={btnAccent}
          >
            <Save size={12} />
            {settingsSaving ? "Saving..." : "Save"}
          </button>
        </div>
      </section>

      <section className="space-y-3">
        <div className="flex items-center justify-between border-b border-border pb-2">
          <h2 className="text-sm font-semibold text-text-primary">AWS SES Profiles</h2>
          <button onClick={() => setCreating(true)} className={btnAccent}>
            <Plus size={14} />
            Add Profile
          </button>
        </div>

        {creating && (
          <div className="bg-surface border border-border rounded-lg p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-text-primary">New Profile</span>
              <button onClick={resetCreateForm} className="text-text-muted hover:text-text-primary">
                <X size={14} />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-text-muted mb-1">Profile Name</label>
                <input
                  type="text"
                  value={createName}
                  onChange={(e) => setCreateName(e.target.value.replace(/[\[\]\s]/g, ""))}
                  placeholder="default"
                  autoFocus
                  className={inputMonoClass}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-text-muted mb-1">From Email</label>
                <input
                  type="email"
                  value={createForm.from}
                  onChange={(e) => setCreateForm({ ...createForm, from: e.target.value })}
                  placeholder="noreply@example.com"
                  className={inputClass}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-text-muted mb-1">Sender Name</label>
                <input
                  type="text"
                  value={createForm.senderName}
                  onChange={(e) => setCreateForm({ ...createForm, senderName: e.target.value })}
                  placeholder="My Company"
                  className={inputClass}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-text-muted mb-1">Available to</label>
                <AudienceSelect
                  form={createForm}
                  users={users}
                  onChange={(next) => setCreateForm({ ...createForm, ...next })}
                  className={inputClass}
                />
              </div>
              {profiles.length > 0 && (
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-text-muted mb-1">AWS Credentials</label>
                  <select value={createCredentialsFrom} onChange={(e) => setCreateCredentialsFrom(e.target.value)} className={inputClass}>
                    <option value="">Enter new credentials</option>
                    {profiles.map((p) => (
                      <option key={p.name} value={p.name}>Reuse from [{p.name}] — {p.awsAccessKeyId} · {p.region}</option>
                    ))}
                  </select>
                </div>
              )}
              {!createCredentialsFrom && (
                <>
                  <div>
                    <label className="block text-xs font-medium text-text-muted mb-1">AWS Access Key ID</label>
                    <input
                      type="text"
                      value={createForm.awsAccessKeyId}
                      onChange={(e) => setCreateForm({ ...createForm, awsAccessKeyId: e.target.value })}
                      className={inputMonoClass}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-text-muted mb-1">AWS Secret Key</label>
                    <input
                      type="password"
                      value={createForm.awsSecretAccessKey}
                      onChange={(e) => setCreateForm({ ...createForm, awsSecretAccessKey: e.target.value })}
                      className={inputMonoClass}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-text-muted mb-1">Region</label>
                    <input
                      type="text"
                      value={createForm.region}
                      onChange={(e) => setCreateForm({ ...createForm, region: e.target.value })}
                      placeholder="us-east-1"
                      className={inputMonoClass}
                    />
                  </div>
                </>
              )}
            </div>
            <div className="flex items-center justify-end gap-3">
              {profileError && <span className="text-xs text-danger">{profileError}</span>}
              <button
                onClick={handleCreateProfile}
                disabled={saving || !createName.trim() || !createForm.from || (createForm.audience === "user" && !createForm.userId) || (!createCredentialsFrom && (!createForm.awsAccessKeyId || !createForm.awsSecretAccessKey || !createForm.region))}
                className={btnAccent}
              >
                {saving ? "Creating..." : "Create"}
              </button>
            </div>
          </div>
        )}

        {profiles.length === 0 && !creating && (
          <div className="text-center py-12 text-text-muted text-sm">
            No email profiles configured. Add one to enable email sending.
          </div>
        )}

        <div className="space-y-2">
          {profiles.map((profile) => {
            const isEditing = editingProfile === profile.name;
            const profileTestMsg = testMsg?.profile === profile.name ? testMsg : null;
            return (
              <div key={profile.name} className="bg-surface border border-border rounded-lg overflow-hidden">
                <div className="flex items-center justify-between px-4 py-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-text-primary font-mono">[{profile.name}]</span>
                      {profile.senderName && <span className="text-xs text-text-secondary">{profile.senderName}</span>}
                      <span className="text-xs text-text-muted">{profile.from}</span>
                      <span className="text-xs text-text-muted">{profile.region}</span>
                      <span className="text-xs px-1.5 py-0.5 rounded bg-surface-hover text-text-muted">{audienceLabel(profile, users)}</span>
                    </div>
                    {profileTestMsg && (
                      <span className={`text-xs mt-0.5 block ${profileTestMsg.type === "ok" ? "text-success" : "text-danger"}`}>
                        {profileTestMsg.text}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handleTest(profile.name)}
                      disabled={testing === profile.name}
                      className={`${iconBtn} hover:text-accent`}
                      title="Send test email"
                    >
                      <Send size={13} />
                    </button>
                    <button
                      onClick={() => isEditing ? setEditingProfile(null) : handleEditStart(profile)}
                      className={`${iconBtn} hover:text-accent`}
                      title="Edit"
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      onClick={() => handleDelete(profile.name)}
                      className={`${iconBtn} hover:text-danger`}
                      title="Delete"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                {isEditing && (
                  <div className="border-t border-border px-4 py-4 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">AWS Access Key ID</label>
                        <input
                          type="text"
                          value={editForm.awsAccessKeyId}
                          onChange={(e) => setEditForm({ ...editForm, awsAccessKeyId: e.target.value })}
                          className={inputMonoClass}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">
                          AWS Secret Key <span className="font-normal text-text-muted">({profile.awsSecretAccessKeyMasked})</span>
                        </label>
                        <input
                          type="password"
                          value={editForm.awsSecretAccessKey}
                          onChange={(e) => setEditForm({ ...editForm, awsSecretAccessKey: e.target.value })}
                          placeholder="Leave blank to keep existing"
                          className={inputMonoClass}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">Region</label>
                        <input
                          type="text"
                          value={editForm.region}
                          onChange={(e) => setEditForm({ ...editForm, region: e.target.value })}
                          placeholder="us-east-1"
                          className={inputMonoClass}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">From Email</label>
                        <input
                          type="email"
                          value={editForm.from}
                          onChange={(e) => setEditForm({ ...editForm, from: e.target.value })}
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">Sender Name</label>
                        <input
                          type="text"
                          value={editForm.senderName}
                          onChange={(e) => setEditForm({ ...editForm, senderName: e.target.value })}
                          placeholder="My Company"
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-text-muted mb-1">Available to</label>
                        <AudienceSelect
                          form={editForm}
                          users={users}
                          onChange={(next) => setEditForm({ ...editForm, ...next })}
                          className={inputClass}
                        />
                      </div>
                    </div>
                    <div className="flex items-center justify-end gap-2 pt-1 border-t border-border">
                      {profileError && <span className="text-xs text-danger mr-auto">{profileError}</span>}
                      <button onClick={() => setEditingProfile(null)} className={btnCancel}>
                        Cancel
                      </button>
                      <button onClick={() => handleEditSave(profile.name)} disabled={saving} className={btnAccent}>
                        <Save size={12} />
                        {saving ? "Saving..." : "Save"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
