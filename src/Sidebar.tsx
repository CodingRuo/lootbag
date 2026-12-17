import { tr } from "./i18n.ts";
import type { CatalogQuery } from "./useCatalogQuery";
import { useEffect, useRef, useState, type RefObject } from "react";
import { TrashActions } from "./Trash";
import { folderPath, type ProjectFolder } from "./ProjectFolders";
import type { SavedSearch } from "./useCatalogQuery.ts";
import { errorMessage } from "./errorMessage.ts";
import { CATALOG_TYPES, Icon, archiveName, number, type ArchiveKind, type AssetPackage, type CatalogType, type LibraryInfo, type Notice, type Setter } from "./ui.tsx";

// Library heading, asset type, package and project folder filters, trash, library actions and storage location.
export default function Sidebar({ query, storage, importing, savedSearches, searchJson, applySavedSearch, deleteSavedSearch, library, traitsPending, catalogType, chooseType, packageId, folderId, projectFolders, actionsDisabled, filterPackage, filterFolder, trashItem, editPackageInfo, rescanPackage, watchPackage, refreshSources, setNotice, setShowFolderDialog, setShowTrash, trashGeneration, openLibrary, referenceFolder }: {
  query: CatalogQuery;
  savedSearches: SavedSearch[];
  searchJson: string;
  applySavedSearch: (saved: SavedSearch) => void;
  deleteSavedSearch: (id: number) => Promise<void>;
  catalogType: CatalogType;
  traitsPending: boolean;
  chooseType: (value: CatalogType) => void;
  library: LibraryInfo;
  storage: string | null;
  packageId: number | null;
  folderId: number | null;
  projectFolders: ProjectFolder[];
  importing: boolean;
  actionsDisabled: boolean;
  filterPackage: (id: number | null) => void;
  filterFolder: (id: number) => void;
  trashItem: (kind: "package" | "file", id: number, name: string) => void;
  editPackageInfo: (id: number) => void;
  rescanPackage: (id: number, name: string) => void;
  watchPackage: (item: AssetPackage) => void;
  refreshSources: () => void;
  setNotice: Setter<Notice | null>;
  setShowFolderDialog: Setter<boolean>;
  setShowTrash: Setter<boolean>;
  trashGeneration: RefObject<number>;
  openLibrary: () => void;
  referenceFolder: (archive?: ArchiveKind) => void;
}) {
  const allAssets = !query.collection && catalogType === "" && packageId === null && folderId === null;
  const [removing, setRemoving] = useState<SavedSearch | null>(null);
  const deleteDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (removing) deleteDialog.current?.showModal();
  }, [removing]);
  return (
    <aside className="sidebar" aria-label={tr("Bibliothek, Pakete und Projektordner")}>
      <div className="library-heading">
        <Icon name="library" />
        <h2 title={library.root}>{library.name}</h2>
        <span className="local-badge">
          {storage !== null && <span />}
          {storage === null ? tr("Speicherstatus unbekannt") : storage === "Sync-Server" ? tr("Sync-Server") : storage || tr("Lokal verfügbar")}
        </span>
      </div>
      <div className="sidebar-navigation">
        <nav className="packages personal-lists" aria-label={tr("Persönliche Ansichten")}>
          {(["Favoriten", "Zuletzt verwendet"] as const).map((name, i) => {
            const active = query.collection?.name === name;
            const ids = i ? query.recent : query.favorites;
            return <button key={name} className={`package-item ${active ? "active" : ""}`} aria-pressed={active}
              onClick={() => query.showCollection(name, ids)}>
              <Icon name={i ? "history" : "star"} /><span>{tr(name)}</span>
            </button>;
          })}
        </nav>
        <div className="package-heading">
          <h3>{tr("ASSET-TYPEN")}</h3>
        </div>
        <nav className="packages asset-types" aria-label={tr("Asset-Typen")}>
          {CATALOG_TYPES.map((item) => {
            const active = item.value === "" ? allAssets : catalogType === item.value;
            const count = item.value === "" ? library.assetCount : library.kindCounts[item.value];
            const detecting = item.value === "animation" && traitsPending;
            return <button key={item.value || "all"} data-type={item.value} className={`package-item ${active ? "active" : ""}`} aria-pressed={active}
              title={item.value === "animation" ? tr("Reine Animationen ohne Mesh. Animierte Modelle stehen unter 3D-Modelle.") : undefined}
              aria-label={`${item.label} · ${number.format(count)}${detecting ? tr(" · werden erkannt") : ""}`}
              onClick={() => { if (item.value === "") filterPackage(null); chooseType(item.value); }}>
              <Icon name={item.icon} /><span>{item.label}</span><span className="count">{number.format(count)}{detecting && <span title={tr("Animationen werden erkannt")}> …</span>}</span>
            </button>;
          })}
        </nav>
        {savedSearches.length > 0 && <>
          <div className="package-heading">
            <h3>{tr("GESPEICHERTE SUCHEN")}</h3>
            <span>{number.format(savedSearches.length)}</span>
          </div>
          <nav className="packages saved-searches" aria-label={tr("Gespeicherte Suchen")}>
            {savedSearches.map((item) => (
              <div key={item.id} className="saved-search-row">
                <button className={`package-item ${item.queryJson === searchJson ? "active" : ""}`} aria-pressed={item.queryJson === searchJson}
                  title={item.name} onClick={() => applySavedSearch(item)}>
                  <Icon name="search" /><span>{item.name}</span>
                </button>
                <button className="icon-button" aria-label={tr("Gespeicherte Suche {0} löschen", item.name)} title={tr("Löschen")} disabled={actionsDisabled}
                  onClick={() => setRemoving(item)}>
                  <Icon name="trash" />
                </button>
              </div>
            ))}
          </nav>
        </>}
        {removing && <dialog ref={deleteDialog} className="trash-dialog folder-dialog" aria-labelledby="delete-search-title"
          aria-describedby="delete-search-description" onClose={() => setRemoving(null)}>
          <h2 id="delete-search-title">{tr("Gespeicherte Suche löschen?")}</h2>
          <p id="delete-search-description">{tr("Die Suche „")}{removing.name}{tr("“ wird gelöscht. Die Assets bleiben erhalten.")}</p>
          <form method="dialog" className="trash-heading">
            <button className="button outlined">{tr("Abbrechen")}</button>
            <button className="button outlined" disabled={actionsDisabled} onClick={() => deleteSavedSearch(removing.id)
              .catch((error: unknown) => setNotice({ tone: "error", message: errorMessage(error) }))}>{tr("Löschen")}</button>
          </form>
        </dialog>}
        <div className="package-heading">
          <h3>{tr("PAKETE")}</h3>
          <span>{number.format(library.packages.length)}</span>
        </div>
        <nav className="packages" aria-label={tr("Paketfilter")}>
          {library.packages.length ? (
            library.packages.map((item) => (
              <TrashActions key={item.id} className="package-row" label={tr("Paket {0}", item.name)} disabled={actionsDisabled}
                onTrash={() => trashItem("package", item.id, item.name)} onEditInfo={() => editPackageInfo(item.id)}
                onRescan={() => rescanPackage(item.id, item.name)}
                onWatch={item.sourceKind === "external" && !item.zip ? () => watchPackage(item) : undefined} watched={item.watched}>
                <button
                  className={`package-item ${packageId === item.id ? "active" : ""}`}
                  aria-pressed={packageId === item.id}
                  aria-label={tr("{0} · {1} Assets{2}", item.name, number.format(item.assetCount), item.sourceKind === "external" ? ` · ${item.zip ? archiveName(item) : tr("Externe Quelle")} ${item.available ? tr("erreichbar") : "offline"}` : "")}
                  title={`${item.name}${item.sourceKind === "external" ? tr(" · Externe Quelle {0}", item.available ? tr("erreichbar") : "offline") : ""}`}
                  onClick={() => filterPackage(item.id)}
                >
                  <Icon name="folder" />
                  <span>{item.name}</span>
                  <span className="count">
                    {number.format(item.assetCount)}
                  </span>
                  {item.zip && <span className="package-zip-badge" aria-hidden="true">{item.unity ? "Unity" : "ZIP"}</span>}
                  {item.sourceKind === "external" && <span className={`package-source-status ${item.available ? "" : "unavailable"}`} aria-hidden="true">{item.available ? "↗" : "Offline"}</span>}
                </button>
              </TrashActions>
            ))
          ) : (
            <p className="sidebar-empty">
              {tr("Dein erstes Paket")}
              <br />
              {tr("findet hier seinen Platz.")}
            </p>
          )}
        </nav>
        {library.packages.some((item) => item.sourceKind === "external") && (
          <button className="text-button check-sources" onClick={refreshSources} disabled={actionsDisabled}>{tr("Quellen prüfen")}</button>
        )}
        <div className="package-heading project-folder-heading">
          <h3>{tr("PROJEKTORDNER")}</h3>
          <button className="icon-button" aria-label={tr("Projektordner anlegen")} disabled={actionsDisabled}
            onClick={() => { setNotice(null); setShowFolderDialog(true); }}><Icon name="plus" /></button>
        </div>
        <nav className="packages project-folders" aria-label={tr("Projektordnerfilter")}>
          {projectFolders.length ? projectFolders.map((item) => {
            const path = folderPath(item.id, projectFolders);
            return <button key={item.id} className={`package-item ${folderId === item.id ? "active" : ""}`}
              aria-pressed={folderId === item.id} data-project-drop={item.id} title={tr("{0} · einschließlich Unterordner", path)} onClick={() => filterFolder(item.id)}>
              <Icon name="folder" /><span>{path}</span><span className="count">{number.format(item.assetCount)}</span>
            </button>;
          }) : <p className="sidebar-empty">{tr("Assets für ein Projekt sammeln.")}</p>}
        </nav>
      </div>
      <div className="sidebar-footer">
        <button className="package-item trash-link" onClick={() => { trashGeneration.current++; setNotice(null); setShowTrash(true); }} disabled={actionsDisabled}>
          <Icon name="trash" /><span>{tr("Papierkorb")}</span>
        </button>
        <button className="package-item" onClick={openLibrary} disabled={actionsDisabled || importing}>
          <Icon name="folder" /><span>{tr("Bibliothek öffnen")}</span>
        </button>
        <details className="storage">
          <summary className="package-item"><Icon name="plus" /><span>{tr("Quelle einbinden")}</span></summary>
          <div className="storage-actions">
            <button className="text-button" onClick={() => referenceFolder()} disabled={actionsDisabled}>{tr("Externen Ordner einbinden")}</button>
            <button className="text-button" onClick={() => referenceFolder("zip")} disabled={actionsDisabled}
              title={tr("Nutzt das Archiv an Ort und Stelle; Dateien werden erst bei Vorschau oder Export entpackt")}>{tr("ZIP einbinden")}</button>
            <button className="text-button" onClick={() => referenceFolder("unity")} disabled={actionsDisabled}
              title={tr("Zeigt die unterstützten Assets eines .unitypackage an Ort und Stelle; Prefabs, Materialien und Skripte werden nicht nachgebaut")}>{tr("Unity-Paket einbinden")}</button>
          </div>
        </details>
      </div>
    </aside>
  );
}
