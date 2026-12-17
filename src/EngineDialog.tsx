import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { WorkspaceDialog } from "./CommandPalette";
import { folderPath, type ProjectFolder } from "./ProjectFolders";
import { errorMessage } from "./errorMessage";
import { language, tr, type Message } from "./i18n";
import { bytes, Icon, number } from "./ui";
import type { Engine } from "./useWorkspace";

const targets = {
  Godot: {
    path: "res://assets/lootbag/",
    choose: "project.godot auswählen",
    help: "Wähle die Datei project.godot. Lootbag merkt sich das Ziel auf diesem Gerät und zeigt dir vor dem Kopieren alle Änderungen in res://assets/lootbag/.",
    after: "Godot liest die Änderungen beim nächsten Scan ein.",
  },
  Unity: {
    path: "Assets/Lootbag/",
    choose: "Unity-Projektordner auswählen",
    help: "Wähle den Ordner mit Assets und ProjectSettings. Lootbag zeigt dir vor dem Kopieren alle Änderungen in Assets/Lootbag/. Unity verwaltet die .meta-Dateien und Importoptionen.",
    after: "Wechsle zu Unity. Falls der Import ausbleibt, wähle Assets → Refresh.",
  },
  Unreal: {
    path: "Content/Lootbag/",
    choose: ".uproject auswählen",
    help: "Wähle die .uproject-Datei. Lootbag zeigt dir vor dem Kopieren alle Änderungen in Content/Lootbag/. Unreal verwaltet die .uasset-Dateien.",
    after: "Bestätige den Import in Unreal. Ohne Auto Reimport importierst du die Quellen im Content Browser unter /Game/Lootbag.",
  },
} satisfies Record<Engine, { path: string; choose: Message; help: Message; after: Message }>;

function chooseProject(engine: Engine) {
  const title = tr(targets[engine].choose);
  if (engine === "Unity") return open({ directory: true, multiple: false, title });
  const filter = engine === "Godot" ? { name: "project.godot", extensions: ["godot"] }
    : { name: "Unreal Engine", extensions: ["uproject"] };
  return open({ directory: false, multiple: false, filters: [filter], title });
}

const labels = {
  new: "Neu", update: "Geändert", same: "Unverändert", conflict: "Konflikt",
  removed: "Im Spiel behalten", missing: "Quelle prüfen", download: "Aus S3 laden",
  package: "Paket aus S3", unsupported: "Format übersprungen", variant: "Variante fehlt",
  blocked: "Modell prüfen", credits: "Credits behalten",
} satisfies Record<string, Message>;
type Row = { path: string; state: keyof typeof labels; bytes: number };
type Plan = { rows: Row[]; token: string };
type Action = "preview" | "apply" | "download";
const changes = (row: Row) => row.state === "new" || row.state === "update";
const remote = (row: Row) => row.state === "download" || row.state === "package";
const skipped = (row: Row) => !changes(row) && !remote(row) && row.state !== "same";

function Preview({ rows }: { rows: Row[] }) {
  const [filter, setFilter] = useState<"all" | "changes" | "skipped">("all");
  const [limit, setLimit] = useState(80);
  const pending = rows.filter(changes);
  const untouched = rows.filter(skipped);
  const shown = filter === "all" ? rows : filter === "changes" ? pending : untouched;
  const tabs = [["all", tr("Alle"), rows], ["changes", tr("Änderungen"), pending], ["skipped", tr("Übersprungen"), untouched]] as const;
  if (!rows.length) return <p>{tr("Dieser Projektordner enthält noch keine Assets.")}</p>;
  return <>
    <div className="engine-filters" role="group" aria-label={tr("Dateien filtern")}>
      {tabs.map(([id, title, items]) => <button key={id} className="text-button" aria-pressed={filter === id}
        onClick={() => { setFilter(id); setLimit(80); }}>{title} · {number.format(items.length)}</button>)}
    </div>
    <ul className="engine-files" key={filter} tabIndex={0} aria-label={tr("Dateien im Abgleich")}>
      {shown.slice(0, limit).map((row, i) => <li key={i}>
        <span data-tone={skipped(row) ? "warn" : row.state === "same" ? "quiet" : "active"}>{tr(labels[row.state])}</span>
        <span>{row.path}</span><span>{row.bytes > 0 && bytes(row.bytes)}</span>
      </li>)}
      {!shown.length && <li>{tr("Keine passenden Dateien.")}</li>}
      {shown.length > limit && <li><button className="text-button" onClick={() => setLimit(limit + 80)}>{tr("Weitere anzeigen")}</button></li>}
    </ul>
    {rows.some(r => r.state === "conflict") && <p className="engine-warning">{tr("Übersprungene Dateien bleiben unberührt. Fremde, lokal geänderte oder im Spiel entfernte Dateien gelten als Konflikt.")}</p>}
    {rows.some(r => r.state === "missing") && <p>{tr("Prüfe, ob die Quelle erreichbar ist. Bei geänderten Dateien im verknüpften Ordner wähle im Paketmenü „Neu einlesen“.")}</p>}
    {rows.some(r => r.state === "removed") && <p>{tr("Entfernte Quellen bleiben als Kopie im Spiel. Prüfe die Credits bei Bedarf von Hand.")}</p>}
    {rows.some(r => r.state === "blocked") && <p>{tr("Prüfe die Begleitdateien des Modells auf geänderte Dateien oder abweichende Texturpfade.")}</p>}
    {rows.some(r => r.state === "package") && <p>{tr("Für Modelle lädt Lootbag das ganze S3-Paket mit Begleitdateien. Danach prüfst du die Auswahl erneut.")}</p>}
  </>;
}

export default function EngineDialog({ engine, root, folders, initial, close }: {
  engine: Engine; root: string; folders: ProjectFolder[]; initial: number | null; close: () => void;
}) {
  const [folderId, setFolderId] = useState(initial ?? (folders.length === 1 ? folders[0].id : null));
  const [project, setProject] = useState<string | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [phase, setPhase] = useState<Action | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const generation = useRef(0);
  const locked = !!phase;
  const busy = phase === "download" ? tr("Dateien werden geladen …")
    : phase === "apply" ? tr("Dateien werden übertragen …") : phase ? tr("Änderungen werden geprüft …") : "";
  const target = { root, folderId, engine: engine.toLowerCase() };
  const destination = targets[engine];

  async function run(action: Action | "connect" | "disconnect" | "load") {
    const id = ++generation.current;
    setError("");
    setSuccess("");
    setPhase(action === "download" || action === "apply" ? action : "preview");
    try {
      if (action === "load" || action === "connect" || action === "disconnect") {
        const marker = action === "connect" ? await chooseProject(engine) : null;
        if (action === "connect" && !marker) return;
        if (action === "disconnect" && !await confirm(tr("Dateien bleiben im Spiel. Beim erneuten Verbinden werden vorhandene Dateien als fremd geschützt."),
          { title: tr("Verknüpfung trennen?"), kind: "warning", okLabel: tr("Trennen"), cancelLabel: tr("Abbrechen") })) return;
        const path = await invoke<string | null>("engine_link", { ...target, marker, disconnect: action === "disconnect" });
        if (id !== generation.current) return;
        setProject(path);
        setPlan(null);
        if (!path) return;
        action = "preview";
      }
      const result = await invoke<Plan>("engine_changes", { ...target, action, language, token: plan?.token });
      if (id !== generation.current) return;
      if (action === "apply") {
        const count = result.rows.filter(changes).length;
        setSuccess(tr("Übertragen · {0} {1}. {2}", number.format(count), count === 1 ? tr("Datei") : tr("Dateien"), tr(destination.after)));
        setPlan({ rows: result.rows.map(row => changes(row) ? { ...row, state: "same" } : row), token: "" });
      } else setPlan(result);
    } catch (e) {
      if (id === generation.current) { setPlan(null); setError(errorMessage(e)); }
    } finally {
      if (id === generation.current) setPhase(null);
    }
  }

  useEffect(() => {
    setPlan(null); setProject(null); setSuccess(""); setError("");
    const timer = window.setTimeout(() => { if (folderId !== null) void run("load"); }, 0);
    return () => { window.clearTimeout(timer); generation.current++; };
  }, [folderId]);

  const pending = plan?.rows.filter(changes) ?? [];
  const download = plan?.rows.some(remote);
  const size = pending.reduce((total, row) => total + row.bytes, 0);
  const title = tr("An {0} senden", engine);
  return <WorkspaceDialog name={title} className="engine-dialog" close={() => { if (phase !== "apply") close(); }}>
    <header><h2>{title}</h2><button className="icon-button" disabled={phase === "apply"} aria-label={tr("Schließen")} onClick={close}><Icon name="close" /></button></header>
    <label>{tr("Lootbag-Projektordner")}
      <select value={folderId ?? ""} disabled={locked} onChange={e => setFolderId(Number(e.target.value))}>
        <option value="" disabled>{tr("Projektordner wählen …")}</option>
        {folders.map(f => <option key={f.id} value={f.id}>{folderPath(f.id, folders)}</option>)}
      </select>
    </label>
    {project ? <div className="engine-target">
      <div><strong>{destination.path}</strong><p dir="auto">{project}</p></div>
      <button className="text-button" disabled={locked} onClick={() => void run("disconnect")}>{tr("Trennen")}</button>
    </div> : <p>{tr(destination.help)}</p>}
    {plan && <Preview rows={plan.rows} key={plan.token} />}
    {error && <div role="alert" className="inline-error">{error}</div>}
    <footer>
      <div role="status">{busy || success || (download ? tr("Vor dem Abgleich laden") : pending.length
        ? tr("{0} {1} · {2}", number.format(pending.length), pending.length === 1 ? tr("Datei") : tr("Dateien"), bytes(size))
        : plan?.rows.length ? tr("Keine Änderungen zum Übertragen.") : "")}</div>
      {project ? <>
        <button className="button outlined" disabled={locked} onClick={() => void run("preview")}>{tr("Erneut prüfen")}</button>
        {(download || pending.length > 0) && <button className="button primary" disabled={locked} onClick={() => void run(download ? "download" : "apply")}>
          {download ? tr("Aus S3 laden") : tr("Änderungen übertragen")}</button>}
      </> : <button className="button primary" disabled={locked || folderId === null} onClick={() => void run("connect")}>{tr(destination.choose)}</button>}
    </footer>
  </WorkspaceDialog>;
}
