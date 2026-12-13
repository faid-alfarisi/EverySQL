import { isDark, useSettings } from "./settings";

/** Whether the app is showing its dark theme (follows Settings › Theme, "Auto" = the OS setting). */
export function useDarkMode(): boolean {
  const { theme } = useSettings();
  return isDark(theme);
}
