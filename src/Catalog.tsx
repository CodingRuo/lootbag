import CatalogCommands, { assetCommands } from "./CatalogCommands";
import ProjectDrag from "./ProjectDrag";
import FilterChips from "./FilterChips";
import { dimensions } from "./workspace";
import type { Workspace } from "./useWorkspace";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { fileSrc } from "./fileSrc.ts";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import AnnotationEditor from "./AnnotationEditor";
import { ImageThumbnail } from "./ImagePreview";
import { FontThumbnail } from "./FontPreview.tsx";
import type { ModelExportSelection } from "./ModelPreview";
import ModelThumbnail, { createCatalogModelThumbnails } from "./ModelThumbnail";
import { previewScope } from "./modelThumbnails.ts";
import { assetKey } from "./imageWorkflows";
import { TrashActions } from "./Trash";
import { type ProjectFolder } from "./ProjectFolders";
import { catalogSelection, dragSources, nextCatalogIndex, storeCatalogView, storedCatalogView, type CatalogSelection, type CatalogView, type DragSource, type SelectionMode } from "./catalogSelection";
import { dragOutHandlers, watchNativeDragOut, type DragOutEnd, type DragPlatform } from "./dragOut.ts";
import { createSoundWaveformQueue } from "./soundWaveforms.ts";
import { createCatalogAudition, formatDuration, stopAuditionOnPagePlay } from "./audioAudition";
import { errorMessage } from "./errorMessage.ts";
import { exportProject, memberRole } from "./projectExport.ts";
import type { CatalogQuery } from "./useCatalogQuery.ts";
import type { useAudioAnalysis } from "./useAudioAnalysis.ts";
import { CATALOG_TYPES, Icon, PAGE_SIZE, archiveName, bytes, isAnimationOnly, mac, native, number, type Act, type Asset, type AssetFile, type AssetPackage, type AudioFilters, type LibraryInfo, type Notice, type Setter } from "./ui.tsx";

type BulkAction = { kind: "addTags"; tags: string[] } | { kind: "addToFolder"; folderId: number } | { kind: "trash" };
type BulkResult = { assetCount: number; fileCount: number };

// Larger models are only parsed on demand in the inspector; BLEND thumbnails have their own 64 MiB cap.
const MAX_MODEL_THUMBNAIL_BYTES = 32 * 1024 * 1024;
// Zero-width spaces after _ and - let long asset names wrap at word joints instead of mid-word.
const wrapName = (name: string) => name.replace(/[_-]/g, "$&\u200b");

// Catalog column: search, filter/view tools, audio analysis, bulk actions, results and paging.
const dragPlatform: DragPlatform = native ? mac ? "mac" : "other" : null;

export default function Catalog({ ws, file, importActive, openLibrary, referenceFolder, createFolder, storage, library, query, audio, selected, setSelected, selection, setSelection, setSelectedFileId, setModelSelection, filteredPackage, filteredFolderPath, projectFolders, actionsDisabled, act, setLibrary, setRevision, setNotice, trashItem, openFile, relinkSource, importPackage, previewGeneration }: {
  ws: Workspace;
  file: AssetFile | null;
  createFolder: () => void;
  openLibrary: () => void;
  importActive: boolean;
  referenceFolder: (archive?: "zip" | "unity") => void;
  library: LibraryInfo;
  storage: string;
  query: CatalogQuery;
  audio: ReturnType<typeof useAudioAnalysis>;
  selected: Asset | null;
  setSelected: Setter<Asset | null>;
  selection: CatalogSelection;
  setSelection: Setter<CatalogSelection>;
  setSelectedFileId: Setter<number | null>;
  setModelSelection: Setter<ModelExportSelection | null>;
  filteredPackage: AssetPackage | undefined;
  filteredFolderPath: string | null;
  projectFolders: ProjectFolder[];
  actionsDisabled: boolean;
  act: Act;
  setLibrary: Setter<LibraryInfo | null>;
  setRevision: Setter<number>;
  setNotice: Setter<Notice | null>;
  trashItem: (kind: "package" | "file", id: number, name: string) => void;
  openFile: (file: AssetFile, packageId: number, reveal: boolean) => void;
  relinkSource: (sourcePackage: AssetPackage) => void;
  importPackage: (zip?: boolean) => void;
  previewGeneration: number;
}) {
  const { text, setText, packageId, folderId, originalFolder, setOriginalFolder, format, setFormat, kind, workflow, tag, setTag, duplicates, setDuplicates,
    audioFilters, offset, setOffset, filters, page, queryLoading, queryError, audioFilterCount, audioFilterError,
    audioResultsStale, setAudioResultsStale, changeAudioFilters, clearFilters, filterPackage, searchActive, saveSearch } = query;
  const [saveName, setSaveName] = useState<string | null>(null);
  const { audioAnalysis, prepareAudioAnalysis, startAudioAnalysis, stopAudioAnalysis, discardAudioAnalysis } = audio;
  const [filtersOpen, setFiltersOpen] = useState(false);
  const catalogType = workflow ?? kind ?? "";
  const [chosenViews, setChosenViews] = useState<Record<string, CatalogView>>({});
  const catalogView = chosenViews[catalogType] ?? storedCatalogView(catalogType);
  const setCatalogView = (view: CatalogView) => { setChosenViews((views) => ({ ...views, [catalogType]: view })); storeCatalogView(catalogType, view); };
  const [auditionFileId, setAuditionFileId] = useState<number | null>(null);
  const [audition] = useState(() => createCatalogAudition(new Audio(),
    async (fileId) => fileSrc(await invoke<string>("resolve_preview", { fileId })), setAuditionFileId, document));
  const [modelThumbnails] = useState(createCatalogModelThumbnails);
  const [soundWaveforms] = useState(() => createSoundWaveformQueue((fileId) => invoke<number[]>("card_waveform", { fileId })));
  const thumbnailScope = previewScope(library?.root ?? "", previewGeneration);
  const activeFilterCount = [originalFolder, format, tag].filter((value) => value !== null).length + Number(duplicates) + audioFilterCount;
  const audioAnalysisScopeLabel = [
    filteredFolderPath ? `Projektordner: ${filteredFolderPath} (mit Unterordnern)` : filteredPackage ? `Paket: ${filteredPackage.name}` : "Gesamte Bibliothek",
    text && `Suche: „${text}“`,
    originalFolder !== null && `Originalordner: ${originalFolder || "Paketwurzel"}`,
    format && `Dateityp: ${format}`,
    tag && `Tag: ${tag}`,
    audioFilterCount > 0 && `Audiofilter: ${[
      audioFilters.minDurationSeconds !== "" && `ab ${audioFilters.minDurationSeconds} s`,
      audioFilters.maxDurationSeconds !== "" && `bis ${audioFilters.maxDurationSeconds} s`,
      audioFilters.channels !== "any" && ({ mono: "Mono", stereo: "Stereo", multi: "mehr als 2 Kanäle" }[audioFilters.channels]),
      audioFilters.analysis !== "any" && ({ notAnalysed: "nicht analysiert", ready: "Analyse vorhanden", error: "Analysefehler" }[audioFilters.analysis]),
    ].filter(Boolean).join(", ")}`,
  ].filter(Boolean).join(" · ");
  const visibleKeys = (page?.items ?? []).map(assetKey);
  const selectedAssets = (page?.items ?? []).filter((asset) => selection.keys.includes(assetKey(asset)));
  const unavailable = actionsDisabled || queryLoading || !!queryError || audioFilterError !== null;
  const bulkDisabled = unavailable || !selectedAssets.length;
  const targets = selectedAssets.length ? selectedAssets : selected ? [selected] : [];
  const commands = !unavailable && selected && file ? assetCommands(ws, query, selected, file, setNotice) : [];
  function focusAsset(asset: Asset) {
    if (assetKey(asset) !== assetKey(selected)) {
      setSelected(asset);
      setSelectedFileId(null);
      setModelSelection(null);
    }
    query.record(asset);
  }
  function contextAsset(asset: Asset) {
    focusAsset(asset);
    if (!selection.keys.includes(assetKey(asset))) setSelection({ keys: [], anchor: assetKey(asset) });
  }
  function clearSelection() {
    setSelection({ keys: [], anchor: null });
    ws.setSelectMode(false);
  }

  const previewOpen = useRef(false);
  useEffect(() => {
    if (previewOpen.current && ws.overlay === null) {
      document.querySelector<HTMLButtonElement>(".asset-item.selected .asset-select")?.focus();
    }
    previewOpen.current = ws.overlay === "preview";
  }, [ws.overlay]);

  function dragOutEnded({ problems, error }: DragOutEnd) {
    if (error) setNotice({ tone: "error", message: errorMessage(error, "Die Auswahl kann nicht herausgezogen werden.") });
    else if (problems.length) setNotice({ tone: "error", message: `Herausziehen unvollständig oder mit Hinweisen: ${problems.join("; ")}` });
  }
  // A fresh token whenever results or selection change; a press only exports if it is unchanged.
  const dragVersion = useRef({ page, selection, token: {} });
  if (dragVersion.current.page !== page || dragVersion.current.selection !== selection) dragVersion.current = { page, selection, token: {} };
  const resultsVersion = dragVersion.current.token;
  // Read when Rust asks about a held press, so the answer uses the current results and selection.
  const dragFiles = useRef((_key: string): DragSource[] | null => null);
  dragFiles.current = (key) => {
    const asset = actionsDisabled || queryLoading ? undefined : page?.items.find((item) => assetKey(item) === key);
    return asset ? dragSources(asset, selectedAssets) : null;
  };
  // setNotice is a state setter, so the first render's handler stays valid.
  useEffect(() => {
    if (dragPlatform !== "mac") return;
    let stop: (() => void) | undefined;
    let active = true;
    watchNativeDragOut(dragOutEnded, (key) => dragFiles.current(key), () => dragVersion.current.token).then((unlisten) => { if (active) stop = unlisten; else unlisten(); }).catch(() => {});
    return () => { active = false; stop?.(); };
  }, []);
  useEffect(() => { modelThumbnails.reset(thumbnailScope); }, [modelThumbnails, thumbnailScope]);
  useEffect(() => () => modelThumbnails.dispose(), [modelThumbnails]);
  useEffect(() => { soundWaveforms.reset(thumbnailScope); }, [soundWaveforms, thumbnailScope]);
  useEffect(() => () => soundWaveforms.dispose(), [soundWaveforms]);
  // New results (page, search or filter change) end the quick audition.
  useEffect(() => { audition.stop(); }, [audition, page]);
  useEffect(() => {
    const detach = stopAuditionOnPagePlay(document, audition);
    return () => { detach(); audition.stop(); };
  }, [audition]);

  function toggleAudition(fileId: number) {
    audition.toggle(fileId).catch((reason: unknown) => setNotice({ tone: "error", message: errorMessage(reason, "Der Sound kann nicht abgespielt werden.") }));
  }

  function refreshAudioResults() {
    setAudioResultsStale(false);
    setSelected(null);
    setSelectedFileId(null);
    setModelSelection(null);
    setRevision((value) => value + 1);
  }

  function savePackageAnnotations(_name: string | undefined, tags: string[]) {
    if (!filteredPackage) return;
    const packageId = filteredPackage.id;
    void act("Paket-Tags werden gespeichert …", async () => {
      await invoke("annotate_package", { packageId, tags });
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setRevision((value) => value + 1);
      setNotice({ tone: "success", message: "Paket-Tags gespeichert." });
    });
  }

  function chooseAsset(asset: Asset, mode: SelectionMode) {
    if (queryLoading) return;
    focusAsset(asset);
    // A normal click inspects an asset. Keep the range anchor without opening the bulk toolbar.
    setSelection(previous => mode === "single" ? { keys: [], anchor: assetKey(asset) }
      : catalogSelection(previous, visibleKeys, assetKey(asset), mode));
  }

  function bulkChange(action: BulkAction, chosen = selectedAssets) {
    if (unavailable || !chosen.length) return;
    void act("Sammelaktion wird gespeichert …", async () => {
      if (action.kind === "trash") {
        const names = chosen.slice(0, 6).map((asset) => `• ${asset.imageGroup?.name ?? asset.name}`).join("\n");
        const proceed = await confirm(`${chosen.length} ausgewählte Katalogeinträge mit allen Formatvarianten in den Papierkorb verschieben?\n\n${names}${chosen.length > 6 ? `\n… und ${chosen.length - 6} weitere` : ""}\n\nMaterialien und Sprite-Sequenzen umfassen alle Maps bzw. Frames.`,
          { title: "Auswahl in Papierkorb verschieben?", kind: "warning", okLabel: "Verschieben", cancelLabel: "Abbrechen" });
        if (!proceed) return;
      }
      const result = await invoke<BulkResult>("bulk_assets", {
        selection: chosen.map((asset) => asset.imageGroup
          ? { kind: "imageGroup", fileId: asset.imageGroup.fileId, workflow: asset.imageGroup.workflow }
          : { kind: "asset", assetId: asset.id }),
        action,
      });
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setRevision((value) => value + 1);
      if (action.kind === "trash") setSelection({ keys: [], anchor: null });
      const count = `${number.format(result.assetCount)} ${result.assetCount === 1 ? "Asset" : "Assets"}`;
      const message = action.kind === "trash"
        ? `${count} mit ${number.format(result.fileCount)} ${result.fileCount === 1 ? "Datei" : "Dateien"} in den Papierkorb verschoben.`
        : action.kind === "addTags" ? `Tags für ${count} ergänzt.` : `${count} dem Projektordner zugeordnet.`;
      setNotice({ tone: "success", message });
    });
  }

  return (
    <main className="catalog" aria-label="Asset-Katalog" onKeyDown={event => {
      if (event.key === "Escape" && !event.defaultPrevented && !ws.overlay && !(event.target as HTMLElement).closest("input, textarea, select, [popover]")) clearSelection();
    }}>
      <CatalogCommands ws={ws} query={query} root={library.root} assetActions={commands} targets={targets}
        disabled={unavailable} importActive={importActive} projectFolders={projectFolders}
        importPackage={importPackage} referenceFolder={referenceFolder} createFolder={createFolder} openLibrary={openLibrary}
        addTags={tags => bulkChange({ kind: "addTags", tags }, targets)}
        addToFolder={id => bulkChange({ kind: "addToFolder", folderId: id }, targets)} />
      <div className="catalog-heading">
        <div>
          {(filteredFolderPath || filteredPackage) && <p className="catalog-path" title={filteredFolderPath ?? filteredPackage?.name}>{filteredFolderPath ?? filteredPackage?.name}</p>}
          <h1>{query.collection?.name ?? CATALOG_TYPES.find((item) => item.value === (workflow ?? kind ?? ""))?.label}</h1>
        </div>
        {folderId !== null && <button className="button outlined" disabled={actionsDisabled} title="Gewählte Varianten, Begleitdateien, manifest.json und CREDITS.md in einen neuen Ordner kopieren"
          onClick={() => void act("Projekt wird exportiert …", async () => {
            const result = await exportProject(folderId, invoke,
              async () => await open({ directory: true, multiple: false, title: `Zielordner für ${filteredFolderPath} auswählen` }),
              (message) => confirm(message, { title: "Vor dem Export", kind: "warning", okLabel: "Exportieren", cancelLabel: "Abbrechen" }));
            if (result?.status === "exported") setNotice({ tone: "success", message: `Projekt exportiert: ${result.path} · ${bytes(result.sizeBytes ?? 0)}` });
          })}><Icon name="download" />Projekt exportieren …</button>}
        <div className="catalog-tools">
          <button className="button outlined selection-toggle" aria-pressed={ws.selectMode}
            onClick={() => ws.selectMode ? clearSelection() : ws.setSelectMode(true)}>{ws.selectMode ? "Fertig" : "Auswählen"}</button>
          <button className={`button outlined filter-toggle ${activeFilterCount ? "active" : ""}`} aria-expanded={filtersOpen}
            aria-controls="catalog-filter-panel" onClick={() => setFiltersOpen((current) => !current)}>
            <Icon name="filter" />Filter{activeFilterCount > 0 && <span className="filter-count">{activeFilterCount}</span>}
          </button>
          <div className="view-switch" role="group" aria-label="Katalogansicht">
            <button className="icon-button" aria-label="Kartenansicht" title="Kartenansicht" aria-pressed={catalogView === "cards"}
              onClick={() => setCatalogView("cards")}><Icon name="grid" /></button>
            <button className="icon-button" aria-label="Listenansicht" title="Listenansicht" aria-pressed={catalogView === "list"}
              onClick={() => setCatalogView("list")}><Icon name="list" /></button>
          </div>
          {selected && <button className="text-button skip-results"
            onClick={() => document.querySelector<HTMLElement>('[data-inspector-tab][aria-selected="true"]')?.focus()}>
            Zu den Details
          </button>}
        </div>
      </div>
      <div className="catalog-options">
        <FilterChips query={query} scope={filteredFolderPath ?? filteredPackage?.name} />
        <div id="catalog-filter-panel" className="catalog-filter-panel" hidden={!filtersOpen}>
          {filteredPackage?.sourceKind === "external" && (
            <section className="source-controls" aria-label="Externe Quelle">
              <div>
                <strong className={filteredPackage.available ? "" : "unavailable"}>{filteredPackage.zip ? `${archiveName(filteredPackage)}-Quelle` : "Externe Quelle"} · {filteredPackage.available ? "erreichbar" : "nicht verfügbar"}</strong>
                <p>{filteredPackage.externalRoot}</p>
              </div>
              <button className="text-button" onClick={() => relinkSource(filteredPackage)} disabled={actionsDisabled}>Quelle neu verknüpfen</button>
            </section>
          )}
          <div className="catalog-filters" aria-label="Katalogfilter">
            <label>
              Originalordner
              <select
                aria-label="Nach Originalordner filtern"
                value={originalFolder === "" ? "/" : originalFolder ?? ""}
                onChange={(event) => {
                  const value = event.target.value;
                  setOriginalFolder(value === "/" ? "" : value || null);
                  setOffset(0);
                }}
              >
                <option value="">Alle Ordner</option>
                {filters.folders.map((folder) => (
                  <option key={folder} value={folder || "/"}>
                    {folder || "Paketwurzel"}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Dateityp
              <select
                aria-label="Nach Dateityp filtern"
                value={format ?? ""}
                onChange={(event) => {
                  setFormat(event.target.value || null);
                  setOffset(0);
                }}
              >
                <option value="">Alle Typen</option>
                {filters.formats.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </label>
            <label>
              Tag
              <select
                aria-label="Nach Tag filtern"
                value={tag ?? ""}
                onChange={(event) => {
                  setTag(event.target.value || null);
                  setOffset(0);
                }}
              >
                <option value="">Alle Tags</option>
                {filters.tags.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </label>
            <label className="checkbox-filter" title="Assets, deren Datei identisch auch in einem anderen Asset oder Paket liegt">
              <input type="checkbox" checked={duplicates} onChange={(event) => { setDuplicates(event.target.checked); setOffset(0); }} />
              Duplikate ({number.format(filters.duplicates)})
            </label>
          </div>
          <section className="audio-filter-section" aria-label="Gespeicherte Audioanalyse">
            <h3>Gespeicherte Audioanalyse</h3>
            <p className="detail-hint">Unbekannte Werte passen auf keine Dauer- oder Kanalgrenze.</p>
            <div className="catalog-filters">
              <label>Dauer ab (Sekunden)
                <input type="number" min="0" step="any" aria-label="Minimale Audiodauer in Sekunden" value={audioFilters.minDurationSeconds} onChange={(event) => changeAudioFilters({ ...audioFilters, minDurationSeconds: event.target.value })} />
              </label>
              <label>Dauer bis (Sekunden)
                <input type="number" min="0" step="any" aria-label="Maximale Audiodauer in Sekunden" value={audioFilters.maxDurationSeconds} onChange={(event) => changeAudioFilters({ ...audioFilters, maxDurationSeconds: event.target.value })} />
              </label>
              <label>Kanäle
                <select aria-label="Nach Audiokanälen filtern" value={audioFilters.channels} onChange={(event) => changeAudioFilters({ ...audioFilters, channels: event.target.value as AudioFilters["channels"] })}>
                  <option value="any">Alle Kanäle</option>
                  <option value="mono">Mono (1)</option>
                  <option value="stereo">Stereo (2)</option>
                  <option value="multi">Mehr als 2</option>
                </select>
              </label>
              <label>Analysestatus
                <select aria-label="Nach Audioanalysestatus filtern" value={audioFilters.analysis} onChange={(event) => changeAudioFilters({ ...audioFilters, analysis: event.target.value as AudioFilters["analysis"] })}>
                  <option value="any">Jeder Status</option>
                  <option value="notAnalysed">Nicht analysiert</option>
                  <option value="ready">Analyse vorhanden</option>
                  <option value="error">Analysefehler</option>
                </select>
              </label>
            </div>
            {audioFilterError && <p className="inline-error" role="alert">{audioFilterError}</p>}
          </section>
          {filteredPackage && (
            <details className="package-annotations">
              <summary>
                Paket-Tags bearbeiten
                {filteredPackage.tags.length ? ` · ${filteredPackage.tags.join(", ")}` : ""}
              </summary>
              <AnnotationEditor
                tags={filteredPackage.tags}
                label="Paket annotieren"
                disabled={actionsDisabled}
                onSave={savePackageAnnotations}
              />
            </details>
          )}
        </div>
        {audioFilterCount > 0 && <div className="audio-filter-refresh">
          <p className="detail-hint" role="status">{audioResultsStale
            ? "Analyse gespeichert. Audiofilter aktualisieren, um die Treffer neu zu prüfen."
            : "Treffer beruhen auf gespeicherten Analysewerten."}</p>
          <button className="text-button" disabled={actionsDisabled || queryLoading || audioFilterError !== null} onClick={refreshAudioResults}>Audiofilter aktualisieren</button>
        </div>}
        {kind === "sound" && <details className="audio-analysis" aria-label="Sounds im Suchbereich analysieren" open={audioAnalysis !== null}>
          <summary>Sounds im Suchbereich analysieren</summary>
          <p className="detail-hint">{audioAnalysisScopeLabel}</p>
          <p className="detail-hint">Umfasst alle passenden Sounds über alle Katalogseiten.</p>
          {audioAnalysis?.phase === "preparing" && <p role="status">Suchbereich wird geprüft …</p>}
          {audioAnalysis?.phase === "prepared" && <p role="status"><strong>{number.format(audioAnalysis.total)} passende Dateivarianten</strong> · Startliste festgehalten.{audioAnalysis.total === 0 && " Keine passenden Sounds. Ändere den Suchbereich oder die gespeicherten Audiofilter."}</p>}
          {audioAnalysis?.progress && <>
            <p role="status">{`${audioAnalysis.phase === "completed" ? audioAnalysis.progress.cancelled ? "Abgebrochen" : "Analyse abgeschlossen" : "Sound-Analyse"} · ${number.format(audioAnalysis.progress.processed)} von ${number.format(audioAnalysis.progress.total)} Dateivarianten`}</p>
            <progress max={audioAnalysis.progress.total || 1} value={audioAnalysis.progress.processed} aria-label="Fortschritt der Sound-Analyse" />
            <p className="detail-hint">{`${number.format(audioAnalysis.progress.ready)} analysiert · ${number.format(audioAnalysis.progress.errors)} Analysefehler · ${number.format(audioAnalysis.progress.skipped)} übersprungen`}</p>
            <p className="detail-hint">Bereits gespeicherte Analysen bleiben erhalten.</p>
          </>}
          {audioAnalysis?.message && <p className="inline-error" role="alert">{audioAnalysis.message}</p>}
          <div className="audio-analysis-actions">
            {(!audioAnalysis || audioAnalysis.phase === "failed" || audioAnalysis.phase === "completed") && <button className="button outlined" disabled={actionsDisabled || audioFilterError !== null} onClick={() => void prepareAudioAnalysis()}>Analyse vorbereiten</button>}
            {audioAnalysis?.phase === "prepared" && <button className="button primary" disabled={actionsDisabled || audioAnalysis.total === 0} onClick={startAudioAnalysis}>Analyse starten</button>}
            {audioAnalysis?.phase === "running" && <button className="button outlined" disabled={audioAnalysis.stopping} onClick={() => void stopAudioAnalysis()}>{audioAnalysis.stopping ? "Wird abgebrochen …" : "Analyse abbrechen"}</button>}
            {(audioAnalysis?.phase === "completed" || audioAnalysis?.phase === "failed") && <button className="text-button" disabled={actionsDisabled || queryLoading || audioFilterError !== null} onClick={refreshAudioResults}>Analyseergebnisse aktualisieren</button>}
            {(audioAnalysis?.phase === "preparing" || audioAnalysis?.phase === "prepared") && <button className="text-button" onClick={() => void discardAudioAnalysis()}>Vorbereitung verwerfen</button>}
          </div>
        </details>}
        <div className="catalog-summary">
          <span role="status">
            {queryError ? null : queryLoading
              ? "Katalog wird durchsucht …"
              : `${number.format(page?.total ?? 0)} ${(page?.total ?? 0) === 1 ? "Asset" : "Assets"}${text ? " gefunden" : " im Katalog"}`}
          </span>
          {catalogView === "cards" && <input className="tile-control" type="range" min={dimensions.thumbnail[0]} max={dimensions.thumbnail[1]}
            aria-label="Vorschaubildgröße" title="Vorschaubildgröße" value={ws.layout.thumbnail}
            onChange={event => ws.resize("thumbnail", event.target.valueAsNumber)} />}
          {query.collection ? null : saveName === null ? searchActive && <button className="text-button" onClick={() => setSaveName(text.trim().slice(0, 100))}>Suche speichern</button>
            : <form className="save-search" onSubmit={(event) => {
              event.preventDefault();
              const name = saveName;
              void act("Suche wird gespeichert …", async () => {
                await saveSearch(name);
                setSaveName(null);
                setNotice({ tone: "success", message: `Suche „${name.trim()}“ gespeichert.` });
              });
            }}>
              <input aria-label="Name der gespeicherten Suche" value={saveName} maxLength={100} required autoFocus placeholder="Name" onChange={(event) => setSaveName(event.target.value)} />
              <button className="text-button" type="submit" disabled={actionsDisabled || !saveName.trim()}>Speichern</button>
              <button className="text-button" type="button" onClick={() => setSaveName(null)}>Abbrechen</button>
            </form>}
          {activeFilterCount > 0 ? <button className="text-button" onClick={() => {
            clearFilters(true); setOffset(0);
          }}>Filter zurücksetzen</button> : !queryError && !searchActive && !query.collection && <span>Nach Name</span>}
        </div>
        {selectedAssets.length || ws.selectMode ? <section className="bulk-toolbar" aria-label="Katalogauswahl">
          <div className="selection-summary">
            <strong role="status">{selectedAssets.length} ausgewählt</strong>
            <button className="text-button" disabled={actionsDisabled || queryLoading} onClick={() => setSelection({ keys: visibleKeys, anchor: visibleKeys[0] ?? null })}>Diese Seite auswählen</button>
            <button className="text-button" disabled={actionsDisabled} onClick={clearSelection}>Auswahl aufheben</button>
          </div>
          <div className="selection-actions">
            <button className="text-button" disabled={bulkDisabled} onClick={() => ws.setOverlay("projects")}>Zum Projekt …</button>
            <button className="text-button" disabled={bulkDisabled} onClick={() => ws.setOverlay("tags")}>Tags ergänzen …</button>
            <button className="text-button" disabled={bulkDisabled} onClick={() => bulkChange({ kind: "trash" })}>Papierkorb …</button>
          </div>
        </section> : null}
      </div>
      {queryError ? (
        <div className="empty-state" role="alert">
          <Icon name="folder" />
          <h2>{audioFilterError ? "Audiofilter prüfen" : "Katalog nicht verfügbar"}</h2>
          <p>{queryError}</p>
          <button
            className="button outlined"
            onClick={() => setRevision((value) => value + 1)}
          >
            Erneut versuchen
          </button>
        </div>
      ) : !page && queryLoading ? (
        <div className="empty-state">
          <span className="spinner" />
          <p>Katalog wird geladen …</p>
        </div>
      ) : page?.items.length ? (
        <div className="catalog-scroll" aria-busy={queryLoading}>
          <div className={`asset-grid ${catalogView} ${folderId !== null ? "project" : ""} ${ws.selectMode || selectedAssets.length ? "has-selection" : ""}`} role="list" aria-label={catalogView === "cards" ? "Asset-Karten" : "Asset-Liste"}>
            {page.items.map((asset, index) => {
              const firstFile = asset.files.find((item) => item.id === asset.imageGroup?.fileId) ?? asset.files[0];
              const folders = Array.from(new Set(asset.files.map((item) => item.originalFolder || "Paketwurzel"))).join(", ");
              const name = asset.imageGroup?.name ?? asset.name;
              const showFilename = !asset.imageGroup && firstFile.originalFilename.replace(/\.[^.]+$/, "") !== name;
              const checked = selection.keys.includes(assetKey(asset));
              const animationOnly = isAnimationOnly(firstFile);
              const traits = animationOnly ? " · Animation" : firstFile.modelTraits?.hasAnimation && firstFile.modelTraits.hasMesh ? " · animiert" : "";
              const sound = asset.kind === "sound";
              const role = folderId === null ? null : memberRole(asset.folderMembers, folderId, projectFolders);
              const duration = sound ? formatDuration(firstFile.audio?.durationSeconds) : null;
              const facts = <span className="asset-facts">{asset.imageGroup ? `${asset.imageGroup.fileCount} ${asset.imageGroup.workflow === "material" ? "Maps" : "Frames"}` : `${firstFile.format}${asset.files.length > 1 ? ` +${asset.files.length - 1}` : ""}${traits}${duration && catalogView === "cards" ? ` · ${duration}` : ""} · ${bytes(firstFile.sizeBytes)}`}</span>;
              return <div role="listitem" key={assetKey(asset)} className={`asset-item ${assetKey(selected) === assetKey(asset) ? "selected" : ""} ${checked ? "bulk-selected" : ""}`}>
                <input type="checkbox" className="asset-checkbox" checked={checked} onChange={() => {}} disabled={actionsDisabled || queryLoading}
                  aria-label={`${asset.imageGroup?.name ?? asset.name} auswählen${asset.imageGroup ? " · gesamte Bildgruppe" : " · alle Varianten"}`}
                  onClick={(event) => chooseAsset(asset, event.shiftKey ? (event.metaKey || event.ctrlKey ? "addRange" : "range") : "toggle")} />
                <button className="icon-button card-favorite favorite" aria-label={name + " als Favorit"} title="Favorit"
                  aria-pressed={query.favorites.includes(asset.id)} onClick={() => query.favorite(asset)}><Icon name="star" /></button>
                {!unavailable && <ProjectDrag name={name} version={resultsVersion}
                  choose={() => { contextAsset(asset); ws.setOverlay("projects"); }}
                  drop={id => bulkChange({ kind: "addToFolder", folderId: id }, checked ? selectedAssets : [asset])} />}
                <TrashActions label={`Datei ${firstFile.originalFilename}`} disabled={unavailable}
                  onShow={() => contextAsset(asset)} commands={assetKey(selected) === assetKey(asset) ? commands : undefined}
                  onTrash={() => trashItem("file", firstFile.id, firstFile.originalFilename)}
                  onOpenFile={firstFile.sourcePreview ? undefined : (reveal) => openFile(firstFile, asset.packageId, reveal)}>
                  <button className="asset-select" data-drag-card={assetKey(asset)} disabled={queryLoading} {...dragOutHandlers({ cardKey: assetKey(asset), version: resultsVersion, sources: () => dragSources(asset, selectedAssets), disabled: actionsDisabled || !!firstFile.sourcePreview, platform: dragPlatform, onEnd: dragOutEnded,
                    onError: (reason) => setNotice({ tone: "error", message: errorMessage(reason, "Die Auswahl kann nicht herausgezogen werden.") }) })} title={`${name}\n${firstFile.originalFilename}\n${asset.packageName} · ${folders}`}
                    onClick={event => {
                      event.currentTarget.focus({ preventScroll: true });
                      chooseAsset(asset, event.shiftKey ? (event.metaKey || event.ctrlKey ? "addRange" : "range")
                        : ws.selectMode || event.metaKey || event.ctrlKey ? "toggle" : "single");
                    }}
                    onKeyUp={(event) => { if (event.key === " ") event.preventDefault(); }}
                    onKeyDown={(event) => {
                      if (event.key === " ") {
                        event.preventDefault();
                        if (event.repeat) return;
                        focusAsset(asset);
                        if (sound && event.shiftKey) { if (firstFile.available) toggleAudition(firstFile.id); }
                        else ws.setOverlay("preview");
                        return;
                      }
                      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
                        event.preventDefault(); setSelection({ keys: visibleKeys, anchor: visibleKeys[0] ?? null }); return;
                      }
                      const grid = event.currentTarget.closest(".asset-grid");
                      if (!grid) return;
                      const columns = catalogView === "list" ? 1 : Math.max(1, getComputedStyle(grid).gridTemplateColumns.split(" ").length);
                      const next = nextCatalogIndex(index, page.items.length, event.key, columns);
                      if (next === null) return;
                      event.preventDefault();
                      grid.querySelectorAll<HTMLButtonElement>(".asset-select")[next]?.focus();
                      if (ws.selectMode && !event.shiftKey) focusAsset(page.items[next]);
                      else if (!event.metaKey && !event.ctrlKey) chooseAsset(page.items[next], event.shiftKey ? "range" : "single");
                    }}
                    aria-pressed={assetKey(selected) === assetKey(asset)}>
                    <span className={`asset-poster ${asset.kind === "image" ? "transparency-background" : ""}`}>
                      {asset.kind === "font" ? <FontThumbnail key={`${thumbnailScope}:${firstFile.id}`} file={firstFile} /> : asset.kind === "image" ? <ImageThumbnail key={`${thumbnailScope}:${firstFile.id}:${firstFile.available}`} fileId={firstFile.id} available={firstFile.available} filename={firstFile.originalFilename} /> : animationOnly ? <Icon name="animation" /> : asset.kind === "model" && (firstFile.format === "BLEND" || firstFile.sizeBytes <= MAX_MODEL_THUMBNAIL_BYTES) ? <ModelThumbnail queue={modelThumbnails} scope={thumbnailScope} fileId={firstFile.id} path={firstFile.relativePath} sizeBytes={firstFile.sizeBytes} format={firstFile.format} available={firstFile.available} fallback={<Icon name="model" />} /> : sound && catalogView === "cards" && firstFile.available ? <ModelThumbnail queue={soundWaveforms} scope={thumbnailScope} fileId={firstFile.id} path={firstFile.relativePath} sizeBytes={firstFile.sizeBytes} format={firstFile.format} available fallback={<Icon name="sound" />} /> : <Icon name={asset.kind} />}
                    </span>
                    <span className="asset-card-copy">
                      <strong>{wrapName(name)}</strong>
                      {showFilename && <span className="asset-filename">{firstFile.originalFilename}</span>}
                      {catalogView === "cards" && role && <span className="role-chip" title="Rolle im Projekt">{role}</span>}
                      {catalogView === "cards" && asset.duplicates > 0 && <span className="role-chip duplicate-chip" title={`Gleicher Inhalt (Stand der letzten Prüfung) in ${asset.duplicates} weiteren ${asset.duplicates === 1 ? "Datei" : "Dateien"}`}>{asset.duplicates + 1}×</span>}
                      {catalogView === "cards" && facts}
                      {asset.imageGroup?.errors.length ? <span className="unavailable">Zuordnung prüfen</span> : null}
                      {!firstFile.available && <span className="unavailable">{storage && library.packages.find(p => p.id === asset.packageId)?.sourceKind === "managed" ? "Bei Bedarf laden" : "Nicht verfügbar"}</span>}
                    </span>
                    {catalogView === "list" && <>
                      {folderId !== null && <span className="asset-column asset-role" title="Rolle im Projekt">{role ?? "—"}</span>}
                      <span className="asset-column" title={asset.packageName}>{asset.packageName}</span>
                      {sound && <span className="asset-column asset-duration">{duration ?? "—"}</span>}
                      {facts}
                    </>}
                  </button>
                </TrashActions>
                {sound && <button className={`asset-audition ${auditionFileId === firstFile.id ? "playing" : ""}`} aria-label={`Anhören: ${name}`}
                  aria-pressed={auditionFileId === firstFile.id} disabled={!firstFile.available} title={auditionFileId === firstFile.id ? "Stoppen" : "Anhören (⇧ Leertaste)"}
                  onClick={() => { query.record(asset); toggleAudition(firstFile.id); }}><Icon name={auditionFileId === firstFile.id ? "pause" : "play"} /></button>}
              </div>;
            })}
          </div>
        </div>
      ) : (
        <div className="empty-state">
          <span className="empty-icon">
            <Icon name={library.assetCount === 0 ? "folder" : "search"} />
          </span>
          <h2>
            {library.assetCount === 0
              ? "Platz für dein erstes Asset."
              : query.collection?.name === "Favoriten" && !query.favorites.length ? "Noch keine Favoriten."
              : query.collection?.name === "Zuletzt verwendet" && !query.recent.length ? "Noch kein Verlauf."
              : "Kein passendes Asset gefunden."}
          </h2>
          <p>
            {library.assetCount === 0
              ? "Importiere einen Ordner oder ein ZIP-Paket."
              : query.collection?.name === "Favoriten" && !query.favorites.length ? "Markiere Assets mit dem Stern."
              : query.collection?.name === "Zuletzt verwendet" && !query.recent.length ? "Öffne ein Asset, um es hier wiederzufinden."
              : "Versuche einen anderen Suchbegriff oder passe die Filter an."}
          </p>
          {library.assetCount === 0 ? (
            mac ? (
              <button
                className="button primary"
                onClick={() => importPackage()}
                disabled={actionsDisabled}
              >
                <Icon name="plus" />
                Erstes Paket importieren
              </button>
            ) : (
              <>
                <button className="button primary" onClick={() => importPackage(false)} disabled={actionsDisabled}>
                  <Icon name="plus" />
                  Ordner importieren
                </button>
                <button className="button primary" onClick={() => importPackage(true)} disabled={actionsDisabled}>
                  <Icon name="plus" />
                  ZIP/Unity importieren
                </button>
              </>
            )
          ) : (
            (query.collection || text || packageId !== null || folderId !== null || originalFolder !== null || format || kind || tag) && (
              <button
                className="button outlined"
                onClick={() => {
                  setText("");
                  filterPackage(null);
                }}
              >
                Suche zurücksetzen
              </button>
            )
          )}
        </div>
      )}
      {page && <footer className="pagination">
        <span>
          {page && page.total > 0
            ? `${number.format(page.offset + 1)}–${number.format(Math.min(page.offset + page.items.length, page.total))} von ${number.format(page.total)}`
            : "0 Assets"}
        </span>
        <div>
          <span title={`${PAGE_SIZE} Assets pro Seite`}>
            Seite {number.format(Math.floor(offset / PAGE_SIZE) + 1)} / {number.format(Math.max(1, Math.ceil((page?.total ?? 0) / PAGE_SIZE)))}
          </span>
          <button
            className="icon-button"
            aria-label="Erste Seite"
            disabled={queryLoading || offset === 0}
            onClick={() => setOffset(0)}
          >
            <Icon name="first" />
          </button>
          <button
            className="icon-button"
            aria-label="Vorherige Seite"
            disabled={queryLoading || offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
          >
            <Icon name="back" />
          </button>
          <button
            className="icon-button"
            aria-label="Nächste Seite"
            disabled={
              queryLoading || !page || offset + PAGE_SIZE >= page.total
            }
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            <Icon name="next" />
          </button>
          <button
            className="icon-button"
            aria-label="Letzte Seite"
            disabled={
              queryLoading || !page || offset + PAGE_SIZE >= page.total
            }
            onClick={() => setOffset(Math.max(0, Math.ceil((page?.total ?? 0) / PAGE_SIZE) - 1) * PAGE_SIZE)}
          >
            <Icon name="last" />
          </button>
        </div>
      </footer>}
    </main>
  );
}
