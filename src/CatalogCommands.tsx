import EngineDialog from "./EngineDialog";
import { tr, paneLabel } from "./i18n.ts";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import CommandPalette, { WorkspaceDialog } from "./CommandPalette";
import { folderPath, type ProjectFolder } from "./ProjectFolders";
import { CATALOG_TYPES, Icon, mac, type Asset, type AssetFile, type Notice, type Setter } from "./ui";
import type { CatalogQuery } from "./useCatalogQuery";
import { engines, type Workspace } from "./useWorkspace";
import { assetTitle, type Command } from "./workspace";
import { assetKey } from "./imageWorkflows";

const mod = () => mac ? "⌘" : tr("Strg+");

async function copyPath(fileId: number, notice: Setter<Notice | null>) {
  try {
    // WebKit requires the clipboard call itself to run inside the user gesture.
    const path = invoke<string>("resolve_preview", { fileId });
    if (typeof ClipboardItem === "function" && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({
        "text/plain": path.then(value => new Blob([value], { type: "text/plain" })),
      })]);
    } else await navigator.clipboard.writeText(await path);
    notice({ tone: "success", message: tr("Lokaler Pfad kopiert.") });
  } catch {
    notice({ tone: "error", message: tr("Lokaler Pfad konnte nicht kopiert werden.") });
  }
}

export function assetCommands(ws: Workspace, query: CatalogQuery, asset: Asset, file: AssetFile, notice: Setter<Notice | null>): Command[] {
  const commands: Command[] = [
    { id: "preview", label: tr("Schnellvorschau"), keywords: "Quick Look", group: "Asset", shortcut: tr("Leertaste"),
      run: () => { query.record(asset); ws.setOverlay("preview"); } },
    { id: "favorite", label: query.favorites.includes(asset.id) ? tr("Aus Favoriten entfernen") : tr("Zu Favoriten hinzufügen"),
      group: "Asset", keywords: tr("Stern"), run: () => query.favorite(asset) },
    { id: "projects", label: tr("Zum Projektordner hinzufügen …"), group: tr("Auswahl"), shortcut: mod() + "P", run: () => ws.setOverlay("projects") },
    { id: "tags", label: tr("Tags ergänzen …"), group: tr("Auswahl"), run: () => ws.setOverlay("tags") },
  ];
  if (file.available) commands.push({ id: "path", label: tr("Lokalen Pfad kopieren"), keywords: "copy path", group: "Asset",
    run: () => copyPath(file.id, notice) });
  if (file.available && !file.sourcePreview) commands.push({
    id: "export", label: tr("Asset exportieren …"), group: "Asset", shortcut: mod() + "E",
    run: () => {
      const button = ws.exportButton.current;
      if (!button || button.disabled) return notice({ tone: "error", message: tr("Export noch nicht verfügbar. Prüfe die Vorschau und die Dateiauswahl.") });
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
    { id: "import", label: tr("Paket importieren oder Quelle einbinden …"), group: tr("Bibliothek"), shortcut: mod() + "I", keywords: tr("Ordner ZIP Unity verknüpfen"), run: () => ws.setOverlay("imports") },
    { id: "open", label: tr("Bibliothek öffnen …"), group: tr("Bibliothek"), run: openLibrary },
  );
  commands.push(...assetActions,
    { id: "favorites", label: tr("Favoriten anzeigen"), group: tr("Katalog"), run: () => query.showCollection("Favoriten", query.favorites) },
    { id: "recent", label: tr("Zuletzt verwendet"), group: tr("Katalog"), keywords: tr("Verlauf"), run: () => query.showCollection("Zuletzt verwendet", query.recent) },
    ...CATALOG_TYPES.map(item => ({ id: "type:" + item.value, label: item.label, group: tr("Katalog"),
      run: () => { query.filterPackage(null); query.setText(""); query.chooseType(item.value); } })),
    { id: "left", label: paneLabel("left", ws.layout.hideLeft), group: tr("Ansicht"), run: () => ws.toggle("hideLeft") },
    { id: "right", label: paneLabel("right", ws.layout.hideRight), group: tr("Ansicht"), run: () => ws.toggle("hideRight") },
    { id: "reset", label: tr("Layout zurücksetzen"), group: tr("Ansicht"), run: ws.reset },
  );
  if (!disabled) commands.push({ id: "create", label: tr("Projektordner anlegen …"), group: tr("Projekte"), run: createFolder });
  if (!disabled && projectFolders.length) {
    const keywords = { Godot: "res:// project.godot", Unity: "Assets ProjectSettings", Unreal: "UE5 uproject Content" };
    for (const engine of engines) {
      commands.push({ id: engine.toLowerCase(), label: tr("An {0} senden …", engine), group: tr("Projekte"),
        keywords: "Engine sync reimport " + keywords[engine], run: () => ws.setOverlay(engine) });
    }
  }
  if (ws.storageButton.current && !ws.storageButton.current.disabled) commands.push({
    id: "storage", label: tr("Speicher & Geräte …"), keywords: tr("Sync S3 Einstellungen"), group: tr("Bibliothek"), run: () => ws.storageButton.current?.click(),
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
      else commands.find(item => item.shortcut === mod() + key.toUpperCase())?.run();
    }
    document.addEventListener("keydown", shortcuts);
    return () => document.removeEventListener("keydown", shortcuts);
  });

  const engine = engines.find(name => name === ws.overlay);
  if (engine) return <EngineDialog key={root} engine={engine} root={root} folders={projectFolders} initial={query.folderId} close={close} />;
  if (ws.overlay === "commands") return <CommandPalette libraryRoot={root} close={close} commands={commands}
    openAsset={asset => { query.jump(asset); if (ws.layout.hideRight) ws.toggle("hideRight"); }} />;
  if (!ws.overlay || ws.overlay === "preview") return null;
  const title = ws.overlay === "imports" ? tr("Paket hinzufügen") : ws.overlay === "tags" ? tr("Tags ergänzen") : tr("Zum Projektordner hinzufügen");
  const run = (action: () => void) => { close(); action(); };
  return <WorkspaceDialog name={title} close={close} className="command-form" key={ws.overlay}>
    <header><h2>{title}</h2><button className="icon-button" aria-label={tr("Schließen")} onClick={close}><Icon name="close" /></button></header>
    {ws.overlay === "imports" ? <>
      <fieldset disabled={disabled || importActive}>
        <legend>{tr("In die Bibliothek kopieren")}</legend>
        <p>{tr("Lootbag verwaltet eine Kopie im gewählten Speicher. Bei S3 läuft der Upload im Hintergrund.")}</p>
        {mac ? <button className="button primary" onClick={() => run(() => importPackage())}>{tr("Paket importieren …")}</button> : <>
          <button className="button primary" onClick={() => run(() => importPackage(false))}>{tr("Ordner …")}</button>
          <button className="button primary" onClick={() => run(() => importPackage(true))}>{tr("ZIP / Unity …")}</button>
        </>}
      </fieldset>
      <fieldset disabled={disabled || importActive}>
        <legend>{tr("Externe Quelle einbinden")}</legend>
        <p>{tr("Die Originale bleiben am bisherigen Ort. Die Quelle muss zum Öffnen erreichbar sein.")}</p>
        <button className="button outlined" onClick={() => run(() => referenceFolder())}>{tr("Ordner …")}</button>
        <button className="button outlined" onClick={() => run(() => referenceFolder("zip"))}>{tr("ZIP …")}</button>
        <button className="button outlined" onClick={() => run(() => referenceFolder("unity"))}>{tr("Unity …")}</button>
      </fieldset>
    </> : <>
      <p>{count === 1 ? assetTitle(targets[0]) : count + tr(" Einträge")} {tr("· alle Formatvarianten")}</p>
      {ws.overlay === "tags" ? <TagForm disabled={!count || disabled} save={tags => run(() => addTags(tags))} /> : <>
        {projectFolders.map(folder => <button key={folder.id} className="folder-choice" disabled={!count || disabled}
          onClick={() => run(() => addToFolder(folder.id))}><Icon name="folder" />{folderPath(folder.id, projectFolders)}</button>)}
        <button className="text-button" disabled={disabled} onClick={createFolder}>{tr("Projektordner anlegen …")}</button>
      </>}
    </>}
  </WorkspaceDialog>;
}

function TagForm({ disabled, save }: { disabled: boolean; save: (tags: string[]) => void }) {
  const [text, setText] = useState("");
  const tags = text.split(",").map(value => value.trim()).filter(Boolean);
  return <form onSubmit={event => { event.preventDefault(); if (!disabled && tags.length) save(tags); }}>
    <input autoFocus aria-label={tr("Tags mit Komma trennen")} placeholder={tr("Tags mit Komma trennen")} value={text} onChange={event => setText(event.target.value)} />
    <button className="button primary" disabled={disabled || !tags.length}>{tr("Hinzufügen")}</button>
  </form>;
}
