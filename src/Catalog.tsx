import { tr } from "./i18n.ts";
import CatalogCommands, { assetCommands } from "./CatalogCommands";
import ProjectDrag from "./ProjectDrag";
import FilterChips from "./FilterChips";
import { dimensions } from "./workspace";
import { engines, type Workspace } from "./useWorkspace";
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
import { diagnostic, errorMessage } from "./errorMessage.ts";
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
    filteredFolderPath ? tr("Projektordner: {0} (mit Unterordnern)", filteredFolderPath) : filteredPackage ? tr("Paket: {0}", filteredPackage.name) : tr("Gesamte Bibliothek"),
    text && tr("Suche: „{0}“", text),
    originalFolder !== null && tr("Originalordner: {0}", originalFolder || tr("Paketwurzel")),
    format && tr("Dateityp: {0}", format),
    tag && `Tag: ${tag}`,
    audioFilterCount > 0 && tr("Audiofilter: {0}", [
      audioFilters.minDurationSeconds !== "" && tr("ab {0} s", audioFilters.minDurationSeconds),
      audioFilters.maxDurationSeconds !== "" && tr("bis {0} s", audioFilters.maxDurationSeconds),
      audioFilters.channels !== "any" && ({ mono: "Mono", stereo: "Stereo", multi: tr("mehr als 2 Kanäle") }[audioFilters.channels]),
      audioFilters.analysis !== "any" && ({ notAnalysed: tr("nicht analysiert"), ready: tr("Analyse vorhanden"), error: tr("Analysefehler") }[audioFilters.analysis]),
    ].filter(Boolean).join(", ")),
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
    if (error) setNotice({ tone: "error", message: errorMessage(error, tr("Die Auswahl kann nicht herausgezogen werden.")) });
    else if (problems.length) setNotice({ tone: "error", message: tr("Herausziehen unvollständig oder mit Hinweisen: {0}", problems.map(diagnostic).join("; ")) });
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
    audition.toggle(fileId).catch((reason: unknown) => setNotice({ tone: "error", message: errorMessage(reason, tr("Der Sound kann nicht abgespielt werden.")) }));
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
    void act(tr("Paket-Tags werden gespeichert …"), async () => {
      await invoke("annotate_package", { packageId, tags });
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setRevision((value) => value + 1);
      setNotice({ tone: "success", message: tr("Paket-Tags gespeichert.") });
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
    void act(tr("Sammelaktion wird gespeichert …"), async () => {
      if (action.kind === "trash") {
        const names = chosen.slice(0, 6).map((asset) => `• ${asset.imageGroup?.name ?? asset.name}`).join("\n");
        const proceed = await confirm(tr("{0} ausgewählte Katalogeinträge mit allen Formatvarianten in den Papierkorb verschieben?\n\n{1}{2}\n\nMaterialien und Sprite-Sequenzen umfassen alle Maps bzw. Frames.", chosen.length, names, chosen.length > 6 ? tr("\n… und {0} weitere", chosen.length - 6) : ""),
          { title: tr("Auswahl in Papierkorb verschieben?"), kind: "warning", okLabel: tr("Verschieben"), cancelLabel: tr("Abbrechen") });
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
      const count = `${number.format(result.assetCount)} ${result.assetCount === 1 ? tr("Asset") : tr("Assets")}`;
      const message = action.kind === "trash"
        ? tr("{0} mit {1} {2} in den Papierkorb verschoben.", count, number.format(result.fileCount), result.fileCount === 1 ? tr("Datei") : tr("Dateien"))
        : action.kind === "addTags" ? tr("Tags für {0} ergänzt.", count) : tr("{0} dem Projektordner zugeordnet.", count);
      setNotice({ tone: "success", message });
    });
  }

  return (
    <main className="catalog" aria-label={tr("Asset-Katalog")} onKeyDown={event => {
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
          <h1>{query.collection ? tr(query.collection.name) : CATALOG_TYPES.find((item) => item.value === (workflow ?? kind ?? ""))?.label}</h1>
        </div>
        <div className="catalog-tools">
          <button className="button outlined selection-toggle" aria-pressed={ws.selectMode}
            onClick={() => ws.selectMode ? clearSelection() : ws.setSelectMode(true)}>{ws.selectMode ? tr("Fertig") : tr("Auswählen")}</button>
          <button className={`button outlined filter-toggle ${activeFilterCount ? "active" : ""}`} aria-expanded={filtersOpen}
            aria-controls="catalog-filter-panel" onClick={() => setFiltersOpen((current) => !current)}>
            <Icon name="filter" />{tr("Filter")}{activeFilterCount > 0 && <span className="filter-count">{activeFilterCount}</span>}
          </button>
          <div className="view-switch" role="group" aria-label={tr("Katalogansicht")}>
            <button className="icon-button" aria-label={tr("Kartenansicht")} title={tr("Kartenansicht")} aria-pressed={catalogView === "cards"}
              onClick={() => setCatalogView("cards")}><Icon name="grid" /></button>
            <button className="icon-button" aria-label={tr("Listenansicht")} title={tr("Listenansicht")} aria-pressed={catalogView === "list"}
              onClick={() => setCatalogView("list")}><Icon name="list" /></button>
          </div>
          {selected && <button className="text-button skip-results"
            onClick={() => document.querySelector<HTMLElement>('[data-inspector-tab][aria-selected="true"]')?.focus()}>
            {tr("Zu den Details")}
          </button>}
        </div>
      </div>
      {folderId !== null && <div className="project-destinations">
        <button className="button outlined" disabled={actionsDisabled} title={tr("Gewählte Varianten, Begleitdateien, manifest.json und CREDITS.md in einen neuen Ordner kopieren")}
          onClick={() => void act(tr("Projekt wird exportiert …"), async () => {
            const result = await exportProject(folderId, invoke,
              async () => await open({ directory: true, multiple: false, title: tr("Zielordner für {0} auswählen", filteredFolderPath) }),
              (message) => confirm(message, { title: tr("Vor dem Export"), kind: "warning", okLabel: tr("Exportieren"), cancelLabel: tr("Abbrechen") }));
            if (result?.status === "exported") setNotice({ tone: "success", message: tr("Projekt exportiert: {0} · {1}", result.path, bytes(result.sizeBytes ?? 0)) });
        })}><Icon name="download" />{tr("Projekt exportieren …")}</button>
        <div className="engine-actions" role="group" aria-label={tr("An Engine senden")}>
          {engines.map(engine => <button key={engine} className="button outlined" disabled={actionsDisabled}
            aria-label={tr("An {0} senden …", engine)} title={tr("An {0} senden …", engine)} onClick={() => ws.setOverlay(engine)}>
            <Icon name="arrow" />{engine}
          </button>)}
        </div>
      </div>}
      <div className="catalog-options">
        <FilterChips query={query} scope={filteredFolderPath ?? filteredPackage?.name} />
        <div id="catalog-filter-panel" className="catalog-filter-panel" hidden={!filtersOpen}>
          {filteredPackage?.sourceKind === "external" && (
            <section className="source-controls" aria-label={tr("Externe Quelle")}>
              <div>
                <strong className={filteredPackage.available ? "" : "unavailable"}>{filteredPackage.zip ? tr("{0}-Quelle", archiveName(filteredPackage)) : tr("Externe Quelle")} · {filteredPackage.available ? tr("erreichbar") : tr("nicht verfügbar")}</strong>
                <p>{filteredPackage.externalRoot}</p>
              </div>
              <button className="text-button" onClick={() => relinkSource(filteredPackage)} disabled={actionsDisabled}>{tr("Quelle neu verknüpfen")}</button>
            </section>
          )}
          <div className="catalog-filters" aria-label={tr("Katalogfilter")}>
            <label>
              {tr("Originalordner")}
              <select
                aria-label={tr("Nach Originalordner filtern")}
                value={originalFolder === "" ? "/" : originalFolder ?? ""}
                onChange={(event) => {
                  const value = event.target.value;
                  setOriginalFolder(value === "/" ? "" : value || null);
                  setOffset(0);
                }}
              >
                <option value="">{tr("Alle Ordner")}</option>
                {filters.folders.map((folder) => (
                  <option key={folder} value={folder || "/"}>
                    {folder || tr("Paketwurzel")}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {tr("Dateityp")}
              <select
                aria-label={tr("Nach Dateityp filtern")}
                value={format ?? ""}
                onChange={(event) => {
                  setFormat(event.target.value || null);
                  setOffset(0);
                }}
              >
                <option value="">{tr("Alle Typen")}</option>
                {filters.formats.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </label>
            <label>
              Tag
              <select
                aria-label={tr("Nach Tag filtern")}
                value={tag ?? ""}
                onChange={(event) => {
                  setTag(event.target.value || null);
                  setOffset(0);
                }}
              >
                <option value="">{tr("Alle Tags")}</option>
                {filters.tags.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </label>
            <label className="checkbox-filter" title={tr("Assets, deren Datei identisch auch in einem anderen Asset oder Paket liegt")}>
              <input type="checkbox" checked={duplicates} onChange={(event) => { setDuplicates(event.target.checked); setOffset(0); }} />
              {tr("Duplikate (")}{number.format(filters.duplicates)})
            </label>
          </div>
          <section className="audio-filter-section" aria-label={tr("Gespeicherte Audioanalyse")}>
            <h3>{tr("Gespeicherte Audioanalyse")}</h3>
            <p className="detail-hint">{tr("Unbekannte Werte passen auf keine Dauer- oder Kanalgrenze.")}</p>
            <div className="catalog-filters">
              <label>{tr("Dauer ab (Sekunden)")}
                <input type="number" min="0" step="any" aria-label={tr("Minimale Audiodauer in Sekunden")} value={audioFilters.minDurationSeconds} onChange={(event) => changeAudioFilters({ ...audioFilters, minDurationSeconds: event.target.value })} />
              </label>
              <label>{tr("Dauer bis (Sekunden)")}
                <input type="number" min="0" step="any" aria-label={tr("Maximale Audiodauer in Sekunden")} value={audioFilters.maxDurationSeconds} onChange={(event) => changeAudioFilters({ ...audioFilters, maxDurationSeconds: event.target.value })} />
              </label>
              <label>{tr("Kanäle")}
                <select aria-label={tr("Nach Audiokanälen filtern")} value={audioFilters.channels} onChange={(event) => changeAudioFilters({ ...audioFilters, channels: event.target.value as AudioFilters["channels"] })}>
                  <option value="any">{tr("Alle Kanäle")}</option>
                  <option value="mono">Mono (1)</option>
                  <option value="stereo">Stereo (2)</option>
                  <option value="multi">{tr("Mehr als 2")}</option>
                </select>
              </label>
              <label>{tr("Analysestatus")}
                <select aria-label={tr("Nach Audioanalysestatus filtern")} value={audioFilters.analysis} onChange={(event) => changeAudioFilters({ ...audioFilters, analysis: event.target.value as AudioFilters["analysis"] })}>
                  <option value="any">{tr("Jeder Status")}</option>
                  <option value="notAnalysed">{tr("Nicht analysiert")}</option>
                  <option value="ready">{tr("Analyse vorhanden")}</option>
                  <option value="error">{tr("Analysefehler")}</option>
                </select>
              </label>
            </div>
            {audioFilterError && <p className="inline-error" role="alert">{audioFilterError}</p>}
          </section>
          {filteredPackage && (
            <details className="package-annotations">
              <summary>
                {tr("Paket-Tags bearbeiten")}
                {filteredPackage.tags.length ? ` · ${filteredPackage.tags.join(", ")}` : ""}
              </summary>
              <AnnotationEditor
                tags={filteredPackage.tags}
                label={tr("Paket annotieren")}
                disabled={actionsDisabled}
                onSave={savePackageAnnotations}
              />
            </details>
          )}
        </div>
        {audioFilterCount > 0 && <div className="audio-filter-refresh">
          <p className="detail-hint" role="status">{audioResultsStale
            ? tr("Analyse gespeichert. Audiofilter aktualisieren, um die Treffer neu zu prüfen.")
            : tr("Treffer beruhen auf gespeicherten Analysewerten.")}</p>
          <button className="text-button" disabled={actionsDisabled || queryLoading || audioFilterError !== null} onClick={refreshAudioResults}>{tr("Audiofilter aktualisieren")}</button>
        </div>}
        {kind === "sound" && <details className="audio-analysis" aria-label={tr("Sounds im Suchbereich analysieren")} open={audioAnalysis !== null}>
          <summary>{tr("Sounds im Suchbereich analysieren")}</summary>
          <p className="detail-hint">{audioAnalysisScopeLabel}</p>
          <p className="detail-hint">{tr("Umfasst alle passenden Sounds über alle Katalogseiten.")}</p>
          {audioAnalysis?.phase === "preparing" && <p role="status">{tr("Suchbereich wird geprüft …")}</p>}
          {audioAnalysis?.phase === "prepared" && <p role="status"><strong>{number.format(audioAnalysis.total)} {tr("passende Dateivarianten")}</strong> {tr("· Startliste festgehalten.")}{audioAnalysis.total === 0 && tr(" Keine passenden Sounds. Ändere den Suchbereich oder die gespeicherten Audiofilter.")}</p>}
          {audioAnalysis?.progress && <>
            <p role="status">{tr("{0} · {1} von {2} Dateivarianten", audioAnalysis.phase === "completed" ? audioAnalysis.progress.cancelled ? tr("Abgebrochen") : tr("Analyse abgeschlossen") : tr("Sound-Analyse"), number.format(audioAnalysis.progress.processed), number.format(audioAnalysis.progress.total))}</p>
            <progress max={audioAnalysis.progress.total || 1} value={audioAnalysis.progress.processed} aria-label={tr("Fortschritt der Sound-Analyse")} />
            <p className="detail-hint">{tr("{0} analysiert · {1} Analysefehler · {2} übersprungen", number.format(audioAnalysis.progress.ready), number.format(audioAnalysis.progress.errors), number.format(audioAnalysis.progress.skipped))}</p>
            <p className="detail-hint">{tr("Bereits gespeicherte Analysen bleiben erhalten.")}</p>
          </>}
          {audioAnalysis?.message && <p className="inline-error" role="alert">{audioAnalysis.message}</p>}
          <div className="audio-analysis-actions">
            {(!audioAnalysis || audioAnalysis.phase === "failed" || audioAnalysis.phase === "completed") && <button className="button outlined" disabled={actionsDisabled || audioFilterError !== null} onClick={() => void prepareAudioAnalysis()}>{tr("Analyse vorbereiten")}</button>}
            {audioAnalysis?.phase === "prepared" && <button className="button primary" disabled={actionsDisabled || audioAnalysis.total === 0} onClick={startAudioAnalysis}>{tr("Analyse starten")}</button>}
            {audioAnalysis?.phase === "running" && <button className="button outlined" disabled={audioAnalysis.stopping} onClick={() => void stopAudioAnalysis()}>{audioAnalysis.stopping ? tr("Wird abgebrochen …") : tr("Analyse abbrechen")}</button>}
            {(audioAnalysis?.phase === "completed" || audioAnalysis?.phase === "failed") && <button className="text-button" disabled={actionsDisabled || queryLoading || audioFilterError !== null} onClick={refreshAudioResults}>{tr("Analyseergebnisse aktualisieren")}</button>}
            {(audioAnalysis?.phase === "preparing" || audioAnalysis?.phase === "prepared") && <button className="text-button" onClick={() => void discardAudioAnalysis()}>{tr("Vorbereitung verwerfen")}</button>}
          </div>
        </details>}
        <div className="catalog-summary">
          <span role="status">
            {queryError ? null : queryLoading
              ? tr("Katalog wird durchsucht …")
              : `${number.format(page?.total ?? 0)} ${(page?.total ?? 0) === 1 ? tr("Asset") : tr("Assets")}${text ? tr(" gefunden") : tr(" im Katalog")}`}
          </span>
          {catalogView === "cards" && <input className="tile-control" type="range" min={dimensions.thumbnail[0]} max={dimensions.thumbnail[1]}
            aria-label={tr("Vorschaubildgröße")} title={tr("Vorschaubildgröße")} value={ws.layout.thumbnail}
            onChange={event => ws.resize("thumbnail", event.target.valueAsNumber)} />}
          {query.collection ? null : saveName === null ? searchActive && <button className="text-button" onClick={() => setSaveName(text.trim().slice(0, 100))}>{tr("Suche speichern")}</button>
            : <form className="save-search" onSubmit={(event) => {
              event.preventDefault();
              const name = saveName;
              void act(tr("Suche wird gespeichert …"), async () => {
                await saveSearch(name);
                setSaveName(null);
                setNotice({ tone: "success", message: tr("Suche „{0}“ gespeichert.", name.trim()) });
              });
            }}>
              <input aria-label={tr("Name der gespeicherten Suche")} value={saveName} maxLength={100} required autoFocus placeholder="Name" onChange={(event) => setSaveName(event.target.value)} />
              <button className="text-button" type="submit" disabled={actionsDisabled || !saveName.trim()}>{tr("Speichern")}</button>
              <button className="text-button" type="button" onClick={() => setSaveName(null)}>{tr("Abbrechen")}</button>
            </form>}
          {activeFilterCount > 0 ? <button className="text-button" onClick={() => {
            clearFilters(true); setOffset(0);
          }}>{tr("Filter zurücksetzen")}</button> : !queryError && !searchActive && !query.collection && <span>{tr("Nach Name")}</span>}
        </div>
        {selectedAssets.length || ws.selectMode ? <section className="bulk-toolbar" aria-label={tr("Katalogauswahl")}>
          <div className="selection-summary">
            <strong role="status">{selectedAssets.length} {tr("ausgewählt")}</strong>
            <button className="text-button" disabled={actionsDisabled || queryLoading} onClick={() => setSelection({ keys: visibleKeys, anchor: visibleKeys[0] ?? null })}>{tr("Diese Seite auswählen")}</button>
            <button className="text-button" disabled={actionsDisabled} onClick={clearSelection}>{tr("Auswahl aufheben")}</button>
          </div>
          <div className="selection-actions">
            <button className="text-button" disabled={bulkDisabled} onClick={() => ws.setOverlay("projects")}>{tr("Zum Projekt …")}</button>
            <button className="text-button" disabled={bulkDisabled} onClick={() => ws.setOverlay("tags")}>{tr("Tags ergänzen …")}</button>
            <button className="text-button" disabled={bulkDisabled} onClick={() => bulkChange({ kind: "trash" })}>{tr("Papierkorb …")}</button>
          </div>
        </section> : null}
      </div>
      {queryError ? (
        <div className="empty-state" role="alert">
          <Icon name="folder" />
          <h2>{audioFilterError ? tr("Audiofilter prüfen") : tr("Katalog nicht verfügbar")}</h2>
          <p>{audioFilterError ?? diagnostic(queryError)}</p>
          <button
            className="button outlined"
            onClick={() => setRevision((value) => value + 1)}
          >
            {tr("Erneut versuchen")}
          </button>
        </div>
      ) : !page && queryLoading ? (
        <div className="empty-state">
          <span className="spinner" />
          <p>{tr("Katalog wird geladen …")}</p>
        </div>
      ) : page?.items.length ? (
        <div className="catalog-scroll" aria-busy={queryLoading}>
          <div className={`asset-grid ${catalogView} ${folderId !== null ? "project" : ""} ${ws.selectMode || selectedAssets.length ? "has-selection" : ""}`} role="list" aria-label={catalogView === "cards" ? tr("Asset-Karten") : tr("Asset-Liste")}>
            {page.items.map((asset, index) => {
              const firstFile = asset.files.find((item) => item.id === asset.imageGroup?.fileId) ?? asset.files[0];
              const folders = Array.from(new Set(asset.files.map((item) => item.originalFolder || tr("Paketwurzel")))).join(", ");
              const name = asset.imageGroup?.name ?? asset.name;
              const showFilename = !asset.imageGroup && firstFile.originalFilename.replace(/\.[^.]+$/, "") !== name;
              const checked = selection.keys.includes(assetKey(asset));
              const animationOnly = isAnimationOnly(firstFile);
              const traits = animationOnly ? " · Animation" : firstFile.modelTraits?.hasAnimation && firstFile.modelTraits.hasMesh ? tr(" · animiert") : "";
              const sound = asset.kind === "sound";
              const role = folderId === null ? null : memberRole(asset.folderMembers, folderId, projectFolders);
              const duration = sound ? formatDuration(firstFile.audio?.durationSeconds) : null;
              const facts = <span className="asset-facts">{asset.imageGroup ? `${asset.imageGroup.fileCount} ${asset.imageGroup.workflow === "material" ? "Maps" : "Frames"}` : `${firstFile.format}${asset.files.length > 1 ? ` +${asset.files.length - 1}` : ""}${traits}${duration && catalogView === "cards" ? ` · ${duration}` : ""} · ${bytes(firstFile.sizeBytes)}`}</span>;
              return <div role="listitem" key={assetKey(asset)} className={`asset-item ${assetKey(selected) === assetKey(asset) ? "selected" : ""} ${checked ? "bulk-selected" : ""}`}>
                <input type="checkbox" className="asset-checkbox" checked={checked} onChange={() => {}} disabled={actionsDisabled || queryLoading}
                  aria-label={tr("{0} auswählen{1}", asset.imageGroup?.name ?? asset.name, asset.imageGroup ? tr(" · gesamte Bildgruppe") : tr(" · alle Varianten"))}
                  onClick={(event) => chooseAsset(asset, event.shiftKey ? (event.metaKey || event.ctrlKey ? "addRange" : "range") : "toggle")} />
                <button className="icon-button card-favorite favorite" aria-label={tr("{0} als Favorit", name)} title={tr("Favorit")}
                  aria-pressed={query.favorites.includes(asset.id)} onClick={() => query.favorite(asset)}><Icon name="star" /></button>
                {!unavailable && <ProjectDrag name={name} version={resultsVersion}
                  choose={() => { contextAsset(asset); ws.setOverlay("projects"); }}
                  drop={id => bulkChange({ kind: "addToFolder", folderId: id }, checked ? selectedAssets : [asset])} />}
                <TrashActions label={tr("Datei {0}", firstFile.originalFilename)} disabled={unavailable}
                  onShow={() => contextAsset(asset)} commands={assetKey(selected) === assetKey(asset) ? commands : undefined}
                  onTrash={() => trashItem("file", firstFile.id, firstFile.originalFilename)}
                  onOpenFile={firstFile.sourcePreview ? undefined : (reveal) => openFile(firstFile, asset.packageId, reveal)}>
                  <button className="asset-select" data-drag-card={assetKey(asset)} disabled={queryLoading} {...dragOutHandlers({ cardKey: assetKey(asset), version: resultsVersion, sources: () => dragSources(asset, selectedAssets), disabled: actionsDisabled || !!firstFile.sourcePreview, platform: dragPlatform, onEnd: dragOutEnded,
                    onError: (reason) => setNotice({ tone: "error", message: errorMessage(reason, tr("Die Auswahl kann nicht herausgezogen werden.")) }) })} title={`${name}\n${firstFile.originalFilename}\n${asset.packageName} · ${folders}`}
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
                      {catalogView === "cards" && role && <span className="role-chip" title={tr("Rolle im Projekt")}>{role}</span>}
                      {catalogView === "cards" && asset.duplicates > 0 && <span className="role-chip duplicate-chip" title={tr("Gleicher Inhalt (Stand der letzten Prüfung) in {0} weiteren {1}", asset.duplicates, asset.duplicates === 1 ? tr("Datei") : tr("Dateien"))}>{asset.duplicates + 1}×</span>}
                      {catalogView === "cards" && facts}
                      {asset.imageGroup?.errors.length ? <span className="unavailable">{tr("Zuordnung prüfen")}</span> : null}
                      {!firstFile.available && <span className="unavailable">{storage && library.packages.find(p => p.id === asset.packageId)?.sourceKind === "managed" ? tr("Bei Bedarf laden") : tr("Nicht verfügbar")}</span>}
                    </span>
                    {catalogView === "list" && <>
                      {folderId !== null && <span className="asset-column asset-role" title={tr("Rolle im Projekt")}>{role ?? "—"}</span>}
                      <span className="asset-column" title={asset.packageName}>{asset.packageName}</span>
                      {sound && <span className="asset-column asset-duration">{duration ?? "—"}</span>}
                      {facts}
                    </>}
                  </button>
                </TrashActions>
                {sound && <button className={`asset-audition ${auditionFileId === firstFile.id ? "playing" : ""}`} aria-label={tr("Anhören: {0}", name)}
                  aria-pressed={auditionFileId === firstFile.id} disabled={!firstFile.available} title={auditionFileId === firstFile.id ? tr("Stoppen") : tr("Anhören (⇧ Leertaste)")}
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
              ? tr("Platz für dein erstes Asset.")
              : query.collection?.name === "Favoriten" && !query.favorites.length ? tr("Noch keine Favoriten.")
              : query.collection?.name === "Zuletzt verwendet" && !query.recent.length ? tr("Noch kein Verlauf.")
              : tr("Kein passendes Asset gefunden.")}
          </h2>
          <p>
            {library.assetCount === 0
              ? tr("Importiere einen Ordner oder ein ZIP-Paket.")
              : query.collection?.name === "Favoriten" && !query.favorites.length ? tr("Markiere Assets mit dem Stern.")
              : query.collection?.name === "Zuletzt verwendet" && !query.recent.length ? tr("Öffne ein Asset, um es hier wiederzufinden.")
              : tr("Versuche einen anderen Suchbegriff oder passe die Filter an.")}
          </p>
          {library.assetCount === 0 ? (
            mac ? (
              <button
                className="button primary"
                onClick={() => importPackage()}
                disabled={actionsDisabled}
              >
                <Icon name="plus" />
                {tr("Erstes Paket importieren")}
              </button>
            ) : (
              <>
                <button className="button primary" onClick={() => importPackage(false)} disabled={actionsDisabled}>
                  <Icon name="plus" />
                  {tr("Ordner importieren")}
                </button>
                <button className="button primary" onClick={() => importPackage(true)} disabled={actionsDisabled}>
                  <Icon name="plus" />
                  {tr("ZIP/Unity importieren")}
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
                {tr("Suche zurücksetzen")}
              </button>
            )
          )}
        </div>
      )}
      {page && <footer className="pagination">
        <span>
          {page && page.total > 0
            ? tr("{0}–{1} von {2}", number.format(page.offset + 1), number.format(Math.min(page.offset + page.items.length, page.total)), number.format(page.total))
            : tr("0 Assets")}
        </span>
        <div>
          <span title={tr("{0} Assets pro Seite", PAGE_SIZE)}>
            {tr("Seite")} {number.format(Math.floor(offset / PAGE_SIZE) + 1)} / {number.format(Math.max(1, Math.ceil((page?.total ?? 0) / PAGE_SIZE)))}
          </span>
          <button
            className="icon-button"
            aria-label={tr("Erste Seite")}
            disabled={queryLoading || offset === 0}
            onClick={() => setOffset(0)}
          >
            <Icon name="first" />
          </button>
          <button
            className="icon-button"
            aria-label={tr("Vorherige Seite")}
            disabled={queryLoading || offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
          >
            <Icon name="back" />
          </button>
          <button
            className="icon-button"
            aria-label={tr("Nächste Seite")}
            disabled={
              queryLoading || !page || offset + PAGE_SIZE >= page.total
            }
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            <Icon name="next" />
          </button>
          <button
            className="icon-button"
            aria-label={tr("Letzte Seite")}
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
