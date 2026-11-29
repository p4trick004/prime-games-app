export type Theme = "dark" | "light";

const THEME_KEY = "pg_theme";

export function getTheme(): Theme {
  try {
    return localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

// Applied on <html data-theme>; theme.css overrides its variables for "light".
export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Private mode / storage disabled — theme still applies for this tab.
  }
}