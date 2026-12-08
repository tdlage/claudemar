import { existsSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, rename, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { config } from "../config.js";
import { driveStore, linkTarget, targetKey, type DriveFolderLink, type DriveTarget } from "./store.js";
import { authorizedClient, isReauthError } from "./oauth.js";
import {
  changeAffects,
  downloadFile,
  driveClient,
  driveWriter,
  driveErrorInfo,
  fileErrorMessage,
  getFolder,
  getStartPageToken,
  isFileLevelError,
  isRateLimitError,
  listChanges,
  listFolderTree,
  resolveItem,
  type DriveChange,
  type DriveFolderInfo,
  type DriveTree,
} from "./drive-api.js";
import {
  applyIncremental,
  applyMirror,
  FatalSyncError,
  IncrementalNotApplicable,
  LocalEditsPending,
  MirrorAbortedError,
  planMirror,
  readManifest,
  sameLocalTree,
  scanLocalTree,
  uniqueName,
  writeManifest,
  type LocalTree,
} from "./mirror.js";
import { detectLocalChanges, hasLocalChanges, isMassDeletion, pushLocalChanges, salvageAfterSwap } from "./two-way.js";
import { DRIVE_INPUT_DIR, driveTargetPaths, excludeMirrorFromGit, manifestPath } from "./paths.js";
import { applyChangesToTree } from "./tree-changes.js";

const TICK_MS = 5_000;
const FIRST_TICK_MS = 15_000;
const DOWNLOAD_CONCURRENCY = 8;
const MAX_PARALLEL_SYNCS = 3;
const RELIST_MS = 10 * 60_000;
const DEEP_MS = 6 * 60 * 60_000;
const SETTLE_MS = 3_000;
const LOCAL_SCAN_MS = 5 * 60_000;
const FAILURE_RETRY_MS = 5 * 60_000;
const UPLOAD_NOTE_TTL_MS = 7 * 24 * 60 * 60_000;
const SUSPICIOUS_LOSS_MIN_FILES = 20;
const NETWORK_ERROR_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

export const REAUTH_MESSAGE = "Google authorization expired or was revoked. The owner must reconnect this Google account.";

// changes: aplica o feed de mudanças sobre a árvore em memória (sem listar).
// relist: relista a pasta no Drive e atualiza só o que mudou no disco.
// deep: relista, confere a cópia local inteira e tenta de novo os arquivos que falharam.
export type SyncMode = "changes" | "relist" | "deep";

const MODE_RANK: Record<SyncMode, number> = { changes: 0, relist: 1, deep: 2 };

export interface SyncOptions {
  mode?: SyncMode;
  flush?: boolean;
  retrySkipped?: boolean;
  polled?: boolean;
}

interface CachedTree {
  tree: DriveTree;
  driveId: string | null;
  folderName: string;
  index: Set<string>;
}

interface ChangeCapture {
  since: number;
  changes: DriveChange[];
}

interface LinkState {
  cache: CachedTree | null;
  pendingChanges: DriveChange[];
  capture: ChangeCapture | null;
  generation: number;
  dirty: boolean;
  localDirty: boolean;
  failed: boolean;
  lastAttempt: number;
  lastRelist: number;
  lastDeep: number;
  lastLocalScan: number;
}

interface FeedState {
  key: string;
  accountId: string;
  driveId: string | null;
  pageToken: string | null;
  lastPoll: number;
  running: Promise<void> | null;
  queued: Promise<void> | null;
}

interface Job {
  controller: AbortController;
  done: Promise<void>;
  mode: SyncMode;
  sequence: number;
}

interface LocalWatch {
  watcher: FSWatcher;
  ino: number;
  timer: NodeJS.Timeout | null;
}

interface SyncInput {
  mode: SyncMode;
  flush: boolean;
  retrySkipped: boolean;
  cached: CachedTree | null;
  changes: DriveChange[];
  onListing: () => void;
}

interface SyncResult {
  status: "synced" | "deferred" | "failed";
  cache: CachedTree | null;
  listed: boolean;
  keepCache: boolean;
  localPending: boolean;
}

interface RemoteState {
  tree: DriveTree;
  folder: { id: string; name: string; driveId: string | null };
}

function treeIndex(rootId: string, tree: DriveTree): Set<string> {
  return new Set([
    rootId,
    ...tree.folders.map((entry) => entry.id),
    ...tree.files.flatMap((entry) => [entry.id, entry.sourceId]),
    ...tree.skipped.map((entry) => entry.id),
  ]);
}

const INTERRUPTED_REQUEST = new Set(["TimeoutError", "AbortError"]);

// O cliente HTTP embrulha falhas de rede e de tempo esgotado: o sinal pode estar no erro ou na causa.
function isTransient(err: unknown): boolean {
  const layers = [err, (err as { error?: unknown } | null)?.error, (err as { cause?: unknown } | null)?.cause] as ({ code?: unknown; name?: unknown } | null | undefined)[];
  const signals = layers.flatMap((layer) => [layer?.code, layer?.name]);
  if (signals.some((signal) => typeof signal === "string" && (NETWORK_ERROR_CODES.has(signal) || INTERRUPTED_REQUEST.has(signal)))) return true;
  const { status } = driveErrorInfo(err);
  return status === 408 || (status !== null && status >= 500) || isRateLimitError(err);
}

function lostMostFiles(before: DriveTree, after: DriveTree): boolean {
  if (before.files.length < SUSPICIOUS_LOSS_MIN_FILES) return false;
  const present = new Set(after.files.map((file) => file.id));
  return before.files.filter((file) => !present.has(file.id)).length * 2 > before.files.length;
}

class LocalChangesDuringSyncError extends Error {}

function describeFailure(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) return `Could not reach Google Drive (${code}). It will retry on the next sync.`;
  const { status, message } = driveErrorInfo(err);
  if (status === 429 || (status !== null && status >= 500)) return `Google Drive is temporarily unavailable (${status}). It will retry on the next sync.`;
  return message;
}

function mirrorLocation(link: DriveFolderLink) {
  const paths = driveTargetPaths(linkTarget(link));
  if (!paths) return null;
  const workDir = resolve(paths.input, DRIVE_INPUT_DIR);
  return {
    paths,
    workDir,
    root: resolve(workDir, link.localName),
    unsyncedDir: resolve(paths.output, "google-drive-unsynced", link.localName),
    unsyncedLabel: `${paths.outputLabel}/google-drive-unsynced/${link.localName}`,
  };
}

async function setAsideLostState(root: string, unsyncedParent: string, localName: string): Promise<string> {
  await mkdir(unsyncedParent, { recursive: true });
  const name = uniqueName(`${localName} (recovered ${new Date().toISOString().slice(0, 10)})`, new Set(await readdir(unsyncedParent).catch(() => [])));
  await rename(root, resolve(unsyncedParent, name));
  return name;
}

export async function hasPendingLocalChanges(link: DriveFolderLink): Promise<boolean> {
  const location = mirrorLocation(link);
  if (!location || link.access !== "write") return false;
  const previous = await readManifest(manifestPath(link.id));
  if (!previous.baseline) return false;
  const local = await scanLocalTree(location.root);
  return local !== null && hasLocalChanges(detectLocalChanges(previous, local, Date.now()));
}

async function runSync(link: DriveFolderLink, signal: AbortSignal, input: SyncInput): Promise<SyncResult> {
  const failed = (keepCache: boolean): SyncResult => ({ status: "failed", cache: null, listed: false, keepCache, localPending: false });
  const account = driveStore.getAccount(link.accountId);
  const location = mirrorLocation(link);
  if (!account || !location || !existsSync(location.paths.root)) return failed(false);
  if (account.reauthRequired) {
    await driveStore.recordSync(link.id, { status: "error", message: REAUTH_MESSAGE });
    return failed(true);
  }

  const { paths, workDir, root, unsyncedDir, unsyncedLabel } = location;
  const writable = link.access === "write";
  const drive = driveClient(authorizedClient(account));
  const manifestFile = manifestPath(link.id);
  let remote: RemoteState | null = null;
  let listed = false;
  const currentCache = (): CachedTree | null =>
    remote && { tree: remote.tree, driveId: remote.folder.driveId, folderName: remote.folder.name, index: treeIndex(remote.folder.id, remote.tree) };
  const deferred = (): SyncResult => ({ status: "deferred", cache: currentCache(), listed, keepCache: true, localPending: true });
  const unavailable = async (message: string): Promise<SyncResult> => {
    await driveStore.recordSync(link.id, { status: "error", message });
    return failed(false);
  };

  const listRemote = async (): Promise<RemoteState | SyncResult> => {
    input.onListing();
    const seed = input.cached;
    const options = { signal, knownFolders: seed?.tree.folders.map((entry) => entry.id) };
    const speculative = seed ? listFolderTree(drive, { id: link.folderId, driveId: seed.driveId }, options) : null;
    speculative?.catch(() => {});
    const info: DriveFolderInfo | null = await getFolder(drive, link.folderId, signal);
    if (!info) return unavailable(`The folder was deleted or is no longer shared with ${account.email}.`);
    if (info.trashed) return unavailable("The folder is in the Google Drive trash.");
    if (writable && !info.canAddChildren) {
      return unavailable(`${account.email} can no longer edit this folder in Google Drive. Local changes are kept until write access returns or the folder is switched to read-only.`);
    }
    const scope = { id: info.id, driveId: info.driveId };
    let tree = speculative && seed?.driveId === info.driveId ? await speculative : await listFolderTree(drive, scope, options);
    if (seed && lostMostFiles(seed.tree, tree)) tree = await listFolderTree(drive, scope, { signal, ungrouped: true });
    return { tree, folder: info };
  };

  try {
    const previous = await readManifest(manifestFile);
    const hasMirror = previous.baseline === true && existsSync(root);
    if (input.mode === "changes" && input.cached && hasMirror) {
      const cached = input.cached;
      const tree = structuredClone(cached.tree);
      const applied = await applyChangesToTree(tree, link.folderId, input.changes, {
        resolve: (item) => resolveItem(drive, item, signal),
        listSubtree: (folderId) => listFolderTree(drive, { id: folderId, driveId: cached.driveId }, { signal }),
      });
      if (applied.rootGone) return unavailable(`The folder was deleted, moved to the trash or is no longer shared with ${account.email}.`);
      remote = { tree, folder: { id: link.folderId, name: applied.rootName ?? cached.folderName, driveId: cached.driveId } };
    } else {
      const loaded = await listRemote();
      if ("status" in loaded) return loaded;
      remote = loaded;
      listed = true;
    }
    await mkdir(workDir, { recursive: true });
    await excludeMirrorFromGit(paths);

    const now = Date.now();
    const notes = previous.skipped.filter((entry) => entry.cause === "upload" && entry.notedAt && now - Date.parse(entry.notedAt) < UPLOAD_NOTE_TTL_MS);
    const messages: string[] = [];
    let scanned = false;
    let localUnsettled = false;
    let snapshot: LocalTree | null = null;
    let rescued = false;

    if (writable) {
      const local = await scanLocalTree(root);
      if (local && previous.baseline) {
        scanned = true;
        if (!previous.folders?.length) previous.folders = planMirror(remote.folder.id, remote.tree.folders, remote.tree.files).folders;
        const changes = detectLocalChanges(previous, local, now - (input.flush ? 0 : SETTLE_MS));
        if (changes.unsettled.length > 0) {
          localUnsettled = true;
        } else {
          let restored = false;
          if (isMassDeletion(changes, previous)) {
            messages.push(`${changes.deleted.length} of ${previous.files.length} files were deleted locally at once. To protect the folder, those deletions were not applied to Google Drive and the files were restored.`);
            const keptFiles = new Set(changes.deleted.map((entry) => entry.id));
            const keptFolders = new Set(changes.deletedDirectories.map((folder) => folder.id));
            previous.files = previous.files.filter((entry) => !keptFiles.has(entry.id));
            previous.folders = previous.folders.filter((folder) => !keptFolders.has(folder.id));
            changes.deleted = [];
            changes.deletedDirectories = [];
            restored = true;
          }
          const pushing = hasLocalChanges(changes);
          if (pushing && !listed) {
            const loaded = await listRemote();
            if ("status" in loaded) return loaded;
            remote = loaded;
            listed = true;
          }
          if (pushing || restored) {
            try {
              if (pushing) {
                const context = { root, rootFolderId: remote.folder.id, tree: remote.tree, manifest: previous, writer: driveWriter(drive, signal), unsyncedDir, unsyncedLabel, now: new Date() };
                notes.push(...(await pushLocalChanges(context, changes)));
              }
            } finally {
              await writeManifest(manifestFile, { ...previous, skipped: [...previous.skipped.filter((entry) => entry.cause !== "upload"), ...notes], signature: null, baseline: true });
            }
          }
        }
      } else if (local) {
        const recovered = await setAsideLostState(root, resolve(paths.output, "google-drive-unsynced"), link.localName);
        messages.push(`The sync state was missing, so the existing local copy was moved to ${paths.outputLabel}/google-drive-unsynced/${recovered} before downloading the folder again.`);
      }
    }

    const plan = planMirror(remote.folder.id, remote.tree.folders, remote.tree.files, remote.tree.skipped);
    const mirrorOptions = {
      root,
      workDir,
      key: link.id,
      plan,
      previous,
      concurrency: DOWNLOAD_CONCURRENCY,
      retrySkipped: input.retrySkipped,
      signal,
      canCommit: () => driveStore.getFolder(link.id) !== undefined,
      fileMode: (entry: { readOnly?: boolean }) => (writable && !entry.readOnly ? 0o644 : 0o444),
      download: async (file: Parameters<typeof downloadFile>[1], destination: string) => {
        try {
          await downloadFile(drive, file, destination, { signal });
        } catch (err) {
          if (isFileLevelError(err)) throw new Error(fileErrorMessage(err));
          throw new FatalSyncError(describeFailure(err), { cause: err });
        }
      },
    };
    let result = null;
    if (input.mode !== "deep") {
      try {
        result = await applyIncremental({ ...mirrorOptions, protectLocalEdits: writable });
      } catch (err) {
        if (err instanceof LocalEditsPending) return deferred();
        if (!(err instanceof IncrementalNotApplicable)) throw err;
      }
    }
    if (!result) {
      if (localUnsettled) return deferred();
      if (writable && scanned) snapshot = await scanLocalTree(root);
      const before = snapshot;
      result = await applyMirror({
        ...mirrorOptions,
        beforeCommit: before
          ? async () => {
            if (!sameLocalTree(await scanLocalTree(root), before)) throw new LocalChangesDuringSyncError("Local files changed during the sync");
          }
          : undefined,
        salvage: before
          ? async (trashDir) => {
            rescued = (await salvageAfterSwap(trashDir, before, root, unsyncedDir)).length > 0;
          }
          : undefined,
      });
    }

    const skipped = [...plan.skipped, ...result.skipped, ...notes].sort((a, b) => a.path.localeCompare(b.path));
    await writeManifest(manifestFile, { files: result.files, skipped, folders: plan.folders, signature: result.signature, baseline: true });
    await driveStore.recordSync(link.id, {
      status: "ok",
      message: messages.length > 0 ? messages.join(" ") : null,
      folderName: remote.folder.name,
      driveId: remote.folder.driveId,
      fileCount: result.files.length,
      skippedCount: skipped.length,
      totalBytes: result.totalBytes,
      syncedAt: new Date().toISOString(),
    });
    return { status: "synced", cache: currentCache(), listed, keepCache: true, localPending: rescued || localUnsettled };
  } catch (err) {
    if (err instanceof LocalChangesDuringSyncError) return deferred();
    if (signal.aborted || err instanceof MirrorAbortedError) return failed(true);
    const cause = err instanceof FatalSyncError && err.cause ? err.cause : err;
    if (isReauthError(cause)) {
      await driveStore.markReauthRequired(account.id);
      await driveStore.recordSync(link.id, { status: "error", message: REAUTH_MESSAGE });
      return failed(true);
    }
    const message = err instanceof FatalSyncError ? err.message : describeFailure(cause);
    console.error(`[google-drive] sync of ${targetKey(linkTarget(link))}/${link.localName} failed: ${message}`);
    await driveStore.recordSync(link.id, { status: "error", message });
    return failed(isTransient(cause));
  }
}

class DriveSyncEngine {
  private jobs = new Map<string, Job>();
  private pendingResync = new Set<string>();
  private links = new Map<string, LinkState>();
  private feeds = new Map<string, FeedState>();
  private deniedDriveFeeds = new Set<string>();
  private watches = new Map<string, LocalWatch>();
  private timers: NodeJS.Timeout[] = [];
  private ticking = false;
  private sequence = 0;

  isSyncing(linkId: string): boolean {
    return this.jobs.has(linkId);
  }

  private linkState(linkId: string): LinkState {
    let state = this.links.get(linkId);
    if (!state) {
      state = { cache: null, pendingChanges: [], capture: null, generation: 0, dirty: true, localDirty: false, failed: false, lastAttempt: 0, lastRelist: 0, lastDeep: 0, lastLocalScan: 0 };
      this.links.set(linkId, state);
    }
    return state;
  }

  private invalidate(state: LinkState): void {
    state.cache = null;
    state.pendingChanges = [];
    state.capture = null;
    state.generation += 1;
    state.dirty = true;
  }

  // Um membro de drive compartilhado acompanha o log do drive; quem só tem acesso a itens avulsos
  // (ou pastas do Meu Drive) recebe as mudanças pelo próprio log de usuário.
  private feedFor(link: DriveFolderLink): FeedState {
    const driveId = link.driveId && !this.deniedDriveFeeds.has(`${link.accountId}:${link.driveId}`) ? link.driveId : null;
    const key = `${link.accountId}:${driveId ?? ""}`;
    let feed = this.feeds.get(key);
    if (!feed) {
      feed = { key, accountId: link.accountId, driveId, pageToken: null, lastPoll: 0, running: null, queued: null };
      this.feeds.set(key, feed);
    }
    return feed;
  }

  private feedLinks(feed: FeedState): DriveFolderLink[] {
    return driveStore.allFolders().filter((link) => this.feedFor(link) === feed);
  }

  // fresh garante uma consulta iniciada depois deste pedido: uma já em andamento pode ter sido
  // respondida pelo Drive antes da mudança que se quer enxergar.
  private requestPoll(feed: FeedState, fresh: boolean): Promise<void> {
    if (feed.queued) return feed.queued;
    if (feed.running && !fresh) return feed.running;
    const start = (): Promise<void> => {
      const run: Promise<void> = this.pollFeed(feed).finally(() => {
        if (feed.running === run) feed.running = null;
      });
      feed.running = run;
      return run;
    };
    if (!feed.running) return start();
    const queued = feed.running.then(() => {
      feed.queued = null;
      return start();
    });
    feed.queued = queued;
    return queued;
  }

  private async pollFeed(feed: FeedState): Promise<void> {
    const account = driveStore.getAccount(feed.accountId);
    if (!account || account.reauthRequired) return;
    const issuedAt = Date.now();
    feed.lastPoll = issuedAt;
    const drive = driveClient(authorizedClient(account));
    try {
      if (!feed.pageToken) {
        feed.pageToken = await getStartPageToken(drive, feed.driveId);
        return;
      }
      const { changes, nextStartPageToken } = await listChanges(drive, feed.pageToken, feed.driveId);
      feed.pageToken = nextStartPageToken;
      if (changes.length === 0) return;
      for (const link of this.feedLinks(feed)) {
        const state = this.linkState(link.id);
        if (state.capture && issuedAt >= state.capture.since) state.capture.changes.push(...changes);
        const index = state.cache?.index;
        if (!index) continue;
        const affecting = changes.filter((change) => changeAffects(index, change));
        if (affecting.length === 0) continue;
        state.pendingChanges.push(...affecting);
        state.dirty = true;
      }
    } catch (err) {
      if (isReauthError(err)) {
        await driveStore.markReauthRequired(account.id);
        return;
      }
      const { status } = driveErrorInfo(err);
      const rejected = status !== null && status >= 400 && status < 500 && status !== 408 && !isRateLimitError(err);
      if (rejected && feed.driveId) {
        this.deniedDriveFeeds.add(feed.key);
        this.feeds.delete(feed.key);
        for (const link of driveStore.allFolders()) {
          if (link.accountId === feed.accountId && link.driveId === feed.driveId) this.invalidate(this.linkState(link.id));
        }
        console.error(`[google-drive] the change log of shared drive ${feed.driveId} is not available to ${account.email}; using the account change log for its folders`);
        return;
      }
      if (rejected) {
        feed.pageToken = null;
        for (const link of this.feedLinks(feed)) this.invalidate(this.linkState(link.id));
      }
      console.error(`[google-drive] change check for ${account.email} failed: ${describeFailure(err)}`);
    }
  }

  sync(linkId: string, options: SyncOptions = {}): Promise<void> {
    const running = this.jobs.get(linkId);
    if (running) return running.done;
    const link = driveStore.getFolder(linkId);
    if (!link) return Promise.resolve();
    const state = this.linkState(linkId);
    const mode: SyncMode = options.mode ?? "changes";
    const controller = new AbortController();
    state.lastAttempt = Date.now();
    state.dirty = false;
    state.localDirty = false;
    const done = this.runJob(link, state, mode, options, controller.signal)
      .catch((err) => {
        this.invalidate(state);
        state.failed = true;
        console.error(`[google-drive] sync of ${targetKey(linkTarget(link))}/${link.localName} crashed:`, err instanceof Error ? err.stack ?? err.message : String(err));
      })
      .finally(() => {
        this.jobs.delete(linkId);
        void this.watchLocal(linkId);
        if (this.pendingResync.delete(linkId) && !controller.signal.aborted) void this.sync(linkId);
      });
    this.jobs.set(linkId, { controller, done, mode, sequence: ++this.sequence });
    return done;
  }

  private async runJob(link: DriveFolderLink, state: LinkState, requested: SyncMode, options: SyncOptions, signal: AbortSignal): Promise<void> {
    const account = driveStore.getAccount(link.accountId);
    let taken = 0;
    if (account && !account.reauthRequired) {
      if (requested === "changes" && state.cache) {
        if (!options.polled) await this.requestPoll(this.feedFor(link), true);
        taken = state.pendingChanges.length;
      } else {
        for (let attempt = 0; attempt < 2 && !this.feedFor(link).pageToken; attempt++) await this.requestPoll(this.feedFor(link), false);
      }
    }
    const generation = state.generation;
    const cached = state.cache;
    const mode: SyncMode = requested === "changes" && !cached ? "relist" : requested;
    const result = await runSync(link, signal, {
      mode,
      flush: options.flush === true,
      retrySkipped: options.retrySkipped === true,
      cached,
      changes: state.pendingChanges.slice(0, taken),
      onListing: () => {
        state.capture = { since: Date.now(), changes: [] };
      },
    });
    const capture = state.capture;
    state.capture = null;
    if (signal.aborted || state.generation !== generation) return;
    state.localDirty = result.localPending;
    if (result.status === "failed") {
      state.failed = true;
      if (result.keepCache) state.dirty = true;
      else this.invalidate(state);
      return;
    }
    state.failed = false;
    if (result.cache) {
      if (result.listed) {
        const index = result.cache.index;
        state.pendingChanges = (capture?.changes ?? []).filter((change) => changeAffects(index, change));
        state.lastRelist = Date.now();
      } else {
        state.pendingChanges.splice(0, taken);
      }
      state.cache = result.cache;
    }
    if (result.status === "synced" && mode === "deep") state.lastDeep = Date.now();
    state.dirty = state.pendingChanges.length > 0;
  }

  // Só termina quando uma sincronização iniciada depois deste pedido (e ao menos tão completa quanto
  // a pedida) acaba: uma que já estava rodando pode ter consultado o Drive antes da mudança.
  async syncNow(linkId: string, options: SyncOptions = {}): Promise<void> {
    const requested = ++this.sequence;
    const rank = MODE_RANK[options.mode ?? "relist"];
    for (let running = this.jobs.get(linkId); running; running = this.jobs.get(linkId)) {
      const covers = running.sequence > requested && MODE_RANK[running.mode] >= rank && !options.flush;
      await running.done;
      if (covers) return;
    }
    await this.sync(linkId, { mode: "relist", ...options });
  }

  resync(linkId: string): void {
    if (this.jobs.has(linkId)) this.pendingResync.add(linkId);
    else void this.sync(linkId);
  }

  flush(linkId: string): Promise<void> {
    return this.syncNow(linkId, { mode: "changes", flush: true });
  }

  afterRun(target: DriveTarget): void {
    const writable = driveStore.foldersOf(target).filter((link) => link.access === "write");
    if (writable.length === 0) return;
    const timer = setTimeout(() => {
      for (const link of writable) {
        this.linkState(link.id).localDirty = true;
        if (driveStore.getFolder(link.id)) this.resync(link.id);
      }
    }, SETTLE_MS + 1_000);
    timer.unref();
  }

  async cancel(linkId: string): Promise<void> {
    const running = this.jobs.get(linkId);
    this.links.delete(linkId);
    this.pendingResync.delete(linkId);
    this.unwatch(linkId);
    if (!running) return;
    running.controller.abort();
    await running.done;
  }

  forgetAccount(accountId: string): void {
    for (const [key, feed] of this.feeds) {
      if (feed.accountId === accountId) this.feeds.delete(key);
    }
    for (const key of this.deniedDriveFeeds) {
      if (key.startsWith(`${accountId}:`)) this.deniedDriveFeeds.delete(key);
    }
  }

  start(): void {
    if (this.timers.length > 0) return;
    this.timers.push(setTimeout(() => void this.tick(), FIRST_TICK_MS).unref());
    this.timers.push(setInterval(() => void this.tick(), TICK_MS).unref());
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    for (const linkId of [...this.watches.keys()]) this.unwatch(linkId);
    for (const job of this.jobs.values()) job.controller.abort();
  }

  private pollingEnabled(): boolean {
    return config.googleDrivePollSeconds > 0;
  }

  private unwatch(linkId: string): void {
    const current = this.watches.get(linkId);
    if (!current) return;
    if (current.timer) clearTimeout(current.timer);
    current.watcher.close();
    this.watches.delete(linkId);
  }

  private async watchLocal(linkId: string): Promise<void> {
    const link = driveStore.getFolder(linkId);
    const location = link ? mirrorLocation(link) : null;
    const info = location ? await stat(location.root).catch(() => null) : null;
    if (!link || link.access !== "write" || !info?.isDirectory()) {
      this.unwatch(linkId);
      return;
    }
    if (this.watches.get(linkId)?.ino === info.ino) return;
    this.unwatch(linkId);
    try {
      const entry: LocalWatch = { watcher: watch(location!.root, { recursive: true }), ino: info.ino, timer: null };
      entry.watcher.on("change", () => {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          this.linkState(linkId).localDirty = true;
          this.resync(linkId);
        }, SETTLE_MS);
        entry.timer.unref();
      });
      entry.watcher.on("error", () => this.unwatch(linkId));
      entry.watcher.unref();
      this.watches.set(linkId, entry);
    } catch (err) {
      console.error(`[google-drive] could not watch ${location!.root}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private dueMode(link: DriveFolderLink, now: number): SyncMode | null {
    if (this.jobs.has(link.id)) return null;
    if (driveStore.getAccount(link.accountId)?.reauthRequired !== false) return null;
    const state = this.linkState(link.id);
    const elapsed = now - state.lastAttempt;
    if (state.failed && elapsed < FAILURE_RETRY_MS) return null;
    if (state.localDirty) return elapsed >= SETTLE_MS ? "changes" : null;
    if (!this.pollingEnabled()) return null;
    if (now - state.lastDeep >= DEEP_MS) return "deep";
    if (!state.cache || now - state.lastRelist >= RELIST_MS) return "relist";
    return state.dirty ? "changes" : null;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const pollMs = config.googleDrivePollSeconds * 1000;
      const folders = driveStore.allFolders();
      const activeFeeds = new Set(folders.map((link) => this.feedFor(link)));
      for (const [key, feed] of this.feeds) {
        if (!activeFeeds.has(feed)) this.feeds.delete(key);
      }
      if (this.pollingEnabled()) {
        const polled = Date.now();
        await Promise.all([...activeFeeds].filter((feed) => polled - feed.lastPoll >= pollMs).map((feed) => this.requestPoll(feed, false)));
      }
      const now = Date.now();
      for (const link of folders) {
        if (link.access !== "write" || this.jobs.has(link.id)) continue;
        void this.watchLocal(link.id);
        const state = this.linkState(link.id);
        if (state.localDirty || now - state.lastLocalScan < LOCAL_SCAN_MS) continue;
        state.lastLocalScan = now;
        if (await hasPendingLocalChanges(link).catch(() => false)) state.localDirty = true;
      }
      const checked = Date.now();
      const due = folders
        .flatMap((link) => {
          const mode = this.dueMode(link, checked);
          return mode ? [{ link, mode }] : [];
        })
        .sort((a, b) => this.linkState(a.link.id).lastAttempt - this.linkState(b.link.id).lastAttempt);
      for (const { link, mode } of due) {
        if (this.timers.length === 0 || this.jobs.size >= MAX_PARALLEL_SYNCS) break;
        void this.sync(link.id, { mode, polled: this.pollingEnabled() });
      }
    } finally {
      this.ticking = false;
    }
  }
}

export const driveSync = new DriveSyncEngine();
