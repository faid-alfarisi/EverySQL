import { useSyncExternalStore } from "react";
import { api } from "./api";

export type Theme = "auto" | "light" | "dark";

/** App settings, saved in the connections file next to the connections. */
export interface Settings {
  /** "auto" follows the Windows / OS light or dark setting. */
  theme: Theme;
  /** Rows per page when a table opens. */
  pageSize: number;
  /** Most rows a query tab fetches per result. */
  queryMaxRows: number;
  /** SQL editor and cell editor font size, in px. */
  editorFontSize: number;
  /** Data type under each column name in table tabs. */
  showColumnTypes: boolean;
  /** Mouse wheel moves the selected row (instead of scrolling) once a cell is selected. */
  wheelMovesRow: boolean;
  /** Width of the connections sidebar, in px. */
  sidebarWidth: number;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "auto",
  pageSize: 200,
  queryMaxRows: 5000,
  editorFontSize: 13,
  showColumnTypes: true,
  wheelMovesRow: true,
  sidebarWidth: 260,
};

export const SIDEBAR_MIN = 180;
export const SIDEBAR_MAX = 600;

export const PAGE_SIZES = [100, 200, 500, 1000, 5000];

let current: Settings = DEFAULT_SETTINGS;
const listeners = new Set<() => void>();

function sanitize(raw: Partial<Settings> | null | undefined): Settings {
  const s = { ...DEFAULT_SETTINGS, ...(raw ?? {}) };
  if (!["auto", "light", "dark"].includes(s.theme)) s.theme = "auto";
  const num = (v: unknown, def: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;
  s.pageSize = num(s.pageSize, DEFAULT_SETTINGS.pageSize, 10, 100000);
  s.queryMaxRows = num(s.queryMaxRows, DEFAULT_SETTINGS.queryMaxRows, 1, 1000000);
  s.editorFontSize = num(s.editorFontSize, DEFAULT_SETTINGS.editorFontSize, 9, 28);
  s.showColumnTypes = s.showColumnTypes !== false;
  s.wheelMovesRow = s.wheelMovesRow !== false;
  s.sidebarWidth = num(s.sidebarWidth, DEFAULT_SETTINGS.sidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX);
  return s;
}

function set(next: Settings) {
  current = next;
  applyTheme();
  listeners.forEach((l) => l());
}

/** Loads saved settings (call once at startup). */
export async function loadSettings() {
  try {
    set(sanitize((await api.getSettings()) as Partial<Settings> | null));
  } catch {
    set(DEFAULT_SETTINGS);
  }
}

export async function saveSettings(next: Settings) {
  const clean = sanitize(next);
  await api.saveSettings(clean as unknown as Record<string, unknown>);
  set(clean);
}

export function getSettings(): Settings {
  return current;
}

export function useSettings(): Settings {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

// ---------- theme ----------

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

export function isDark(theme: Theme = current.theme): boolean {
  return theme === "dark" || (theme === "auto" && darkQuery.matches);
}

/** Sets <html data-theme>, which the stylesheet keys its colours on. */
function applyTheme() {
  document.documentElement.dataset.theme = isDark() ? "dark" : "light";
}

darkQuery.addEventListener("change", () => {
  if (current.theme !== "auto") return;
  applyTheme();
  listeners.forEach((l) => l());
});
applyTheme();
