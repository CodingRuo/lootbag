import { useEffect, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { WorkspaceDialog } from "./CommandPalette";
import { tr } from "./i18n.ts";
import { readPreference, storePreference } from "./workspace.ts";

type Status = { current: string; available: string | null; downloaded: boolean; installed: boolean };
type Action = "status" | "check" | "download" | "install";

function preference(key: string, fallback: boolean) {
  return readPreference(key, fallback, (value): value is boolean => typeof value === "boolean");
}

function updateError(code: string) {
  switch (code) {
    case "signature": case "invalid": return tr("Update konnte nicht verifiziert werden. Es wurde nichts installiert.");
    case "install": return tr("Installation fehlgeschlagen. Prüfe, ob Lootbag im Programme-Ordner liegt und du dort schreiben darfst.");
    case "busy": return tr("Ein Update-Vorgang läuft bereits.");
    case "stale": return tr("Die Version hat sich geändert. Suche erneut nach Updates.");
    default: return tr("Update-Server nicht erreichbar. Prüfe deine Verbindung und versuche es erneut.");
  }
}

export default function Updates() {
  const [info, setInfo] = useState<Status | null>(null);
  const [open, setOpen] = useState(false);
  const [automatic, setAutomatic] = useState(() => preference("checkUpdates", true));
  const [download, setDownload] = useState(() => preference("downloadUpdates", false));
  const [action, setAction] = useState<Action | null>(null);
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState("");
  const [checked, setChecked] = useState(false);
  const running = useRef(false);

  async function run(next: Action, version?: string) {
    if (running.current) return;
    running.current = true;
    setAction(next);
    setPercent(0);
    setError("");
    try {
      const progress = new Channel<number>();
      progress.onmessage = setPercent;
      const result = await invoke<Status | null>("app_update", { action: next, version, progress });
      setInfo(result);
      if (next === "check") setChecked(true);
      return result;
    } catch (reason) {
      setError(String(reason));
    } finally {
      running.current = false;
      setAction(null);
    }
  }

  useEffect(() => { void run("status"); }, []);
  const checkEnabled = automatic && !!info && !info.downloaded && !info.installed;
  useEffect(() => {
    if (!checkEnabled) return;
    let active = true;
    async function check() {
      const result = await run("check");
      if (active && download && result?.available && !result.downloaded && !result.installed)
        await run("download", result.available);
    }
    const start = window.setTimeout(check, 5000);
    const interval = window.setInterval(check, 30 * 60 * 1000);
    return () => { active = false; window.clearTimeout(start); window.clearInterval(interval); };
  }, [checkEnabled, download]);

  if (!info) return null;
  const { current, available, installed, downloaded } = info;
  const loading = action === "download" || (action === "install" && !downloaded && percent < 100);
  const title = installed ? tr("Update installiert") : available ? tr("Lootbag {0} verfügbar", available) : tr("Softwareupdates");
  const status = loading ? tr("Update wird geladen … {0} %", percent)
    : action === "install" ? tr("Update wird installiert …")
    : action === "check" ? tr("Suche nach Updates …")
    : installed ? tr("Version {0} ist beim nächsten Start aktiv. Du kannst jetzt weiterarbeiten.", available)
    : downloaded ? tr("Das Update ist geprüft und bereit zur Installation.")
    : available ? tr("Du kannst während der Installation weiterarbeiten. Die neue Version ist beim nächsten Start aktiv.")
    : checked && !error ? tr("Du verwendest die aktuelle Version.") : "";
  return <>
    <button className="update-button" data-available={!!available} title={title} aria-label={title} aria-haspopup="dialog"
      onClick={() => setOpen(true)}>
      <span role="status">{loading ? `↓ ${percent} %` : installed ? tr("Installiert") : available ? tr("Update {0}", available) : `v${current}`}</span>
    </button>
    {open && <WorkspaceDialog name={tr("Softwareupdates")} close={() => setOpen(false)} className="update-dialog">
      <header><h2>{title}</h2><button className="text-button" onClick={() => setOpen(false)}>{tr("Schließen")}</button></header>
      <p>{tr("Aktuelle Version")} · {current}</p>
      <div role="status">{status}</div>
      {loading && <progress max={100} value={percent || undefined} aria-label={tr("Update herunterladen")} />}
      {error && <p role="alert" className="inline-error">{updateError(error)}</p>}
      {!installed && <div className="update-actions">
        {available && <button className="button primary" disabled={!!action} onClick={() => void run("install", available)}>
          {downloaded ? tr("Jetzt installieren") : tr("Laden und installieren")}
        </button>}
        {!downloaded && <button className="button outlined" disabled={!!action} onClick={() => void run("check")}>{tr("Nach Updates suchen")}</button>}
      </div>}
      <label><input type="checkbox" checked={automatic} onChange={event => {
        setAutomatic(event.target.checked); storePreference("checkUpdates", event.target.checked);
      }} />{tr("Automatisch nach Updates suchen")}</label>
      <label><input type="checkbox" disabled={!automatic} checked={automatic && download} onChange={event => {
        setDownload(event.target.checked); storePreference("downloadUpdates", event.target.checked);
      }} />{tr("Updates im Hintergrund herunterladen")}</label>
      <p>{tr("Lootbag prüft beim Start und alle 30 Minuten, ob eine neue Version verfügbar ist. Die Installation startest du selbst.")}</p>
    </WorkspaceDialog>}
  </>;
}
