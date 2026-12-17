import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import CommandPalette, { WorkspaceDialog } from "./CommandPalette";
import { folderPath, type ProjectFolder } from "./ProjectFolders";
import { CATALOG_TYPES, Icon, mac, type Asset, type AssetFile, type Notice, type Setter } from "./ui";
import type { CatalogQuery } from "./useCatalogQuery";
import type { Workspace } from "./useWorkspace";
import { assetTitle, type Command } from "./workspace";
import { assetKey } from "./imageWorkflows";

const mod = mac ? "⌘" : "Strg+";

async function copyPath(fileId: number, notice: Setter<Notice | null>) {
  try {
    // WebKit requires the clipboard call itself to run inside the user gesture.
    const path = invoke<string>("resolve_preview", { fileId });
    if (typeof ClipboardItem === "function" && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({
        "text/plain": path.then(value => new Blob([value], { type: "text/plain" })),
      })]);
    } else await navigator.clipboard.writeText(await path);
    notice({ tone: "success", message: "Lokaler Pfad kopiert." });
  } catch {
    notice({ tone: "error", message: "Lokaler Pfad konnte nicht kopiert werden." });
  }
}

export function assetCommands(ws: Workspace, query: CatalogQuery, asset: Asset, file: AssetFile, notice: Setter<Notice | null>): Command[] {
  const commands: Command[] = [
    { id: "preview", label: "Schnellvorschau", keywords: "Quick Look", group: "Asset", shortcut: "Leertaste",
      run: () => { query.record(asset); ws.setOverlay("preview"); } },
    { id: "favorite", label: query.favorites.includes(asset.id) ? "Aus Favoriten entfernen" : "Zu Favoriten hinzufügen",
      group: "Asset", keywords: "Stern", run: () => query.favorite(asset) },
    { id: "projects", label: "Zum Projektordner hinzufügen …", group: "Auswahl", shortcut: mod + "P", run: () => ws.setOverlay("projects") },
    { id: "tags", label: "Tags ergänzen …", group: "Auswahl", run: () => ws.setOverlay("tags") },
  ];
  if (file.available) commands.push({ id: "path", label: "Lokalen Pfad kopieren", keywords: "copy path", group: "Asset",
    run: () => copyPath(file.id, notice) });
  if (file.available && !file.sourcePreview) commands.push({
    id: "export", label: "Asset exportieren …", group: "Asset", shortcut: mod + "E",
    run: () => {
      const button = ws.exportButton.current;
      if (!button || button.disabled) return notice({ tone: "error", message: "Export noch nicht verfügbar. Prüfe die Vorschau und die Dateiauswahl." });
      button.click();
    },
  });
  return commands;
}

type Props = {
  ws: Workspace; query: CatalogQuery; root: string; assetActions: Command[]; targets: Asset[];
  disabled: boolean; importActive: boolean; projectFolders: ProjectFolder[];
  importPackage: (zip?: boolean) => void; referenceFolder: (archive?: "zip" | "unity") => void;
  createFolder: () => void; openLibrary: () => void; addToFolder: (id: number) => void; addTags: (tags: string[]) => void;
};

export default function CatalogCommands({ ws, query, root, assetActions, targets, disabled, importActive, projectFolders,
  importPackage, referenceFolder, openLibrary, createFolder, addTags, addToFolder }: Props) {
  const close = () => ws.setOverlay(null);
  const count = targets.length;
  // A background catalog refresh must never redirect an open action to another selection.
  const signature = ws.overlay === "projects" || ws.overlay === "tags" ? targets.map(assetKey).join(",") : null;
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  useEffect(() => {
    if (signature !== null && openedFor !== null && signature !== openedFor) close();
    setOpenedFor(signature);
  }, [signature]);
  const commands: Command[] = [];
  if (!disabled && !importActive) commands.push(
    { id: "import", label: "Paket importieren oder Quelle einbinden …", group: "Bibliothek", shortcut: mod + "I", keywords: "Ordner ZIP Unity verknüpfen", run: () => ws.setOverlay("imports") },
    { id: "open", label: "Bibliothek öffnen …", group: "Bibliothek", run: openLibrary },
  );
  commands.push(...assetActions,
    { id: "favorites", label: "Favoriten anzeigen", group: "Katalog", run: () => query.showCollection("Favoriten", query.favorites) },
    { id: "recent", label: "Zuletzt verwendet", group: "Katalog", keywords: "Verlauf", run: () => query.showCollection("Zuletzt verwendet", query.recent) },
    ...CATALOG_TYPES.map(item => ({ id: "type:" + item.value, label: item.label, group: "Katalog",
      run: () => { query.filterPackage(null); query.setText(""); query.chooseType(item.value); } })),
    { id: "left", label: "Seitenleiste " + (ws.layout.hideLeft ? "einblenden" : "ausblenden"), group: "Ansicht", run: () => ws.toggle("hideLeft") },
    { id: "right", label: "Details " + (ws.layout.hideRight ? "einblenden" : "ausblenden"), group: "Ansicht", run: () => ws.toggle("hideRight") },
    { id: "reset", label: "Layout zurücksetzen", group: "Ansicht", run: ws.reset },
  );
  if (!disabled) commands.push({ id: "create", label: "Projektordner anlegen …", group: "Projekte", run: createFolder });
  if (ws.storageButton.current && !ws.storageButton.current.disabled) commands.push({
    id: "storage", label: "Speicher & Geräte …", keywords: "Sync S3 Einstellungen", group: "Bibliothek", run: () => ws.storageButton.current?.click(),
  });

  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      if (event.target === document.body && event.key === " " && !ws.overlay && !event.repeat && !event.ctrlKey && !event.metaKey && !document.querySelector("dialog[open], :popover-open")) {
        event.preventDefault();
        assetActions.find(item => item.id === "preview")?.run();
      }
      if (!(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      if (!["k", "i", "p", "e"].includes(key)) return;
      event.preventDefault();
      if (event.repeat) return;
      if (key === "k" && ws.overlay === "commands") return close();
      if (ws.overlay || document.querySelector("dialog[open], :popover-open")) return;
      if (key === "k") ws.setOverlay("commands");
      else commands.find(item => item.shortcut === mod + key.toUpperCase())?.run();
    }
    document.addEventListener("keydown", shortcuts);
    return () => document.removeEventListener("keydown", shortcuts);
  });

  if (ws.overlay === "commands") return <CommandPalette libraryRoot={root} close={close} commands={commands}
    openAsset={asset => { query.jump(asset); if (ws.layout.hideRight) ws.toggle("hideRight"); }} />;
  if (!ws.overlay || ws.overlay === "preview") return null;
  const title = ws.overlay === "imports" ? "Paket hinzufügen" : ws.overlay === "tags" ? "Tags ergänzen" : "Zum Projektordner hinzufügen";
  const run = (action: () => void) => { close(); action(); };
  return <WorkspaceDialog name={title} close={close} className="command-form" key={ws.overlay}>
    <header><h2>{title}</h2><button className="icon-button" aria-label="Schließen" onClick={close}><Icon name="close" /></button></header>
    {ws.overlay === "imports" ? <>
      <fieldset disabled={disabled || importActive}>
        <legend>In die Bibliothek kopieren</legend>
        <p>Lootbag verwaltet eine Kopie im gewählten Speicher. Bei S3 läuft der Upload im Hintergrund.</p>
        {mac ? <button className="button primary" onClick={() => run(() => importPackage())}>Paket importieren …</button> : <>
          <button className="button primary" onClick={() => run(() => importPackage(false))}>Ordner …</button>
          <button className="button primary" onClick={() => run(() => importPackage(true))}>ZIP / Unity …</button>
        </>}
      </fieldset>
      <fieldset disabled={disabled || importActive}>
        <legend>Externe Quelle einbinden</legend>
        <p>Die Originale bleiben am bisherigen Ort. Die Quelle muss zum Öffnen erreichbar sein.</p>
        <button className="button outlined" onClick={() => run(() => referenceFolder())}>Ordner …</button>
        <button className="button outlined" onClick={() => run(() => referenceFolder("zip"))}>ZIP …</button>
        <button className="button outlined" onClick={() => run(() => referenceFolder("unity"))}>Unity …</button>
      </fieldset>
    </> : <>
      <p>{count === 1 ? assetTitle(targets[0]) : count + " Einträge"} · alle Formatvarianten</p>
      {ws.overlay === "tags" ? <TagForm disabled={!count || disabled} save={tags => run(() => addTags(tags))} /> : <>
        {projectFolders.map(folder => <button key={folder.id} className="folder-choice" disabled={!count || disabled}
          onClick={() => run(() => addToFolder(folder.id))}><Icon name="folder" />{folderPath(folder.id, projectFolders)}</button>)}
        <button className="text-button" disabled={disabled} onClick={createFolder}>Projektordner anlegen …</button>
      </>}
    </>}
  </WorkspaceDialog>;
}

function TagForm({ disabled, save }: { disabled: boolean; save: (tags: string[]) => void }) {
  const [text, setText] = useState("");
  const tags = text.split(",").map(value => value.trim()).filter(Boolean);
  return <form onSubmit={event => { event.preventDefault(); if (!disabled && tags.length) save(tags); }}>
    <input autoFocus aria-label="Tags mit Komma trennen" placeholder="Tags mit Komma trennen" value={text} onChange={event => setText(event.target.value)} />
    <button className="button primary" disabled={disabled || !tags.length}>Hinzufügen</button>
  </form>;
}
