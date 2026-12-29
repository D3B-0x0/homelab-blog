// Theme picker logic: palette x mode (system/light/dark).
// The pre-paint bootstrap in BaseLayout applies the same storage schema
// blindly (valid values match CSS; invalid ones fall back to :root tokens),
// then this module validates at the boundary and repairs stored values.

export const PALETTES = [
  "catppuccin",
  "rosepine",
  "nord",
  "gruvbox",
  "tokyonight",
  "solarized",
] as const;

export type Palette = (typeof PALETTES)[number];
export type Mode = "system" | "light" | "dark";
export type Variant = "light" | "dark";

const DEFAULT_PALETTE: Palette = "catppuccin";
const DEFAULT_MODE: Mode = "system";
const PALETTE_KEY = "theme-palette";
const MODE_KEY = "theme-mode";
const LEGACY_KEY = "theme";

const isPalette = (value: unknown): value is Palette =>
  typeof value === "string" && (PALETTES as readonly string[]).includes(value);

const isMode = (value: unknown): value is Mode =>
  value === "system" || value === "light" || value === "dark";

const isVariant = (value: unknown): value is Variant =>
  value === "light" || value === "dark";

interface ThemeChoice {
  palette: Palette;
  mode: Mode;
}

const systemVariant = (): Variant =>
  matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";

const resolveVariant = (mode: Mode): Variant =>
  mode === "system" ? systemVariant() : mode;

const readStoredChoice = (): ThemeChoice => {
  try {
    const palette = localStorage.getItem(PALETTE_KEY);
    const mode = localStorage.getItem(MODE_KEY);
    const legacy = localStorage.getItem(LEGACY_KEY);
    return {
      palette: isPalette(palette) ? palette : DEFAULT_PALETTE,
      // Migrate the old light/dark-only key before falling back to system.
      mode: isMode(mode) ? mode : isVariant(legacy) ? legacy : DEFAULT_MODE,
    };
  } catch {
    return { palette: DEFAULT_PALETTE, mode: DEFAULT_MODE };
  }
};

const persistChoice = ({ palette, mode }: ThemeChoice): void => {
  try {
    localStorage.setItem(PALETTE_KEY, palette);
    localStorage.setItem(MODE_KEY, mode);
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    // Storage can be unavailable (private mode); the choice still applies
    // for this page load via the dataset attributes below.
  }
};

const applyChoice = ({ palette, mode }: ThemeChoice): void => {
  const root = document.documentElement;
  root.dataset.palette = palette;
  root.dataset.mode = mode;
  root.dataset.variant = resolveVariant(mode);
};

const initThemeControls = (): void => {
  const paletteSelect = document.getElementById("palette-select");
  const modeSelect = document.getElementById("mode-select");
  if (!(paletteSelect instanceof HTMLSelectElement)) return;
  if (!(modeSelect instanceof HTMLSelectElement)) return;

  const choice = readStoredChoice();
  applyChoice(choice);
  paletteSelect.value = choice.palette;
  modeSelect.value = choice.mode;

  const onChange = (): void => {
    const next: ThemeChoice = {
      palette: isPalette(paletteSelect.value)
        ? paletteSelect.value
        : DEFAULT_PALETTE,
      mode: isMode(modeSelect.value) ? modeSelect.value : DEFAULT_MODE,
    };
    applyChoice(next);
    persistChoice(next);
  };

  paletteSelect.addEventListener("change", onChange);
  modeSelect.addEventListener("change", onChange);

  // In system mode, follow OS light/dark flips live.
  matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    if (isMode(modeSelect.value) && modeSelect.value === "system") {
      applyChoice({
        palette: isPalette(paletteSelect.value)
          ? paletteSelect.value
          : DEFAULT_PALETTE,
        mode: "system",
      });
    }
  });
};

initThemeControls();
