import type { Request, Response, NextFunction } from "express";
import { tokenManager } from "./token-manager.js";
import { usersManager, DEFAULT_PROJECT_TABS, type ProjectTabKey, type User } from "../users-manager.js";

export type RequestContext =
  | { role: "admin" }
  | { role: "user"; userId: string; name: string; projects: string[]; agents: string[]; projectTabs: Record<string, ProjectTabKey[]> };

// Abas visíveis de um projeto para o contexto: admin vê tudo; user vê o configurado
// (ou o default histórico terminal/input/output quando não há configuração).
export function projectTabsFor(ctx: RequestContext, projectName: string): ProjectTabKey[] | "all" {
  if (ctx.role === "admin") return "all";
  return ctx.projectTabs[projectName] ?? DEFAULT_PROJECT_TABS;
}

export function hasProjectTab(ctx: RequestContext, projectName: string, tab: ProjectTabKey): boolean {
  const tabs = projectTabsFor(ctx, projectName);
  return tabs === "all" || tabs.includes(tab);
}

declare global {
  namespace Express {
    interface Request {
      ctx?: RequestContext;
    }
  }
}

function userContext(user: User): RequestContext {
  return { role: "user", userId: user.id, name: user.name, projects: user.projects, agents: user.agents, projectTabs: user.projectTabs };
}

export function resolveContext(token: string): RequestContext | null {
  if (tokenManager.validate(token)) return { role: "admin" };
  const user = token ? usersManager.findByToken(token) : null;
  return user ? userContext(user) : null;
}

const ADMIN_OWNER_ID = "admin";

export function ownerIdOf(ctx: RequestContext): string {
  return ctx.role === "admin" ? ADMIN_OWNER_ID : ctx.userId;
}

export function contextOfOwner(ownerId: string): RequestContext | null {
  if (ownerId === ADMIN_OWNER_ID) return { role: "admin" };
  const user = usersManager.get(ownerId);
  return user ? userContext(user) : null;
}

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7) : "";

  const ctx = resolveContext(token);
  if (!ctx) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  req.ctx = ctx;
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.ctx || req.ctx.role !== "admin") {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  next();
}

export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(self), geolocation=()");
  res.setHeader("X-XSS-Protection", "0");
  if (req.path === "/html-preview.html") {
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
    next();
    return;
  }
  res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-eval' https://cdn.jsdelivr.net blob:; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; connect-src 'self' wss: ws:; img-src 'self' data:; font-src 'self' https://cdn.jsdelivr.net; worker-src 'self' blob: https://cdn.jsdelivr.net");
  next();
}
