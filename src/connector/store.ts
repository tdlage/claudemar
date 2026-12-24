import { createHash, randomUUID } from "node:crypto";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { execute, getPool, query, toMySQLDatetime } from "../database.js";

export type ConnectorTargetType = "agent" | "project";

export interface ConnectorTarget {
  type: ConnectorTargetType;
  name: string;
}

export interface ConnectorClient {
  id: string;
  name: string;
  redirectUris: string[];
}

export interface ConnectorAccess {
  canAct: boolean;
  /** Pedidos rodam sem pedir aprovação de ferramentas; sem isso, param e esperam o dono no painel. */
  autoApprove: boolean;
  targets: ConnectorTarget[];
}

export interface NewGrant extends ConnectorAccess {
  ownerId: string;
  ownerCredential: string;
  clientId: string;
  /** Teto do que o cliente pediu ao conectar: editar o acesso no painel não passa dele. */
  mayAct: boolean;
  expiresAt: number;
}

export interface ConnectorGrant extends NewGrant {
  id: string;
  clientName: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export type TokenKind = "access" | "refresh";

export interface NewToken {
  value: string;
  kind: TokenKind;
  expiresAt: number;
}

export interface StoredToken {
  grantId: string;
  expiresAt: number;
  rotatedAt: number | null;
}

export interface TokenRotation {
  seed: string;
  at: number;
}

export interface ConnectorAction {
  tool: string;
  target: ConnectorTarget;
  summary: string;
  ip: string;
  ok: boolean;
  at: string;
}

interface ClientRow extends RowDataPacket {
  client_id: string;
  client_name: string;
  redirect_uris: string[] | string;
}

interface GrantRow extends RowDataPacket {
  id: string;
  owner_id: string;
  client_id: string;
  client_name: string;
  may_act: number;
  can_act: number;
  auto_approve: number;
  owner_credential: string;
  created_at: Date;
  expires_at: number;
  last_used_at: Date | null;
}

interface TargetRow extends RowDataPacket {
  grant_id: string;
  target_type: string;
  target_name: string;
}

interface TokenRow extends RowDataPacket {
  grant_id: string;
  expires_at: number;
  rotated_at: number | null;
}

interface RotationRow extends RowDataPacket {
  rotated_at: number;
  successor_seed: string;
}

interface ActionRow extends RowDataPacket {
  tool: string;
  target_type: string;
  target_name: string;
  summary: string;
  ip: string;
  ok: number;
  created_at: Date;
}

const DAY_MS = 24 * 60 * 60_000;
const NEVER_GRANTED_CLIENT_RETENTION_MS = 7 * DAY_MS;
const UNUSED_CLIENT_RETENTION_MS = 90 * DAY_MS;
const ACTION_RETENTION_MS = 90 * DAY_MS;
const LAST_USED_RESOLUTION_MS = 60_000;
const MAX_SUMMARY_LENGTH = 200;
const GRANT_SELECT = `SELECT g.id, g.owner_id, g.client_id, c.client_name, g.may_act, g.can_act, g.auto_approve, g.owner_credential, g.created_at, g.expires_at, g.last_used_at
  FROM connector_grants g JOIN connector_clients c ON c.client_id = g.client_id`;

export function hashToken(value: string): string {
  return createHash("sha256").update(value, "utf-8").digest("hex");
}

function datetime(at: number): string {
  return toMySQLDatetime(new Date(at).toISOString());
}

function toTarget(row: { target_type: string; target_name: string }): ConnectorTarget {
  return { type: row.target_type === "project" ? "project" : "agent", name: row.target_name };
}

async function transaction<T>(work: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

async function insertTargets(conn: PoolConnection, grantId: string, targets: ConnectorTarget[]): Promise<void> {
  for (const target of targets) {
    await conn.execute("INSERT IGNORE INTO connector_grant_targets (grant_id, target_type, target_name) VALUES (?, ?, ?)", [grantId, target.type, target.name]);
  }
}

async function insertTokens(conn: PoolConnection, grantId: string, tokens: NewToken[]): Promise<void> {
  for (const token of tokens) {
    await conn.execute(
      "INSERT INTO connector_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)",
      [hashToken(token.value), grantId, token.kind, token.expiresAt],
    );
  }
}

async function withTargets(rows: GrantRow[]): Promise<ConnectorGrant[]> {
  if (rows.length === 0) return [];
  const targets = await query<TargetRow[]>(
    `SELECT grant_id, target_type, target_name FROM connector_grant_targets
     WHERE grant_id IN (${rows.map(() => "?").join(", ")}) ORDER BY target_type, target_name`,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    id: row.id,
    ownerId: row.owner_id,
    clientId: row.client_id,
    clientName: row.client_name,
    mayAct: Boolean(row.may_act),
    canAct: Boolean(row.can_act),
    autoApprove: Boolean(row.auto_approve),
    ownerCredential: row.owner_credential,
    expiresAt: row.expires_at,
    targets: targets.filter((target) => target.grant_id === row.id).map(toTarget),
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  }));
}

/** Conexões do Claude com o Claudemar. Tokens só existem aqui como hash; nada fica em cache, então revogar vale na hora. */
class ConnectorStore {
  async saveClient(client: ConnectorClient): Promise<void> {
    await execute(
      "INSERT INTO connector_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)",
      [client.id, client.name, JSON.stringify(client.redirectUris), datetime(Date.now())],
    );
  }

  async getClient(id: string): Promise<ConnectorClient | null> {
    const [row] = await query<ClientRow[]>("SELECT client_id, client_name, redirect_uris FROM connector_clients WHERE client_id = ?", [id]);
    if (!row) return null;
    const redirectUris = typeof row.redirect_uris === "string" ? (JSON.parse(row.redirect_uris) as string[]) : row.redirect_uris;
    return { id: row.client_id, name: row.client_name, redirectUris };
  }

  /** Reconectar o mesmo cliente substitui a conexão anterior, e os tokens dela morrem junto. */
  async createGrant(grant: NewGrant, tokens: NewToken[]): Promise<string> {
    const id = randomUUID();
    const now = datetime(Date.now());
    await transaction(async (conn) => {
      await conn.execute("DELETE FROM connector_grants WHERE owner_id = ? AND client_id = ?", [grant.ownerId, grant.clientId]);
      await conn.execute("UPDATE connector_clients SET last_granted_at = ? WHERE client_id = ?", [now, grant.clientId]);
      await conn.execute(
        `INSERT INTO connector_grants (id, owner_id, client_id, may_act, can_act, auto_approve, owner_credential, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, grant.ownerId, grant.clientId, grant.mayAct ? 1 : 0, grant.canAct ? 1 : 0, grant.autoApprove ? 1 : 0, grant.ownerCredential, now, grant.expiresAt],
      );
      await insertTargets(conn, id, grant.targets);
      await insertTokens(conn, id, tokens);
    });
    return id;
  }

  async getGrant(id: string): Promise<ConnectorGrant | null> {
    const rows = await query<GrantRow[]>(`${GRANT_SELECT} WHERE g.id = ?`, [id]);
    return (await withTargets(rows))[0] ?? null;
  }

  async grantsOf(ownerId: string): Promise<ConnectorGrant[]> {
    const rows = await query<GrantRow[]>(
      `${GRANT_SELECT} WHERE g.owner_id = ? AND EXISTS (
         SELECT 1 FROM connector_tokens t WHERE t.grant_id = g.id AND t.kind = 'refresh' AND t.expires_at > ?
       ) ORDER BY g.created_at DESC`,
      [ownerId, Date.now()],
    );
    return withTargets(rows);
  }

  async updateAccess(ownerId: string, id: string, access: ConnectorAccess): Promise<boolean> {
    return transaction(async (conn) => {
      const [rows] = await conn.execute<GrantRow[]>("SELECT id FROM connector_grants WHERE id = ? AND owner_id = ? FOR UPDATE", [id, ownerId]);
      if (rows.length === 0) return false;
      await conn.execute("UPDATE connector_grants SET can_act = ?, auto_approve = ? WHERE id = ?", [access.canAct ? 1 : 0, access.autoApprove ? 1 : 0, id]);
      await conn.execute("DELETE FROM connector_grant_targets WHERE grant_id = ?", [id]);
      await insertTargets(conn, id, access.targets);
      return true;
    });
  }

  async revokeGrant(id: string): Promise<void> {
    await execute("DELETE FROM connector_grants WHERE id = ?", [id]);
  }

  async revokeOwnGrant(ownerId: string, id: string): Promise<boolean> {
    const result = await execute("DELETE FROM connector_grants WHERE id = ? AND owner_id = ?", [id, ownerId]);
    return result.affectedRows > 0;
  }

  async purgeOwner(ownerId: string): Promise<void> {
    await execute("DELETE FROM connector_grants WHERE owner_id = ?", [ownerId]);
    await execute("DELETE FROM connector_actions WHERE owner_id = ?", [ownerId]);
  }

  async purgeTarget(target: ConnectorTarget): Promise<void> {
    await execute("DELETE FROM connector_grant_targets WHERE target_type = ? AND target_name = ?", [target.type, target.name]);
  }

  /** Quem perde o acesso a um item precisa liberá-lo de novo se voltar a tê-lo. */
  async keepOwnerTargets(ownerId: string, targets: ConnectorTarget[]): Promise<void> {
    const kept = targets.map(() => " AND NOT (t.target_type = ? AND t.target_name = ?)").join("");
    await execute(
      `DELETE t FROM connector_grant_targets t JOIN connector_grants g ON g.id = t.grant_id WHERE g.owner_id = ?${kept}`,
      [ownerId, ...targets.flatMap((target) => [target.type, target.name])],
    );
  }

  async findToken(value: string, kind: TokenKind): Promise<StoredToken | null> {
    const [row] = await query<TokenRow[]>(
      "SELECT grant_id, expires_at, rotated_at FROM connector_tokens WHERE token_hash = ? AND kind = ? AND expires_at > ?",
      [hashToken(value), kind, Date.now()],
    );
    return row ? { grantId: row.grant_id, expiresAt: row.expires_at, rotatedAt: row.rotated_at } : null;
  }

  /** Só a primeira troca cria sucessores; as repetidas recebem a mesma rotação, então a cadeia nunca se divide. */
  async rotateRefreshToken(value: string, grantId: string, proposed: TokenRotation, successors: NewToken[]): Promise<TokenRotation | null> {
    return transaction(async (conn) => {
      const [updated] = await conn.execute<ResultSetHeader>(
        "UPDATE connector_tokens SET rotated_at = ?, successor_seed = ? WHERE token_hash = ? AND rotated_at IS NULL",
        [proposed.at, proposed.seed, hashToken(value)],
      );
      if (updated.affectedRows > 0) {
        await insertTokens(conn, grantId, successors);
        return proposed;
      }
      const [[row]] = await conn.execute<RotationRow[]>("SELECT rotated_at, successor_seed FROM connector_tokens WHERE token_hash = ? FOR UPDATE", [hashToken(value)]);
      return row ? { seed: row.successor_seed, at: row.rotated_at } : null;
    });
  }

  async touchGrant(grant: ConnectorGrant): Promise<void> {
    const now = Date.now();
    if (grant.lastUsedAt && now - Date.parse(grant.lastUsedAt) < LAST_USED_RESOLUTION_MS) return;
    await execute("UPDATE connector_grants SET last_used_at = ? WHERE id = ?", [datetime(now), grant.id]);
  }

  async recordAction(ownerId: string, action: Omit<ConnectorAction, "at">): Promise<void> {
    await execute(
      "INSERT INTO connector_actions (owner_id, tool, target_type, target_name, summary, ip, ok, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [ownerId, action.tool, action.target.type, action.target.name, action.summary.slice(0, MAX_SUMMARY_LENGTH), action.ip.slice(0, 64), action.ok ? 1 : 0, datetime(Date.now())],
    );
  }

  async actionsOf(ownerId: string, limit: number): Promise<ConnectorAction[]> {
    const rows = await query<ActionRow[]>(
      `SELECT tool, target_type, target_name, summary, ip, ok, created_at FROM connector_actions
       WHERE owner_id = ? ORDER BY id DESC LIMIT ${Math.max(1, Math.floor(limit))}`,
      [ownerId],
    );
    return rows.map((row) => ({ tool: row.tool, target: toTarget(row), summary: row.summary, ip: row.ip, ok: Boolean(row.ok), at: row.created_at.toISOString() }));
  }

  async prune(): Promise<void> {
    const now = Date.now();
    await execute("DELETE FROM connector_tokens WHERE expires_at <= ?", [now]);
    await execute("UPDATE connector_clients c JOIN connector_grants g ON g.client_id = c.client_id SET c.last_granted_at = ?", [datetime(now)]);
    await execute(
      "DELETE FROM connector_grants WHERE expires_at <= ? OR NOT EXISTS (SELECT 1 FROM connector_tokens t WHERE t.grant_id = connector_grants.id AND t.kind = 'refresh')",
      [now],
    );
    await execute(
      `DELETE FROM connector_clients
       WHERE IF(last_granted_at IS NULL, created_at < ?, last_granted_at < ?)
         AND NOT EXISTS (SELECT 1 FROM connector_grants g WHERE g.client_id = connector_clients.client_id)`,
      [datetime(now - NEVER_GRANTED_CLIENT_RETENTION_MS), datetime(now - UNUSED_CLIENT_RETENTION_MS)],
    );
    await execute("DELETE FROM connector_actions WHERE created_at < ?", [datetime(now - ACTION_RETENTION_MS)]);
  }
}

export const connectorStore = new ConnectorStore();
