import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { config } from "../config.js";
import { keyedLock } from "../keyed-lock.js";
import { fetchGithubFiles, type ArchiveFile, type GithubSource } from "./skill-archive.js";

export const SKILL_CREATOR_PLUGIN = "anthropic";
export const SKILL_CREATOR_NAME = "skill-creator";

// O commit fixado garante que os scripts executados pelo agente são exatamente os revisados;
// atualizar o skill-creator é trocar este hash.
const SOURCE: GithubSource = {
  owner: "anthropics",
  repo: "skills",
  ref: "c82f95bc9d46711013adb11f692bcd915f559ce0",
  path: `skills/${SKILL_CREATOR_NAME}`,
};

const SKILL_FILE = "SKILL.md";
const REF_FILE = ".claudemar-ref";
const CACHE_DIR = resolve(config.basePath, "tools", SKILL_CREATOR_NAME, SOURCE.ref);
const AGENT_PLUGIN_DIR = join(".claude", SKILL_CREATOR_NAME);

export interface SkillCreatorInstall {
  pluginDir: string;
  skillDir: string;
}

const agentLock = keyedLock();
let cacheReady: Promise<string> | null = null;

async function writeTree(root: string, files: Map<string, ArchiveFile>): Promise<void> {
  for (const [path, file] of files) {
    const target = resolve(root, path);
    if (!target.startsWith(`${root}/`)) throw new Error(`Caminho inválido no skill-creator: "${path}"`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.data, { mode: file.executable ? 0o755 : 0o644 });
  }
}

// O diretório final só aparece por rename, então a presença do SKILL.md indica uma cópia completa.
async function downloadToCache(): Promise<string> {
  if (existsSync(join(CACHE_DIR, SKILL_FILE))) return CACHE_DIR;
  const files = await fetchGithubFiles(SOURCE);
  if (!files.has(SKILL_FILE)) throw new Error(`O ${SKILL_CREATOR_NAME} da Anthropic veio sem ${SKILL_FILE}.`);
  const staging = `${CACHE_DIR}.staging-${randomUUID()}`;
  try {
    await writeTree(staging, files);
    await rm(CACHE_DIR, { recursive: true, force: true });
    await rename(staging, CACHE_DIR);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return CACHE_DIR;
}

function cachedSkillCreator(): Promise<string> {
  cacheReady ??= downloadToCache().catch((err) => {
    cacheReady = null;
    throw new Error(`Não foi possível baixar o ${SKILL_CREATOR_NAME} da Anthropic: ${err instanceof Error ? err.message : String(err)}`);
  });
  return cacheReady;
}

function installedRef(pluginDir: string): string | null {
  try {
    return readFileSync(join(pluginDir, REF_FILE), "utf-8").trim();
  } catch {
    return null;
  }
}

// A cópia fica dentro do agente, fora de .claude/skills: a sessão lê os arquivos sem sair do
// diretório de trabalho e o skill-creator não entra na lista de skills do agente.
export function ensureSkillCreator(agentRoot: string): Promise<SkillCreatorInstall> {
  const pluginDir = resolve(agentRoot, AGENT_PLUGIN_DIR);
  const skillDir = join(pluginDir, "skills", SKILL_CREATOR_NAME);
  return agentLock(agentRoot, async () => {
    if (installedRef(pluginDir) === SOURCE.ref && existsSync(join(skillDir, SKILL_FILE))) return { pluginDir, skillDir };
    const cache = await cachedSkillCreator();
    const staging = `${pluginDir}.staging-${randomUUID()}`;
    try {
      await cp(cache, join(staging, "skills", SKILL_CREATOR_NAME), { recursive: true });
      await mkdir(join(staging, ".claude-plugin"), { recursive: true });
      await writeFile(
        join(staging, ".claude-plugin", "plugin.json"),
        `${JSON.stringify({ name: SKILL_CREATOR_PLUGIN, description: "Skill creator da Anthropic, instalado pelo Claudemar.", version: SOURCE.ref.slice(0, 12) }, null, 2)}\n`,
      );
      await writeFile(join(staging, REF_FILE), `${SOURCE.ref}\n`);
      await rm(pluginDir, { recursive: true, force: true });
      await rename(staging, pluginDir);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return { pluginDir, skillDir };
  });
}
