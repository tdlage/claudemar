import { loginPath } from "./returnPath";

const BASE = "/api";

export class ApiError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;

  constructor(message: string, status: number, body: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function errorMessage(res: Response, body: Record<string, unknown>): string {
  if (typeof body.error === "string" && body.error) return body.error;
  if (res.status === 413) return "O envio é maior que o limite aceito pelo servidor.";
  return res.statusText || `Erro HTTP ${res.status}`;
}

function getToken(): string {
  return localStorage.getItem("dashboard_token") || "";
}

async function request<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    ...(opts.headers as Record<string, string>),
  };

  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  if (opts.body && typeof opts.body === "string") {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(`${BASE}${path}`, { ...opts, headers });

  if (res.status === 401) {
    localStorage.removeItem("dashboard_token");
    if (window.location.pathname !== "/login") {
      window.location.href = loginPath(window.location);
    }
    throw new Error("Unauthorized");
  }

  if (!res.ok) {
    const body: Record<string, unknown> = await res.json().catch(() => ({}));
    throw new ApiError(errorMessage(res, body), res.status, body);
  }

  return res.json();
}

const inflightGets = new Map<string, Promise<unknown>>();

function dedupedGet<T>(path: string): Promise<T> {
  const existing = inflightGets.get(path);
  if (existing) return existing as Promise<T>;
  const promise = request<T>(path).finally(() => inflightGets.delete(path));
  inflightGets.set(path, promise);
  return promise;
}

export const api = {
  get: <T>(path: string) => dedupedGet<T>(path),

  post: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: "POST",
      body: body ? JSON.stringify(body) : undefined,
    }),

  put: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: "PUT",
      body: body ? JSON.stringify(body) : undefined,
    }),

  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: "PATCH",
      body: body ? JSON.stringify(body) : undefined,
    }),

  upload: <T>(path: string, file: Blob, contentType = "application/octet-stream") =>
    request<T>(path, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: file,
    }),

  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),

  download: async (path: string, filename: string): Promise<void> => {
    const token = getToken();
    const res = await fetch(`${BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) {
      const body: Record<string, unknown> = await res.json().catch(() => ({}));
      throw new ApiError(errorMessage(res, body), res.status, body);
    }
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  },
};
