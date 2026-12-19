const TOKENS = ["bg", "surface", "alt", "text", "muted", "border", "rail", "brand", "success", "warning", "danger", "info"] as const;

export type ThemeTokens = Record<(typeof TOKENS)[number], string> & { fontMono: string };

// Editor e terminal desenham em canvas e não leem variáveis CSS: recebem os valores já resolvidos do tema ativo.
export function readThemeTokens(): ThemeTokens {
  const style = getComputedStyle(document.documentElement);
  const tokens = Object.fromEntries(TOKENS.map((name) => [name, style.getPropertyValue(`--dt-${name}`).trim()]));
  return { ...tokens, fontMono: style.getPropertyValue("--dt-font-mono").trim() } as ThemeTokens;
}

export function withAlpha(hex: string, alpha: number): string {
  return `${hex}${Math.round(alpha * 255).toString(16).padStart(2, "0")}`;
}

export function whenMonoFontReady(tokens: ThemeTokens): Promise<unknown> {
  return document.fonts.load(`12px ${tokens.fontMono}`);
}
