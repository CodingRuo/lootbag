import { tr } from "./i18n.ts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Icon, type Asset, type CatalogPage } from "./ui";
import { assetTitle, rankCommands, readPreference, remember, storePreference, type Command } from "./workspace";

export function WorkspaceDialog({ name, close, children, className = "" }: {
  name: string; close: () => void; children: ReactNode; className?: string;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = modal.current!;
    const previous = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={modal} aria-label={name} className={`workspace-dialog ${className}`}
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const r = event.currentTarget.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close();
    }}>{children}</dialog>;
}

export default function CommandPalette({ commands, close, openAsset, libraryRoot }: {
  commands: Command[]; close: () => void; openAsset: (asset: Asset) => void; libraryRoot: string;
}) {
  const key = "commands:" + libraryRoot;
  const [recent] = useState(() => readPreference<string[]>(key, [], (v): v is string[] =>
    Array.isArray(v) && v.length <= 6 && v.every(id => typeof id === "string")));
  const [input, setInput] = useState("");
  const [index, setIndex] = useState(0);
  const [results, setResults] = useState<{ term: string; items: Asset[]; failed?: boolean } | null>(null);
  const term = input.trim();
  const search = term.length >= 2 && !term.startsWith(">");
  useEffect(() => {
    if (!search) return;
    let active = true;
    const timer = window.setTimeout(() => {
      invoke<CatalogPage>("query_catalog", { query: { text: term, limit: 6, offset: 0 }, audioCriteria: null })
        .then(page => { if (active) setResults({ term, items: page.items }); })
        .catch(() => { if (active) setResults({ term, items: [], failed: true }); });
    }, 140);
    return () => { active = false; window.clearTimeout(timer); };
  }, [term, search]);
  const hits = search && results?.term === term ? results : null;
  const actions = rankCommands(commands, term.replace(/^>/, ""), recent).slice(0, search ? 7 : 40);
  const entries = actions.concat((hits?.items ?? []).map(asset => ({
    id: "hit:" + asset.id, label: assetTitle(asset), group: asset.packageName + " · " + asset.files[0]?.format,
    run: () => openAsset(asset),
  })));
  const current = Math.min(index, Math.max(0, entries.length - 1));
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.children[current]?.scrollIntoView({ block: "nearest" }); }, [current, term]);

  function execute(item: Command) {
    if (!item.id.startsWith("hit:")) storePreference(key, remember(recent, item.id, 6));
    close();
    item.run();
  }
  return <WorkspaceDialog name="Befehlspalette" close={close} className="palette">
    <div className="palette-input">
      <Icon name="search" />
      <input autoFocus role="combobox" aria-label={tr("Befehl oder Asset suchen")} autoComplete="off" spellCheck={false}
        aria-controls="palette-results" aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={entries.length ? "command-" + current : undefined}
        value={input} placeholder={tr("Befehl oder Asset suchen …")}
        onChange={event => { setInput(event.target.value); setIndex(0); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || !entries.length) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setIndex((current + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length);
          } else if (event.key === "Enter") {
            event.preventDefault();
            if (!event.repeat) execute(entries[current]);
          }
        }} />
      <button onClick={close} aria-label={tr("Befehlspalette schließen")}>Esc</button>
    </div>
    <div id="palette-results" role="listbox" aria-label={tr("Treffer")} ref={list}>
      {entries.map((item, i) => <button key={item.id} id={"command-" + i} type="button" role="option"
        aria-selected={current === i} tabIndex={-1} onMouseDown={event => event.preventDefault()} onClick={() => execute(item)}>
        <span>{item.label}</span>
        <small>{!term && recent.includes(item.id) ? tr("Zuletzt") : item.group}</small>
        {item.shortcut && <kbd>{item.shortcut}</kbd>}
      </button>)}
    </div>
    <footer role="status">{search && !hits ? tr("Bibliothek wird durchsucht …") : hits?.failed ? tr("Asset-Suche fehlgeschlagen") :
      !entries.length ? tr("Keine Treffer") : tr("↑ ↓ Auswählen · Enter Ausführen · > Nur Befehle")}</footer>
  </WorkspaceDialog>;
}
