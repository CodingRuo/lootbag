import { tr, language } from "./i18n.ts";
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
  return owner.queued ? tr(" Quellordner bis „Synchronisiert“ unverändert lassen. Der Upload läuft bei geöffneter Bibliothek.") : "";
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
      .catch((error: unknown) => { if (active) setNotice({ tone: "error", message: tr("Datei-Drop nicht verfügbar: {0}", errorMessage(error)) }); });
    return () => { active = false; unlisten?.(); };
  }, []);

  /** `zip` undefined: macOS' combined native picker; otherwise the dialog plugin's folder or ZIP picker. */
  function importPackage(zip?: boolean) {
    beginImports(tr("Paket zum Importieren auswählen …"), async () => {
      if (zip === undefined) {
        const selected = await invoke<ImportSource | null>("select_import_source", { language });
        return selected ? [selected] : [];
      }
      const path = await open(zip ? { multiple: false, filters: [...ZIP_FILTER, ...UNITY_FILTER], title: tr("ZIP- oder Unity-Paket importieren") }
        : { directory: true, multiple: false, title: tr("Ordner importieren") });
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
        if (owner.stopped) { setNotice({ tone: "success", message: tr("Import abgebrochen. Es wurde kein Paket importiert.") }); return; }
        for (const source of selected) {
          if (!ownsImport(owner) || owner.stopped) break;
          try { await importSource(owner, source); }
          catch (error: unknown) { throw new Error(`${source.path}: ${errorMessage(error)}`); }
        }
        if (ownsImport(owner) && owner.stopped) setNotice({ tone: owner.cancellationError ? "error" : "success", message: tr("Import abgebrochen. {0} importierte Pakete bleiben erhalten.{1}{2}", owner.imported, owner.cancellationError ? tr(" Abbruchbestätigung fehlgeschlagen: {0}", owner.cancellationError) : "", sourceReminder(owner)) });
        else if (ownsImport(owner) && (selected.length > 1 || owner.skipped)) setNotice({ tone: "success", message: tr("{0} Pakete importiert{1}.{2}", owner.imported, owner.skipped ? tr(" · {0} ganze Pakete übersprungen", owner.skipped) : "", sourceReminder(owner)) });
      } catch (error: unknown) {
        if (ownsImport(owner)) setNotice({ tone: "error", message: tr("{0}{1}{2} Verbleibende Quellen wurden nicht importiert.{3}", errorMessage(error), owner.cancellationError ? tr(" Abbruchbestätigung fehlgeschlagen: {0}", owner.cancellationError) : "", owner.imported ? tr(" {0} vorherige Pakete bleiben importiert.", owner.imported) : "", sourceReminder(owner)) });
      } finally {
        if (ownsImport(owner)) { importOwner.current = null; setImportActive(false); setImportProgress(null); setCancelling(false); }
      }
    })();
  }
  async function importSource(owner: ImportOwner, source: ImportSource) {
    // Unity packages are extracted as raw assets only; the summary names what was left out.
    const unity = /\.unitypackage$/i.test(source.path);
    const archive = unity ? tr("Unity-Paket") : tr("ZIP-Paket");
    let skipped = "";
    if (source.isZip) {
      setImportLabel(tr("{0} wird geprüft …", archive));
      const estimate = await invoke<ZipEstimate>("estimate_zip", { source: source.path });
      if (!ownsImport(owner) || owner.stopped) return;
      if (!estimate.hasSpace) throw new Error(tr("Nicht genug Speicherplatz: {0} mit Reserve benötigt, {1} verfügbar.", bytes(estimate.requiredBytes), bytes(estimate.availableBytes)));
      if (unity) skipped = tr(" · Roh-Assets extrahiert, .meta-Dateien{0} übersprungen", estimate.skippedEntries ? tr(" und {0} Skripte/Unity-YAML-Dateien", number.format(estimate.skippedEntries)) : "");
      setImportLabel(tr("{0} wartet auf die Speicherbestätigung …", archive));
      const what = unity
        ? tr("Roh-Asset-Extraktion: {0} Dateien werden mit ihrer Ordnerstruktur entpackt. .meta-Dateien{1} werden übersprungen; nichts wird als Unity-Projekt nachgebaut.", number.format(estimate.entryCount), estimate.skippedEntries ? tr(", {0} Skripte und Unity-YAML-Dateien (Prefabs, Materialien, Szenen …)", number.format(estimate.skippedEntries)) : tr(", Skripte und Unity-YAML"))
        : tr("{0} ZIP-Einträge werden vollständig entpackt.", number.format(estimate.entryCount));
      const proceed = await confirm(
        tr("{0}\n\nInhalt: {1}\nMit Speicherreserve: {2}\nAm Bibliotheksort verfügbar: {3}\n\nDas Originalarchiv bleibt erhalten.", what, bytes(estimate.uncompressedBytes), bytes(estimate.requiredBytes), bytes(estimate.availableBytes)),
        { title: tr("{0} importieren?", archive), okLabel: tr("Importieren"), cancelLabel: tr("Abbrechen") },
      );
      if (!ownsImport(owner) || owner.stopped) return;
      if (!proceed) { owner.skipped++; return; }
    }
    setImportLabel(tr("Paket wird vorbereitet …"));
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
      if (info.root !== owner.root) throw new Error(tr("Die aktive Bibliothek wurde geändert."));
      setLibrary(info); refreshCatalog();
      setNotice({ tone: "success", message: tr("{0} importiert · {1} {2}{3}.{4}", imported.name, number.format(imported.assetCount), imported.assetCount === 1 ? tr("Asset") : tr("Assets"), skipped, sourceReminder(owner)) });
    } catch (error: unknown) {
      if (owner.stopped) return;
      throw error;
    } finally {
      if (ownsImport(owner)) setImportProgress(null);
    }
  }

  dropImport.current = (paths) => {
    if (!library || actionsDisabled || importOwner.current) {
      setNotice({ tone: "error", message: library ? tr("Bitte den laufenden Vorgang abwarten und danach erneut ablegen.") : tr("Bitte zuerst eine Bibliothek öffnen oder anlegen.") });
      return;
    }
    beginImports(tr("Abgelegte Importquellen werden geprüft …"), () => invoke<ImportSource[]>("dropped_import_sources", { sources: paths }));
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
