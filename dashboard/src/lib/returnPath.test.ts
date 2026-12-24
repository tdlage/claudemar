import { describe, expect, it } from "vitest";
import { loginPath, safeReturnPath } from "./returnPath";

describe("retorno depois do login", () => {
  it("preserva a página pedida, com a consulta", () => {
    const login = loginPath({ pathname: "/connect/claude", search: "?request=abc" });
    expect(login).toBe("/login?next=%2Fconnect%2Fclaude%3Frequest%3Dabc");
    expect(safeReturnPath(new URL(login, "https://x.test").searchParams.get("next"))).toBe("/connect/claude?request=abc");
    expect(loginPath({ pathname: "/", search: "" })).toBe("/login");
  });

  it.each([null, "", "widgets", "https://evil.test/a", "//evil.test/a", "/\\evil.test/a", "/\t/evil.test/a", "/.//evil.test/a", "//", "javascript:alert(1)", "/login", "/login?next=/a"])(
    "recusa %j",
    (raw) => expect(safeReturnPath(raw)).toBeNull(),
  );
});
