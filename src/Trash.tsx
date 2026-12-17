import { errorMessage } from "./errorMessage.ts";
import { tr, locale } from "./i18n.ts";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { mac } from "./ui.tsx";

export type TrashEntry = {
  id: number;
  packageId: number;
  fileId: number | null;
  name: string;
  packageName: string;
  deletedAt: number;
  originalFolder: string | null;
  parentTrashed: boolean;
};

export function TrashActions({ commands, onShow, children, label, disabled, onTrash, onEditInfo, onOpenFile, onRescan, onWatch, watched = false, className = "" }: {
  commands?: { id: string; label: string; run: () => void }[];
  onShow?: () => void;
  children: ReactNode;
  label: string;
  disabled: boolean;
  onTrash: () => void;
  onEditInfo?: () => void;
  onOpenFile?: (reveal: boolean) => void;
  onRescan?: () => void;
  onWatch?: () => void;
  watched?: boolean;
  className?: string;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  function position(x: number, y: number) {
    if (!menu.current) return;
    menu.current.style.left = `${Math.max(8, Math.min(x, window.innerWidth - 232))}px`;
    menu.current.style.top = `${Math.max(8, Math.min(y, window.innerHeight - (onOpenFile ? 184 : 104) - (onRescan ? 36 : 0) - (onWatch ? 36 : 0)))}px`;
  }

  return (
    <div className={`trash-actions ${className}`} onContextMenu={(event) => event.preventDefault()} onMouseUp={(event) => {
      if (event.button !== 2 || disabled) return;
      // WebKit fires contextmenu before pointerup light-dismiss; open after release.
      onShow?.();
      position(event.clientX, event.clientY);
      menu.current?.showPopover();
    }}>
      {children}
      <button ref={button} className="icon-button" aria-label={tr("{0}: Aktionen", label)} aria-haspopup="menu"
        disabled={disabled} popoverTarget={id} onClick={(event) => {
          onShow?.();
          const rect = event.currentTarget.getBoundingClientRect();
          position(rect.right - 224, rect.bottom + 4);
        }}>⋯</button>
      <div ref={menu} id={id} popover="auto" className="trash-menu" role="menu"
        onToggle={(event) => {
          const el = event.currentTarget;
          if (!el.matches(":popover-open")) return;
          const bounds = el.getBoundingClientRect();
          if (bounds.bottom > window.innerHeight - 8) el.style.top = Math.max(8, window.innerHeight - bounds.height - 8) + "px";
          el.querySelector("button")?.focus();
        }} onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
            const current = items.indexOf(document.activeElement as HTMLButtonElement);
            items[(current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            menu.current?.hidePopover();
            button.current?.focus();
          }
        }}>
        {onOpenFile && [false, true].map((reveal) => <button key={String(reveal)} role="menuitem" className="neutral" disabled={disabled} onClick={() => {
          menu.current?.hidePopover();
          onOpenFile(reveal);
        }}>{reveal ? mac ? tr("Im Finder zeigen") : tr("Im Explorer zeigen") : tr("Öffnen")}</button>)}
        {commands?.map(command => <button key={command.id} role="menuitem" className="neutral" disabled={disabled}
          onClick={() => { menu.current?.hidePopover(); command.run(); }}>{command.label}</button>)}
        {onEditInfo && <button role="menuitem" className="neutral" disabled={disabled} onClick={() => {
          menu.current?.hidePopover();
          onEditInfo();
        }}>{tr("Paketinfo bearbeiten…")}</button>}
        {onRescan && <button role="menuitem" className="neutral" disabled={disabled} onClick={() => {
          menu.current?.hidePopover();
          button.current?.focus();
          onRescan();
        }}>{tr("Neu einlesen")}</button>}
        {onWatch && <button role="menuitemcheckbox" aria-checked={watched} className="neutral" disabled={disabled} onClick={() => {
          menu.current?.hidePopover();
          button.current?.focus();
          onWatch();
        }}>{watched ? "✓ " : ""}{tr("Ordner beobachten")}</button>}
        <button role="menuitem" disabled={disabled} onClick={() => {
          menu.current?.hidePopover();
          button.current?.focus();
          onTrash();
        }}>{tr("In Papierkorb verschieben")}</button>
      </div>
    </div>
  );
}

const PAGE_SIZE = 40;
const date = () => new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });

export function TrashDialog({ root, revision, disabled, notice, onClose, onRestore, onEmpty }: {
  root: string;
  revision: number;
  disabled: boolean;
  notice: { tone: "error" | "success"; message: string } | null;
  onClose: () => void;
  onRestore: (entry: TrashEntry) => void;
  onEmpty: (entries: TrashEntry[]) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [entries, setEntries] = useState<TrashEntry[]>([]);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    // ponytail: load trash once per catalog change; paginate the public API if this list becomes large.
    invoke<TrashEntry[]>("trash_entries").then((result) => {
      if (!active) return;
      setEntries(result);
      setOffset((value) => value >= result.length ? 0 : value);
    }).catch((error: unknown) => {
      if (active) setError(errorMessage(error, tr("Papierkorb konnte nicht geladen werden.")));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [root, revision]);

  return (
    <dialog ref={dialog} className="trash-dialog" aria-labelledby="trash-title" onCancel={onClose} onClose={onClose}>
      <div className="trash-heading">
        <h2 id="trash-title">{tr("Papierkorb")}</h2>
        <div className="trash-row-actions">
          <button className="button outlined" disabled={disabled || loading || !entries.length} onClick={() => onEmpty(entries)}>{tr("Papierkorb leeren")}</button>
          <button className="button outlined" onClick={onClose}>{tr("Schließen")}</button>
        </div>
      </div>
      <p className="detail-hint">{tr("Einträge lassen sich wiederherstellen; „Papierkorb leeren“ löscht endgültig.")}</p>
      {notice && <p role={notice.tone === "error" ? "alert" : "status"} className={notice.tone === "error" ? "inline-error" : "detail-hint"}>{notice.message}</p>}
      {error ? <p role="alert" className="inline-error">{error}</p> : loading && !entries.length
        ? <p role="status">{tr("Papierkorb wird geladen …")}</p> : entries.length ? <>
          <div className="trash-scroll" aria-busy={loading}>
            <table className="sound-table">
              <thead><tr><th scope="col">{tr("Eintrag")}</th><th scope="col">{tr("Gelöscht am")}</th><th scope="col">{tr("Aktion")}</th></tr></thead>
              <tbody>{entries.slice(offset, offset + PAGE_SIZE).map((entry) => <tr key={entry.id}>
                <td>
                  <strong>{entry.name}</strong>
                  <span className="table-folder">{entry.fileId === null ? tr("Paket") : tr("Datei · {0} · {1}", entry.packageName, entry.originalFolder || tr("Paketwurzel"))}</span>
                  {entry.parentTrashed && <span className="table-folder">{tr("Zuerst das Paket wiederherstellen.")}</span>}
                </td>
                <td>{date().format(new Date(entry.deletedAt * 1000))}</td>
                <td><button className="button outlined" disabled={disabled || loading || entry.parentTrashed} onClick={() => onRestore(entry)}
                  aria-label={tr("{0} wiederherstellen", entry.name)}>{tr("Wiederherstellen")}</button></td>
              </tr>)}</tbody>
            </table>
          </div>
          <footer className="trash-pagination">
            <span>{offset + 1}–{Math.min(offset + PAGE_SIZE, entries.length)} {tr("von")} {entries.length} {tr("Einträgen")}</span>
            <button className="button outlined" disabled={loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>{tr("Vorherige Seite")}</button>
            <button className="button outlined" disabled={loading || offset + PAGE_SIZE >= entries.length} onClick={() => setOffset(offset + PAGE_SIZE)}>{tr("Nächste Seite")}</button>
          </footer>
        </> : <p>{tr("Der Papierkorb ist leer.")}</p>}
    </dialog>
  );
}
