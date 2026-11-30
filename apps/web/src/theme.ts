/**
 * Manual Light/Dark theme control. The application is light by default and
 * never follows `prefers-color-scheme` automatically; the user's explicit
 * choice is persisted in localStorage and applied to the document root.
 */

export type ProodTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "prood-theme";
export const DEFAULT_THEME: ProodTheme = "light";

export function isProodTheme(value: unknown): value is ProodTheme {
  return value === "light" || value === "dark";
}

export function getStoredTheme(): ProodTheme | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    return isProodTheme(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function getTheme(): ProodTheme {
  if (typeof document !== "undefined") {
    const applied = document.documentElement?.dataset?.theme;
    if (isProodTheme(applied)) return applied;
  }
  return getStoredTheme() ?? DEFAULT_THEME;
}

export function applyTheme(theme: ProodTheme): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  document.documentElement.dataset.theme = theme;
}

export function applyStoredTheme(): ProodTheme {
  const theme = getStoredTheme() ?? DEFAULT_THEME;
  applyTheme(theme);
  return theme;
}

export function setTheme(theme: ProodTheme, persist = true): void {
  applyTheme(theme);
  if (!persist) return;
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage can be unavailable (private mode); the applied theme still works.
  }
}

export function toggleTheme(): ProodTheme {
  const next: ProodTheme = getTheme() === "dark" ? "light" : "dark";
  setTheme(next);
  return next;
}
