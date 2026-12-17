import { useEffect, useRef, useState, type RefObject } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { draggingOut } from "./dragOut.ts";
import { errorMessage } from "./errorMessage.ts";
import { UNITY_FILTER, ZIP_FILTER, bytes, native, number, type AssetPackage, type LibraryInfo, type Notice, type Setter } from "./ui.tsx";

type ZipEstimate = {
  uncompressedBytes: number;
  requiredBytes: number;
  availableBytes: number;
  entryCount: number;
  skippedEntries: number;
  hasSpace: boolean;
};
type ImportSource = { path: string; isZip: boolean };
export type ImportProgress = {
  stage: "preparing" | "indexing" | "copying" | "cataloging" | "completed" | "cancelled" | "failed";
  completedBytes: number;
  totalBytes: number;
  completedEntries: number;
  totalEntries: number;
  currentPath: string | null;
};
type ImportOwner = { root: string; stopped: boolean; imported: number; queued: boolean; skipped: number; cancellationError: string | null };

function sourceReminder(owner: ImportOwner) {
  return owner.queued ? " Quellordner bis „Synchronisiert“ unverändert lassen. Der Upload läuft bei geöffneter Bibliothek." : "";
}

// Picked or dropped import sources run one after another with cancellable progress.
export function useImportQueue({ library, actionsDisabled, mounted, currentLibraryRoot, setNotice, setLibrary, refreshCatalog }: {
  library: LibraryInfo | null;
  actionsDisabled: boolean;
  mounted: RefObject<boolean>;
  currentLibraryRoot: RefObject<string | undefined>;
  setNotice: Setter<Notice | null>;
  setLibrary: Setter<LibraryInfo | null>;
  refreshCatalog: () => void;
}) {
  const [importLabel, setImportLabel] = useState("");
  const [importProgress, setImportProgress] = useState<ImportProgress | null>(null);
  const [importActive, setImportActive] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [dropHover, setDropHover] = useState(false);
  const dropImport = useRef<(paths: string[]) => void>(() => {});
  const importOwner = useRef<ImportOwner | null>(null);

  useEffect(() => () => {
    const owner = importOwner.current; importOwner.current = null;
    if (owner) abandonImport(owner);
  }, []);

  useEffect(() => {
    if (!native) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    getCurrentWebview().onDragDropEvent((event) => {
      if (!active || draggingOut()) return;
      setDropHover(event.payload.type === "enter" || event.payload.type === "over");
      if (event.payload.type === "drop") dropImport.current(event.payload.paths);
    }).then((stop) => { if (active) unlisten = stop; else stop(); })
      .catch((error: unknown) => { if (active) setNotice({ tone: "error", message: `Datei-Drop nicht verfügbar: ${errorMessage(error)}` }); });
    return () => { active = false; unlisten?.(); };
  }, []);

  /** `zip` undefined: macOS' combined native picker; otherwise the dialog plugin's folder or ZIP picker. */
  function importPackage(zip?: boolean) {
    beginImports("Paket zum Importieren auswählen …", async () => {
      if (zip === undefined) {
        const selected = await invoke<ImportSource | null>("select_import_source");
        return selected ? [selected] : [];
      }
      const path = await open(zip ? { multiple: false, filters: [...ZIP_FILTER, ...UNITY_FILTER], title: "ZIP- oder Unity-Paket importieren" }
        : { directory: true, multiple: false, title: "Ordner importieren" });
      return path ? [{ path, isZip: zip }] : [];
    });
  }

  function ownsImport(owner: ImportOwner) {
    return mounted.current && importOwner.current === owner
      && currentLibraryRoot.current === owner.root;
  }
  function abandonImport(owner: ImportOwner) {
    owner.stopped = true;
    void invoke<boolean>("cancel_import").catch(() => {});
  }
  function beginImports(label: string, sources: () => Promise<ImportSource[]>) {
    if (!library || actionsDisabled || importOwner.current) return;
    const owner: ImportOwner = { root: library.root, stopped: false, imported: 0, queued: false, skipped: 0, cancellationError: null };
    importOwner.current = owner; setImportLabel(label); setNotice(null); setImportActive(true); setCancelling(false);
    void (async () => {
      try {
        const selected = await sources();
        if (!ownsImport(owner)) return;
        if (owner.stopped) { setNotice({ tone: "success", message: "Import abgebrochen. Es wurde kein Paket importiert." }); return; }
        for (const source of selected) {
          if (!ownsImport(owner) || owner.stopped) break;
          try { await importSource(owner, source); }
          catch (error: unknown) { throw new Error(`${source.path}: ${errorMessage(error)}`); }
        }
        if (ownsImport(owner) && owner.stopped) setNotice({ tone: owner.cancellationError ? "error" : "success", message: `Import abgebrochen. ${owner.imported} importierte Pakete bleiben erhalten.${owner.cancellationError ? ` Abbruchbestätigung fehlgeschlagen: ${owner.cancellationError}` : ""}${sourceReminder(owner)}` });
        else if (ownsImport(owner) && (selected.length > 1 || owner.skipped)) setNotice({ tone: "success", message: `${owner.imported} Pakete importiert${owner.skipped ? ` · ${owner.skipped} ganze Pakete übersprungen` : ""}.${sourceReminder(owner)}` });
      } catch (error: unknown) {
        if (ownsImport(owner)) setNotice({ tone: "error", message: `${errorMessage(error)}${owner.cancellationError ? ` Abbruchbestätigung fehlgeschlagen: ${owner.cancellationError}` : ""}${owner.imported ? ` ${owner.imported} vorherige Pakete bleiben importiert.` : ""} Verbleibende Quellen wurden nicht importiert.${sourceReminder(owner)}` });
      } finally {
        if (ownsImport(owner)) { importOwner.current = null; setImportActive(false); setImportProgress(null); setCancelling(false); }
      }
    })();
  }
  async function importSource(owner: ImportOwner, source: ImportSource) {
    // Unity packages are extracted as raw assets only; the summary names what was left out.
    const unity = /\.unitypackage$/i.test(source.path);
    const archive = unity ? "Unity-Paket" : "ZIP-Paket";
    let skipped = "";
    if (source.isZip) {
      setImportLabel(`${archive} wird geprüft …`);
      const estimate = await invoke<ZipEstimate>("estimate_zip", { source: source.path });
      if (!ownsImport(owner) || owner.stopped) return;
      if (!estimate.hasSpace) throw new Error(`Nicht genug Speicherplatz: ${bytes(estimate.requiredBytes)} mit Reserve benötigt, ${bytes(estimate.availableBytes)} verfügbar.`);
      if (unity) skipped = ` · Roh-Assets extrahiert, .meta-Dateien${estimate.skippedEntries ? ` und ${number.format(estimate.skippedEntries)} Skripte/Unity-YAML-Dateien` : ""} übersprungen`;
      setImportLabel(`${archive} wartet auf die Speicherbestätigung …`);
      const what = unity
        ? `Roh-Asset-Extraktion: ${number.format(estimate.entryCount)} Dateien werden mit ihrer Ordnerstruktur entpackt. .meta-Dateien${estimate.skippedEntries ? `, ${number.format(estimate.skippedEntries)} Skripte und Unity-YAML-Dateien (Prefabs, Materialien, Szenen …)` : ", Skripte und Unity-YAML"} werden übersprungen; nichts wird als Unity-Projekt nachgebaut.`
        : `${number.format(estimate.entryCount)} ZIP-Einträge werden vollständig entpackt.`;
      const proceed = await confirm(
        `${what}\n\nInhalt: ${bytes(estimate.uncompressedBytes)}\nMit Speicherreserve: ${bytes(estimate.requiredBytes)}\nAm Bibliotheksort verfügbar: ${bytes(estimate.availableBytes)}\n\nDas Originalarchiv bleibt erhalten.`,
        { title: `${archive} importieren?`, okLabel: "Importieren", cancelLabel: "Abbrechen" },
      );
      if (!ownsImport(owner) || owner.stopped) return;
      if (!proceed) { owner.skipped++; return; }
    }
    setImportLabel("Paket wird vorbereitet …");
    let direct = false;
    const onProgress = new Channel<ImportProgress>();
    onProgress.onmessage = (value) => {
      if (value.stage === "indexing") direct = true;
      // A cancel that arrived before the native import registered its control is re-sent once progress starts.
      if (owner.stopped) void invoke<boolean>("cancel_import").catch(() => {});
      else if (ownsImport(owner)) setImportProgress(value);
    };
    try {
      const imported = await invoke<AssetPackage>(source.isZip ? "import_zip" : "import_folder", { source: source.path, onProgress });
      if (!ownsImport(owner)) return;
      owner.imported++;
      owner.queued ||= direct;
      const info = await invoke<LibraryInfo>("get_library");
      if (!ownsImport(owner)) return;
      if (info.root !== owner.root) throw new Error("Die aktive Bibliothek wurde geändert.");
      setLibrary(info); refreshCatalog();
      setNotice({ tone: "success", message: `${imported.name} importiert · ${number.format(imported.assetCount)} ${imported.assetCount === 1 ? "Asset" : "Assets"}${skipped}.${sourceReminder(owner)}` });
    } catch (error: unknown) {
      if (owner.stopped) return;
      throw error;
    } finally {
      if (ownsImport(owner)) setImportProgress(null);
    }
  }

  dropImport.current = (paths) => {
    if (!library || actionsDisabled || importOwner.current) {
      setNotice({ tone: "error", message: library ? "Bitte den laufenden Vorgang abwarten und danach erneut ablegen." : "Bitte zuerst eine Bibliothek öffnen oder anlegen." });
      return;
    }
    beginImports("Abgelegte Importquellen werden geprüft …", () => invoke<ImportSource[]>("dropped_import_sources", { sources: paths }));
  };

  async function cancelImport() {
    const owner = importOwner.current;
    if (!owner || !ownsImport(owner) || owner.stopped) return;
    owner.stopped = true; setCancelling(true);
    try {
      await invoke<boolean>("cancel_import");
      owner.cancellationError = null;
    } catch (error: unknown) {
      owner.cancellationError = errorMessage(error);
      if (ownsImport(owner)) setCancelling(false);
    }
  }

  function resetImport() {
    const owner = importOwner.current; importOwner.current = null;
    if (owner) abandonImport(owner);
    setImportProgress(null); setImportActive(false); setCancelling(false);
  }

  return { importLabel, importProgress, importActive, cancelling, dropHover, importPackage, cancelImport, resetImport };
}
