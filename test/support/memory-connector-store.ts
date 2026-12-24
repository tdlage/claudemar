import { randomUUID } from "node:crypto";
import { connectorStore, hashToken, type ConnectorAction, type ConnectorClient, type ConnectorGrant, type NewToken, type StoredToken, type TokenKind, type TokenRotation } from "../../src/connector/store.js";

type Store = Omit<typeof connectorStore, "prune">;

/** Substitui o MySQL quando a suíte roda sem TEST_MYSQL_PORT; as regras de negócio testadas ficam fora do armazenamento. */
export function installMemoryConnectorStore(): void {
  const clients = new Map<string, ConnectorClient>();
  const grants = new Map<string, ConnectorGrant>();
  const tokens = new Map<string, StoredToken & { kind: TokenKind; rotation?: TokenRotation }>();
  const actions: (ConnectorAction & { ownerId: string })[] = [];
  const addTokens = (grantId: string, added: NewToken[]) => {
    for (const token of added) tokens.set(hashToken(token.value), { grantId, kind: token.kind, expiresAt: token.expiresAt, rotatedAt: null });
  };
  const drop = (matches: (grant: ConnectorGrant) => boolean): boolean => {
    const removed = [...grants.values()].filter(matches);
    for (const grant of removed) {
      grants.delete(grant.id);
      for (const [hash, token] of tokens) if (token.grantId === grant.id) tokens.delete(hash);
    }
    return removed.length > 0;
  };
  const memory: Store = {
    async saveClient(client) { clients.set(client.id, client); },
    async getClient(id) { return clients.get(id) ?? null; },
    async createGrant(created, added) {
      drop((grant) => grant.ownerId === created.ownerId && grant.clientId === created.clientId);
      const id = randomUUID();
      grants.set(id, { ...created, id, clientName: clients.get(created.clientId)!.name, createdAt: new Date().toISOString(), lastUsedAt: null });
      addTokens(id, added);
      return id;
    },
    async getGrant(id) { return grants.get(id) ?? null; },
    async grantsOf(ownerId) { return [...grants.values()].filter((grant) => grant.ownerId === ownerId).reverse(); },
    async updateAccess(ownerId, id, access) {
      const grant = grants.get(id);
      if (grant?.ownerId !== ownerId) return false;
      Object.assign(grant, access);
      return true;
    },
    async revokeGrant(id) { drop((grant) => grant.id === id); },
    async revokeOwnGrant(ownerId, id) { return drop((grant) => grant.id === id && grant.ownerId === ownerId); },
    async purgeOwner(ownerId) { drop((grant) => grant.ownerId === ownerId); },
    async purgeTarget(target) {
      for (const grant of grants.values()) grant.targets = grant.targets.filter((entry) => entry.type !== target.type || entry.name !== target.name);
    },
    async keepOwnerTargets(ownerId, targets) {
      for (const grant of grants.values()) {
        if (grant.ownerId === ownerId) grant.targets = grant.targets.filter((entry) => targets.some((target) => target.type === entry.type && target.name === entry.name));
      }
    },
    async findToken(value, kind) {
      const token = tokens.get(hashToken(value));
      return token?.kind === kind && token.expiresAt > Date.now() ? token : null;
    },
    async rotateRefreshToken(value, grantId, proposed, successors) {
      const token = tokens.get(hashToken(value));
      if (!token) return null;
      if (!token.rotation) {
        Object.assign(token, { rotation: proposed, rotatedAt: proposed.at });
        addTokens(grantId, successors);
      }
      return token.rotation!;
    },
    async touchGrant(grant) { grants.get(grant.id)!.lastUsedAt = new Date().toISOString(); },
    async recordAction(ownerId, action) { actions.unshift({ ...action, ownerId, at: new Date().toISOString() }); },
    async actionsOf(ownerId, limit) { return actions.filter((action) => action.ownerId === ownerId).slice(0, limit); },
  };
  Object.assign(connectorStore, memory);
}
