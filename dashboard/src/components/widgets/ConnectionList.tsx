import { useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import { PencilLine, Smartphone, Trash2 } from "lucide-react";
import { api } from "../../lib/api";
import { sameTarget } from "../../lib/target";
import type { ConnectorAccess, ConnectorConnection, ConnectorTarget } from "../../lib/types";
import { Button } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { useToast } from "../shared/Toast";
import { AccessFields } from "./AccessFields";

function permissionOf({ canAct, autoApprove }: ConnectorAccess): string {
  if (!canAct) return "só acompanha";
  return autoApprove ? "acompanha e age sem pedir aprovação" : "acompanha e age com a sua aprovação";
}

function ago(iso: string): string {
  return formatDistanceToNow(new Date(iso), { addSuffix: true, locale: ptBR });
}

interface EditAccessModalProps {
  connection: ConnectorConnection;
  available: ConnectorTarget[];
  onClose: () => void;
  onSaved: () => void;
}

function EditAccessModal({ connection, available, onClose, onSaved }: EditAccessModalProps) {
  const [access, setAccess] = useState<ConnectorAccess>({
    canAct: connection.canAct,
    autoApprove: connection.autoApprove,
    targets: available.filter((target) => connection.targets.some((entry) => sameTarget(entry, target))),
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    setSaving(true);
    setError("");
    try {
      await api.put(`/connector/connections/${connection.id}`, access);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível salvar o acesso.");
      setSaving(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={`Acesso de ${connection.clientName}`} dismissible={!saving}>
      <AccessFields available={available} access={access} onChange={setAccess} mayAct={connection.mayAct} disabled={saving} />
      {error && <p role="alert" className="mt-4 text-xs text-danger">{error}</p>}
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="secondary" size="sm" disabled={saving} onClick={onClose}>Cancelar</Button>
        <Button size="sm" loading={saving} disabled={access.targets.length === 0} onClick={() => void save()}>Salvar acesso</Button>
      </div>
    </Modal>
  );
}

interface ConnectionListProps {
  connections: ConnectorConnection[];
  available: ConnectorTarget[];
  onChanged: () => void;
}

export function ConnectionList({ connections, available, onChanged }: ConnectionListProps) {
  const { addToast } = useToast();
  const [editing, setEditing] = useState<ConnectorConnection | null>(null);
  const revoke = async (connection: ConnectorConnection) => {
    if (!confirm(`Revogar o acesso de ${connection.clientName}? Todos os widgets dessa conexão param na hora.`)) return;
    try {
      await api.delete(`/connector/connections/${connection.id}`);
      addToast("success", "Acesso revogado.");
      onChanged();
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : "Não foi possível revogar o acesso.");
    }
  };
  if (connections.length === 0) return <p className="p-5 text-sm text-text-muted">Nenhuma conexão ativa.</p>;
  return (
    <>
      <ul className="divide-y divide-border">
        {connections.map((connection) => (
          <li key={connection.id} className="px-5 py-4 flex items-start gap-3">
            <Smartphone size={17} className="text-text-muted shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm text-text-primary">
                {connection.clientName} · {permissionOf(connection)}
              </p>
              <p className="text-xs text-text-secondary break-words">
                {connection.targets.map((target) => target.name).join(", ") || "Nenhum agente ou projeto liberado"}
              </p>
              <p className="text-xs text-text-muted">
                Conectado {ago(connection.createdAt)} · {connection.lastUsedAt ? `usado ${ago(connection.lastUsedAt)}` : "ainda não usado"} · expira {ago(connection.expiresAt)}
              </p>
            </div>
            <button type="button" className="icon-button" aria-label={`Editar o acesso de ${connection.clientName}`} title="Editar acesso" onClick={() => setEditing(connection)}>
              <PencilLine size={16} />
            </button>
            <button type="button" className="icon-button" aria-label={`Revogar o acesso de ${connection.clientName}`} title="Revogar acesso" onClick={() => void revoke(connection)}>
              <Trash2 size={16} />
            </button>
          </li>
        ))}
      </ul>
      {editing && (
        <EditAccessModal
          connection={editing}
          available={available}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            addToast("success", "Acesso atualizado.");
            onChanged();
          }}
        />
      )}
    </>
  );
}
