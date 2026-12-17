import type { Asset } from "./ui.tsx";

export type Command = {
  id: string;
  label: string;
  group: string;
  keywords?: string;
  shortcut?: string;
  run: () => void;
};

export function readPreference<T>(key: string, fallback: T, valid: (raw: unknown) => raw is T): T {
  try {
    const value: unknown = JSON.parse(localStorage.getItem("lootbag:" + key) ?? "null");
    if (valid(value)) return value;
  } catch { /* Storage can be unavailable in a restricted webview. */ }
  return fallback;
}

export function storePreference(key: string, value: unknown) {
  try { localStorage.setItem("lootbag:" + key, JSON.stringify(value)); } catch { /* Keep the session usable. */ }
}

export function remember<T>(items: T[], item: T, limit: number) {
  return [item, ...items.filter(value => value !== item)].slice(0, limit);
}

const normalize = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ß/g, "ss");

function match(haystack: string, term: string) {
  const pos = haystack.indexOf(term);
  if (pos >= 0) return pos === 0 ? 0 : 1 + pos / haystack.length;
  let next = 0;
  for (const char of term) {
    const index = haystack.indexOf(char, next);
    if (index < 0) return Infinity;
    next = index + 1;
  }
  return 3 + next / haystack.length;
}

export function rankCommands(commands: Command[], input: string, history: string[]) {
  const terms = normalize(input.trim()).split(/\s+/);
  return commands.map(command => {
    const search = normalize(command.label + " " + (command.keywords ?? "") + " " + command.group);
    const order = history.indexOf(command.id);
    const score = terms.reduce((sum, term) => sum + match(search, term), 0);
    return { command, score, recent: order < 0 ? history.length : order };
  }).filter(item => Number.isFinite(item.score))
    .sort((a, b) => a.score - b.score || a.recent - b.recent)
    .map(item => item.command);
}

export const dimensions = {
  left: [182, 380],
  right: [290, 680],
  thumbnail: [108, 284],
} as const;
export type Dimension = keyof typeof dimensions;
export type Layout = Record<Dimension, number> & { hideLeft: boolean; hideRight: boolean };
export const defaultLayout: Layout = { left: 220, right: 342, thumbnail: 146, hideLeft: false, hideRight: false };

export function isLayout(value: unknown): value is Layout {
  const layout = value as Layout | null;
  return !!layout && typeof layout.hideLeft === "boolean" && typeof layout.hideRight === "boolean"
    && (Object.keys(dimensions) as Dimension[]).every(k => Number.isFinite(layout[k]) && layout[k] >= dimensions[k][0] && layout[k] <= dimensions[k][1]);
}

// Leave enough room to operate the catalog even after moving to a smaller display.
export function fitLayout(layout: Layout, width: number) {
  const available = Math.max(472, width - 398);
  const left = layout.hideLeft ? 0 : Math.min(layout.left, available - (layout.hideRight ? 0 : 290));
  const right = layout.hideRight ? 0 : Math.min(layout.right, available - left);
  return { left, right };
}

export const assetTitle = (asset: Asset) => asset.imageGroup?.name ?? asset.name;
