import { createReadStream, createWriteStream } from "node:fs";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { google, type drive_v3 } from "googleapis";
import type { OAuth2Client } from "google-auth-library";
import { lookup as lookupMimeType } from "mime-types";
import { forEachLimit, type MirrorFile, type MirrorFolder, type TreeSkip } from "./mirror.js";

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";
const LIST_CONCURRENCY = 8;
const LIST_GROUP_SIZE = 50;
const NATIVE_PREFIX = "application/vnd.google-apps.";
const METADATA_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const ITEM_FIELDS = "id,name,mimeType,size,md5Checksum,version,createdTime,modifiedTime,webViewLink,trashed,capabilities(canDownload),shortcutDetails(targetId,targetMimeType)";
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "quotaExceeded", "sharingRateLimitExceeded"]);

const EXPORT_FORMATS: Record<string, { mimeType: string; extension: string }> = {
  "application/vnd.google-apps.document": { mimeType: "text/markdown", extension: ".md" },
  "application/vnd.google-apps.spreadsheet": { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", extension: ".xlsx" },
  "application/vnd.google-apps.presentation": { mimeType: "application/pdf", extension: ".pdf" },
  "application/vnd.google-apps.drawing": { mimeType: "image/png", extension: ".png" },
  "application/vnd.google-apps.script": { mimeType: "application/vnd.google-apps.script+json", extension: ".json" },
};

const FILE_ERROR_MESSAGES: Record<string, string> = {
  exportSizeLimitExceeded: "Google Drive only exports Google files up to 10 MB",
  cannotDownloadAbusiveFile: "Google flagged this file as malware or spam",
  cannotDownloadFile: "The owner disabled downloading this file",
  cannotExportFile: "The owner disabled downloading this file",
  notFound: "The file was removed while syncing",
};

export const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

export interface DriveFolderInfo {
  id: string;
  name: string;
  driveId: string | null;
  trashed: boolean;
  canAddChildren: boolean;
}

export type RemoteFile = Omit<MirrorFile, "parentId">;

export interface DriveWriter {
  createFolder(parentId: string, name: string): Promise<string>;
  createFile(parentId: string, name: string, localPath: string): Promise<RemoteFile>;
  updateContent(fileId: string, localPath: string): Promise<RemoteFile>;
  move(fileId: string, name: string, fromParentId: string, toParentId: string): Promise<RemoteFile>;
  trash(fileId: string): Promise<void>;
}

export type BrowseScope = "my" | "shared" | "drives";

export interface BrowseRequest {
  scope: BrowseScope;
  parentId: string | null;
  driveId: string | null;
  search: string | null;
  pageToken: string | null;
}

export interface BrowseFolder {
  id: string;
  name: string;
  driveId: string | null;
}

export interface BrowseResult {
  folders: BrowseFolder[];
  nextPageToken: string | null;
}

export interface DriveTree {
  folders: MirrorFolder[];
  files: MirrorFile[];
  skipped: TreeSkip[];
}

export interface DriveChange {
  fileId: string | null;
  parents: string[];
  removed?: boolean;
  file?: drive_v3.Schema$File | null;
}

export function changeAffects(index: Set<string>, change: DriveChange): boolean {
  return (change.fileId !== null && index.has(change.fileId)) || change.parents.some((parent) => index.has(parent));
}

export interface DriveErrorInfo {
  status: number | null;
  reason: string | null;
  message: string;
}

export function driveClient(auth: OAuth2Client): drive_v3.Drive {
  return google.drive({ version: "v3", auth });
}

export function driveErrorInfo(err: unknown): DriveErrorInfo {
  const source = err as { status?: unknown; message?: unknown; response?: { status?: unknown; data?: unknown } } | null;
  const status = typeof source?.status === "number"
    ? source.status
    : typeof source?.response?.status === "number" ? source.response.status : null;
  let data = source?.response?.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      data = undefined;
    }
  }
  const body = data as { error?: unknown; error_description?: unknown } | undefined;
  const fallback = err instanceof Error ? err.message : String(err);
  if (typeof body?.error === "string") {
    return { status, reason: body.error, message: typeof body.error_description === "string" ? body.error_description : body.error };
  }
  const error = body?.error as { message?: unknown; errors?: { reason?: unknown }[] } | undefined;
  const reason = error?.errors?.find((e) => typeof e.reason === "string")?.reason;
  return {
    status,
    reason: typeof reason === "string" ? reason : null,
    message: typeof error?.message === "string" ? error.message : fallback,
  };
}

export function isRateLimitError(err: unknown): boolean {
  const { status, reason } = driveErrorInfo(err);
  return status === 429 || (reason !== null && RATE_LIMIT_REASONS.has(reason));
}

export function isFileLevelError(err: unknown): boolean {
  const { status, reason } = driveErrorInfo(err);
  if (reason && RATE_LIMIT_REASONS.has(reason)) return false;
  return status !== null && status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
}

function isNotFound(err: unknown): boolean {
  return driveErrorInfo(err).status === 404;
}

function isInaccessibleTarget(err: unknown): boolean {
  const { status, reason } = driveErrorInfo(err);
  return status === 404 || (status === 403 && !(reason && RATE_LIMIT_REASONS.has(reason)));
}

export function fileErrorMessage(err: unknown): string {
  const { reason, message } = driveErrorInfo(err);
  return (reason && FILE_ERROR_MESSAGES[reason]) || message;
}

function escapeQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export async function getFolder(drive: drive_v3.Drive, folderId: string, signal?: AbortSignal): Promise<DriveFolderInfo | null> {
  try {
    const { data } = await drive.files.get(
      { fileId: folderId, fields: "id,name,mimeType,driveId,trashed,capabilities(canAddChildren)", supportsAllDrives: true },
      { signal, timeout: METADATA_TIMEOUT_MS },
    );
    if (!data.id || data.mimeType !== FOLDER_MIME) return null;
    let name = data.name || data.id;
    if (data.driveId && data.id === data.driveId) {
      const { data: sharedDrive } = await drive.drives.get({ driveId: data.driveId, fields: "name" }, { signal, timeout: METADATA_TIMEOUT_MS });
      name = sharedDrive.name || name;
    }
    return { id: data.id, name, driveId: data.driveId ?? null, trashed: data.trashed === true, canAddChildren: data.capabilities?.canAddChildren === true };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

export async function browseFolders(drive: drive_v3.Drive, request: BrowseRequest): Promise<BrowseResult> {
  const pageToken = request.pageToken ?? undefined;
  if (request.scope === "drives" && !request.parentId && !request.search) {
    const { data } = await drive.drives.list(
      { pageSize: 100, pageToken, fields: "nextPageToken,drives(id,name)" },
      { timeout: METADATA_TIMEOUT_MS },
    );
    return {
      folders: (data.drives ?? []).flatMap((d) => (d.id ? [{ id: d.id, name: d.name || d.id, driveId: d.id }] : [])),
      nextPageToken: data.nextPageToken ?? null,
    };
  }

  const clauses = [`mimeType = '${FOLDER_MIME}'`, "trashed = false"];
  const params: drive_v3.Params$Resource$Files$List = {
    pageSize: 200,
    pageToken,
    fields: "nextPageToken,files(id,name,driveId)",
    orderBy: "name_natural",
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  };
  if (request.search) {
    clauses.push(`name contains '${escapeQuery(request.search)}'`);
    params.corpora = "allDrives";
  } else if (request.parentId) {
    clauses.push(`'${request.parentId}' in parents`);
    if (request.driveId) {
      params.corpora = "drive";
      params.driveId = request.driveId;
    }
  } else if (request.scope === "shared") {
    clauses.push("sharedWithMe = true");
  } else {
    clauses.push("'root' in parents");
  }
  params.q = clauses.join(" and ");

  const { data } = await drive.files.list(params, { timeout: METADATA_TIMEOUT_MS });
  return {
    folders: (data.files ?? []).flatMap((f) => (f.id ? [{ id: f.id, name: f.name || f.id, driveId: f.driveId ?? null }] : [])),
    nextPageToken: data.nextPageToken ?? null,
  };
}

const NATIVE_TYPE_LABELS: Record<string, string> = {
  form: "Google Forms",
  site: "Google Sites",
  map: "Google My Maps",
  jam: "Jamboard",
  vid: "Google Vids",
  fusiontable: "Fusion Tables",
};

function nativeTypeLabel(mimeType: string): string {
  const type = mimeType.slice(NATIVE_PREFIX.length);
  return NATIVE_TYPE_LABELS[type] ?? `Google "${type || "unknown"}"`;
}

const EXCLUDED_EXTENSIONS: Record<string, string> = {
  ".pbix": "Power BI files (.pbix) are not synced",
};
const MEDIA_SKIP_REASON = "Video and audio files are not synced";

function isMediaMimeType(mimeType: string): boolean {
  return mimeType.startsWith("video/") || mimeType.startsWith("audio/");
}

// Motivo para um arquivo ficar fora do sync (nos dois sentidos), ou null se ele sincroniza.
export function syncExclusionReason(name: string, mimeType?: string | null): string | null {
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : "";
  const excluded = EXCLUDED_EXTENSIONS[extension];
  if (excluded) return excluded;
  const byName = lookupMimeType(name);
  return isMediaMimeType(mimeType ?? "") || (byName !== false && isMediaMimeType(byName)) ? MEDIA_SKIP_REASON : null;
}

function describeFile(item: drive_v3.Schema$File, source: drive_v3.Schema$File): RemoteFile | { reason: string } {
  const mimeType = source.mimeType || "application/octet-stream";
  const exclusion = syncExclusionReason(item.name || source.name || "", mimeType);
  if (exclusion) return { reason: exclusion };
  let extension = "";
  let exportMimeType: string | null = null;
  if (mimeType.startsWith(NATIVE_PREFIX)) {
    const format = EXPORT_FORMATS[mimeType];
    if (!format) return { reason: `${nativeTypeLabel(mimeType)} files cannot be downloaded` };
    extension = format.extension;
    exportMimeType = format.mimeType;
  }
  if (source.capabilities?.canDownload === false) return { reason: "The owner disabled downloading this file" };

  const revision = source.version ?? source.modifiedTime ?? "";
  const fingerprint = exportMimeType
    ? `export:${exportMimeType}:${revision}`
    : source.md5Checksum ? `md5:${source.md5Checksum}` : `version:${revision}`;
  const id = item.id as string;
  return {
    id,
    sourceId: source.id || id,
    name: item.name || source.name || id,
    extension,
    fingerprint,
    revision,
    size: !exportMimeType && source.size ? Number(source.size) : null,
    mimeType,
    exportMimeType,
    createdTime: item.createdTime ?? null,
    modifiedTime: source.modifiedTime ?? null,
    webViewLink: source.webViewLink ?? item.webViewLink ?? null,
  };
}

export async function resolveItem(
  drive: drive_v3.Drive,
  item: drive_v3.Schema$File,
  signal: AbortSignal | undefined,
): Promise<RemoteFile | { reason: string }> {
  let source = item;
  if (item.mimeType === SHORTCUT_MIME) {
    const targetId = item.shortcutDetails?.targetId;
    if (!targetId) return { reason: "Shortcut without a target" };
    if (item.shortcutDetails?.targetMimeType === FOLDER_MIME) return { reason: "Shortcuts to folders are not followed" };
    try {
      ({ data: source } = await drive.files.get(
        { fileId: targetId, fields: ITEM_FIELDS, supportsAllDrives: true },
        { signal, timeout: METADATA_TIMEOUT_MS },
      ));
    } catch (err) {
      if (isInaccessibleTarget(err)) return { reason: "The shortcut target is not accessible" };
      throw err;
    }
    if (source.trashed) return { reason: "The shortcut target is in the trash" };
  }
  return describeFile(item, source);
}

interface ListedChild {
  parentId: string;
  item: drive_v3.Schema$File;
}

interface ListingScope {
  drive: drive_v3.Drive;
  driveId: string | null;
  signal?: AbortSignal;
}

async function listChildren(scope: ListingScope, parentIds: string[]): Promise<ListedChild[]> {
  const wanted = new Set(parentIds);
  const children: ListedChild[] = [];
  let pageToken: string | undefined;
  do {
    const { data } = await scope.drive.files.list(
      {
        q: `(${parentIds.map((id) => `'${id}' in parents`).join(" or ")}) and trashed = false`,
        fields: `nextPageToken,incompleteSearch,files(${ITEM_FIELDS},parents)`,
        pageSize: 1000,
        pageToken,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        ...(scope.driveId ? { corpora: "drive", driveId: scope.driveId } : {}),
      },
      { signal: scope.signal, timeout: METADATA_TIMEOUT_MS },
    );
    if (data.incompleteSearch) throw new Error("Google Drive returned an incomplete folder listing; the sync was stopped to avoid removing files");
    for (const item of data.files ?? []) {
      const parentId = (item.parents ?? []).find((id) => wanted.has(id)) ?? (parentIds.length === 1 ? parentIds[0] : undefined);
      if (item.id && parentId) children.push({ parentId, item });
    }
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken);
  return children;
}

const ungroupedRoots = new Set<string>();

// O Drive às vezes responde vazio (ou recusa) uma consulta com várias pastas: nesse caso cada pasta do
// grupo é conferida sozinha e, confirmado o problema, a raiz passa a ser listada pasta a pasta.
async function listGroup(scope: ListingScope, rootId: string, group: string[]): Promise<ListedChild[]> {
  if (group.length > 1) {
    try {
      const children = await listChildren(scope, group);
      if (children.length > 0) return children;
    } catch (err) {
      if (driveErrorInfo(err).status !== 400) throw err;
      ungroupedRoots.add(rootId);
    }
  }
  const children: ListedChild[] = [];
  await forEachLimit(group, LIST_CONCURRENCY, async (id) => {
    children.push(...(await listChildren(scope, [id])));
  });
  if (group.length > 1 && children.length > 0) ungroupedRoots.add(rootId);
  return children;
}

function chunked<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

export interface ListTreeOptions {
  signal?: AbortSignal;
  knownFolders?: string[];
  ungrouped?: boolean;
}

// Lista a árvore com várias pastas por consulta. As pastas já conhecidas entram na primeira rodada;
// só fazem parte do resultado as que continuam alcançáveis a partir da raiz.
export async function listFolderTree(drive: drive_v3.Drive, root: { id: string; driveId: string | null }, options: ListTreeOptions = {}): Promise<DriveTree> {
  const scope: ListingScope = { drive, driveId: root.driveId, signal: options.signal };
  const childrenOf = new Map<string, ListedChild[]>();
  const reachableUnlisted = (): string[] => {
    const unlisted: string[] = [];
    const visited = new Set([root.id]);
    for (const queue = [root.id]; queue.length > 0;) {
      for (const child of childrenOf.get(queue.shift()!) ?? []) {
        const id = child.item.id!;
        if (child.item.mimeType !== FOLDER_MIME || visited.has(id)) continue;
        visited.add(id);
        if (childrenOf.has(id)) queue.push(id);
        else unlisted.push(id);
      }
    }
    return unlisted;
  };

  for (let batch = [...new Set([root.id, ...(options.knownFolders ?? [])])]; batch.length > 0; batch = reachableUnlisted()) {
    const groupSize = options.ungrouped || ungroupedRoots.has(root.id) ? 1 : LIST_GROUP_SIZE;
    for (const id of batch) childrenOf.set(id, []);
    await forEachLimit(chunked(batch, groupSize), LIST_CONCURRENCY, async (group) => {
      for (const child of await listGroup(scope, root.id, group)) childrenOf.get(child.parentId)!.push(child);
    });
  }

  const tree: DriveTree = { folders: [], files: [], skipped: [] };
  const visited = new Set([root.id]);
  const seen = new Set<string>();
  const shortcuts: ListedChild[] = [];
  const place = (child: ListedChild, resolved: RemoteFile | { reason: string }) => {
    const id = child.item.id!;
    if ("reason" in resolved) tree.skipped.push({ id, parentId: child.parentId, name: child.item.name || id, reason: resolved.reason });
    else tree.files.push({ ...resolved, parentId: child.parentId });
  };
  for (const queue = [root.id]; queue.length > 0;) {
    for (const child of childrenOf.get(queue.shift()!) ?? []) {
      const id = child.item.id!;
      if (child.item.mimeType === FOLDER_MIME) {
        if (visited.has(id)) continue;
        visited.add(id);
        tree.folders.push({ id, parentId: child.parentId, name: child.item.name || id, createdTime: child.item.createdTime ?? null, revision: child.item.version ?? null });
        queue.push(id);
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      if (child.item.mimeType === SHORTCUT_MIME) shortcuts.push(child);
      else place(child, describeFile(child.item, child.item));
    }
  }
  await forEachLimit(shortcuts, LIST_CONCURRENCY, async (child) => {
    place(child, await resolveItem(drive, child.item, options.signal));
  });
  return tree;
}

export async function downloadFile(
  drive: drive_v3.Drive,
  file: Pick<MirrorFile, "sourceId" | "exportMimeType">,
  destination: string,
  options: { signal?: AbortSignal },
): Promise<void> {
  const request = { responseType: "stream" as const, signal: options.signal, timeout: DOWNLOAD_TIMEOUT_MS };
  const response = file.exportMimeType
    ? await drive.files.export({ fileId: file.sourceId, mimeType: file.exportMimeType }, request)
    : await drive.files.get({ fileId: file.sourceId, alt: "media", supportsAllDrives: true }, request);
  const body: Readable = response.data;
  await pipeline(body, createWriteStream(destination));
}

// Itens de um drive compartilhado só aparecem de forma confiável no log de mudanças do próprio drive.
export async function getStartPageToken(drive: drive_v3.Drive, driveId: string | null): Promise<string> {
  const { data } = await drive.changes.getStartPageToken({ supportsAllDrives: true, ...(driveId ? { driveId } : {}) }, { timeout: METADATA_TIMEOUT_MS });
  if (!data.startPageToken) throw new Error("Google Drive did not return a change token");
  return data.startPageToken;
}

export async function listChanges(drive: drive_v3.Drive, startPageToken: string, driveId: string | null): Promise<{ changes: DriveChange[]; nextStartPageToken: string }> {
  const changes: DriveChange[] = [];
  let pageToken = startPageToken;
  for (;;) {
    const { data } = await drive.changes.list(
      {
        pageToken,
        pageSize: 1000,
        spaces: "drive",
        includeRemoved: true,
        includeItemsFromAllDrives: true,
        supportsAllDrives: true,
        ...(driveId ? { driveId } : {}),
        fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${ITEM_FIELDS},parents))`,
      },
      { timeout: METADATA_TIMEOUT_MS },
    );
    for (const change of data.changes ?? []) {
      changes.push({ fileId: change.fileId ?? null, parents: change.file?.parents ?? [], removed: change.removed === true, file: change.file ?? null });
    }
    if (data.newStartPageToken) return { changes, nextStartPageToken: data.newStartPageToken };
    if (!data.nextPageToken) throw new Error("Google Drive returned an incomplete change list");
    pageToken = data.nextPageToken;
  }
}

function writtenFile(data: drive_v3.Schema$File): RemoteFile {
  const described = describeFile(data, data);
  if ("reason" in described) throw new Error(`Google Drive returned an unexpected file: ${described.reason}`);
  return described;
}

function uploadMedia(name: string, localPath: string) {
  return { mimeType: lookupMimeType(name) || "application/octet-stream", body: createReadStream(localPath) };
}

export function driveWriter(drive: drive_v3.Drive, signal?: AbortSignal): DriveWriter {
  const metadata = { signal, timeout: METADATA_TIMEOUT_MS };
  const upload = { signal, timeout: DOWNLOAD_TIMEOUT_MS };
  return {
    async createFolder(parentId, name) {
      const { data } = await drive.files.create(
        { requestBody: { name, mimeType: FOLDER_MIME, parents: [parentId] }, fields: "id", supportsAllDrives: true },
        metadata,
      );
      if (!data.id) throw new Error("Google Drive did not return the new folder id");
      return data.id;
    },
    async createFile(parentId, name, localPath) {
      const { data } = await drive.files.create(
        { requestBody: { name, parents: [parentId] }, media: uploadMedia(name, localPath), fields: ITEM_FIELDS, supportsAllDrives: true },
        upload,
      );
      return writtenFile(data);
    },
    async updateContent(fileId, localPath) {
      const { data } = await drive.files.update(
        { fileId, media: uploadMedia(localPath, localPath), fields: ITEM_FIELDS, supportsAllDrives: true },
        upload,
      );
      return writtenFile(data);
    },
    async move(fileId, name, fromParentId, toParentId) {
      const parents = fromParentId === toParentId ? {} : { addParents: toParentId, removeParents: fromParentId };
      const { data } = await drive.files.update(
        { fileId, requestBody: { name }, ...parents, fields: ITEM_FIELDS, supportsAllDrives: true },
        metadata,
      );
      return writtenFile(data);
    },
    async trash(fileId) {
      await drive.files.update({ fileId, requestBody: { trashed: true }, fields: "id", supportsAllDrives: true }, metadata);
    },
  };
}
