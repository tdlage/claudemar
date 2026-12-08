import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { google, type drive_v3 } from "googleapis";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const USER_LOG = "user";

export interface FakeItem {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  version: number;
  content: string;
  trashed: boolean;
  createdTime: string;
  modifiedTime: string;
  driveId: string | null;
  canAddChildren: boolean;
  shortcutDetails?: { targetId: string; targetMimeType: string };
}

interface AdapterRequest {
  url?: unknown;
  method?: string;
  responseType?: string;
  body?: unknown;
  headers?: Headers;
}

// Emula a API do Google Drive para os clientes googleapis: itens em memória, listagem por pasta,
// log de mudanças por usuário e por drive compartilhado e contagem de chamadas.
export class FakeDrive {
  readonly items = new Map<string, FakeItem>();
  readonly requests: string[] = [];
  pageSize = 1000;
  latencyMs = 0;
  emptyGroupedListings = false;
  rejectGroupedListings = false;
  readonly deniedDriveLogs = new Set<string>();
  private readonly interruptions = new Map<string, number>();
  private readonly logs = new Map<string, { sequence: number; id: string }[]>();
  private sequence = 0;
  private created = 0;
  private clock = Date.parse("2026-01-01T00:00:00Z");

  install(): void {
    google.options({ adapter: (request: AdapterRequest) => this.handle(request) } as never);
  }

  client(): drive_v3.Drive {
    const auth = new google.auth.OAuth2("client", "secret", "http://localhost/callback");
    auth.setCredentials({ access_token: "token", refresh_token: "refresh", expiry_date: Date.now() + 3_600_000 });
    return google.drive({ version: "v3", auth });
  }

  // A próxima chamada desse tipo cai como uma conexão interrompida (sem resposta do Drive).
  interruptNext(kind: string, times = 1): void {
    this.interruptions.set(kind, times);
  }

  private note(kind: string): void {
    this.requests.push(kind);
    const left = this.interruptions.get(kind) ?? 0;
    if (left <= 0) return;
    this.interruptions.set(kind, left - 1);
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  count(kind: string): number {
    return this.requests.filter((request) => request === kind).length;
  }

  private tick(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private record(item: FakeItem): void {
    const log = item.driveId ?? USER_LOG;
    this.logs.set(log, [...(this.logs.get(log) ?? []), { sequence: ++this.sequence, id: item.id }]);
  }

  private put(id: string, name: string, mimeType: string, parent: string | null, content: string, extra: Partial<FakeItem>): FakeItem {
    const now = this.tick();
    const driveId = extra.driveId ?? (parent ? this.items.get(parent)?.driveId ?? null : null);
    const item: FakeItem = { id, name, mimeType, parents: parent ? [parent] : [], version: 1, content, trashed: false, createdTime: now, modifiedTime: now, canAddChildren: true, ...extra, driveId };
    this.items.set(id, item);
    this.record(item);
    return item;
  }

  folder(id: string, name: string, parent: string | null = null, extra: Partial<FakeItem> = {}): FakeItem {
    return this.put(id, name, FOLDER_MIME, parent, "", extra);
  }

  file(id: string, name: string, parent: string, content: string, extra: Partial<FakeItem> = {}): FakeItem {
    return this.put(id, name, extra.mimeType ?? "text/plain", parent, content, extra);
  }

  update(id: string, patch: Partial<Pick<FakeItem, "name" | "content" | "parents" | "trashed">>): void {
    const item = this.items.get(id);
    if (!item) throw new Error(`unknown fake item ${id}`);
    Object.assign(item, patch, { version: item.version + 1, modifiedTime: this.tick() });
    this.record(item);
  }

  remove(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    this.items.delete(id);
    this.record(item);
  }

  private json(item: FakeItem): drive_v3.Schema$File {
    const native = item.mimeType.startsWith("application/vnd.google-apps.");
    return {
      id: item.id,
      name: item.name,
      mimeType: item.mimeType,
      parents: item.parents,
      version: String(item.version),
      createdTime: item.createdTime,
      modifiedTime: item.modifiedTime,
      trashed: item.trashed,
      driveId: item.driveId ?? undefined,
      webViewLink: `https://drive.example/${item.id}`,
      capabilities: { canDownload: true, canAddChildren: item.canAddChildren },
      ...(native ? {} : { size: String(Buffer.byteLength(item.content)), md5Checksum: createHash("md5").update(item.content).digest("hex") }),
      ...(item.shortcutDetails ? { shortcutDetails: item.shortcutDetails } : {}),
    };
  }

  private respond(request: AdapterRequest, status: number, data: unknown): Response {
    return Object.assign(new Response(null, { status, headers: { "content-type": "application/json" } }), { config: request, data });
  }

  private async fail(request: AdapterRequest, status: number, reason: string): Promise<Response> {
    const data = { error: { code: status, message: `${reason} (fake)`, errors: [{ reason, message: `${reason} (fake)` }] } };
    const response = new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    await response.text();
    return Object.assign(response, { config: request, data });
  }

  private list(request: AdapterRequest, query: URLSearchParams): Promise<Response> | Response {
    const parents = [...(query.get("q") ?? "").matchAll(/'([^']+)' in parents/g)].map((match) => match[1]);
    this.note(parents.length > 1 ? "files.list:grouped" : "files.list");
    if (parents.length > 1 && this.rejectGroupedListings) return this.fail(request, 400, "invalid");
    const wanted = new Set(parents);
    const matches = parents.length > 1 && this.emptyGroupedListings
      ? []
      : [...this.items.values()].filter((item) => !item.trashed && item.parents.some((parent) => wanted.has(parent)));
    const offset = Number(query.get("pageToken") ?? 0);
    const page = matches.slice(offset, offset + this.pageSize);
    const next = offset + this.pageSize < matches.length ? String(offset + this.pageSize) : undefined;
    return this.respond(request, 200, { files: page.map((item) => this.json(item)), nextPageToken: next, incompleteSearch: false });
  }

  private changes(request: AdapterRequest, query: URLSearchParams): Promise<Response> | Response {
    const driveId = query.get("driveId");
    this.note(driveId ? "changes.list:drive" : "changes.list");
    if (driveId && this.deniedDriveLogs.has(driveId)) return this.fail(request, 404, "notFound");
    const since = Number(query.get("pageToken"));
    const latest = new Map<string, number>();
    for (const entry of this.logs.get(driveId ?? USER_LOG) ?? []) {
      if (entry.sequence > since) latest.set(entry.id, entry.sequence);
    }
    const changes = [...latest.keys()].map((id) => {
      const item = this.items.get(id);
      return item ? { fileId: id, removed: false, file: this.json(item) } : { fileId: id, removed: true };
    });
    return this.respond(request, 200, { changes, newStartPageToken: String(this.sequence) });
  }

  private async body(request: AdapterRequest): Promise<string> {
    if (typeof request.body === "string") return request.body;
    const stream = request.body as AsyncIterable<Uint8Array> | null | undefined;
    if (!stream || typeof stream[Symbol.asyncIterator] !== "function") return "";
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  }

  private async write(request: AdapterRequest, path: string, query: URLSearchParams, upload: boolean): Promise<Response> {
    const raw = await this.body(request);
    if (request.method === "POST" && path === "/files") {
      let metadata: { name: string; mimeType?: string; parents?: string[] };
      let content = "";
      if (upload) {
        const boundary = /boundary=(.+)$/.exec(request.headers?.get("content-type") ?? "")?.[1];
        const parts = raw.split(`--${boundary}`).slice(1, -1).map((part) => part.slice(part.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, ""));
        metadata = JSON.parse(parts[0]);
        content = parts[1] ?? "";
      } else {
        metadata = JSON.parse(raw);
      }
      this.note(upload ? "upload" : "files.create");
      return this.respond(request, 200, this.json(this.put(`created-${++this.created}`, metadata.name, metadata.mimeType ?? "text/plain", metadata.parents?.[0] ?? null, content, {})));
    }
    const id = /^\/files\/([^/]+)$/.exec(path)?.[1];
    const item = id ? this.items.get(decodeURIComponent(id)) : undefined;
    if (request.method !== "PATCH" || !item) return this.fail(request, 404, "notFound");
    if (upload) {
      this.note("upload");
      this.update(item.id, { content: raw });
    } else {
      const patch = JSON.parse(raw || "{}") as { name?: string; trashed?: boolean };
      this.note(patch.trashed ? "files.trash" : "files.update");
      const parent = query.get("addParents");
      this.update(item.id, { ...(patch.name ? { name: patch.name } : {}), ...(patch.trashed === undefined ? {} : { trashed: patch.trashed }), ...(parent ? { parents: [parent] } : {}) });
    }
    return this.respond(request, 200, this.json(item));
  }

  private async handle(request: AdapterRequest): Promise<Response> {
    if (this.latencyMs > 0) await delay(this.latencyMs);
    const url = new URL(String(request.url));
    const upload = url.pathname.startsWith("/upload/");
    const path = url.pathname.replace(/^(\/upload)?\/drive\/v3/, "");
    const query = url.searchParams;
    if (request.method === "POST" || request.method === "PATCH") return this.write(request, path, query, upload);
    if (path === "/files") return this.list(request, query);
    if (path === "/changes") return this.changes(request, query);
    if (path === "/changes/startPageToken") {
      const driveId = query.get("driveId");
      this.note(driveId ? "changes.start:drive" : "changes.start");
      if (driveId && this.deniedDriveLogs.has(driveId)) return this.fail(request, 404, "notFound");
      return this.respond(request, 200, { startPageToken: String(this.sequence) });
    }
    const file = /^\/files\/([^/]+)(\/export)?$/.exec(path);
    if (file) {
      const item = this.items.get(decodeURIComponent(file[1]));
      if (!item) {
        this.note("files.get");
        return this.fail(request, 404, "notFound");
      }
      if (file[2] || query.get("alt") === "media") {
        this.note("download");
        return this.respond(request, 200, Readable.from([Buffer.from(item.content)]));
      }
      this.note("files.get");
      return this.respond(request, 200, this.json(item));
    }
    this.note(`unhandled ${request.method ?? "GET"} ${path}`);
    return this.fail(request, 501, "notImplemented");
  }
}
