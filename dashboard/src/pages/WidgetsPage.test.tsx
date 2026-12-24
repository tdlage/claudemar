import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { WidgetsPage } from "./WidgetsPage";
import { api } from "../lib/api";
import type { ConnectorOverview } from "../lib/types";

vi.mock("../lib/api", () => ({ api: { get: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

const beth = { type: "agent", name: "Beth" } as const;
const site = { type: "project", name: "site" } as const;
const writeText = vi.fn<(text: string) => Promise<void>>();
let overview: ConnectorOverview;

beforeEach(() => {
  vi.clearAllMocks();
  writeText.mockResolvedValue();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  overview = {
    mcpUrl: "https://claudemar.test/api/connector/mcp", setupIssue: null, targets: [beth, site], actions: [],
    connections: [{ id: "c1", clientName: "Claude", mayAct: true, canAct: true, autoApprove: true, targets: [beth, { type: "agent", name: "Perdido" }], createdAt: "2026-12-20T12:00:00Z", lastUsedAt: null, expiresAt: "2027-03-20T12:00:00Z" }],
  };
  vi.mocked(api.get).mockImplementation(async () => overview as never);
});

it("copia um pedido por item liberado, sem oferecer pedidos prontos", async () => {
  render(<WidgetsPage />);
  const section = await screen.findByRole("region", { name: "2. Peça o widget" });
  expect(within(section).queryByText("site")).not.toBeInTheDocument();
  expect(within(section).queryByRole("textbox")).not.toBeInTheDocument();
  fireEvent.click(within(section).getByRole("button", { name: "Copiar o pedido de widget de Beth" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
  const prompt = writeText.mock.calls[0][0];
  expect(prompt).toContain('"Pedir no Claude"');
  expect(prompt).toContain('target_name "Beth"');
});

it("sem conexão pede para conectar primeiro e avisa quando o servidor não serve", async () => {
  overview = { ...overview, connections: [], mcpUrl: null, setupIssue: "Este servidor precisa de https." };
  render(<WidgetsPage />);
  expect(await screen.findByText(/Conecte o Claude primeiro/)).toBeInTheDocument();
  expect(screen.getByText("Este servidor precisa de https.")).toBeInTheDocument();
  expect(screen.queryByText("1. Conecte o Claude")).not.toBeInTheDocument();
});

it("editar o acesso descarta itens que o usuário perdeu e recarrega a lista", async () => {
  vi.mocked(api.put).mockResolvedValue({ updated: true });
  render(<WidgetsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Editar o acesso de Claude" }));
  const dialog = screen.getByRole("dialog", { name: "Acesso de Claude" });
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "site" }));
  fireEvent.click(within(dialog).getByRole("radio", { name: "Só acompanhar" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Salvar acesso" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(api.put).toHaveBeenCalledWith("/connector/connections/c1", { canAct: false, autoApprove: false, targets: [beth, site] });
  expect(api.get).toHaveBeenCalledTimes(2);
});

it("conexão pedida só para leitura não oferece agir ao editar", async () => {
  overview = { ...overview, connections: [{ ...overview.connections[0], mayAct: false, canAct: false, autoApprove: false }] };
  render(<WidgetsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Editar o acesso de Claude" }));
  expect(within(screen.getByRole("dialog")).queryByRole("radio")).not.toBeInTheDocument();
});

it("revoga só depois de confirmar", async () => {
  vi.mocked(api.delete).mockResolvedValue({ revoked: true });
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  render(<WidgetsPage />);
  const revoke = await screen.findByRole("button", { name: "Revogar o acesso de Claude" });
  fireEvent.click(revoke);
  expect(api.delete).not.toHaveBeenCalled();
  fireEvent.click(revoke);
  await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/connector/connections/c1"));
  confirm.mockRestore();
});
