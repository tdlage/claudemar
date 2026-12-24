import { render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it } from "vitest";
import { AskClaudePage } from "./AskClaudePage";

function open(path: string) {
  const router = createMemoryRouter([{ path: "/connect/request/:type/:name", element: <AskClaudePage /> }], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
}

it("leva a uma conversa no Claude com o pedido ao alvo já começado", () => {
  open("/connect/request/agent/Beth%20vendas");
  const link = new URL(screen.getByRole("link", { name: "Abrir no Claude" }).getAttribute("href")!);
  expect(link.origin + link.pathname).toBe("https://claude.ai/new");
  expect(link.searchParams.get("q")).toContain('agente "Beth vendas", com send_request');
  expect(screen.getByRole("link", { name: "Escrever no Claudemar" })).toHaveAttribute("href", "/agents/Beth%20vendas");
});

it("tipo desconhecido não oferece link", () => {
  open("/connect/request/outro/x");
  expect(screen.queryByRole("link", { name: "Abrir no Claude" })).not.toBeInTheDocument();
});
