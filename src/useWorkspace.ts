import { chooseLanguage, language, type Language } from "./i18n.ts";
import { useEffect, useRef, useState } from "react";
import { defaultLayout, dimensions, isLayout, readPreference, storePreference, type Dimension } from "./workspace";

export const engines = ["Godot", "Unity", "Unreal"] as const;
export type Engine = typeof engines[number];
export type Overlay = "commands" | "imports" | "projects" | "tags" | "preview" | Engine | null;
export type Workspace = ReturnType<typeof useWorkspace>;

export function useWorkspace() {
  const [lang, setLang] = useState(language);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [layout, setLayout] = useState(() => readPreference("layout", defaultLayout, isLayout));
  const [width, setWidth] = useState(() => typeof window === "undefined" ? 1320 : window.innerWidth || 1320);
  const storageButton = useRef<HTMLButtonElement>(null);
  const exportButton = useRef<HTMLButtonElement>(null);
  const [selectMode, setSelectMode] = useState(false);
  useEffect(() => {
    const resize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => storePreference("layout", layout), 120);
    const save = () => storePreference("layout", layout);
    window.addEventListener("pagehide", save);
    return () => { window.clearTimeout(timer); window.removeEventListener("pagehide", save); };
  }, [layout]);

  function resize(key: Dimension, value: number) {
    const [min, max] = dimensions[key];
    setLayout(prev => ({ ...prev, [key]: Math.round(Math.max(min, Math.min(max, value))) }));
  }
  function toggle(key: "hideLeft" | "hideRight") {
    setLayout(prev => ({ ...prev, [key]: !prev[key] }));
  }
  return { lang, changeLanguage: (next: Language) => setLang(chooseLanguage(next)), overlay, setOverlay, layout, resize, width, toggle, selectMode, setSelectMode,
    reset: () => setLayout(defaultLayout), storageButton, exportButton };
}
