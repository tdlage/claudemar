import type { drive_v3 } from "googleapis";
import { FOLDER_MIME, SHORTCUT_MIME, type DriveChange, type DriveTree, type RemoteFile } from "./drive-api.js";

export interface TreeChangeSources {
  resolve(item: drive_v3.Schema$File): Promise<RemoteFile | { reason: string }>;
  listSubtree(folderId: string): Promise<DriveTree>;
}

export interface TreeChangeResult {
  changed: boolean;
  rootGone: boolean;
  rootName: string | null;
}

function removeItem(tree: DriveTree, id: string): boolean {
  const before = tree.files.length + tree.skipped.length;
  tree.files = tree.files.filter((file) => file.id !== id);
  tree.skipped = tree.skipped.filter((entry) => entry.id !== id);
  return tree.files.length + tree.skipped.length !== before;
}

function removeFolder(tree: DriveTree, folderId: string): void {
  const doomed = new Set([folderId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const folder of tree.folders) {
      if (!doomed.has(folder.id) && doomed.has(folder.parentId)) {
        doomed.add(folder.id);
        grew = true;
      }
    }
  }
  tree.folders = tree.folders.filter((folder) => !doomed.has(folder.id));
  tree.files = tree.files.filter((file) => !doomed.has(file.parentId));
  tree.skipped = tree.skipped.filter((entry) => !doomed.has(entry.parentId));
}

// A mesma mudança pode chegar por uma listagem e pelo feed fora de ordem: um estado mais antigo que
// o já conhecido é ignorado (a versão do Drive só cresce).
function isStale(knownRevision: string | null | undefined, file: drive_v3.Schema$File | null): boolean {
  if (!knownRevision || !file?.version) return false;
  const known = Number(knownRevision);
  const incoming = Number(file.version);
  return Number.isFinite(known) && Number.isFinite(incoming) && incoming < known;
}

function addResolved(tree: DriveTree, item: drive_v3.Schema$File, parentId: string, resolved: RemoteFile | { reason: string }): void {
  if ("reason" in resolved) tree.skipped.push({ id: item.id!, parentId, name: item.name || item.id!, reason: resolved.reason });
  else tree.files.push({ ...resolved, parentId });
}

// Aplica o feed de mudanças do Drive sobre a árvore da última listagem: só pastas novas são listadas
// e só atalhos cujo destino mudou são resolvidos de novo.
export async function applyChangesToTree(tree: DriveTree, rootId: string, changes: DriveChange[], sources: TreeChangeSources): Promise<TreeChangeResult> {
  const result: TreeChangeResult = { changed: false, rootGone: false, rootName: null };
  const folderIds = () => new Set([rootId, ...tree.folders.map((folder) => folder.id)]);
  for (const change of changes) {
    const id = change.fileId;
    if (!id) continue;
    const file = change.removed || change.file?.trashed ? null : change.file ?? null;
    if (id === rootId) {
      if (!file) result.rootGone = true;
      else if (file.name) result.rootName = file.name;
      continue;
    }

    for (const shortcut of tree.files.filter((entry) => entry.sourceId === id && entry.id !== id)) {
      const resolved = await sources.resolve({
        id: shortcut.id,
        name: shortcut.name,
        createdTime: shortcut.createdTime,
        mimeType: SHORTCUT_MIME,
        shortcutDetails: { targetId: id, targetMimeType: change.file?.mimeType ?? shortcut.mimeType },
      });
      removeItem(tree, shortcut.id);
      addResolved(tree, { id: shortcut.id, name: shortcut.name }, shortcut.parentId, resolved);
      result.changed = true;
    }

    const parentId = file ? (file.parents ?? []).find((parent) => folderIds().has(parent)) : undefined;
    const existingFolder = tree.folders.find((folder) => folder.id === id);
    const existingFile = tree.files.find((entry) => entry.id === id && entry.sourceId === id);
    if (isStale(existingFolder?.revision ?? existingFile?.revision, file)) continue;
    if (existingFolder || file?.mimeType === FOLDER_MIME) {
      if (existingFolder && !parentId) {
        removeFolder(tree, id);
        result.changed = true;
      } else if (existingFolder && parentId) {
        const name = file?.name || existingFolder.name;
        if (name !== existingFolder.name || parentId !== existingFolder.parentId) result.changed = true;
        tree.folders = tree.folders.map((folder) => (folder.id === id ? { ...folder, name, parentId, revision: file?.version ?? folder.revision } : folder));
      } else if (parentId && file) {
        tree.folders.push({ id, parentId, name: file.name || id, createdTime: file.createdTime ?? null, revision: file.version ?? null });
        const subtree = await sources.listSubtree(id);
        const known = new Set([...tree.folders.map((folder) => folder.id), ...tree.files.map((entry) => entry.id), ...tree.skipped.map((entry) => entry.id)]);
        tree.folders.push(...subtree.folders.filter((folder) => !known.has(folder.id)));
        tree.files.push(...subtree.files.filter((entry) => !known.has(entry.id)));
        tree.skipped.push(...subtree.skipped.filter((entry) => !known.has(entry.id)));
        result.changed = true;
      }
      continue;
    }

    if (removeItem(tree, id)) result.changed = true;
    if (!parentId || !file) continue;
    addResolved(tree, file, parentId, await sources.resolve(file));
    result.changed = true;
  }
  return result;
}
