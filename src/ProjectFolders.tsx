import { tr } from "./i18n.ts";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { FolderMember } from "./projectExport.ts";

export type ProjectFolder = {
  id: number;
  name: string;
  parentId: number | null;
  assetCount: number;
};

export function folderPath(id: number, folders: ProjectFolder[]) {
  const names: string[] = [];
  // ponytail: small project folder list; index parent IDs if this grows to thousands.
  let folder = folders.find((item) => item.id === id);
  while (folder) {
    names.unshift(folder.name);
    folder = folders.find((item) => item.id === folder?.parentId);
  }
  return names.join(" / ");
}

export function FolderDialog({ folders, parentId, disabled, notice, onCreate, onClose }: {
  folders: ProjectFolder[];
  parentId: number | null;
  disabled: boolean;
  notice: { tone: "error" | "success"; message: string } | null;
  onCreate: (name: string, parentId: number | null) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [parent, setParent] = useState(parentId);
  useEffect(() => { dialog.current?.showModal(); }, []);

  return (
    <dialog ref={dialog} className="trash-dialog folder-dialog" aria-labelledby="folder-dialog-title" onCancel={onClose} onClose={onClose}>
      <div className="trash-heading">
        <h2 id="folder-dialog-title">{tr("Projektordner anlegen")}</h2>
        <button className="button outlined" onClick={onClose}>{tr("Schließen")}</button>
      </div>
      <form className="annotation-editor" onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        onCreate(name, parent);
      }}>
        <label>
          {tr("Ordnername")}
          <input value={name} onChange={(event) => setName(event.target.value)} required maxLength={256} disabled={disabled} autoFocus />
        </label>
        <label>
          {tr("Übergeordneter Ordner")}
          <select value={parent ?? ""} disabled={disabled} onChange={(event) => setParent(event.target.value ? Number(event.target.value) : null)}>
            <option value="">{tr("Keiner · Projektwurzel")}</option>
            {folders.map((folder) => <option key={folder.id} value={folder.id}>{folderPath(folder.id, folders)}</option>)}
          </select>
        </label>
        <p className="detail-hint">{tr("Projektordner sammeln vorhandene Assets als Verknüpfungen.")}</p>
        {notice?.tone === "error" && <p className="inline-error" role="alert">{notice.message}</p>}
        <button className="button primary" type="submit" disabled={disabled || !name.trim()}>{tr("Ordner anlegen")}</button>
      </form>
    </dialog>
  );
}

export function FolderMembershipEditor({ folders, members, variants, disabled, onAdd, onRemove, onChange }: {
  folders: ProjectFolder[];
  members: FolderMember[];
  variants: { id: number; format: string; originalFilename: string }[];
  disabled: boolean;
  onAdd: (folderId: number) => void;
  onRemove: (folderId: number) => void;
  onChange: (member: FolderMember) => void;
}) {
  const folderIds = members.map((member) => member.folderId);
  const [folderId, setFolderId] = useState<number | null>(null);
  const available = folders.filter((folder) => !folderIds.includes(folder.id));
  return (
    <section className="annotations folder-memberships" aria-labelledby="project-memberships-title">
      <h3 id="project-memberships-title">{tr("Projektordner")}</h3>
      {folderIds.length > 0 && <ul>{folders.filter((folder) => folderIds.includes(folder.id)).map((folder) => {
        const path = folderPath(folder.id, folders);
        const member = members.find((item) => item.folderId === folder.id)!;
        const saveRole = (value: string) => { if (value.trim() !== (member.role ?? "")) onChange({ ...member, role: value.trim() || null }); };
        return <li key={folder.id} className="folder-member">
          <span>{path}</span>
          <button className="text-button" disabled={disabled} aria-label={tr("Aus {0} entfernen", path)} onClick={() => onRemove(folder.id)}>{tr("Entfernen")}</button>
          <label>
            {tr("Rolle im Projekt")}
            <input key={member.role ?? ""} defaultValue={member.role ?? ""} maxLength={80} placeholder={tr("z. B. Wald-Ambience, Held")} disabled={disabled}
              onBlur={(event) => saveRole(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); saveRole(event.currentTarget.value); } }} />
          </label>
          {variants.length > 1 && <label>
            {tr("Variante für den Export")}
            <select value={member.fileId ?? ""} disabled={disabled} onChange={(event) => onChange({ ...member, fileId: event.target.value ? Number(event.target.value) : null })}>
              <option value="">{tr("Standard ·")} {variants[0].format}</option>
              {variants.map((file) => <option key={file.id} value={file.id}>{file.format} · {file.originalFilename}</option>)}
            </select>
          </label>}
        </li>;
      })}</ul>}
      {available.length > 0 ? <form className="annotation-editor" onSubmit={(event) => {
        event.preventDefault();
        if (folderId !== null) { onAdd(folderId); setFolderId(null); }
      }}>
        <label>
          {tr("Zum Projektordner hinzufügen")}
          <select value={folderId ?? ""} disabled={disabled} onChange={(event) => setFolderId(event.target.value ? Number(event.target.value) : null)}>
            <option value="">{tr("Ordner auswählen")}</option>
            {available.map((folder) => <option key={folder.id} value={folder.id}>{folderPath(folder.id, folders)}</option>)}
          </select>
        </label>
        <button className="button outlined" type="submit" disabled={disabled || folderId === null}>{tr("Hinzufügen")}</button>
      </form> : !folders.length && <p className="detail-hint">{tr("Lege zuerst einen Projektordner in der Seitenleiste an.")}</p>}
      <p className="detail-hint">{tr("Entfernen löst nur die Verknüpfung.")}</p>
    </section>
  );
}
