// Light / dark theme for the home page and the studio.
// The choice is stored in localStorage; with none stored, the OS setting decides. A small inline script in each
// page's <head> applies it before the first paint (no flash); this module wires the toggle buttons
// ([data-theme-toggle]) and tells the parts drawn in WebGL, which cannot read CSS, through a "themechange" event.
export type Theme = "light" | "dark";
const KEY = "zeroshot-theme";

export const currentTheme = (): Theme => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");

function syncButtons(t: Theme) {
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-theme-toggle]")) {
    const label = t === "dark" ? "Switch to light mode" : "Switch to dark mode";
    b.setAttribute("aria-label", label);
    b.title = label;
  }
}

export function setTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem(KEY, t); } catch { /* private mode: the choice lasts for this page only */ }
  syncButtons(t);
  window.dispatchEvent(new CustomEvent<Theme>("themechange", { detail: t }));
}

/** Runs `cb` now and on every change. */
export function onTheme(cb: (t: Theme) => void) {
  window.addEventListener("themechange", (e) => cb((e as CustomEvent<Theme>).detail));
  cb(currentTheme());
}

for (const b of document.querySelectorAll<HTMLButtonElement>("[data-theme-toggle]"))
  b.addEventListener("click", () => setTheme(currentTheme() === "dark" ? "light" : "dark"));
syncButtons(currentTheme());

// No stored choice: follow the OS when it switches.
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
  let stored: string | null = null;
  try { stored = localStorage.getItem(KEY); } catch { /* ignore */ }
  if (!stored) { document.documentElement.dataset.theme = e.matches ? "dark" : "light"; syncButtons(currentTheme()); window.dispatchEvent(new CustomEvent<Theme>("themechange", { detail: currentTheme() })); }
});
