import { useSyncExternalStore } from "react";

const eventName = "claudemar:theme";
const storageKey = "claudemar_theme";
const lightScheme = "(prefers-color-scheme: light)";

function storedTheme(): "bridge" | "paper" | null {
  try {
    const value = localStorage.getItem(storageKey);
    return value === "paper" || value === "bridge" ? value : null;
  } catch {
    return null;
  }
}

function readTheme(): "bridge" | "paper" {
  return document.documentElement.dataset.theme === "paper"
    ? "paper"
    : "bridge";
}

function subscribe(listener: () => void) {
  const sync = (event: StorageEvent) => {
    if (event.key === storageKey) {
      applyTheme(event.newValue === "paper" ? "paper" : "bridge");
    }
  };
  // Sem escolha salva, o tema acompanha o sistema operacional (ex.: escuro automático à noite).
  const media = window.matchMedia?.(lightScheme);
  const followSystem = () => {
    if (media && !storedTheme()) applyTheme(media.matches ? "paper" : "bridge");
  };
  window.addEventListener(eventName, listener);
  window.addEventListener("storage", sync);
  media?.addEventListener("change", followSystem);
  return () => {
    window.removeEventListener(eventName, listener);
    window.removeEventListener("storage", sync);
    media?.removeEventListener("change", followSystem);
  };
}

function applyTheme(theme: "bridge" | "paper") {
  document.documentElement.dataset.theme = theme;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", theme === "paper" ? "#faf7f4" : "#15181e");
  window.dispatchEvent(new Event(eventName));
}

export function useTheme() {
  const theme = useSyncExternalStore(
    subscribe,
    readTheme,
    () => "bridge" as const,
  );
  const toggle = () => {
    const next = theme === "bridge" ? "paper" : "bridge";
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      /* Theme still works without storage. */
    }
    applyTheme(next);
  };
  return { theme, toggle };
}
