import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, resolve } from "node:path";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { settingsManager } from "../settings-manager.js";
import { obscuraBinDir } from "./installer.js";

// O Obscura não varre as fontes do sistema sozinho; sem elas, screenshots e PDFs perdem os
// glifos que as fontes embutidas não cobrem (CJK, por exemplo).
function systemFontDirs(): string[] {
  const home = homedir();
  const candidates = process.platform === "darwin"
    ? ["/System/Library/Fonts", "/Library/Fonts", resolve(home, "Library/Fonts")]
    : ["/usr/share/fonts", "/usr/local/share/fonts", resolve(home, ".local/share/fonts"), resolve(home, ".fonts")];
  return candidates.filter((dir) => existsSync(dir));
}

export function obscuraMcpArgs(stealth: boolean, fontDirs: string[]): string[] {
  const args = ["mcp"];
  if (stealth) args.push("--stealth");
  for (const dir of fontDirs) args.push("--font-dir", dir);
  return args;
}

// Um processo stdio por sessão: o navegador começa limpo e nada é compartilhado entre alvos.
export function obscuraMcpServer(): McpServerConfig | null {
  const binDir = obscuraBinDir();
  if (!binDir) return null;
  return {
    type: "stdio",
    command: resolve(binDir, "obscura"),
    args: obscuraMcpArgs(settingsManager.getObscuraStealth(), systemFontDirs()),
  };
}

export function prependObscuraToPath(env: Record<string, string | undefined>): void {
  const binDir = obscuraBinDir();
  if (!binDir) return;
  env.PATH = env.PATH ? `${binDir}${delimiter}${env.PATH}` : binDir;
}

function obscuraSystemAppend(stealth: boolean): string {
  const parts = [
    "Você tem um navegador headless (Obscura) que executa JavaScript de verdade. Use as tools mcp__obscura__* quando a página depender de JavaScript, login, formulários, cliques, screenshots ou PDF: browser_navigate abre a URL e as demais (browser_snapshot, browser_markdown, browser_click, browser_fill_form, browser_evaluate, browser_screenshot, browser_pdf...) agem sobre a página aberta. O navegador começa limpo em cada sessão.",
    "Para coleta em lote, o CLI `obscura` está no PATH: `obscura fetch <url> --dump markdown` (ou text, links, html; `--eval '<js>'` devolve o resultado de uma expressão) e `obscura scrape <url> <url>... --eval '<js>' --format json`.",
  ];
  if (stealth) parts.push("O modo stealth está ativo: as tools já o usam; no CLI, passe `--stealth`.");
  parts.push("Endereços locais e de rede privada são bloqueados pelo navegador.");
  return parts.join(" ");
}

export function sessionObscuraAppend(): string | null {
  return obscuraBinDir() ? obscuraSystemAppend(settingsManager.getObscuraStealth()) : null;
}
