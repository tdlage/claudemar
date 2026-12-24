import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectClaudePage } from "./ConnectClaudePage";
import type { ConnectorAuthorization } from "../lib/types";

const authorization: ConnectorAuthorization = {
  clientName: "Claude", redirectHost: "claude.ai", identity: "Ana", admin: false, mayAct: true, passkeyRequired: false,
  targets: [{ type: "agent", name: "Beth" }, { type: "project", name: "site" }],
};
vi.mock("../lib/passkey", () => ({ isPasskeySupported: () => true, passkeyAssertion: async () => ({ challenge: "desafio", response: { id: "chave" } }) }));

const fetchMock = vi.fn<typeof fetch>();
const assign = vi.fn();

function reply(body: unknown, status = 200) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
}

function open(url = "/connect/claude?request=abc") {
  render(<MemoryRouter initialEntries={[url]}><ConnectClaudePage /></MemoryRouter>);
}

beforeEach(() => {
  fetchMock.mockReset();
  assign.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("location", { pathname: "/connect/claude", search: "?request=abc", origin: "https://claudemar.test", assign });
});
afterEach(() => vi.unstubAllGlobals());

it("começa sem nada marcado e em só acompanhar, e envia apenas o que foi escolhido", async () => {
  reply(authorization);
  open();
  const allow = await screen.findByRole("button", { name: "Permitir acesso" });
  expect(allow).toBeDisabled();
  expect(screen.getByText("Ana")).toBeInTheDocument();
  expect(screen.getByRole("radio", { name: "Só acompanhar" })).toBeChecked();
  for (const box of screen.getAllByRole("checkbox")) expect(box).not.toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", { name: "Beth" }));
  expect(screen.queryByRole("checkbox", { name: "Executar sem pedir aprovação" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("radio", { name: "Acompanhar e agir" }));
  expect(screen.getByRole("checkbox", { name: "Executar sem pedir aprovação" })).not.toBeChecked();
  reply({ redirectUrl: "https://claude.ai/api/mcp/auth_callback?code=1" });
  fireEvent.click(allow);
  await waitFor(() => expect(assign).toHaveBeenCalledWith("https://claude.ai/api/mcp/auth_callback?code=1"));
  const [path, options] = fetchMock.mock.calls[1];
  expect(path).toBe("/api/connector/authorizations/abc/approve");
  expect(JSON.parse(String(options?.body))).toEqual({ canAct: true, autoApprove: false, targets: [{ type: "agent", name: "Beth" }] });
});

it("administrador com passkey confirma com ela ao aprovar", async () => {
  reply({ ...authorization, identity: "Administrador", admin: true, passkeyRequired: true });
  open();
  fireEvent.click(await screen.findByRole("checkbox", { name: "Beth" }));
  reply({ redirectUrl: "https://claude.ai/api/mcp/auth_callback?code=1" });
  fireEvent.click(screen.getByRole("button", { name: "Permitir acesso" }));
  await waitFor(() => expect(assign).toHaveBeenCalled());
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({ method: "passkey", challenge: "desafio", response: { id: "chave" } });
});

it("recusar devolve ao Claude sem liberar nada", async () => {
  reply(authorization);
  open();
  reply({ redirectUrl: "https://claude.ai/api/mcp/auth_callback?error=access_denied" });
  fireEvent.click(await screen.findByRole("button", { name: "Recusar" }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith("https://claude.ai/api/mcp/auth_callback?error=access_denied"));
  expect(fetchMock.mock.calls[1][0]).toBe("/api/connector/authorizations/abc/deny");
});

it("explica pedido vencido e link sem pedido", async () => {
  reply({ error: "x" }, 404);
  open();
  expect(await screen.findByRole("alert")).toHaveTextContent("expirou ou já foi usado");
  expect(screen.queryByRole("button", { name: "Permitir acesso" })).not.toBeInTheDocument();
});

it("usuário sem agentes nem projetos só pode recusar", async () => {
  reply({ ...authorization, targets: [] });
  open();
  expect(await screen.findByText(/ainda não tem agentes ou projetos/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Permitir acesso" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Recusar" })).toBeEnabled();
});
