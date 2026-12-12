import type {
  UpdateUserUiPreferencesRequest,
  UserUiPreferencesResponse,
} from "@prood/contracts";
import {
  DEFAULT_SIDEBAR_WIDTH,
  DEFAULT_UI_THEME,
  clampSidebarWidth,
  isSupportedUiLocale,
  type SupportedUiLocale,
  type UiTheme,
} from "@prood/domain";
import { apiRequest } from "./api.js";
import { THEME_STORAGE_KEY, getStoredTheme } from "./theme.js";

export const SIDEBAR_WIDTH_STORAGE_KEY = "prood-sidebar-width";
export const SIDEBAR_COLLAPSED_STORAGE_KEY = "prood-sidebar-collapsed";
export const LOCALE_STORAGE_KEY = "prood-locale";

export interface StoredUiPreferences {
  theme: UiTheme | null;
  sidebarWidth: number | null;
  sidebarCollapsed: boolean | null;
  locale: SupportedUiLocale | null;
}

function readStorage(key: string): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable (private mode); DB persistence still works.
  }
}

// Sections are a local display preference, scoped to the current account and workspace.
export function isSidebarSectionClosed(key: string): boolean {
  return readStorage(`prood-sidebar-closed:${key}`) === "true";
}

export function setSidebarSectionClosed(key: string, closed: boolean): void {
  writeStorage(`prood-sidebar-closed:${key}`, closed ? "true" : null);
}

export function getStoredUiPreferences(): StoredUiPreferences {
  const rawWidth = readStorage(SIDEBAR_WIDTH_STORAGE_KEY);
  const parsedWidth = rawWidth === null ? NaN : Number(rawWidth);
  const rawCollapsed = readStorage(SIDEBAR_COLLAPSED_STORAGE_KEY);
  const rawLocale = readStorage(LOCALE_STORAGE_KEY);
  return {
    theme: getStoredTheme(),
    sidebarWidth: Number.isFinite(parsedWidth)
      ? clampSidebarWidth(parsedWidth)
      : null,
    sidebarCollapsed:
      rawCollapsed === "true"
        ? true
        : rawCollapsed === "false"
          ? false
          : null,
    locale: isSupportedUiLocale(rawLocale) ? rawLocale : null,
  };
}

export function storeSidebarWidth(width: number): void {
  writeStorage(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)));
}

export function storeSidebarCollapsed(collapsed: boolean): void {
  writeStorage(SIDEBAR_COLLAPSED_STORAGE_KEY, String(collapsed));
}

export function storeLocale(locale: SupportedUiLocale): void {
  writeStorage(LOCALE_STORAGE_KEY, locale);
}

export function resetStoredUiPreferences(): void {
  writeStorage(SIDEBAR_WIDTH_STORAGE_KEY, null);
  writeStorage(SIDEBAR_COLLAPSED_STORAGE_KEY, null);
  writeStorage(LOCALE_STORAGE_KEY, null);
  writeStorage(THEME_STORAGE_KEY, null);
}

export function defaultStoredUiPreferences(): {
  theme: UiTheme;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
} {
  return {
    theme: DEFAULT_UI_THEME,
    sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
    sidebarCollapsed: false,
  };
}

export const getUserPreferences = () =>
  apiRequest<UserUiPreferencesResponse>("/api/v1/me/preferences");

export const patchUserPreferences = (patch: UpdateUserUiPreferencesRequest) =>
  apiRequest<UserUiPreferencesResponse>("/api/v1/me/preferences", "PATCH", patch);
