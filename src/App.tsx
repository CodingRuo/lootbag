import { tr, locale } from "./i18n.ts";
import { useWorkspace } from "./useWorkspace";
import { fitLayout } from "./workspace";
import { Divider } from "./WorkspaceControls";
import QuickLook from "./QuickLook";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { bumpPreviewGeneration } from "./fileSrc.ts";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import type { ModelExportSelection } from "./ModelPreview";
import { TrashDialog, type TrashEntry } from "./Trash";
import { FolderDialog, folderPath, type ProjectFolder } from "./ProjectFolders";
import { PackageInfoDialog } from "./PackageInfoDialog";
import { savePackageInfo, type PackageInfo } from "./packageInfo.ts";
import type { CatalogSelection } from "./catalogSelection";
import { diagnostic, errorMessage } from "./errorMessage.ts";
import { UNITY_FILTER, ZIP_FILTER, archiveName, native, type ArchiveKind, number, type Asset, type AssetFile, type AssetPackage, type LibraryInfo, type Notice } from "./ui.tsx";
import { useCatalogQuery } from "./useCatalogQuery.ts";
import { useAudioAnalysis } from "./useAudioAnalysis.ts";
import { useImportQueue } from "./useImportQueue.ts";
import Header from "./Header";
import Transfers from "./Transfers";
import Onboarding from "./Onboarding";
import Sidebar from "./Sidebar";
import Catalog from "./Catalog";
import Inspector from "./Inspector";

type RescanSummary = { added: number; changed: number; missing: number; ambiguous: string[] };
type EmptiedTrash = { packages: number; files: number; diskErrors: string[] };


export default function App() {
  const ws = useWorkspace();
  const [storage, setStorage] = useState<string | null>(null);
  const [library, setLibrary] = useState<LibraryInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(
    native ? tr("Bibliothek wird geladen …") : null,
  );
  const [notice, setNotice] = useState<Notice | null>(
    native
      ? null
      : {
          tone: "error",
          message:
            tr("Starte die Desktop-App, um deine lokale Bibliothek zu verwenden."),
        },
  );
  const [showFolderDialog, setShowFolderDialog] = useState(false);
  const [infoPackageId, setInfoPackageId] = useState<number | null>(null);
  const infoPackage = library?.packages.find((item) => item.id === infoPackageId);
  const [revision, setRevision] = useState(0);
  // Advanced by rescans, which may change file content under the same id, path and size.
  const [previewGeneration, setPreviewGeneration] = useState(0);
  const [traitsPending, setTraitsPending] = useState(false);
  const [selected, setSelected] = useState<Asset | null>(null);
  const [selection, setSelection] = useState<CatalogSelection>({ keys: [], anchor: null });
  const operationRunning = useRef(false);
  const operationGeneration = useRef(0);
  const mounted = useRef(true);
  const currentLibraryRoot = useRef(library?.root);
  currentLibraryRoot.current = library?.root;
  const [showTrash, setShowTrash] = useState(false);
  const trashGeneration = useRef(0);
  const renderedTrashScope = trashGeneration.current;
  const [selectedFileId, setSelectedFileId] = useState<number | null>(null);
  const [modelSelection, setModelSelection] = useState<ModelExportSelection | null>(null);
  const query = useCatalogQuery({ library, revision, refreshCatalog: () => refreshCatalog(), setSelected, setSelection, setSelectedFileId, setModelSelection, setNotice });
  const { setText, packageId, setPackageId, folderId, setFolderId, format, setOffset, setPage, focusAssetId, focusFileId, audioFilterCount, clearFilters } = query;
  const file = selected?.files.find((item) => item.id === selected?.imageGroup?.fileId)
    ?? selected?.files.find((item) => item.id === selectedFileId)
    ?? (audioFilterCount ? selected?.files[0] : selected?.files.find((item) => item.format === (format ?? "WAV")))
    ?? selected?.files[0] ?? null;
  const selectedPackage = library?.packages.find(
    (item) => item.id === selected?.packageId,
  );
  const filteredPackage = library?.packages.find(
    (item) => item.id === packageId,
  );
  const projectFolders = (library?.folders ?? []).slice().sort((a, b) =>
    folderPath(a.id, library?.folders ?? []).localeCompare(folderPath(b.id, library?.folders ?? []), locale));
  const filteredFolderPath = folderId === null ? null : folderPath(folderId, projectFolders);
  const actionsDisabled = !native || busy !== null;
  const audio = useAudioAnalysis({ library, query, revision, actionsDisabled, operationRunning, act, setNotice });
  // A revision bump would discard prepared or in-flight sound work, so background passes defer theirs until it is idle.
  const audioPhase = audio.audioAnalysis?.phase;
  const audioBusy = useRef(false);
  const refreshAfterAudio = useRef(false);
  audioBusy.current = audioPhase === "preparing" || audioPhase === "prepared" || audioPhase === "running";
  function refreshCatalog() {
    if (audioBusy.current) refreshAfterAudio.current = true;
    else setRevision((value) => value + 1);
  }
  useEffect(() => {
    if (audioBusy.current || !refreshAfterAudio.current) return;
    refreshAfterAudio.current = false;
    setRevision((value) => value + 1);
  }, [audioPhase]);
  const imports = useImportQueue({ library, actionsDisabled, mounted, currentLibraryRoot, setNotice, setLibrary, refreshCatalog });
  // The keychain can finish opening after the initial catalog query, even when paused.
  useEffect(() => {
    if (storage !== "S3") return;
    refreshCatalog();
    // A source drive may have been disconnected or reattached outside Lootbag.
    window.addEventListener("focus", refreshCatalog);
    return () => window.removeEventListener("focus", refreshCatalog);
  }, [storage]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!native) return;
    let active = true;
    invoke<LibraryInfo | null>("get_library")
      .then((info) => {
        if (active) setLibrary(info);
      })
      .catch((error: unknown) => {
        if (active) setNotice({ tone: "error", message: errorMessage(error) });
      })
      .finally(() => {
        if (active) setBusy(null);
      });
    return () => {
      active = false;
    };
  }, []);

  // Background model inspection: counts refresh at most once per second, the page once it finishes.
  const catalogKind = useRef(query.kind);
  catalogKind.current = query.kind;
  useEffect(() => {
    if (!native) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    let refreshed = 0;
    listen<{ done: number; remaining: number }>("model-traits-progress", ({ payload }) => {
      if (!active) return;
      setTraitsPending(payload.remaining > 0);
      if (!payload.done || (payload.remaining > 0 && Date.now() - refreshed < 1000)) return;
      refreshed = Date.now();
      invoke<LibraryInfo | null>("get_library")
        .then((info) => { if (active && info && info.root === currentLibraryRoot.current) setLibrary(info); })
        .catch(() => {});
      // Sound results cannot change, and a revision bump would discard a running sound analysis.
      if (payload.remaining === 0 && catalogKind.current !== "sound") setRevision((value) => value + 1);
    }).then((stop) => { if (active) unlisten = stop; else stop(); }).catch(() => {});
    // Duplicate counts, auto-tags and the filter change only once their pass has finished.
    const stops: (() => void)[] = [];
    listen<string>("library-synced", ({ payload }) => {
      if (!active || payload !== currentLibraryRoot.current) return;
      invoke<LibraryInfo>("get_library").then((next) => {
        if (!active || next.root !== payload || next.root !== currentLibraryRoot.current) return;
        setLibrary(next);
        refreshCatalog();
      }).catch(() => {});
    }).then((stop) => { if (active) stops.push(stop); else stop(); }).catch(() => {});
    for (const event of ["file-hashes-progress", "auto-tags-progress"]) {
      // A hashing run may only drop hashes of changed files (`invalidated`), which changes duplicates too.
      listen<{ done: number; remaining: number; invalidated?: number }>(event, ({ payload }) => {
        if (!active || !(payload.done || payload.invalidated) || payload.remaining !== 0) return;
        refreshCatalog();
      }).then((stop) => { if (active) stops.push(stop); else stop(); }).catch(() => {});
    }
    return () => { active = false; unlisten?.(); stops.forEach((stop) => stop()); };
  }, []);

  // Watched external folders: checked on activation and on focus (throttled by the backend).
  useEffect(() => {
    const root = library?.root;
    if (!native || !root) return;
    const check = () => {
      invoke<{ message: string; summary: unknown }[]>("check_watched_sources")
        .then(async (notices) => {
          if (!notices.length || currentLibraryRoot.current !== root) return;
          if (notices.some((notice) => notice.summary)) {
            const info = await invoke<LibraryInfo>("get_library");
            if (currentLibraryRoot.current !== root) return;
            setLibrary(info);
            bumpPreviewGeneration();
            setPreviewGeneration((value) => value + 1);
            refreshCatalog();
          }
          setNotice({ tone: notices.some((notice) => !notice.summary) ? "error" : "success", message: notices.map((notice) => diagnostic(notice.message)).join(" ") });
        })
        .catch(() => {});
    };
    check();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [library?.root]);

  useEffect(() => { setModelSelection(null); }, [library?.root, file?.id, file?.available, !!file?.sourcePreview, selected?.imageGroup?.workflow, selectedPackage?.externalRoot]);

  async function act(label: string, operation: (isCurrent: () => boolean) => Promise<void>) {
    if (actionsDisabled || operationRunning.current) return;
    const generation = ++operationGeneration.current;
    const isCurrent = () => mounted.current && operationGeneration.current === generation;
    operationRunning.current = true;
    setBusy(label);
    setNotice(null);
    try {
      await operation(isCurrent);
    } catch (error: unknown) {
      if (isCurrent()) setNotice({ tone: "error", message: errorMessage(error) });
    } finally {
      if (isCurrent()) { operationRunning.current = false; setBusy(null); }
    }
  }

  function useLibrary(info: LibraryInfo) {
    trashGeneration.current++;
    imports.resetImport();
    ws.setOverlay(null);
    ws.setSelectMode(false);
    query.setCollection(null);
    if (info.root !== library?.root) setStorage(null);
    currentLibraryRoot.current = info.root;
    operationGeneration.current++; operationRunning.current = false; setBusy(null);
    setSelected(null);
    setSelection({ keys: [], anchor: null });
    setSelectedFileId(null);
    setModelSelection(null);
    setShowTrash(false);
    setShowFolderDialog(false);
    setInfoPackageId(null);
    setFolderId(null);
    focusAssetId.current = null;
    focusFileId.current = null;
    setPage(null);
    setText("");
    setPackageId(null);
    clearFilters();
    setOffset(0);
    setLibrary(info);
    setRevision((value) => value + 1);
  }

  function createLibrary(chooseLocation: boolean) {
    void act(tr("Bibliothek wird angelegt …"), async (isCurrent) => {
      const root = chooseLocation
        ? await open({
            directory: true,
            multiple: false,
            title: tr("Leeren Ordner für die Bibliothek auswählen"),
          })
        : null;
      if (!isCurrent() || (chooseLocation && !root)) return;
      const info = await invoke<LibraryInfo>("create_library", { root });
      if (isCurrent()) useLibrary(info);
    });
  }

  function openLibrary() {
    void act(tr("Bibliothek wird geöffnet …"), async (isCurrent) => {
      const root = await open({
        directory: true,
        multiple: false,
        title: tr("Bestehende Bibliothek öffnen"),
      });
      if (!isCurrent() || !root) return;
      const info = await invoke<LibraryInfo>("open_library", { root });
      if (isCurrent()) useLibrary(info);
    });
  }

  function referenceFolder(archive?: ArchiveKind) {
    void act(tr("Externe Quelle wird eingelesen …"), async () => {
      const source = await open(archive === "zip" ? { multiple: false, filters: ZIP_FILTER, title: tr("ZIP-Paket ohne Entpacken einbinden") }
        : archive === "unity" ? { multiple: false, filters: UNITY_FILTER, title: tr("Unity-Paket ohne Entpacken einbinden") }
        : { directory: true, multiple: false, title: tr("Externen Asset-Ordner einbinden") });
      if (!source) return;
      // The backend tells ZIPs and Unity packages apart by their extension.
      const referenced = await invoke<AssetPackage>(archive ? "reference_zip" : "reference_folder", { source });
      setLibrary(await invoke<LibraryInfo>("get_library"));
      query.setCollection(null);
      setPackageId(referenced.id);
      setFolderId(null);
      clearFilters();
      setText("");
      setOffset(0);
      setRevision((value) => value + 1);
      setNotice({ tone: "success", message: tr("{0} {1} eingebunden · {2} Assets.", referenced.name, referenced.zip ? tr("als {0}", archiveName(referenced)) : tr("extern"), number.format(referenced.assetCount)) });
    });
  }

  function refreshSources() {
    void act(tr("Quellen werden geprüft …"), async () => {
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setRevision((value) => value + 1);
    });
  }

  function relinkSource(sourcePackage: AssetPackage) {
    void act(tr("Quelle wird neu verknüpft …"), async () => {
      const source = await open(sourcePackage.zip ? { multiple: false, filters: sourcePackage.unity ? UNITY_FILTER : ZIP_FILTER, title: tr("Verschobenes ursprüngliches {0} auswählen", archiveName(sourcePackage)) }
        : { directory: true, multiple: false, title: tr("Verschobenen ursprünglichen Quellordner auswählen") });
      if (!source) return;
      await invoke<AssetPackage>("relink_source", { packageId: sourcePackage.id, source });
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setRevision((value) => value + 1);
      setNotice({ tone: "success", message: tr("{0} neu verknüpft.", sourcePackage.name) });
    });
  }

  function openFile(file: AssetFile, packageId: number, reveal: boolean) {
    void act(reveal ? tr("Datei wird gezeigt …") : tr("Datei wird geöffnet …"), async () => {
      await invoke("open_file", { fileId: file.id, reveal });
      const archive = library?.packages.find((item) => item.id === packageId);
      if (archive?.zip) {
        const name = archiveName(archive);
        setNotice({ tone: "success", message: tr("{0} ist eine Cache-Kopie aus dem {1}. Änderungen daran werden nicht ins {2} zurückgeschrieben.", file.originalFilename, name, name) });
      }
    });
  }

  function rescanPackage(id: number, name: string) {
    void act(tr("Paket wird neu eingelesen …"), async () => {
      const summary = await invoke<RescanSummary>("rescan_package", { packageId: id });
      setLibrary(await invoke<LibraryInfo>("get_library"));
      bumpPreviewGeneration();
      setPreviewGeneration((value) => value + 1);
      setRevision((value) => value + 1);
      const ambiguous = summary.ambiguous.length ? tr(" · Mehrdeutige Gruppen: {0}", summary.ambiguous.join(", ")) : "";
      setNotice({ tone: "success", message: tr("{0} neu eingelesen · {1} neu, {2} geändert, {3} fehlen{4}.", name, number.format(summary.added), number.format(summary.changed), number.format(summary.missing), ambiguous) });
    });
  }

  function watchPackage(item: AssetPackage) {
    void act(item.watched ? tr("Beobachtung wird beendet …") : tr("Ordner wird beobachtet …"), async () => {
      await invoke("set_watched", { packageId: item.id, watched: !item.watched });
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setNotice({ tone: "success", message: item.watched ? tr("{0} wird nicht mehr beobachtet.", item.name) : tr("{0} wird beobachtet. Änderungen werden beim Öffnen der Bibliothek und bei Rückkehr zur App eingelesen.", item.name) });
    });
  }

  function trashItem(kind: "package" | "file", id: number, name: string) {
    void act(tr("Eintrag wird in den Papierkorb verschoben …"), async () => {
      await invoke(kind === "package" ? "trash_package" : "trash_file", kind === "package" ? { packageId: id } : { fileId: id });
      setSelected(null);
      setSelectedFileId(null);
      setPage(null);
      focusAssetId.current = null;
      focusFileId.current = null;
      if (kind === "package" && packageId === id) setPackageId(null);
      clearFilters(true);
      setOffset(0);
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setRevision((value) => value + 1);
      setNotice({ tone: "success", message: tr("{0} in den Papierkorb verschoben.", name) });
    });
  }

  function restoreTrash(entry: TrashEntry) {
    void act(tr("Eintrag wird wiederhergestellt …"), async () => {
      await invoke("restore_trash", { trashId: entry.id });
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setRevision((value) => value + 1);
      setNotice({ tone: "success", message: tr("{0} wiederhergestellt.", entry.name) });
    });
  }

  function closeTrash(scope: number) {
    if (trashGeneration.current !== scope) return;
    trashGeneration.current++;
    setShowTrash(false);
  }

  function emptyTrash(entries: TrashEntry[]) {
    if (!entries.length) return;
    void act(tr("Papierkorb wird geleert …"), async (isCurrent) => {
      const packages = entries.filter((entry) => entry.fileId === null).length;
      const names = entries.slice(0, 8).map((entry) => `• ${entry.name}`).join("\n");
      const proceed = await confirm(
        tr("{0} Pakete und {1} Dateien endgültig löschen?\n\n{2}{3}\n\nImportierte Paketdaten werden von der Festplatte gelöscht. Bei externen Paketen werden nur die Katalogeinträge entfernt; die Originale bleiben unverändert. Annotationen und Projektzuordnungen gehen verloren. Dies kann nicht rückgängig gemacht werden.", number.format(packages), number.format(entries.length - packages), names, entries.length > 8 ? tr("\n… und {0} weitere", entries.length - 8) : ""),
        { title: tr("Papierkorb leeren?"), kind: "warning", okLabel: tr("Endgültig löschen"), cancelLabel: tr("Abbrechen") },
      );
      if (!proceed || !isCurrent()) return;
      const result = await invoke<EmptiedTrash>("empty_trash");
      const info = await invoke<LibraryInfo>("get_library");
      if (!isCurrent()) return;
      setLibrary(info);
      setRevision((value) => value + 1);
      setNotice(result.diskErrors.length
        ? { tone: "error", message: tr("Papierkorb geleert, aber {0} Pfade konnten nicht von der Festplatte gelöscht werden: {1}", result.diskErrors.length, result.diskErrors.map(diagnostic).join("; ")) }
        : { tone: "success", message: tr("Papierkorb geleert: {0} Pakete und {1} Dateien endgültig gelöscht.", number.format(result.packages), number.format(result.files)) });
    });
  }

  function editPackageInfo(id: number) {
    setNotice(null);
    setInfoPackageId(id);
  }

  function saveInfo(id: number, form: Record<keyof PackageInfo, string>) {
    void act(tr("Paketinfo wird gespeichert …"), async () => {
      await savePackageInfo(invoke, id, form);
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setInfoPackageId(null);
      setNotice({ tone: "success", message: tr("Paketinfo gespeichert.") });
    });
  }

  function createFolder(name: string, parentId: number | null) {
    void act(tr("Projektordner wird angelegt …"), async () => {
      await invoke<ProjectFolder>("create_folder", { name, parentId });
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setShowFolderDialog(false);
      setNotice({ tone: "success", message: tr("Projektordner angelegt.") });
    });
  }

  const panes = fitLayout(ws.layout, ws.width);
  const inspector = library && <Inspector ws={ws} storage={storage ?? ""} library={library} query={query} selected={selected} setSelected={setSelected} file={file} selectedPackage={selectedPackage} projectFolders={projectFolders}
            modelSelection={modelSelection} setModelSelection={setModelSelection} setSelectedFileId={setSelectedFileId} actionsDisabled={actionsDisabled}
            act={act} setLibrary={setLibrary} setRevision={setRevision} refreshCatalog={refreshCatalog} setNotice={setNotice} trashItem={trashItem} openFile={openFile} relinkSource={relinkSource} editPackageInfo={editPackageInfo} previewGeneration={previewGeneration} />;
  return (
    <div className={`app-shell z30-grid ${library ? "editor-shell" : ""}`}>
      <Header ws={ws} query={query} library={library} actionsDisabled={actionsDisabled} busy={busy} notice={notice} setNotice={setNotice}
        importLabel={imports.importLabel} dropHover={imports.dropHover} importActive={imports.importActive} importProgress={imports.importProgress} cancelling={imports.cancelling}
        cancelImport={imports.cancelImport} importPackage={imports.importPackage} />
      {!library ? (
        <Onboarding actionsDisabled={actionsDisabled} createLibrary={createLibrary} openLibrary={openLibrary} />
      ) : (
        <div className={`workspace${ws.layout.hideLeft ? " hide-left" : ""}${ws.layout.hideRight ? " hide-right" : ""}`}
          style={{ "--left": panes.left + "px", "--right": panes.right + "px", "--tile": ws.layout.thumbnail + "px" } as React.CSSProperties}>
          <Sidebar query={query} storage={storage} importing={imports.importActive} savedSearches={query.savedSearches} searchJson={query.searchJson} applySavedSearch={query.applySavedSearch} deleteSavedSearch={query.deleteSavedSearch} library={library} traitsPending={traitsPending} catalogType={query.workflow ?? query.kind ?? ""} chooseType={query.chooseType} openLibrary={openLibrary} referenceFolder={referenceFolder} packageId={packageId} folderId={folderId} projectFolders={projectFolders} actionsDisabled={actionsDisabled}
            filterPackage={query.filterPackage} filterFolder={query.filterFolder} trashItem={trashItem} editPackageInfo={editPackageInfo} rescanPackage={rescanPackage} watchPackage={watchPackage} refreshSources={refreshSources}
            setNotice={setNotice} setShowFolderDialog={setShowFolderDialog} setShowTrash={setShowTrash} trashGeneration={trashGeneration} />
          <Divider ws={ws} side="left" size={panes.left} />
          <Catalog ws={ws} file={file} referenceFolder={referenceFolder} importActive={imports.importActive}
            createFolder={() => setShowFolderDialog(true)} openLibrary={openLibrary} storage={storage ?? ""} library={library} query={query} audio={audio} selected={selected} setSelected={setSelected} selection={selection} setSelection={setSelection}
            setSelectedFileId={setSelectedFileId} setModelSelection={setModelSelection} filteredPackage={filteredPackage} filteredFolderPath={filteredFolderPath}
            projectFolders={projectFolders} actionsDisabled={actionsDisabled} act={act} setLibrary={setLibrary} setRevision={setRevision} setNotice={setNotice}
            trashItem={trashItem} openFile={openFile} relinkSource={relinkSource} importPackage={imports.importPackage} previewGeneration={previewGeneration} />
          <Divider ws={ws} side="right" size={panes.right} />
          {ws.overlay === "preview" ? <QuickLook page={query.page} loading={query.queryLoading} selected={selected}
            select={asset => { setSelected(asset); setSelectedFileId(null); setModelSelection(null); query.record(asset); }}
            changePage={query.setOffset} close={() => ws.setOverlay(null)}>
            {inspector}
          </QuickLook> : inspector}
        </div>
      )}
      {library && <Transfers storageButton={ws.storageButton} key={library.root} library={library} selected={filteredPackage ?? selectedPackage}
        onStorage={setStorage} refresh={refreshCatalog} newLibrary={() => createLibrary(true)}
        importing={imports.importActive || actionsDisabled} />}
      {library && showFolderDialog && (
        <FolderDialog folders={projectFolders} parentId={folderId} disabled={actionsDisabled} notice={notice}
          onCreate={createFolder} onClose={() => setShowFolderDialog(false)} />
      )}
      {infoPackage && (
        <PackageInfoDialog key={infoPackage.id} pkg={infoPackage} disabled={actionsDisabled} notice={notice}
          onSave={(form) => saveInfo(infoPackage.id, form)} onClose={() => setInfoPackageId(null)} />
      )}
      {library && showTrash && (
        <TrashDialog root={library.root} revision={revision} disabled={actionsDisabled} notice={notice}
          onClose={() => closeTrash(renderedTrashScope)} onRestore={restoreTrash} onEmpty={emptyTrash} />
      )}
    </div>
  );
}
