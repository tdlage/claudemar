import { useEffect, useRef, useState } from "react";
import { Copy, ExternalLink, CheckCircle2, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import { Modal } from "../shared/Modal";
import { Button } from "../shared/Button";
import type { ClaudeLoginResult } from "../../lib/types";

interface Props {
  open: boolean;
  onClose: () => void;
  onDone?: (result: ClaudeLoginResult) => void;
  account?: { id: string; label: string } | null;
  personal?: boolean;
}

const ADMIN_LOGIN_PATH = "/system/claude-accounts/login";
const PERSONAL_LOGIN_PATH = "/claude-account/login";

function doneMessage(result: ClaudeLoginResult, reconnecting: boolean, personal: boolean): string {
  if (personal) return "Conta conectada. Suas execuções nos seus agentes já passam a usá-la.";
  if (reconnecting) return "Reconectado. As próximas execuções já usam a nova sessão.";
  if (result.existing) return `Essa conta já estava cadastrada como "${result.account.label}". A credencial foi atualizada.`;
  return `Conta "${result.account.label}" adicionada ao pool compartilhado.`;
}

export function ClaudeLoginModal({ open, onClose, onDone, account, personal = false }: Props) {
  const [url, setUrl] = useState("");
  const [loginId, setLoginId] = useState("");
  const [code, setCode] = useState("");
  const [loadingUrl, setLoadingUrl] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const pendingLogin = useRef("");
  const accountId = account?.id ?? null;
  const loginPath = personal ? PERSONAL_LOGIN_PATH : ADMIN_LOGIN_PATH;

  useEffect(() => {
    if (!open) {
      if (pendingLogin.current) void api.post(`${loginPath}/cancel`, { loginId: pendingLogin.current }).catch(() => {});
      pendingLogin.current = "";
      setUrl(""); setLoginId(""); setCode(""); setError(null); setDone(null); setCopied(false);
      return;
    }
    setLoadingUrl(true);
    api.post<{ loginId: string; url: string }>(loginPath, personal ? {} : { accountId })
      .then((r) => {
        pendingLogin.current = r.loginId;
        setLoginId(r.loginId);
        setUrl(r.url);
      })
      .catch((e) => setError(e instanceof Error ? e.message : "Falha ao gerar a URL"))
      .finally(() => setLoadingUrl(false));
  }, [open, accountId, loginPath, personal]);

  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard indisponível */ }
  };

  const complete = async () => {
    if (!code.trim() || !loginId) return;
    setBusy(true); setError(null);
    try {
      const result = await api.post<ClaudeLoginResult>(`${loginPath}/complete`, { loginId, code: code.trim() });
      pendingLogin.current = "";
      setDone(doneMessage(result, Boolean(account), personal));
      onDone?.(result);
      setTimeout(onClose, 1800);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Falha ao concluir o login");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={personal ? "Conectar minha conta Claude" : account ? `Reconectar "${account.label}"` : "Adicionar conta Claude"} size="lg">
      {done ? (
        <div className="flex items-center gap-2 text-success text-sm py-4">
          <CheckCircle2 size={18} className="shrink-0" /> {done}
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          <ol className="space-y-3 list-decimal list-inside text-text-secondary">
            <li>
              Abra esta URL no seu navegador e faça login {account && !personal ? "com a mesma conta Claude" : "na conta Claude que vai entrar no Claudemar"}:
              <div className="flex items-center gap-2 mt-1.5">
                <input
                  readOnly
                  value={loadingUrl ? "Gerando URL..." : url}
                  onFocus={(e) => e.target.select()}
                  className="flex-1 min-w-0 bg-bg border border-border rounded px-2 py-1.5 text-xs font-mono text-text-primary focus:outline-none focus:border-accent"
                />
                <button
                  type="button"
                  onClick={copyUrl}
                  disabled={!url}
                  title="Copiar"
                  className="p-1.5 rounded text-text-muted hover:text-accent hover:bg-accent/10 disabled:opacity-40"
                >
                  {copied ? <CheckCircle2 size={14} className="text-success" /> : <Copy size={14} />}
                </button>
                <a
                  href={url || undefined}
                  target="_blank"
                  rel="noreferrer"
                  title="Abrir"
                  className={`p-1.5 rounded text-text-muted hover:text-accent hover:bg-accent/10 ${url ? "" : "pointer-events-none opacity-40"}`}
                >
                  <ExternalLink size={14} />
                </a>
              </div>
            </li>
            <li>
              Depois de autorizar, copie o <strong>código</strong> exibido e cole abaixo.
              {(!account || personal) && " Se o navegador já estiver logado em outra conta, saia dela no claude.ai antes de abrir a URL."}
            </li>
          </ol>

          <textarea
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Cole aqui o código (ex.: abc123... ou abc123#estado)"
            rows={2}
            className="w-full bg-bg border border-border rounded p-2 text-xs font-mono focus:outline-none focus:border-accent"
          />

          {error && <p className="text-xs text-danger break-words">{error}</p>}

          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={onClose}>Cancelar</Button>
            <Button size="sm" variant="primary" disabled={busy || !code.trim() || !loginId} onClick={complete}>
              {busy ? <Loader2 size={14} className="mr-1 animate-spin" /> : null}
              Concluir
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
