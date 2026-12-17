import { useEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { bytes, type AssetPackage, type LibraryInfo } from "./ui.tsx";
import { errorMessage } from "./errorMessage.ts";
import "./transfers.css";

type Settings = {
  s3: boolean; endpoint: string; region: string; bucket: string; virtualHost: boolean;
  hub: string; cacheGb: number; limitMbps: number;
};
type Status = {
  settings: Settings | null; device: string; phase: string; done: number; total: number;
  rate: number; paused: boolean; downloads: number; last: number; cacheBytes: number;
  conflict?: { id: string; label: string; local: string; remote: string };
  pinned: string[]; error: string | null; revision: number;
};
const defaults: Settings = {
  s3: false, endpoint: "", region: "us-east-1", bucket: "", virtualHost: false,
  hub: "", cacheGb: 20, limitMbps: 0,
};
const megabytes = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });

function StorageDialog({ library, saved, close, connected }: {
  library: LibraryInfo; saved?: Settings | null; close: () => void; connected: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [form, set] = useState(saved ?? defaults);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { ref.current?.showModal(); }, []);
  const external = library.packages.filter((p) => p.sourceKind === "external").length;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const read = (key: string) => String(data.get(key) ?? "").trim();
    setWorking(true); setError("");
    try {
      await invoke("configure_storage", { root: library.root, config: {
        settings: { ...form, hub: form.hub.trim(), endpoint: form.endpoint.trim(), bucket: form.bucket.trim(), region: form.region.trim() },
        access: read("access"), secret: read("secret"), invitation: read("invitation"),
      } });
      connected();
    } catch (reason) { setError(errorMessage(reason)); setWorking(false); }
  }
  return <dialog ref={ref} className="storage-dialog" aria-labelledby="storage-title" onCancel={(event) => {
    event.preventDefault(); if (!working) close();
  }}>
    <form onSubmit={submit} autoComplete="off">
      <h2 id="storage-title">Speicher &amp; Geräte</h2>
      <p>{library.name} · {library.assetCount.toLocaleString("de-AT")} Assets</p>
      <fieldset disabled={working}>
        <label className="check"><input type="checkbox" checked={form.s3} disabled={!!saved}
          onChange={e => set({ ...form, s3: e.target.checked })} /> S3 als primären Speicher verwenden</label>
        {form.s3 && <>
          <label>Endpunkt<input required type="url" readOnly={!!saved} placeholder="https://s3.eu-central-1.amazonaws.com" value={form.endpoint} onChange={e => set({ ...form, endpoint: e.target.value })} /></label>
          <div className="storage-pair">
            <label>Bucket<input required readOnly={!!saved} value={form.bucket} onChange={e => set({ ...form, bucket: e.target.value })} /></label>
            <label>Region<input required value={form.region} onChange={e => set({ ...form, region: e.target.value })} /></label>
          </div>
          <label className="check"><input type="checkbox" checked={form.virtualHost} onChange={e => set({ ...form, virtualHost: e.target.checked })} /> Bucket als Subdomain verwenden</label>
          <div className="storage-pair">
            <label>Access Key<input required={!saved} name="access" type="password" autoComplete="off" /></label>
            <label>Secret Key<input required={!saved} name="secret" type="password" autoComplete="new-password" /></label>
          </div>
          <p>Schlüssel bleiben im Betriebssystem-Schlüsselbund. {saved && "Beide Felder leer lassen, um die gespeicherten Schlüssel zu behalten."}</p>
        </>}
        <label>Sync-Server {form.s3 && "(optional)"}<input type="url" placeholder="https://sync.example.org" required={!form.s3} readOnly={!!saved}
          value={form.hub} onChange={e => set({ ...form, hub: e.target.value })} /></label>
        {form.hub && <label>Einladung {saved && "(nur bei erneuter Freigabe)"}<input required={!saved} name="invitation" type="password" autoComplete="off" /></label>}
        <div className="storage-pair">
          <label>Download-Cache (GB)<input required type="number" min="1" max="100000" value={form.cacheGb} onChange={e => set({ ...form, cacheGb: e.target.valueAsNumber || 0 })} /></label>
          <label>Upload-Limit (MB/s)<input required type="number" min="0" max="10000" value={form.limitMbps} onChange={e => set({ ...form, limitMbps: e.target.valueAsNumber || 0 })} /></label>
        </div>
        <p>0 MB/s bedeutet unbegrenzt. Offline-Pakete bleiben auf dem Gerät.</p>
        {!saved && <p>{form.s3 && "Neue Ordner werden direkt aus der Quelle hochgeladen. Lass sie bis zum Abschluss unverändert erreichbar. "}Beim Verbinden werden der Katalog und alle importierten Pakete einschließlich Begleitdateien und Papierkorb übertragen. {external > 0 && external + " externe Quellen bleiben lokal."} Für eine bestehende entfernte Bibliothek bitte mit einem leeren lokalen Katalog starten.</p>}
        {saved && <p>Das Speicherziel ist an diese Bibliothek gebunden. Für einen anderen Speicher eine neue Bibliothek anlegen.</p>}
        {error && <p role="alert">{error}</p>}
        <div className="storage-actions-row">
          <button type="button" className="button outlined" onClick={close}>Abbrechen</button>
          <button type="submit" className="button primary">{working ? "Verbindung wird geprüft …" : saved ? "Änderungen speichern" : "Verbinden & abgleichen"}</button>
        </div>
      </fieldset>
    </form>
  </dialog>;
}

export default function Transfers({ storageButton, library, selected, onStorage, refresh, newLibrary, importing }: {
  library: LibraryInfo; selected?: AssetPackage; onStorage: (storage: string) => void; refresh: () => void;
  storageButton: React.RefObject<HTMLButtonElement | null>;
  newLibrary: () => void; importing: boolean;
}) {
  const [status, setStatus] = useState<Status>();
  const [details, setDetails] = useState(false);
  const indicator = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  const [readError, setReadError] = useState("");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [tick, setTick] = useState(0);
  const { root } = library;
  useEffect(() => {
    let active = true;
    let timer: number;
    let retryDelay = 1000;
    async function read() {
      try {
        const next = await invoke<Status>("storage_status", { root });
        if (!active) return;
        retryDelay = 1000;
        setReadError("");
        setStatus(next);
        if (!next.settings && !next.error) setDetails(false);
        onStorage(next.settings?.s3 ? "S3" : next.settings ? "Sync-Server" : "");
        timer = window.setTimeout(read, next.settings ? 800 : 4000);
      } catch (reason) {
        if (!active) return;
        setReadError(errorMessage(reason));
        timer = window.setTimeout(read, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
      }
    }
    void read();
    return () => { active = false; window.clearTimeout(timer); };
  }, [root, tick]);

  const cfg = status?.settings;
  const pinned = !!selected && status?.pinned.includes(selected.relativePath);
  const error = readError || message || status?.error;
  const progress = !!status && status.total > 0 && status.phase === "Upload";
  const percent = progress ? Math.min(100, Math.floor(100 * status.done / status.total)) : 0;
  const speed = progress && !status.paused && status.rate > 0
    ? status.rate >= 1_000_000 ? megabytes.format(status.rate / 1_000_000) + " MB/s" : bytes(status.rate) + "/s"
    : "";
  const label = status?.paused ? "Pausiert" : status?.downloads ? "Download" : progress ? "↑ " + percent + " %" :
    status?.phase || (status?.last ? "Synchronisiert" : "Verbindung");
  const update = () => setTick(value => value + 1);
  function closeDetails() {
    setDetails(false);
    indicator.current?.focus();
  }
  async function control(paused: boolean | null, local?: boolean) {
    setMessage("");
    try { await invoke("control_transfer", { root, paused, local, conflict: local === undefined ? undefined : status?.conflict?.id }); update(); }
    catch (reason) { setMessage(errorMessage(reason)); }
  }
  async function offline(pkg: AssetPackage) {
    setPending(true); setMessage("");
    try { await invoke("download_asset", { root, packageId: pkg.id, fileId: null, pin: !pinned }); refresh(); update(); }
    catch (reason) { setMessage(errorMessage(reason)); }
    finally { setPending(false); }
  }
  return <footer className="transfer-bar" onKeyDown={event => {
    if (event.key === "Escape" && details && !editing) closeDetails();
  }}>
    <button ref={storageButton} className="text-button" disabled={!status} onClick={() => setEditing(true)}>Speicher &amp; Geräte</button>
    <button className="text-button" onClick={newLibrary} disabled={importing}>Neue Bibliothek</button>
    <span className="maker">by <span className="maker-logo" role="img" aria-label="Zeile 30" /></span>
    {(cfg || error) && <button ref={indicator} className="transfer-indicator" aria-label={error ? "Abgleich prüfen" : ["Übertragungen", label, speed].filter(Boolean).join(" · ")} aria-expanded={details} onClick={() => setDetails(!details)}>
      {error ? <span className="unavailable">Abgleich prüfen</span> : <>
        {label}
        {progress && <progress max={100} value={percent} />}
        {speed}
      </>}
      <span aria-hidden="true">{details ? "⌄" : "⌃"}</span>
    </button>}
    {details && <section className="transfer-popover" aria-label="Übertragungen">
      <div className="storage-actions-row"><strong>Übertragungen</strong><button className="text-button" onClick={closeDetails}>Schließen</button></div>
      {error && <p role="alert">{error}</p>}
      {readError && <button className="button outlined" onClick={update}>Erneut versuchen</button>}
      {!readError && cfg && status && <>
        {status.conflict && <>
          <strong>{status.conflict.label} · Welche Fassung behalten?</strong>
          <p>Hier · {status.conflict.local}</p>
          <p>Entfernt · {status.conflict.remote}</p>
          <div className="storage-actions-row">
            <button className="button outlined" onClick={() => void control(null, true)}>Lokale behalten</button>
            <button className="button outlined" onClick={() => void control(null, false)}>Entfernte behalten</button>
          </div>
        </>}
        <p>{cfg.s3 ? "S3 · " + cfg.bucket : "Server-Speicher"}{cfg.hub && " · Geräte-Sync"}</p>
        {cfg.hub && <p>Gerätekennung · {status.device}</p>}
        {progress && <>
          <progress aria-label="Upload" max={status.total} value={status.done} />
          <p>{bytes(status.done)} von {bytes(status.total)} {!status.paused && status.rate > 0 && " · noch ca. " + Math.ceil((status.total - status.done) / status.rate / 60) + " Min."}</p>
        </>}
        {status.last > 0 && <p>Letzter Abgleich · {new Date(status.last * 1000).toLocaleString("de-AT")}</p>}
        <p>Download-Cache · {bytes(status.cacheBytes)} / {cfg.cacheGb} GB</p>
        {selected?.sourceKind === "managed" && <button className="text-button" disabled={pending} onClick={() => void offline(selected)}>
          {pending ? "Lädt …" : selected.name + (pinned ? " · Nicht mehr offline behalten" : " · Offline verfügbar machen")}
        </button>}
        <div className="storage-actions-row">
          <button className="button outlined" onClick={() => void control(!status.paused)}>{status.paused ? "Fortsetzen" : "Sync pausieren"}</button>
          <button className="button outlined" disabled={status.paused} onClick={() => void control(null)}>Jetzt abgleichen</button>
        </div>
      </>}
    </section>}
    {editing && <StorageDialog library={library} saved={cfg} close={() => setEditing(false)}
      connected={() => { setEditing(false); setMessage(""); update(); setDetails(true); }} />}
  </footer>;
}
