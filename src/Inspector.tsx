import { tr } from "./i18n.ts";
import { assetCommands } from "./CatalogCommands";
import type { Workspace } from "./useWorkspace";
import { useEffect, useState } from "react";
import { errorMessage } from "./errorMessage";
import { invoke } from "@tauri-apps/api/core";
import { confirm, open, save } from "@tauri-apps/plugin-dialog";
import AnnotationEditor from "./AnnotationEditor";
import AudioPreview from "./AudioPreview";
import ImagePreview from "./ImagePreview";
import BlendPreview from "./BlendPreview.tsx";
import { requiresModelBundle } from "./modelResources.ts";
import ModelPreview, { type ModelExportSelection } from "./ModelPreview";
import ImageGroupPreview from "./ImageGroupPreview";
import { assetKey } from "./imageWorkflows";
import VariantEditor from "./VariantEditor";
import { TrashActions } from "./Trash";
import { FolderMembershipEditor, type ProjectFolder } from "./ProjectFolders";
import { saveFolderMember, type FolderMember } from "./projectExport.ts";
import { originFacts } from "./packageInfo.ts";
import FontPreview from "./FontPreview.tsx";
import { nextInspectorTab, type InspectorTab } from "./inspectorTabs";
import { previewScope } from "./modelThumbnails.ts";
import type { CatalogQuery } from "./useCatalogQuery.ts";
import { Icon, archiveName, bytes, isAnimationOnly, zipEntryPath, type Act, type Asset, type AssetFile, type AssetPackage, type LibraryInfo, type Notice, type Setter } from "./ui.tsx";

type DuplicateCopy = { fileId: number; assetId: number; packageName: string; path: string };

type ExportResult =
  | { status: "cancelled" | "replacementRequired" }
  | { status: "exported"; path: string; sizeBytes: number };

// Detail aside for the selected asset: variants, preview/properties/origin tabs and export.
export default function Inspector({ ws, storage, library, query, selected, setSelected, file, selectedPackage, projectFolders, modelSelection, setModelSelection, setSelectedFileId, actionsDisabled, act, setLibrary, setRevision, refreshCatalog, setNotice, trashItem, openFile, relinkSource, editPackageInfo, previewGeneration }: {
  ws: Workspace;
  library: LibraryInfo;
  storage: string;
  query: CatalogQuery;
  selected: Asset | null;
  setSelected: Setter<Asset | null>;
  file: AssetFile | null;
  selectedPackage: AssetPackage | undefined;
  projectFolders: ProjectFolder[];
  modelSelection: ModelExportSelection | null;
  setModelSelection: Setter<ModelExportSelection | null>;
  setSelectedFileId: Setter<number | null>;
  actionsDisabled: boolean;
  act: Act;
  setLibrary: Setter<LibraryInfo | null>;
  setRevision: Setter<number>;
  // Refreshes catalog and counts once no sound analysis would be discarded.
  refreshCatalog: () => void;
  setNotice: Setter<Notice | null>;
  trashItem: (kind: "package" | "file", id: number, name: string) => void;
  openFile: (file: AssetFile, packageId: number, reveal: boolean) => void;
  relinkSource: (sourcePackage: AssetPackage) => void;
  editPackageInfo: (id: number) => void;
  previewGeneration: number;
}) {
  const { audioFilterCount, queryLoading, queryError, focusAssetId, focusFileId, setAudioResultsStale } = query;
  const [fetching, setFetching] = useState<number | null>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("preview");
  const facts = originFacts(selectedPackage?.info);
  const format = file && isAnimationOnly(file) ? `${file.format} · Animation` : file?.format;
  useEffect(() => { setInspectorTab("preview"); }, [assetKey(selected)]);
  const [copies, setCopies] = useState<DuplicateCopy[]>([]);
  useEffect(() => {
    setCopies([]);
    if (!selected?.duplicates) return;
    let active = true;
    // The check first drops hashes of changed files, which changes counts elsewhere too.
    invoke<{ copies: DuplicateCopy[]; dropped: number }>("asset_duplicates", { assetId: selected.id })
      .then((result) => {
        // A drop changes counts everywhere, so refresh even if the selection moved on meanwhile.
        if (result.dropped > 0) refreshCatalog();
        if (active) setCopies(result.copies);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [library.root, selected?.id, selected?.duplicates]);

  // Opens a copy in the inspector even when it is not on the current catalog page.
  function showCopy(copy: DuplicateCopy) {
    void act(tr("Kopie wird geöffnet …"), async () => {
      const page = await invoke<{ items: Asset[] }>("query_catalog", { audioCriteria: null, query: { assetId: copy.assetId, offset: 0, limit: 1 } });
      if (!page.items[0]) return;
      setSelected(page.items[0]);
      setSelectedFileId(copy.fileId);
    });
  }

  function exportFile() {
    if (!file) return;
    const selectedFile = file;
    const selection = modelSelection;
    if (requiresModelBundle(selectedFile) || selected?.imageGroup) {
      if (!selection || selection.fileId !== selectedFile.id) return;
      const group = selected?.imageGroup;
      const label = group?.workflow === "material" ? tr("Material-Set") : group ? tr("Sprite-Sequenz") : tr("Modellpaket");
      void act(tr("{0} wird exportiert …", label), async () => {
        const parent = await open({ directory: true, multiple: false, title: tr("Projektordner für {0} auswählen", label) });
        if (!parent) return;
        const stem = (group?.name ?? selectedFile.originalFilename.replace(/\.[^.]+$/, "")).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "").slice(0, 128) || "Asset";
        const suffix = group?.workflow === "material" ? "material" : group ? "sprites" : "model";
        const result = await invoke<ExportResult>("export_model", {
          snapshotId: selection.snapshotId,
          fileId: selectedFile.id,
          resourcePaths: selection.resourcePaths,
          destination: `${parent.replace(/[\\/]+$/g, "")}/${stem}-${suffix}`,
        });
        if (result.status === "exported") setNotice({ tone: "success", message: tr("{0} exportiert: {1}", label, result.path) });
      });
      return;
    }
    void act(tr("Asset wird exportiert …"), async () => {
      const destination = await save({
        title: selectedFile.format === "BLEND" ? tr("Nur die Blender-Originaldatei exportieren") : tr("Asset in dein Spielprojekt exportieren"),
        defaultPath: selectedFile.originalFilename,
        filters: [{ name: tr("{0}-Datei", selectedFile.format), extensions: selectedFile.format === "JPEG" ? ["jpg", "jpeg"] : selectedFile.format === "ASEPRITE" ? ["ase", "aseprite"] : [selectedFile.format.toLowerCase()] }],
      });
      let result = await invoke<ExportResult>("export_asset", {
        fileId: selectedFile.id,
        destination,
        overwrite: false,
      });
      if (result.status === "replacementRequired") {
        const replace = await confirm(
          tr("Am gewählten Ziel existiert bereits eine Datei. Möchtest du sie durch {0} ersetzen?", selectedFile.originalFilename),
          {
            title: tr("Datei ersetzen?"),
            kind: "warning",
            okLabel: tr("Ersetzen"),
            cancelLabel: tr("Abbrechen"),
          },
        );
        if (!replace) return;
        result = await invoke<ExportResult>("export_asset", {
          fileId: selectedFile.id,
          destination,
          overwrite: true,
        });
      }
      if (result.status === "exported")
        setNotice({ tone: "success", message: tr("Exportiert: {0}", result.path) });
    });
  }

  // Auto-tags the user already has are not offered again.
  const autoTags = (selected?.autoTags ?? []).filter((tag) => !selected?.tags.some((own) => own.toLowerCase() === tag));

  function saveAssetAnnotations(name: string | undefined, tags: string[]) {
    if (!selected || name === undefined) return;
    const assetId = selected.id;
    void act(tr("Annotationen werden gespeichert …"), async () => {
      await invoke("annotate_asset", { assetId, name, tags });
      setRevision((value) => value + 1);
      setNotice({ tone: "success", message: tr("Asset-Name und Tags gespeichert.") });
    });
  }

  function correctGrouping(targetAssetId: number | null) {
    if (!file) return;
    const chosen = file;
    void act(tr("Variantenzuordnung wird gespeichert …"), async () => {
      let assetId: number;
      if (targetAssetId === null) {
        assetId = await invoke<number>("split_variant", { fileId: chosen.id });
      } else {
        await invoke("assign_variant", { fileId: chosen.id, targetAssetId });
        assetId = targetAssetId;
      }
      focusAssetId.current = assetId;
      focusFileId.current = chosen.id;
      setSelectedFileId(chosen.id);
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setRevision((value) => value + 1);
      setNotice({ tone: "success", message: targetAssetId === null
        ? tr("{0} als eigenes Asset abgespalten.", chosen.originalFilename)
        : tr("{0} neu zugeordnet.", chosen.originalFilename) });
    });
  }

  function changeFolderMembership(id: number, add: boolean) {
    if (!selected) return;
    const assetId = selected.id;
    void act(tr("Ordnerzuordnung wird gespeichert …"), async () => {
      await invoke(add ? "add_to_folder" : "remove_from_folder", { folderId: id, assetId });
      setLibrary(await invoke<LibraryInfo>("get_library"));
      setRevision((value) => value + 1);
      setNotice({ tone: "success", message: add ? tr("Asset dem Projektordner hinzugefügt.") : tr("Ordnerverknüpfung entfernt.") });
    });
  }

  function changeFolderMember(member: FolderMember) {
    if (!selected) return;
    const assetId = selected.id;
    void act(tr("Projektzuordnung wird gespeichert …"), async () => {
      await saveFolderMember(invoke, assetId, member);
      setRevision((value) => value + 1);
      setNotice({ tone: "success", message: tr("Rolle und Variante gespeichert.") });
    });
  }

  // Keep the player mounted across publication. Reopen when a download changes its path.
  const previewKey = file ? `${previewScope(library.root, previewGeneration)}:${file.id}:${file.available}:${!!file.sourcePreview}:${selectedPackage?.externalRoot}` : undefined;
  const downloadButton = storage && selectedPackage?.sourceKind === "managed" && file ? (
    <button className="button outlined" disabled={fetching !== null} onClick={async () => {
      setNotice(null);
      setFetching(file.id);
      try {
        await invoke("download_asset", { root: library.root, packageId: selectedPackage.id,
          fileId: file.id, pin: false, companions: !!selected?.imageGroup });
        refreshCatalog();
      } catch (reason) { setNotice({tone:"error", message:errorMessage(reason)}); }
      finally { setFetching(null); }
    }}>{fetching === file.id ? tr("Lädt …") : requiresModelBundle(file) || selected?.imageGroup
      ? tr("Alle fehlenden Dateien des Pakets laden") : tr("Datei laden · ") + bytes(file.sizeBytes)}</button>
  ) : null;

  return (
    <aside className="detail" aria-label={tr("Ausgewähltes Asset")}>
      {selected && file ? (
        <>
          <div className="detail-heading">
            <div className="detail-shortcuts">
              <button className="icon-button favorite" title={tr("Favorit")} aria-label={tr("Favorit")} aria-pressed={query.favorites.includes(selected.id)}
                onClick={() => query.favorite(selected)}><Icon name="star" /></button>
              {ws.overlay !== "preview" && <button className="text-button" title={tr("Leertaste")}
                onClick={() => { query.record(selected); ws.setOverlay("preview"); }}>{tr("Schnellvorschau")}</button>}
            </div>
            <TrashActions commands={ws.overlay === "preview" ? undefined : assetCommands(ws, query, selected, file, setNotice)}
              className="detail-file-actions" label={tr("Datei {0}", file.originalFilename)} disabled={actionsDisabled}
              onTrash={() => trashItem("file", file.id, file.originalFilename)}
              onOpenFile={file.sourcePreview ? undefined : (reveal) => openFile(file, selected.packageId, reveal)}>
              <div className="detail-title">
                <h2 title={file.originalFilename}>{selected.imageGroup?.name ?? selected.name}</h2>
                {(selected.imageGroup || file.originalFilename.replace(/\.[^.]+$/, "") !== selected.name) &&
                  <p>{file.originalFilename}</p>}
              </div>
            </TrashActions>
            <p className="detail-source">{selected.packageName} · {format}{file.sourcePreview && tr(" · Vorschau aus Quellordner")}</p>
            {!selected.imageGroup && selected.files.length > 1 && <section className="variants" aria-label={tr("Formatvarianten")}>
              <label>
                {tr("Formatvariante für Vorschau und Export")}
                <select aria-label={tr("Formatvariante für Vorschau und Export")} value={file.id} onChange={(event) => setSelectedFileId(Number(event.target.value))}>
                  {selected.files.map((item) => (
                    <option key={item.id} value={item.id}>{item.format} · {item.originalFilename} · {item.originalFolder || tr("Paketwurzel")}{audioFilterCount > 0 && item.id === selected.files[0]?.id ? tr(" · Filtertreffer") : ""}</option>
                  ))}
                </select>
              </label>
            </section>}
            {audioFilterCount > 0 && !queryLoading && !queryError && <p className="detail-hint" role="status">{file.id === selected.files[0]?.id
              ? tr("Gefundene Variante laut gespeicherter Analyse.")
              : tr("Andere Variante: erfüllt die Audiofilter eventuell nicht.")}</p>}
          </div>
          <div className="inspector-tabs" role="tablist" aria-label={tr("Asset-Details")} onKeyDown={(event) => {
            const current = (event.target as HTMLElement).getAttribute("data-inspector-tab") as InspectorTab | null;
            if (!current) return;
            const next = nextInspectorTab(current, event.key);
            if (!next) return;
            event.preventDefault();
            const target = event.currentTarget.querySelector<HTMLButtonElement>(`[data-inspector-tab="${next}"]`);
            target?.focus(); target?.click();
          }}>
            <button id="preview-tab" data-inspector-tab="preview" role="tab" aria-selected={inspectorTab === "preview"} aria-controls="preview-panel"
              tabIndex={inspectorTab === "preview" ? 0 : -1} onClick={() => setInspectorTab("preview")}>{tr("Vorschau")}</button>
            <button id="properties-tab" data-inspector-tab="properties" role="tab" aria-selected={inspectorTab === "properties"} aria-controls="properties-panel"
              tabIndex={inspectorTab === "properties" ? 0 : -1} onClick={() => setInspectorTab("properties")}>{tr("Eigenschaften")}</button>
            <button id="origin-tab" data-inspector-tab="origin" role="tab" aria-selected={inspectorTab === "origin"} aria-controls="origin-panel"
              tabIndex={inspectorTab === "origin" ? 0 : -1} onClick={() => setInspectorTab("origin")}>{tr("Herkunft")}</button>
          </div>
          <div className="inspector-scroll">
            <section id="preview-panel" className="inspector-panel preview" role="tabpanel" aria-labelledby="preview-tab" hidden={inspectorTab !== "preview"} tabIndex={0}>
              <div className="section-heading">
                <h3>{selected.imageGroup ? selected.imageGroup.workflow === "material" ? tr("Material-Vorschau") : tr("Sprite-Animation") : file.kind === "font" ? tr("Schriftprobe") : file.kind === "sound" ? tr("Anhören") : file.kind === "image" ? file.format === "ASEPRITE" ? tr("Aseprite-Animation") : tr("Bild & Spritesheet") : file.format === "BLEND" ? tr("Gespeichertes Blender-Bild") : isAnimationOnly(file) ? "Animation" : tr("3D-Vorschau")}</h3>
                <span>{selected.imageGroup ? tr("{0} Originaldateien", selected.imageGroup.fileCount) : file.format === "BLEND" ? tr("Eingebettetes Bild") : tr("Originaldatei")}</span>
              </div>
              {!file.available && downloadButton ? downloadButton : selected.imageGroup ? <ImageGroupPreview
                key={`${previewKey}:${selected.imageGroup.workflow}`} fileId={file.id}
                workflow={selected.imageGroup.workflow} visible={inspectorTab === "preview"} onReady={setModelSelection}
              /> : file.format === "BLEND" ? inspectorTab === "preview" && <BlendPreview
                key={previewKey} file={file}
              /> : file.kind === "model" ? <ModelPreview
                key={previewKey} file={file} onReady={setModelSelection}
                {...{ visible: inspectorTab === "preview" }}
              /> : inspectorTab === "preview" && (file.kind === "sound" ? <AudioPreview
                key={previewKey} file={file}
                onAnalysisComplete={() => { if (audioFilterCount > 0) setAudioResultsStale(true); }}
              /> : file.kind === "font" ? <FontPreview
                key={previewKey} file={file}
              /> : <ImagePreview
                key={previewKey} file={file}
              />)}
            </section>
            <section id="properties-panel" className="inspector-panel" role="tabpanel" aria-labelledby="properties-tab" hidden={inspectorTab !== "properties"} tabIndex={0}>
              <VariantEditor
                key={`${library.root}:${selected.id}:${file.id}`}
                assetId={selected.id}
                packageId={selected.packageId}
                kind={selected.kind}
                fileCount={selected.files.length}
                disabled={actionsDisabled}
                onSplit={() => correctGrouping(null)}
                onAssign={correctGrouping}
              />
              <section className="annotations" aria-labelledby="annotations-title">
                <h3 id="annotations-title">{tr("Name & Tags")}</h3>
                <AnnotationEditor
                  key={`${library.root}:${selected.id}`}
                  name={selected.name}
                  tags={selected.tags}
                  label={tr("Asset annotieren")}
                  disabled={actionsDisabled}
                  onSave={saveAssetAnnotations}
                />
                {selectedPackage?.tags.length ? (
                  <p className="detail-hint">{tr("Paket-Tags:")} {selectedPackage.tags.join(", ")}</p>
                ) : null}
                {autoTags.length ? (
                  <p className="detail-hint auto-tags" aria-label={tr("Auto-Tags")}>{tr("Auto-Tags:")}
                    {autoTags.map((tag) => <button key={tag} type="button" className="auto-tag" disabled={actionsDisabled}
                      title={tr("„{0}“ als Tag übernehmen", tag)} aria-label={tr("Auto-Tag {0} übernehmen", tag)}
                      onClick={() => saveAssetAnnotations(selected.name, [...selected.tags, tag])}>{tag}</button>)}
                  </p>
                ) : null}
              </section>
              <FolderMembershipEditor key={`${library.root}:${selected.id}`} folders={projectFolders} members={selected.folderMembers} variants={selected.imageGroup ? [] : selected.files}
                disabled={actionsDisabled} onAdd={(id) => changeFolderMembership(id, true)} onRemove={(id) => changeFolderMembership(id, false)} onChange={changeFolderMember} />
            </section>
            <section id="origin-panel" className="inspector-panel" role="tabpanel" aria-labelledby="origin-tab" hidden={inspectorTab !== "origin"} tabIndex={0}>
              <section className="provenance" aria-labelledby="origin-title">
                <h3 id="origin-title">{tr("Herkunft & Datei")}</h3>
                <dl>
                  <div>
                    <dt>{tr("Paket")}</dt>
                    <dd>{selected.packageName}</dd>
                  </div>
                  {facts.map((fact) => <div key={fact.key}>
                    <dt>{fact.label}</dt>
                    <dd className={fact.key === "url" ? "source-path" : ""}>{fact.value}</dd>
                    {fact.key === "url" && <dd><button className="text-button" onClick={() => void navigator.clipboard.writeText(fact.value)
                      .then(() => setNotice({ tone: "success", message: tr("Link kopiert.") }), () => setNotice({ tone: "error", message: tr("Link konnte nicht kopiert werden.") }))}>{tr("Link kopieren")}</button></dd>}
                  </div>)}
                  <div>
                    {!selectedPackage?.info.license && <dd className="detail-hint">{tr("Keine Lizenz hinterlegt")}</dd>}
                    <dd><button className="text-button" disabled={actionsDisabled} onClick={() => editPackageInfo(selected.packageId)}>{tr("Paketinfo bearbeiten…")}</button></dd>
                  </div>
                  <div>
                    <dt>{tr("Originalordner")}</dt>
                    <dd>{file.originalFolder || tr("Paketwurzel")}</dd>
                  </div>
                  <div>
                    <dt>{tr("Originaldateiname")}</dt>
                    <dd>{file.originalFilename}</dd>
                  </div>
                  <div className="file-facts">
                    <div>
                      <dt>Format</dt>
                      <dd>{format}</dd>
                    </div>
                    <div>
                      <dt>{tr("Dateigröße")}</dt>
                      <dd>{bytes(file.sizeBytes)}</dd>
                    </div>
                  </div>
                  {selectedPackage?.sourcePath && (
                    <div>
                      <dt>{selectedPackage.sourceKind === "external" ? tr("Ursprüngliche Quelle") : tr("Importiert aus")}</dt>
                      <dd className="source-path">
                        {selectedPackage.sourcePath}
                      </dd>
                    </div>
                  )}
                  {copies.length > 0 && (
                    <div>
                      <dt>{tr("Gleicher Inhalt (Stand der letzten Prüfung):")}</dt>
                      <dd>
                        <ul className="duplicate-copies" aria-label={tr("Identische Dateien in anderen Assets")}>
                          {copies.map((copy) => <li key={copy.fileId}>
                            <button className="text-button" disabled={actionsDisabled} onClick={() => showCopy(copy)}>{copy.packageName} · {copy.path}</button>
                          </li>)}
                        </ul>
                      </dd>
                    </div>
                  )}
                  {selectedPackage?.sourceKind === "external" && (
                    <div>
                      <dt>{selectedPackage.zip ? tr("Aus {0}", archiveName(selectedPackage)) : tr("Externer Quellordner")}</dt>
                      <dd className="source-path">{selectedPackage.zip ? zipEntryPath(selectedPackage, file) : selectedPackage.externalRoot}</dd>
                      <dd className={file.available ? "" : "unavailable"}>{file.available ? tr("Datei erreichbar") : tr("Datei nicht verfügbar")}</dd>
                    </div>
                  )}
                </dl>
                {selectedPackage?.sourceKind === "external" && (
                  <>
                    <button className="text-button" onClick={() => relinkSource(selectedPackage)} disabled={actionsDisabled}>{tr("Quelle neu verknüpfen")}</button>
                    <p className="detail-hint">{selectedPackage.zip ? tr("Wähle das verschobene Original-{0}.", archiveName(selectedPackage)) : tr("Wähle den verschobenen Originalordner.")}</p>
                  </>
                )}
              </section>
            </section>
          </div>
          <div className="export-area">
            {file.sourcePreview === "synced" ? downloadButton : <button
              className="button primary full"
              ref={ws.exportButton} onClick={() => { query.record(selected); exportFile(); }}
              disabled={actionsDisabled || !file.available || !!file.sourcePreview || ((requiresModelBundle(file) || selected.imageGroup != null) && modelSelection?.fileId !== file.id)}
            >
              <Icon name="download" />
              {file.format === "BLEND" ? tr("Blender-Original exportieren") : tr("Asset exportieren …")}
            </button>}
            <p>{file.sourcePreview === "synced" ? tr("Für den Export aus S3 laden. Die Vorschau läuft lokal.") : file.sourcePreview ? tr("Für den Export nach dem Upload aus S3 laden.") : selected.imageGroup ? tr("Kopiert die Originaldateien in einen neuen Ordner.") : file.format === "BLEND" ? tr("Nur die .blend-Datei, ohne externe Texturen.") : file.kind === "model" ? tr("Kopiert Modell und Ressourcen in einen neuen Ordner.") : tr("Kopiert die Originaldatei unverändert.")}</p>
          </div>
        </>
      ) : queryError ? (
        <div className="detail-empty"><p>{tr("Keine Vorschau verfügbar. Prüfe die Suche im Katalog.")}</p></div>
      ) : (
        <div className="detail-empty">
          <span className="sound-icon">
            <Icon name="sound" />
          </span>
          <h2>{tr("Ein Asset, alle Details.")}</h2>
          <p>{tr("Wähle ein Asset im Katalog aus.")}</p>
        </div>
      )}
    </aside>
  );
}
