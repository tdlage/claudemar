import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { keyedLock } from "../keyed-lock.js";

export interface SkillGroup {
  id: string;
  name: string;
}

export interface SkillGroupState {
  groups: SkillGroup[];
  assignments: Record<string, string>;
}

export class SkillGroupError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const MAX_GROUP_NAME_LENGTH = 60;
const MAX_GROUPS = 100;
const lock = keyedLock();

function groupsFile(agentRoot: string): string {
  return resolve(agentRoot, ".claude", "skill-groups.json");
}

function parseState(raw: unknown): SkillGroupState {
  const data = raw && typeof raw === "object" ? (raw as { groups?: unknown; assignments?: unknown }) : {};
  const groups: SkillGroup[] = [];
  for (const item of Array.isArray(data.groups) ? data.groups : []) {
    const group = item as { id?: unknown; name?: unknown };
    if (typeof group?.id === "string" && typeof group.name === "string" && !groups.some((g) => g.id === group.id)) {
      groups.push({ id: group.id, name: group.name });
    }
  }
  const assignments: Record<string, string> = {};
  if (data.assignments && typeof data.assignments === "object") {
    for (const [skill, groupId] of Object.entries(data.assignments as Record<string, unknown>)) {
      if (typeof groupId === "string" && groups.some((g) => g.id === groupId)) assignments[skill] = groupId;
    }
  }
  return { groups, assignments };
}

export function readSkillGroups(agentRoot: string): SkillGroupState {
  const path = groupsFile(agentRoot);
  if (!existsSync(path)) return { groups: [], assignments: {} };
  try {
    return parseState(JSON.parse(readFileSync(path, "utf-8")));
  } catch {
    return { groups: [], assignments: {} };
  }
}

async function mutate<T>(agentRoot: string, change: (state: SkillGroupState) => T): Promise<T> {
  return lock(agentRoot, async () => {
    const state = readSkillGroups(agentRoot);
    const result = change(state);
    const path = groupsFile(agentRoot);
    await mkdir(dirname(path), { recursive: true });
    const staging = `${path}.${randomUUID()}.tmp`;
    await writeFile(staging, `${JSON.stringify(state, null, 2)}\n`);
    await rename(staging, path);
    return result;
  });
}

function validName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!name) throw new SkillGroupError(400, "Informe o nome do grupo.");
  if (name.length > MAX_GROUP_NAME_LENGTH) throw new SkillGroupError(400, `O nome do grupo pode ter até ${MAX_GROUP_NAME_LENGTH} caracteres.`);
  return name;
}

function groupNamed(state: SkillGroupState, name: string): SkillGroup | undefined {
  const key = name.toLocaleLowerCase("pt-BR");
  return state.groups.find((g) => g.name.toLocaleLowerCase("pt-BR") === key);
}

function cleanName(state: SkillGroupState, raw: unknown, ignoreId?: string): string {
  const name = validName(raw);
  const existing = groupNamed(state, name);
  if (existing && existing.id !== ignoreId) throw new SkillGroupError(409, `Já existe um grupo chamado "${name}".`);
  return name;
}

function addGroup(state: SkillGroupState, name: string): SkillGroup {
  if (state.groups.length >= MAX_GROUPS) throw new SkillGroupError(400, `Limite de ${MAX_GROUPS} grupos atingido.`);
  const group = { id: randomUUID(), name };
  state.groups.push(group);
  return group;
}

function findGroup(state: SkillGroupState, id: string): SkillGroup {
  const group = state.groups.find((g) => g.id === id);
  if (!group) throw new SkillGroupError(404, "Grupo não encontrado.");
  return group;
}

export function createSkillGroup(agentRoot: string, rawName: unknown): Promise<SkillGroup> {
  return mutate(agentRoot, (state) => addGroup(state, cleanName(state, rawName)));
}

// Usado na importação de um grupo exportado: reaproveita o grupo de mesmo nome ou cria um.
export function groupSkillsUnder(agentRoot: string, rawName: unknown, skills: string[]): Promise<SkillGroup> {
  return mutate(agentRoot, (state) => {
    const name = validName(rawName);
    const group = groupNamed(state, name) ?? addGroup(state, name);
    for (const skill of skills) state.assignments[skill] = group.id;
    return { ...group };
  });
}

export function renameSkillGroup(agentRoot: string, id: string, rawName: unknown): Promise<SkillGroup> {
  return mutate(agentRoot, (state) => {
    const group = findGroup(state, id);
    group.name = cleanName(state, rawName, id);
    return { ...group };
  });
}

export function removeSkillGroup(agentRoot: string, id: string): Promise<void> {
  return mutate(agentRoot, (state) => {
    findGroup(state, id);
    state.groups = state.groups.filter((g) => g.id !== id);
    for (const [skill, groupId] of Object.entries(state.assignments)) {
      if (groupId === id) delete state.assignments[skill];
    }
  });
}

export function assignSkillGroup(agentRoot: string, skill: string, groupId: string | null): Promise<void> {
  return mutate(agentRoot, (state) => {
    if (groupId === null) delete state.assignments[skill];
    else state.assignments[skill] = findGroup(state, groupId).id;
  });
}

export async function pruneSkillGroups(agentRoot: string, existingSkills: string[]): Promise<void> {
  const existing = new Set(existingSkills);
  const stale = (state: SkillGroupState) => Object.keys(state.assignments).filter((skill) => !existing.has(skill));
  if (stale(readSkillGroups(agentRoot)).length === 0) return;
  await mutate(agentRoot, (state) => {
    for (const skill of stale(state)) delete state.assignments[skill];
  });
}

export async function forgetSkillGroup(agentRoot: string, skill: string): Promise<void> {
  if (!(skill in readSkillGroups(agentRoot).assignments)) return;
  await mutate(agentRoot, (state) => {
    delete state.assignments[skill];
  });
}

export async function moveSkillGroupAssignment(agentRoot: string, from: string, to: string): Promise<void> {
  if (!(from in readSkillGroups(agentRoot).assignments)) return;
  await mutate(agentRoot, (state) => {
    const groupId = state.assignments[from];
    delete state.assignments[from];
    if (groupId) state.assignments[to] = groupId;
  });
}
