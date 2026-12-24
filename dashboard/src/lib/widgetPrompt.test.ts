import { expect, it } from "vitest";
import { widgetPrompt } from "./widgetPrompt";

const target = { type: "agent", name: 'Beth "vendas"' } as const;

it("fixa o alvo e só responde perguntas quando a conexão permite", () => {
  const readOnly = widgetPrompt({ target, canAct: false });
  expect(readOnly).toContain('target_status (target_type "agent", target_name "Beth \\"vendas\\"")');
  expect(readOnly).not.toContain("answer_question");
  expect(widgetPrompt({ target, canAct: true })).toContain("answer_question");
});

it("leva os pedidos a uma conversa no Claude só quando a conexão permite agir", () => {
  const prompt = widgetPrompt({ target, canAct: true });
  expect(prompt).toContain('"Pedir no Claude"');
  expect(widgetPrompt({ target, canAct: false })).not.toContain("request_url");
  expect(prompt).not.toContain("send_request");
  expect(prompt).toContain('"Pedir no Claude" é obrigatório nos dois tamanhos');
  expect(widgetPrompt({ target, canAct: false })).not.toContain("Pedir no Claude");
});
