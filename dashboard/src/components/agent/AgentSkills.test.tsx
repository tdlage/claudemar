import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { AgentSkills } from "./AgentSkills";
import { api } from "../../lib/api";
import type { AgentSkill, SkillGroup, SkillSourceSession } from "../../lib/types";

vi.mock("../../lib/api", () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), upload: vi.fn(), download: vi.fn() },
  ApiError: class ApiError extends Error {},
}));
const addToast = vi.fn();
vi.mock("../shared/Toast", () => ({ useToast: () => ({ addToast }) }));

function skill(name: string, description: string, groupId: string | null): AgentSkill {
  return { name, description, groupId, whenToUse: "", invocation: "auto", fileCount: 1, totalBytes: 120, updatedAt: "2026-12-01T12:00:00Z" };
}

const marketing: SkillGroup = { id: "g-mkt", name: "Marketing" };
const finance: SkillGroup = { id: "g-fin", name: "Financeiro" };
const sessions: SkillSourceSession[] = [
  { sessionId: "11111111-1111-4111-8111-111111111111", name: "Fechamento de março", runtime: "claude", startedAt: "2026-12-01T12:00:00Z", lastActivityAt: "2026-12-02T12:00:00Z", executions: 4, firstPrompt: "Feche o mês de março com a planilha de vendas." },
];

let skills: AgentSkill[];
let groups: SkillGroup[];

function mockApi() {
  vi.mocked(api.get).mockImplementation(async (path: string) => {
    if (path.endsWith("/skill-sessions")) return { sessions } as never;
    return { skills, groups } as never;
  });
}

function renderTab(onCreationStarted = vi.fn(), onChanged = vi.fn()) {
  render(<AgentSkills agentName="vendas" onChanged={onChanged} onCreationStarted={onCreationStarted} />);
  return { onCreationStarted, onChanged };
}

beforeEach(() => {
  vi.clearAllMocks();
  skills = [
    skill("post-social", "Escreve posts para redes sociais.", marketing.id),
    skill("fluxo-de-caixa", "Projeta o fluxo de caixa do mês.", finance.id),
    skill("resumo-reuniao", "Resume reuniões gravadas.", null),
  ];
  groups = [marketing, finance];
  mockApi();
});

it("lists each skill with name and description inside its group, groups in alphabetical order", async () => {
  renderTab();
  const sections = await screen.findAllByRole("region", { name: /^Grupo / });
  expect(sections.map((section) => section.getAttribute("aria-label"))).toEqual(["Grupo Financeiro", "Grupo Marketing", "Grupo Sem grupo"]);
  expect(within(sections[0]).getByText("fluxo-de-caixa")).toBeInTheDocument();
  expect(within(sections[0]).getByText("Projeta o fluxo de caixa do mês.")).toBeInTheDocument();
  expect(within(sections[1]).getByText("post-social")).toBeInTheDocument();
  expect(within(sections[2]).getByText("Resume reuniões gravadas.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Editar post-social" })).toBeInTheDocument();
});

it("shows a flat list without group headers or selectors while no group exists", async () => {
  groups = [];
  skills = skills.map((item) => ({ ...item, groupId: null }));
  renderTab();
  expect(await screen.findByText("post-social")).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: /^Grupo / })).not.toBeInTheDocument();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
});

it("moves a skill to another group through its selector", async () => {
  vi.mocked(api.put).mockResolvedValue({ groupId: marketing.id } as never);
  renderTab();
  fireEvent.change(await screen.findByRole("combobox", { name: "Grupo de resumo-reuniao" }), { target: { value: marketing.id } });
  expect(api.put).toHaveBeenCalledWith("/agents/vendas/skills/resumo-reuniao/group", { groupId: marketing.id });
  await waitFor(() => expect(within(screen.getByRole("region", { name: "Grupo Marketing" })).getByText("resumo-reuniao")).toBeInTheDocument());
  expect(screen.queryByRole("region", { name: "Grupo Sem grupo" })).not.toBeInTheDocument();
});

it("puts the skill back and warns when the move fails", async () => {
  vi.mocked(api.put).mockRejectedValue(new Error("Grupo não encontrado."));
  renderTab();
  fireEvent.change(await screen.findByRole("combobox", { name: "Grupo de resumo-reuniao" }), { target: { value: marketing.id } });
  await waitFor(() => expect(addToast).toHaveBeenCalledWith("error", "Grupo não encontrado."));
  await waitFor(() => expect(within(screen.getByRole("region", { name: "Grupo Sem grupo" })).getByText("resumo-reuniao")).toBeInTheDocument());
});

it("collapses and expands a group", async () => {
  renderTab();
  const section = await screen.findByRole("region", { name: "Grupo Marketing" });
  const toggle = within(section).getByRole("button", { expanded: true });
  expect(toggle).toHaveTextContent("Marketing");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(within(section).queryByText("post-social")).not.toBeInTheDocument();
  fireEvent.click(toggle);
  expect(within(section).getByText("post-social")).toBeInTheDocument();
});

it("creates a group and reloads the list", async () => {
  vi.mocked(api.post).mockImplementation(async () => {
    groups = [...groups, { id: "g-ops", name: "Operações" }];
    return { id: "g-ops", name: "Operações" } as never;
  });
  renderTab();
  fireEvent.click(await screen.findByRole("button", { name: "Novo grupo" }));
  fireEvent.change(screen.getByPlaceholderText("Marketing"), { target: { value: " Operações " } });
  fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
  await waitFor(() => expect(api.post).toHaveBeenCalledWith("/agents/vendas/skill-groups", { name: "Operações" }));
  expect(await screen.findByRole("region", { name: "Grupo Operações" })).toHaveTextContent("Nenhuma skill neste grupo");
});

it("deleting a group asks first and keeps the skills", async () => {
  vi.mocked(api.delete).mockImplementation(async () => {
    groups = [finance];
    skills = skills.map((item) => (item.groupId === marketing.id ? { ...item, groupId: null } : item));
    return { removed: true } as never;
  });
  renderTab();
  fireEvent.click(await screen.findByRole("button", { name: "Excluir grupo Marketing" }));
  expect(api.delete).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Excluir grupo" }));
  await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/agents/vendas/skill-groups/g-mkt"));
  await waitFor(() => expect(within(screen.getByRole("region", { name: "Grupo Sem grupo" })).getByText("post-social")).toBeInTheDocument());
});

it("starts the skill creator with the description and the chosen session", async () => {
  vi.mocked(api.post).mockResolvedValue({ id: "exec-1" } as never);
  const { onCreationStarted } = renderTab();
  fireEvent.click(await screen.findByRole("button", { name: "Criar skill" }));
  const start = screen.getByRole("button", { name: "Começar" });
  expect(start).toBeDisabled();
  fireEvent.change(screen.getByPlaceholderText(/toda segunda/), { target: { value: " Fechar o mês como na sessão. " } });
  fireEvent.click(await screen.findByRole("radio", { name: /Fechamento de março/ }));
  expect(screen.getByText(/Claude · 4 execuções/)).toBeInTheDocument();
  fireEvent.click(start);
  await waitFor(() => expect(onCreationStarted).toHaveBeenCalledWith("exec-1"));
  expect(api.post).toHaveBeenCalledWith("/executions", {
    targetType: "agent",
    targetName: "vendas",
    prompt: "Fechar o mês como na sessão.",
    permissionMode: "bypassPermissions",
    skillCreation: { sourceSessionId: sessions[0].sessionId },
  });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("starts from the description alone and keeps the modal open when the server refuses", async () => {
  vi.mocked(api.post).mockRejectedValue(new Error("Este agente está com uma execução sua em andamento."));
  const { onCreationStarted } = renderTab();
  fireEvent.click(await screen.findByRole("button", { name: "Criar skill" }));
  fireEvent.change(screen.getByPlaceholderText(/toda segunda/), { target: { value: "Resumir reuniões." } });
  fireEvent.click(screen.getByRole("button", { name: "Começar" }));
  await waitFor(() => expect(addToast).toHaveBeenCalledWith("error", "Este agente está com uma execução sua em andamento."));
  expect(vi.mocked(api.post).mock.calls[0][1]).toMatchObject({ skillCreation: {} });
  expect(onCreationStarted).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "Criar skill" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Começar" })).toBeEnabled();
});

it("renames a skill from the edit dialog", async () => {
  vi.mocked(api.get).mockImplementation(async (path: string) => {
    if (path.endsWith("/skills/post-social")) return { ...skills[0], instructions: "# Post", files: [{ path: "SKILL.md", size: 120 }] } as never;
    return { skills, groups } as never;
  });
  vi.mocked(api.put).mockResolvedValue({} as never);
  const { onChanged } = renderTab();
  fireEvent.click(await screen.findByRole("button", { name: "Editar post-social" }));
  const name = await screen.findByDisplayValue("post-social");
  fireEvent.change(name, { target: { value: "Post Social" } });
  expect(screen.getByRole("button", { name: "Salvar" })).toBeDisabled();
  fireEvent.change(name, { target: { value: "posts-sociais" } });
  fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
  await waitFor(() => expect(api.put).toHaveBeenCalledWith("/agents/vendas/skills/post-social", expect.objectContaining({ name: "posts-sociais", description: "Escreve posts para redes sociais." })));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  expect(addToast).toHaveBeenCalledWith("success", 'Skill "post-social" renomeada para "posts-sociais"');
});

it("downloads a single skill as a .skill file and a group as a .zip", async () => {
  vi.mocked(api.download).mockResolvedValue(undefined);
  renderTab();
  fireEvent.click(await screen.findByRole("button", { name: "Baixar post-social" }));
  expect(api.download).toHaveBeenCalledWith("/agents/vendas/skills/post-social/download", "post-social.skill");
  fireEvent.click(screen.getByRole("button", { name: "Baixar grupo Marketing" }));
  expect(api.download).toHaveBeenCalledWith("/agents/vendas/skill-groups/g-mkt/download", "Marketing.zip");
});

it("disables the download of a group without skills and reports a failed download", async () => {
  groups = [...groups, { id: "g-empty", name: "Vazio" }];
  vi.mocked(api.download).mockRejectedValue(new Error("Skill \"post-social\" não encontrada"));
  renderTab();
  expect(await screen.findByRole("button", { name: "Baixar grupo Vazio" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Baixar post-social" }));
  await waitFor(() => expect(addToast).toHaveBeenCalledWith("error", 'Skill "post-social" não encontrada'));
});

it("tells which group an imported file recreated", async () => {
  vi.mocked(api.upload).mockResolvedValue({ installed: ["post-social", "fluxo-de-caixa"], group: "Marketing" } as never);
  renderTab();
  fireEvent.click(await screen.findByRole("button", { name: "Instalar skill" }));
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File(["zip"], "Marketing.zip", { type: "application/zip" });
  fireEvent.change(input, { target: { files: [file] } });
  fireEvent.click(screen.getByRole("button", { name: "Instalar" }));
  await waitFor(() => expect(addToast).toHaveBeenCalledWith("success", '2 skills instaladas no grupo "Marketing"'));
  expect(api.upload).toHaveBeenCalledWith("/agents/vendas/skills-import/upload", file);
});
