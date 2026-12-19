import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Cada conta tem o próprio CLAUDE_CONFIG_DIR (credencial, .claude.json e políticas da organização),
// mas a conversa precisa continuar igual em qualquer conta: transcripts (resume e Second Brain),
// checkpoints de arquivos (rewind), planos e tarefas apontam para o diretório padrão.
const SHARED_SESSION_DIRECTORIES = ["projects", "file-history", "plans", "tasks"];
const SHARED_EXTENSIONS = ["plugins", "skills", "agents", "commands", "output-styles", "workflows", "rules", "teams", "settings.json", "CLAUDE.md"];
// Credenciais de ambiente têm precedência sobre o login do diretório e anulariam a conta escolhida.
const OVERRIDING_CREDENTIALS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

export function defaultClaudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim() || resolve(homedir(), ".claude");
}

export function credentialsFile(configDir: string): string {
  return join(configDir, ".credentials.json");
}

function isEmptyDirectory(path: string): boolean {
  return lstatSync(path).isDirectory() && readdirSync(path).length === 0;
}

function linkEntry(configDir: string, sharedRoot: string, name: string): void {
  const link = join(configDir, name);
  const target = join(sharedRoot, name);
  let current;
  try {
    current = lstatSync(link);
  } catch {
    symlinkSync(target, link);
    return;
  }
  if (current.isSymbolicLink()) return;
  if (!isEmptyDirectory(link)) {
    console.warn(`[claude-accounts] ${link} já tem conteúdo próprio; mantido sem compartilhar com ${target}`);
    return;
  }
  rmdirSync(link);
  symlinkSync(target, link);
}

export function hasEnvClaudeCredential(env: NodeJS.ProcessEnv): boolean {
  return OVERRIDING_CREDENTIALS.some((key) => Boolean(env[key]?.trim()));
}

export function useClaudeAccountEnv(env: NodeJS.ProcessEnv, configDir: string | null): void {
  for (const key of OVERRIDING_CREDENTIALS) delete env[key];
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
}

export function prepareAccountConfigDir(configDir: string): void {
  const sharedRoot = defaultClaudeConfigDir();
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  for (const name of SHARED_SESSION_DIRECTORIES) {
    mkdirSync(join(sharedRoot, name), { recursive: true });
    linkEntry(configDir, sharedRoot, name);
  }
  for (const name of SHARED_EXTENSIONS) {
    if (existsSync(join(sharedRoot, name))) linkEntry(configDir, sharedRoot, name);
  }
}
