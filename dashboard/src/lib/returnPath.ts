interface PageLocation { pathname: string; search: string }

/** Só caminhos internos: `next` vem da URL e não pode levar o usuário recém-autenticado a outro site. */
export function safeReturnPath(raw: string | null): string | null {
  if (!raw?.startsWith("/") || !URL.canParse(raw, window.location.origin)) return null;
  const url = new URL(raw, window.location.origin);
  if (url.origin !== window.location.origin || url.pathname.startsWith("//") || url.pathname === "/login") return null;
  return url.pathname + url.search;
}

export function requestedReturnPath(): string | null {
  return safeReturnPath(new URLSearchParams(window.location.search).get("next"));
}

export function loginPath({ pathname, search }: PageLocation): string {
  return pathname === "/" ? "/login" : `/login?next=${encodeURIComponent(pathname + search)}`;
}
