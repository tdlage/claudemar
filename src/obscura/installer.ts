import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { config } from "../config.js";

const execFileAsync = promisify(execFile);

export const OBSCURA_VERSION = "0.2.7";
const RELEASE_URL = `https://github.com/h4ckf0r0day/obscura/releases/download/v${OBSCURA_VERSION}`;

interface ReleaseAsset {
  file: string;
  sha256: string;
}

// Build com renderização e stealth: o stealth só liga com --stealth, então atende aos dois modos.
// Os checksums fixados impedem que um asset trocado no release seja instalado.
const RELEASE_ASSETS: Record<string, ReleaseAsset> = {
  "linux-x64": { file: "obscura-x86_64-linux-stealth.tar.gz", sha256: "1d6514beacef9fe75671f4bf7a66d3a7bceef9bde39f8156d1ca4a701eb1e216" },
  "linux-arm64": { file: "obscura-aarch64-linux-stealth.tar.gz", sha256: "f51167d7ae98be6c6327d3e7e015e74430e190ea6846589e3c131e10641a52b7" },
  "darwin-x64": { file: "obscura-x86_64-macos-stealth.tar.gz", sha256: "62bd094388a1f97480fd06be349299e721a3488c216c86a2fce9367310594ec3" },
  "darwin-arm64": { file: "obscura-aarch64-macos-stealth.tar.gz", sha256: "3b05ebcd4755a325be224992fad6a038d86f7e5ab483e4c781f14de06cab973f" },
};

const BINARIES = ["obscura", "obscura-worker"];
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const VERIFY_TIMEOUT_MS = 30 * 1000;
const RETRY_DELAY_MS = 15 * 60 * 1000;

const PLATFORM = `${process.platform}-${process.arch}`;
const TOOLS_DIR = resolve(config.basePath, "tools", "obscura");
const INSTALL_DIR = resolve(TOOLS_DIR, OBSCURA_VERSION);

export type ObscuraState = "unsupported" | "missing" | "installing" | "ready" | "error";

export interface ObscuraInstallStatus {
  state: ObscuraState;
  version: string;
  platform: string;
  error: string | null;
  nextRetryAt: number | null;
}

// O diretório final só aparece por rename depois do checksum e do --version, então a presença dos
// binários basta — inclusive nos processos headless (agendamentos), que nunca instalam.
export function obscuraBinDir(): string | null {
  return BINARIES.every((name) => existsSync(resolve(INSTALL_DIR, name))) ? INSTALL_DIR : null;
}

async function downloadVerified(url: string, destination: string, sha256: string): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok || !response.body) throw new Error(`download falhou (HTTP ${response.status})`);
  const hash = createHash("sha256");
  const hasher = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(response.body, hasher, createWriteStream(destination));
  const digest = hash.digest("hex");
  if (digest !== sha256) throw new Error(`checksum SHA-256 não confere (esperado ${sha256}, recebido ${digest})`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

class ObscuraInstaller extends EventEmitter<{ installed: [] }> {
  private running: Promise<void> | null = null;
  private lastError: string | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private nextRetryAt: number | null = null;

  status(): ObscuraInstallStatus {
    return { state: this.state(), version: OBSCURA_VERSION, platform: PLATFORM, error: this.lastError, nextRetryAt: this.nextRetryAt };
  }

  private state(): ObscuraState {
    if (this.running) return "installing";
    if (obscuraBinDir()) return "ready";
    if (!RELEASE_ASSETS[PLATFORM]) return "unsupported";
    return this.lastError ? "error" : "missing";
  }

  ensureInstalled(): Promise<void> {
    const asset = RELEASE_ASSETS[PLATFORM];
    if (this.running) return this.running;
    if (!asset || obscuraBinDir()) return Promise.resolve();
    this.running = this.install(asset).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async install(asset: ReleaseAsset): Promise<void> {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.nextRetryAt = null;
    const staging = resolve(TOOLS_DIR, `.staging-${randomUUID()}`);
    try {
      console.log(`[obscura] Instalando v${OBSCURA_VERSION} (${asset.file})...`);
      const extracted = resolve(staging, "bin");
      await mkdir(extracted, { recursive: true });
      const archive = resolve(staging, asset.file);
      await downloadVerified(`${RELEASE_URL}/${asset.file}`, archive, asset.sha256);
      await execFileAsync("tar", ["-xzf", archive, "-C", extracted]);
      for (const name of BINARIES) {
        const binary = resolve(extracted, name);
        if (!existsSync(binary)) throw new Error(`o pacote não contém ${name}`);
        await chmod(binary, 0o755);
      }
      const { stdout } = await execFileAsync(resolve(extracted, "obscura"), ["--version"], { timeout: VERIFY_TIMEOUT_MS });
      if (stdout.trim() !== `obscura ${OBSCURA_VERSION}`) throw new Error(`versão inesperada do binário: ${stdout.trim()}`);
      await rm(INSTALL_DIR, { recursive: true, force: true });
      await rename(extracted, INSTALL_DIR);
      this.lastError = null;
      await this.removeOtherVersions();
      console.log(`[obscura] v${OBSCURA_VERSION} instalado em ${INSTALL_DIR}`);
      this.emit("installed");
    } catch (err) {
      this.lastError = errorMessage(err);
      console.error(`[obscura] Instalação falhou: ${this.lastError}`);
      this.nextRetryAt = Date.now() + RETRY_DELAY_MS;
      this.retryTimer = setTimeout(() => void this.ensureInstalled(), RETRY_DELAY_MS);
      this.retryTimer.unref();
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  private async removeOtherVersions(): Promise<void> {
    const entries = await readdir(TOOLS_DIR);
    await Promise.all(
      entries
        .filter((name) => name !== OBSCURA_VERSION)
        .map((name) => rm(resolve(TOOLS_DIR, name), { recursive: true, force: true })),
    );
  }
}

export const obscuraInstaller = new ObscuraInstaller();
