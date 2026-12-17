import Updates from "./Updates";
import { tr } from "./i18n.ts";
import { PaneToggle } from "./WorkspaceControls";
import type { Workspace } from "./useWorkspace";
import { useEffect, useRef } from "react";
import type { CatalogQuery } from "./useCatalogQuery.ts";
import type { ImportProgress } from "./useImportQueue.ts";
import { Icon, bytes, mac, native, number, type LibraryInfo, type Notice, type Setter } from "./ui.tsx";

// Drop hint, top bar with the import action, and the notice/import progress banners.
export default function Header({ ws, query, library, actionsDisabled, busy, notice, setNotice, dropHover, importLabel, importActive, importProgress, cancelling, cancelImport, importPackage }: {
  ws: Workspace;
  query: CatalogQuery;
  library: LibraryInfo | null;
  actionsDisabled: boolean;
  busy: string | null;
  notice: Notice | null;
  setNotice: Setter<Notice | null>;
  dropHover: boolean;
  importLabel: string;
  importActive: boolean;
  importProgress: ImportProgress | null;
  cancelling: boolean;
  cancelImport: () => Promise<void>;
  importPackage: (zip?: boolean) => void;
}) {
  const searchInput = useRef<HTMLInputElement>(null);
  // "/" outside text fields and Command/Control-F focus the search box.
  useEffect(() => {
    if (!library) return;
    function focusSearch(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("dialog")) return;
      const typing = target?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName ?? "");
      if (!((event.key === "/" && !typing && !event.metaKey && !event.ctrlKey) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f"))) return;
      event.preventDefault();
      searchInput.current?.focus();
      searchInput.current?.select();
    }
    document.addEventListener("keydown", focusSearch);
    return () => document.removeEventListener("keydown", focusSearch);
  }, [library]);

  return (
    <>
      {dropHover && <div className="native-drop-hint" role="status">{library && !actionsDisabled && !importActive ? tr("Ordner, ZIP- oder Unity-Pakete hier zum Importieren ablegen") : library ? tr("Bitte den laufenden Vorgang abwarten") : tr("Bitte zuerst eine Bibliothek öffnen")}</div>}
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <strong>Lootbag</strong>
          {library && <PaneToggle ws={ws} side="left" />}
        </div>
        {library && (
          <div className="search-box">
            <Icon name="search" />
            <input
              type="search"
              value={query.text}
              onChange={(event) => {
                query.setText(event.target.value);
                query.setOffset(0);
              }}
              ref={searchInput}
              aria-label={tr("Assets durchsuchen")}
              aria-keyshortcuts="/ Meta+F Control+F"
              placeholder={tr("Assets, Tags, Pakete und Ordner durchsuchen")}
            />
            <button type="button" className="palette-trigger" aria-keyshortcuts="Meta+K Control+K"
              title={tr("Befehlspalette")} aria-label={tr("Befehlspalette")} onClick={() => ws.setOverlay("commands")}>
              <kbd>{mac ? "⌘ K" : tr("Strg K")}</kbd>
            </button>
          </div>
        )}
        {native && mac && <Updates />}
        <div className="language-control" role="group" aria-label={tr("Sprache")}>
          {(["de", "en"] as const).map(lang => <button key={lang} type="button" lang={lang}
            title={lang === "de" ? "Deutsch" : "English"} aria-label={lang === "de" ? "Deutsch" : "English"}
            aria-pressed={lang === ws.lang} onClick={() => ws.changeLanguage(lang)}>{lang.toUpperCase()}</button>)}
        </div>
        {library ? (
          <div className="topbar-actions">
            <PaneToggle ws={ws} side="right" />
            <div className="import-group">
            {mac ? (
              <button
                className="button primary"
                onClick={() => importPackage()}
                disabled={actionsDisabled || importActive}
                title={tr("Ordner, ZIP-Datei oder Unity-Paket importieren")}
              >
                <Icon name="plus" />
                {tr("Paket importieren")}
              </button>
            ) : (
              <>
                <button className="button primary" onClick={() => importPackage(false)} disabled={actionsDisabled || importActive}>
                  <Icon name="plus" />
                  {tr("Ordner importieren")}
                </button>
                <button className="button primary" onClick={() => importPackage(true)} disabled={actionsDisabled || importActive}>
                  <Icon name="plus" />
                  {tr("ZIP/Unity importieren")}
                </button>
              </>
            )}
              <button className="button primary import-options" aria-label={tr("Importieren oder Quelle einbinden")} title={tr("Importieren oder Quelle einbinden")}
                disabled={actionsDisabled || importActive} onClick={() => ws.setOverlay("imports")}>
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke="currentColor" fill="none" strokeWidth="1.5" /></svg>
              </button>
            </div>
          </div>
        ) : (
          <span className="maker">by <span className="maker-logo" role="img" aria-label="Zeile 30" /></span>
        )}
      </header>

      {(busy || notice) && (
        <div
          className={`notice ${notice?.tone ?? "working"}`}
          role={notice?.tone === "error" ? "alert" : "status"}
        >
          {busy ? (
            <>
              <span className="spinner" />
              {busy}
            </>
          ) : (
            <>
              <span className="notice-message">{notice?.message}</span>
              <button
                className="icon-button"
                onClick={() => setNotice(null)}
                aria-label={tr("Meldung schließen")}
              >
                <Icon name="close" />
              </button>
            </>
          )}
        </div>
      )}

      {importActive && !importProgress && (
        <section className="import-progress" aria-label={tr("Paketprüfung")} aria-live="polite">
          <div className="import-progress-summary">
            <strong>{cancelling ? tr("Abbruch angefordert …") : importLabel}</strong>
            <button className="button outlined" onClick={() => void cancelImport()} disabled={cancelling}>{cancelling ? tr("Abbruch angefordert …") : tr("Import abbrechen")}</button>
          </div>
        </section>
      )}
      {importProgress && (
        <section className="import-progress" aria-label={tr("Paketimport")} aria-live="polite">
          <div className="import-progress-summary">
            <strong>{importProgress.stage === "indexing" ? tr("S3-Upload wird vorbereitet …") : importProgress.stage === "preparing" ? tr("Import wird vorbereitet …") : importProgress.stage === "cataloging" ? tr("Katalog wird gespeichert …") : tr("Paketdateien werden kopiert …")}</strong>
            {importProgress.stage === "indexing" ? <span>{number.format(importProgress.completedEntries)} {tr("Dateien ·")} {bytes(importProgress.totalBytes)}</span>
              : <span>{bytes(importProgress.completedBytes)} / {bytes(importProgress.totalBytes)} · {number.format(importProgress.completedEntries)} / {number.format(importProgress.totalEntries)} {tr("Einträge")}</span>}
            <button className="button outlined" onClick={() => void cancelImport()} disabled={cancelling || ["completed", "cancelled", "failed"].includes(importProgress.stage)}>
              {cancelling ? tr("Abbruch angefordert …") : tr("Import abbrechen")}
            </button>
          </div>
          <progress max={importProgress.totalBytes || 1} value={importProgress.stage !== "indexing" && importProgress.totalBytes ? Math.min(importProgress.completedBytes, importProgress.totalBytes) : undefined} aria-label={importProgress.stage === "indexing" ? tr("Vorbereitung") : tr("Kopierfortschritt")} />
          {importProgress.currentPath && <p title={importProgress.currentPath}>{importProgress.currentPath}</p>}
        </section>
      )}
    </>
  );
}
