import assert from "node:assert/strict";
import { after, test } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Server } from "node:http";
import archiver from "archiver";
import express, { Router } from "express";

const output = resolve(import.meta.dirname, "../../.output/agent-skill-groups");
mkdirSync(output, { recursive: true });
const data = mkdtempSync(resolve(output, "data-"));
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.ALLOWED_CHAT_ID = "1";
process.env.CLAUDEMAR_DATA = data;

const { registerAgentSkillRoutes } = await import("../src/server/routes/agent-skills.js");
const { isZip, readZip } = await import("../src/agents/skill-archive.js");
const agentRoot = resolve(data, "agents/helper");
const skillsDir = resolve(agentRoot, ".claude/skills");

function writeSkill(name: string, description: string): void {
  mkdirSync(resolve(skillsDir, name), { recursive: true });
  writeFileSync(resolve(skillsDir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
}

writeSkill("relatorio-semanal", "Gera o relatório semanal de vendas.");
writeSkill("post-linkedin", "Escreve posts para o LinkedIn.");

const router = Router();
registerAgentSkillRoutes(router);
const app = express();
app.use(express.json());
app.use(router);
const server = await new Promise<Server>((done) => {
  const listening = app.listen(0, "127.0.0.1", () => done(listening));
});
const address = server.address();
assert.ok(address && typeof address !== "string");
const url = `http://127.0.0.1:${address.port}`;

after(() => {
  server.close();
  rmSync(data, { recursive: true, force: true });
});

interface Overview {
  skills: { name: string; groupId: string | null; description: string }[];
  groups: { id: string; name: string }[];
}

async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}

const overview = async () => (await call<Overview>("GET", "/helper/skills")).body;
const groupOf = async (skill: string) => (await overview()).skills.find((item) => item.name === skill)?.groupId;

test("skills start ungrouped and list their name and description", async () => {
  const { skills, groups } = await overview();
  assert.deepEqual(groups, []);
  assert.deepEqual(skills.map(({ name, groupId, description }) => ({ name, groupId, description })), [
    { name: "post-linkedin", groupId: null, description: "Escreve posts para o LinkedIn." },
    { name: "relatorio-semanal", groupId: null, description: "Gera o relatório semanal de vendas." },
  ]);
});

test("groups are created, renamed and reject duplicate or empty names", async () => {
  const created = await call<{ id: string; name: string }>("POST", "/helper/skill-groups", { name: "  Marketing  " });
  assert.equal(created.status, 201);
  assert.equal(created.body.name, "Marketing");
  assert.equal((await call("POST", "/helper/skill-groups", { name: "marketing" })).status, 409);
  assert.equal((await call("POST", "/helper/skill-groups", { name: "   " })).status, 400);
  assert.equal((await call("POST", "/helper/skill-groups", { name: "x".repeat(61) })).status, 400);

  const finance = await call<{ id: string }>("POST", "/helper/skill-groups", { name: "Financeiro" });
  assert.equal((await call("PUT", `/helper/skill-groups/${finance.body.id}`, { name: "Marketing" })).status, 409);
  const renamed = await call<{ name: string }>("PUT", `/helper/skill-groups/${finance.body.id}`, { name: "Finanças" });
  assert.equal(renamed.body.name, "Finanças");
  assert.equal((await call("PUT", "/helper/skill-groups/unknown", { name: "Outro" })).status, 404);
  assert.deepEqual((await overview()).groups.map((group) => group.name), ["Marketing", "Finanças"]);
});

test("a skill moves between groups and back to no group", async () => {
  const [marketing, finance] = (await overview()).groups;
  assert.equal((await call("PUT", "/helper/skills/post-linkedin/group", { groupId: marketing.id })).status, 200);
  assert.equal(await groupOf("post-linkedin"), marketing.id);
  await call("PUT", "/helper/skills/post-linkedin/group", { groupId: finance.id });
  assert.equal(await groupOf("post-linkedin"), finance.id);
  await call("PUT", "/helper/skills/post-linkedin/group", { groupId: null });
  assert.equal(await groupOf("post-linkedin"), null);

  assert.equal((await call("PUT", "/helper/skills/post-linkedin/group", { groupId: "unknown" })).status, 404);
  assert.equal((await call("PUT", "/helper/skills/missing/group", { groupId: marketing.id })).status, 404);
  assert.equal((await call("PUT", "/helper/skills/post-linkedin/group", {})).status, 400);
});

test("grouping never touches the skill files the runtimes load", async () => {
  const before = readFileSync(resolve(skillsDir, "post-linkedin/SKILL.md"), "utf-8");
  const [marketing] = (await overview()).groups;
  await call("PUT", "/helper/skills/post-linkedin/group", { groupId: marketing.id });
  assert.equal(readFileSync(resolve(skillsDir, "post-linkedin/SKILL.md"), "utf-8"), before);
});

test("renaming a skill moves its folder, frontmatter, Codex link and group", async () => {
  const [marketing] = (await overview()).groups;
  const detail = await call<{ description: string; whenToUse: string; invocation: string; instructions: string }>("GET", "/helper/skills/post-linkedin");
  const renamed = await call<{ name: string; groupId: string }>("PUT", "/helper/skills/post-linkedin", { ...detail.body, name: "post-social" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.name, "post-social");
  assert.equal(renamed.body.groupId, marketing.id);
  assert.equal(existsSync(resolve(skillsDir, "post-linkedin")), false);
  assert.match(readFileSync(resolve(skillsDir, "post-social/SKILL.md"), "utf-8"), /^---\nname: post-social\n/);
  assert.equal(readlinkSync(resolve(agentRoot, ".agents/skills/post-social")), "../../.claude/skills/post-social");
  assert.equal(existsSync(resolve(agentRoot, ".agents/skills/post-linkedin")), false);

  assert.equal((await call("PUT", "/helper/skills/post-social", { ...detail.body, name: "relatorio-semanal" })).status, 409);
  assert.equal((await call("PUT", "/helper/skills/post-social", { ...detail.body, name: "Nome Inválido" })).status, 400);
  assert.equal(existsSync(resolve(skillsDir, "post-social/SKILL.md")), true);
});

test("editing without a new name keeps the skill where it is", async () => {
  const detail = await call<{ description: string; whenToUse: string; invocation: string; instructions: string }>("GET", "/helper/skills/post-social");
  const saved = await call<{ name: string; description: string }>("PUT", "/helper/skills/post-social", { ...detail.body, description: "Escreve posts para redes sociais." });
  assert.equal(saved.body.name, "post-social");
  assert.equal(saved.body.description, "Escreve posts para redes sociais.");
});

test("deleting a group returns its skills to no group without deleting them", async () => {
  const [marketing] = (await overview()).groups;
  assert.equal((await call("DELETE", `/helper/skill-groups/${marketing.id}`)).status, 200);
  const after = await overview();
  assert.deepEqual(after.groups.map((group) => group.name), ["Finanças"]);
  assert.equal(after.skills.find((skill) => skill.name === "post-social")?.groupId, null);
  assert.equal(existsSync(resolve(skillsDir, "post-social/SKILL.md")), true);
});

test("a removed skill frees its group, even when deleted straight from disk", async () => {
  const [finance] = (await overview()).groups;
  await call("PUT", "/helper/skills/post-social/group", { groupId: finance.id });
  await call("PUT", "/helper/skills/relatorio-semanal/group", { groupId: finance.id });
  assert.equal((await call("DELETE", "/helper/skills/post-social")).status, 200);
  rmSync(resolve(skillsDir, "relatorio-semanal"), { recursive: true });
  assert.deepEqual((await overview()).skills, []);

  writeSkill("post-social", "Recriada.");
  writeSkill("relatorio-semanal", "Recriada.");
  assert.equal(await groupOf("post-social"), null);
  assert.equal(await groupOf("relatorio-semanal"), null);
});

async function download(path: string): Promise<{ status: number; filename: string; body: Buffer }> {
  const response = await fetch(`${url}${path}`);
  const disposition = response.headers.get("content-disposition") ?? "";
  const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1] ?? "";
  return { status: response.status, filename: decodeURIComponent(encoded), body: Buffer.from(await response.arrayBuffer()) };
}

async function upload(agent: string, body: Buffer, replace = false): Promise<{ status: number; body: { installed: string[]; group: string | null; error?: string } }> {
  const response = await fetch(`${url}/${agent}/skills-import/upload${replace ? "?replace=1" : ""}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(body),
  });
  return { status: response.status, body: await response.json() };
}

test("a downloaded skill installs on another agent with its files and permissions", async () => {
  mkdirSync(resolve(data, "agents/colega"), { recursive: true });
  mkdirSync(resolve(skillsDir, "post-social/scripts"), { recursive: true });
  writeFileSync(resolve(skillsDir, "post-social/scripts/publicar.sh"), "#!/bin/sh\necho publicado\n");
  chmodSync(resolve(skillsDir, "post-social/scripts/publicar.sh"), 0o755);

  const exported = await download("/helper/skills/post-social/download");
  assert.equal(exported.status, 200);
  assert.equal(exported.filename, "post-social.skill");
  assert.equal(isZip(exported.body), true);
  assert.deepEqual([...(await readZip(exported.body)).keys()].sort(), ["post-social/SKILL.md", "post-social/scripts/publicar.sh"]);

  const imported = await upload("colega", exported.body);
  assert.equal(imported.status, 201);
  assert.deepEqual(imported.body, { installed: ["post-social"], group: null });
  const script = resolve(data, "agents/colega/.claude/skills/post-social/scripts/publicar.sh");
  assert.equal(readFileSync(script, "utf-8"), "#!/bin/sh\necho publicado\n");
  assert.equal(statSync(script).mode & 0o111, 0o111);
  assert.equal((await download("/helper/skills/missing/download")).status, 404);
});

test("a downloaded group recreates the group and its skills on another agent", async () => {
  const finance = (await overview()).groups.find((group) => group.name === "Finanças")!;
  await call("PUT", "/helper/skills/post-social/group", { groupId: finance.id });
  await call("PUT", "/helper/skills/relatorio-semanal/group", { groupId: finance.id });

  const exported = await download(`/helper/skill-groups/${finance.id}/download`);
  assert.equal(exported.status, 200);
  assert.equal(exported.filename, "Finanças.zip");
  const files = await readZip(exported.body);
  assert.deepEqual(JSON.parse(files.get("claudemar-skill-group.json")!.data.toString("utf-8")), { group: "Finanças" });
  assert.ok(files.has("post-social/SKILL.md") && files.has("relatorio-semanal/SKILL.md"));

  assert.equal((await upload("colega", exported.body)).status, 409);
  const imported = await upload("colega", exported.body, true);
  assert.deepEqual(imported.body, { installed: ["post-social", "relatorio-semanal"], group: "Finanças" });
  const colleague = (await call<Overview>("GET", "/colega/skills")).body;
  assert.deepEqual(colleague.groups.map((group) => group.name), ["Finanças"]);
  assert.deepEqual(colleague.skills.map((skill) => skill.groupId), [colleague.groups[0].id, colleague.groups[0].id]);

  await upload("colega", exported.body, true);
  assert.equal((await call<Overview>("GET", "/colega/skills")).body.groups.length, 1);
});

test("an empty or unknown group has nothing to download", async () => {
  const empty = await call<{ id: string }>("POST", "/helper/skill-groups", { name: "Vazio" });
  const response = await call<{ error: string }>("GET", `/helper/skill-groups/${empty.body.id}/download`);
  assert.equal(response.status, 400);
  assert.match(response.body.error, /não tem skills para baixar/);
  assert.equal((await call("GET", "/helper/skill-groups/unknown/download")).status, 404);
});

async function zipOf(entries: Record<string, string>): Promise<Buffer> {
  const archive = archiver("zip");
  const chunks: Buffer[] = [];
  archive.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((finish, fail) => {
    archive.on("end", finish);
    archive.on("error", fail);
  });
  for (const [name, content] of Object.entries(entries)) archive.append(content, { name });
  await archive.finalize();
  await done;
  return Buffer.concat(chunks);
}

test("a group file with an unusable manifest still installs its skills, ungrouped", async () => {
  mkdirSync(resolve(data, "agents/terceiro"), { recursive: true });
  const skillMd = (name: string) => `---\nname: ${name}\ndescription: Skill ${name}.\n---\n\n# ${name}\n`;

  const tooLong = await upload("terceiro", await zipOf({
    "claudemar-skill-group.json": JSON.stringify({ group: "x".repeat(61) }),
    "resumo-a/SKILL.md": skillMd("resumo-a"),
  }));
  assert.deepEqual(tooLong.body, { installed: ["resumo-a"], group: null });

  const broken = await upload("terceiro", await zipOf({
    "claudemar-skill-group.json": "{ não é json",
    "resumo-b/SKILL.md": skillMd("resumo-b"),
  }));
  assert.deepEqual(broken.body, { installed: ["resumo-b"], group: null });

  const third = (await call<Overview>("GET", "/terceiro/skills")).body;
  assert.deepEqual(third.groups, []);
  assert.deepEqual(third.skills.map((skill) => [skill.name, skill.groupId]), [["resumo-a", null], ["resumo-b", null]]);
});
