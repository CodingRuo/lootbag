use super::{Library, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[path = "blocks.rs"]
mod blocks;
#[path = "cloud_import.rs"]
mod cloud_import;
#[path = "remote.rs"]
mod remote;
#[path = "snapshot.rs"]
mod snapshot;
use remote::Remote;
use snapshot::Snapshot;

const CHUNK: usize = 16 * 1024 * 1024;
const MAX_CATALOG: usize = 64 * 1024 * 1024;
fn digest(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}
fn seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn random<const N: usize>() -> Result<[u8; N]> {
    let mut data = [0; N];
    getrandom::fill(&mut data).map_err(|_| "Zufallsquelle nicht verfügbar")?;
    Ok(data)
}
fn sql_error(err: rusqlite::Error) -> String {
    format!("Abgleich der Datenbank fehlgeschlagen: {err}")
}
fn io_error(err: io::Error) -> String {
    format!("Dateitransfer fehlgeschlagen: {err}")
}
fn valid_hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit())
}
fn safe_path(s: &str) -> bool {
    s.starts_with("packages/") && !s.starts_with("packages/.") && portable_path(s)
}

pub(super) fn portable_path(s: &str) -> bool {
    s.len() < 4096
        && s.split('/').all(|c| {
            !c.is_empty()
                && c != "."
                && c != ".."
                && !c.ends_with(['.', ' '])
                && !c.contains(['\\', ':', '\0', '*', '?', '"', '<', '>', '|'])
                && !matches!(
                    c.split('.')
                        .next()
                        .unwrap_or("")
                        .to_ascii_uppercase()
                        .as_str(),
                    "CON"
                        | "PRN"
                        | "NUL"
                        | "AUX"
                        | "COM1"
                        | "COM2"
                        | "COM3"
                        | "COM4"
                        | "COM5"
                        | "COM6"
                        | "COM7"
                        | "COM8"
                        | "COM9"
                        | "LPT1"
                        | "LPT2"
                        | "LPT3"
                        | "LPT4"
                        | "LPT5"
                        | "LPT6"
                        | "LPT7"
                        | "LPT8"
                        | "LPT9"
                )
        })
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct FileRecord {
    size: u64,
    chunks: Vec<String>,
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    s3: bool,
    endpoint: String,
    region: String,
    bucket: String,
    virtual_host: bool,
    hub: String,
    cache_gb: u32,
    limit_mbps: u32,
}
impl Settings {
    fn namespace(&self) -> String {
        digest(format!("{}|{}|{}|{}", self.s3, self.endpoint, self.bucket, self.hub).as_bytes())
    }
}
#[derive(Serialize, Deserialize)]
struct Keys {
    access: String,
    secret: String,
    device: [u8; 32],
}

#[derive(Clone, Serialize)]
struct Conflict {
    id: String,
    local: String,
    remote: String,
    label: String,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    pub settings: Option<Settings>,
    pub device: String,
    phase: String,
    done: u64,
    total: u64,
    rate: u64,
    #[serde(skip)]
    rate_sample: Option<(Instant, u64)>,
    pub paused: bool,
    error: Option<String>,
    last: u64,
    downloads: u32,
    cache_bytes: u64,
    pinned: Vec<String>,
    revision: u64,
    conflict: Option<Conflict>,
}

impl Status {
    // Resumed and deduplicated bytes contribute to progress, never to network speed.
    fn uploaded(&mut self, bytes: u64, now: Instant) {
        self.done += bytes;
        // Measure intervals between confirmations so the initial burst does not
        // inflate the rate, especially when an upload limit is configured.
        let Some((start, sent)) = &mut self.rate_sample else {
            self.rate_sample = Some((now, 0));
            return;
        };
        *sent += bytes;
        let elapsed = now.duration_since(*start);
        if elapsed >= Duration::from_secs(1) {
            self.rate = (*sent as f64 / elapsed.as_secs_f64()) as u64;
        }
    }
}

pub(crate) struct Job {
    root: PathBuf,
    db_path: PathBuf,
    remote: Remote,
    settings: Settings,
    state: Mutex<Status>,
    stop: AtomicBool,
    paused: AtomicBool,
    wake: AtomicBool,
    pub(super) download_lock: Mutex<()>,
    bandwidth: Mutex<Instant>,
    choices: Mutex<std::collections::HashMap<String, bool>>,
}

// A path alone is not consent to sync a different catalog created at that location.
pub(super) const MARKER: &str = ".lootbag-sync";
fn library_id(root: &Path, configure: bool) -> Result<Option<String>> {
    use std::io::Write;
    let marker = root.join(MARKER);
    match fs::symlink_metadata(&marker) {
        Ok(meta) if meta.is_file() && meta.len() == 64 => (),
        Err(e) if e.kind() == io::ErrorKind::NotFound && !configure => return Ok(None),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let mut handle = fs::File::create_new(&marker).map_err(io_error)?;
            handle
                .write_all(hex::encode(random::<32>()?).as_bytes())
                .map_err(io_error)?;
            handle.sync_all().map_err(io_error)?;
        }
        _ => return Err("Ungültige Bibliothekskennung".into()),
    }
    let marker = fs::read_to_string(marker).map_err(io_error)?;
    if !valid_hash(&marker) {
        return Err("Ungültige Bibliothekskennung".into());
    }
    let catalog = root.join("catalog.sqlite3");
    let identity =
        super::file_identity(&catalog, &fs::symlink_metadata(&catalog).map_err(io_error)?)?;
    Ok(Some(digest(
        format!("{}|{}|{}", root.display(), identity, marker).as_bytes(),
    )))
}

fn database(path: &Path) -> Result<Connection> {
    let c = Connection::open(path).map_err(sql_error)?;
    c.busy_timeout(Duration::from_secs(8)).map_err(sql_error)?;
    Ok(c)
}
fn init(path: &Path) -> Result<Connection> {
    let c = database(path)?;
    c.execute_batch("PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, settings TEXT, paused INTEGER DEFAULT 0, tag TEXT, base BLOB);
      CREATE TABLE IF NOT EXISTS local (path TEXT PRIMARY KEY, stamp TEXT NOT NULL, record TEXT NOT NULL, cached INTEGER, touched INTEGER);
      CREATE TABLE IF NOT EXISTS pending (path TEXT PRIMARY KEY, package TEXT NOT NULL, root TEXT NOT NULL, relative TEXT NOT NULL,
        identity TEXT NOT NULL, stamp TEXT NOT NULL, bytes INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS pending_package ON pending(package);
      CREATE TABLE IF NOT EXISTS preview_sources (path TEXT PRIMARY KEY, package TEXT NOT NULL, root TEXT NOT NULL, relative TEXT NOT NULL,
        identity TEXT NOT NULL, stamp TEXT NOT NULL, bytes INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS preview_package ON preview_sources(package);
      CREATE TABLE IF NOT EXISTS partial (path TEXT, stamp TEXT, part INTEGER, hash TEXT, PRIMARY KEY(path,stamp,part));
      CREATE TABLE IF NOT EXISTS verified (hash TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pins (package TEXT PRIMARY KEY);").map_err(sql_error)?;
    Ok(c)
}

impl Job {
    fn new(
        root: &Path,
        db_path: PathBuf,
        settings: Settings,
        remote: Remote,
        device: String,
        paused: bool,
    ) -> Self {
        let status = Status {
            settings: Some(settings.clone()),
            device,
            paused,
            ..Status::default()
        };
        Self {
            root: root.into(),
            db_path,
            remote,
            settings,
            state: Mutex::new(status),
            stop: AtomicBool::new(false),
            paused: AtomicBool::new(paused),
            wake: AtomicBool::new(false),
            download_lock: Mutex::new(()),
            bandwidth: Mutex::new(Instant::now()),
            choices: Mutex::default(),
        }
    }
    fn state(&self) -> std::sync::MutexGuard<'_, Status> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn resolve(&self, id: &str, local: bool) -> Result<()> {
        let mut state = self.state();
        if state.conflict.as_ref().is_none_or(|c| c.id != id) {
            return Err("Konflikt wurde bereits aktualisiert".into());
        }
        self.choices.lock().unwrap().insert(id.to_owned(), local);
        state.conflict = None;
        state.error = None;
        self.wake.store(true, Ordering::Release);
        Ok(())
    }
    fn check(&self) -> Result<()> {
        if self.stop.load(Ordering::Acquire) || self.paused.load(Ordering::Acquire) {
            Err("Pausiert".into())
        } else {
            Ok(())
        }
    }
    fn checkpoint(&self, db: &Connection) -> Result<(Option<String>, Snapshot)> {
        let (tag, data): (Option<String>, Option<Vec<u8>>) = db
            .query_row("SELECT tag,base FROM state WHERE id=1", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .map_err(sql_error)?;
        Ok((
            tag,
            match data {
                None => Snapshot::default(),
                Some(bytes) => Snapshot::decode(&bytes, &self.remote.target)?,
            },
        ))
    }
    // Keep source permissions local and tied to the exact published file version.
    fn save_checkpoint(
        &self,
        db: &Connection,
        tag: &str,
        data: &[u8],
        previous: &Snapshot,
        published: &Snapshot,
    ) -> Result<()> {
        let tx = db.unchecked_transaction().map_err(sql_error)?;
        tx.execute(
            "UPDATE state SET tag=?,base=? WHERE id=1",
            params![tag, data],
        )
        .map_err(sql_error)?;
        let mut changed = false;
        {
            let mut forget = tx
                .prepare("DELETE FROM preview_sources WHERE path=?")
                .map_err(sql_error)?;
            for (path, file) in &previous.files {
                if published.files.get(path) != Some(file) {
                    changed |= forget.execute([path]).map_err(sql_error)? > 0;
                }
            }
        }
        changed |= retire_sources(&tx, published)?;
        tx.commit().map_err(sql_error)?;
        if changed {
            self.state().revision += 1;
        }
        Ok(())
    }

    fn sync(&self) -> Result<bool> {
        self.check()?;
        {
            let mut s = self.state();
            s.phase = "Prüfen".into();
            s.rate = 0;
            s.rate_sample = None;
            s.done = 0;
            s.total = 0;
            s.error = None;
            s.conflict = None;
        }
        let db = database(&self.db_path)?;
        let (prior, mut base) = self.checkpoint(&db)?;
        // Also handle journals written before checkpoint and cleanup were atomic.
        if prior.is_some() {
            let tx = db.unchecked_transaction().map_err(sql_error)?;
            let retired = retire_sources(&tx, &base)?;
            tx.commit().map_err(sql_error)?;
            if retired {
                self.state().revision += 1;
            }
        }
        let server_tag = self.remote.head()?;
        if prior.is_some() && server_tag.is_none() {
            return Err("Entfernter Katalog fehlt. Keine Änderungen hochgeladen.".into());
        }
        let mut lib = Library::writable(&self.root)?;
        let mut local = Snapshot::collect(&mut lib, &self.remote.target)?;
        let upstream = if server_tag != prior {
            let (tag, data) = self.remote.catalog()?;
            let other = Snapshot::decode(&data, &self.remote.target)?;
            if prior.is_none() && local.has_data() && other.has_data() && !local.same_tables(&other)
            {
                return Err("Diese Bibliothek enthält bereits Daten. Zum Verbinden eine leere lokale Bibliothek anlegen.".into());
            }
            Some((tag, other, data))
        } else {
            None
        };
        self.upload(&db, &mut local, &base)?;
        local.validate()?;
        self.check()?;
        let (tag, publishing, changed) = if let Some((tag, other, data)) = upstream {
            let merged = local.merge(&base, &other, Some(self))?;
            self.check()?;
            let _guard = self
                .download_lock
                .lock()
                .map_err(|_| "Download-Sperre nicht verfügbar")?;
            self.check_local_files(&db, &local, &merged)?;
            let changed = merged.apply(&mut lib, &local)?;
            // Always checkpoint the received revision first. An unpublished local
            // delta will survive a crash or a failed conditional PUT.
            self.save_checkpoint(&db, &tag, &data, &base, &other)?;
            if changed {
                self.state().revision += 1;
            }
            if merged == other {
                return Ok(changed);
            }
            base = other;
            (Some(tag), merged, changed)
        } else {
            if local == base {
                return Ok(false);
            }
            (prior, local, false)
        };
        self.check()?;
        let encoded = publishing.encode()?;
        let etag = self.remote.publish(encoded.clone(), tag.as_deref())?;
        self.save_checkpoint(&db, &etag, &encoded, &base, &publishing)?;
        Ok(changed)
    }
    fn run(self: Arc<Self>, on_change: impl Fn()) {
        let mut delay = 1;
        // data_version changes when another connection commits. Skip disk traversal
        // and catalog serialization while both catalogs stay unchanged.
        let monitor = Library::open_read_only(&self.root).ok();
        let mut last_version = None;
        let mut last_full = Instant::now();
        loop {
            if self.stop.load(Ordering::Acquire) {
                return;
            }
            let forced = self.wake.swap(false, Ordering::AcqRel);
            if !self.paused.load(Ordering::Acquire) && (forced || self.state().conflict.is_none()) {
                let before = self.state().revision;
                let version = monitor.as_ref().and_then(|lib| {
                    lib.connection
                        .pragma_query_value(None, "data_version", |row| row.get::<_, i64>(0))
                        .ok()
                });
                let unchanged = !forced
                    && version.is_some()
                    && version == last_version
                    && last_full.elapsed() < Duration::from_secs(900);
                let result = (|| -> Result<bool> {
                    if unchanged {
                        let db = database(&self.db_path)?;
                        let tag: Option<String> = db
                            .query_row("SELECT tag FROM state WHERE id=1", [], |row| row.get(0))
                            .map_err(sql_error)?;
                        if tag.is_some() && self.remote.head()? == tag {
                            if let Ok(_lock) = self.download_lock.try_lock() {
                                self.trim(&db)?;
                            }
                            return Ok(false);
                        }
                    }
                    last_full = Instant::now();
                    self.sync()
                })();
                last_version = if result.is_ok() { version } else { None };
                if self.state().revision != before {
                    on_change();
                }
                if self.stop.load(Ordering::Acquire) {
                    return;
                }
                let mut s = self.state();
                s.phase.clear();
                s.rate = 0;
                match result {
                    Ok(_) => {
                        self.choices.lock().unwrap().clear();
                        s.last = seconds();
                        s.error = None;
                        delay = 30;
                    }
                    Err(e) if !s.paused => {
                        s.error = Some(e);
                        delay = (delay * 2).clamp(5, 120);
                    }
                    _ => {}
                }
            }
            for _ in 0..delay * 5 {
                if self.stop.load(Ordering::Acquire) || self.wake.load(Ordering::Acquire) {
                    break;
                }
                thread::sleep(Duration::from_millis(200));
            }
        }
    }
}

fn retire_sources(db: &Connection, published: &Snapshot) -> Result<bool> {
    let pending = db
        .prepare("SELECT DISTINCT package FROM pending")
        .map_err(sql_error)?
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(sql_error)?
        .collect::<rusqlite::Result<std::collections::HashSet<_>>>()
        .map_err(sql_error)?;
    if pending.is_empty() {
        return Ok(false);
    }
    // Only retain indexed originals present in this revision. Later imports
    // stay in the queue. No contents or source paths enter the shared catalog.
    let mut keep = db.prepare(
        "INSERT OR REPLACE INTO preview_sources(path,package,root,relative,identity,stamp,bytes)
         SELECT path,package,root,relative,identity,stamp,bytes FROM pending WHERE path=? AND bytes=?"
    ).map_err(sql_error)?;
    let mut retired = false;
    for package in published.packages().filter(|p| pending.contains(*p)) {
        let prefix = format!("{package}/");
        for (path, file) in published
            .files
            .range(prefix.clone()..)
            .take_while(|(path, _)| path.starts_with(&prefix))
        {
            let size = i64::try_from(file.size).map_err(|_| "Ungültige Dateigröße")?;
            keep.execute(params![path, size]).map_err(sql_error)?;
        }
        db.execute(
            "DELETE FROM partial WHERE path IN (SELECT path FROM pending WHERE package=?)",
            [package],
        )
        .map_err(sql_error)?;
        db.execute("DELETE FROM pending WHERE package=?", [package])
            .map_err(sql_error)?;
        retired = true;
    }
    Ok(retired)
}

#[derive(Default)]
pub(crate) struct Manager {
    job: Mutex<Option<Arc<Job>>>,
    setup: Mutex<()>,
    failure: Mutex<Option<String>>,
}

impl Manager {
    fn current(&self, root: &Path) -> Option<Arc<Job>> {
        self.job
            .lock()
            .unwrap()
            .as_ref()
            .filter(|j| j.root == root)
            .cloned()
    }
    pub fn cloud_import(&self, root: &Path) -> Option<Arc<Job>> {
        self.current(root).filter(|job| job.settings.s3)
    }
    pub fn status(&self, root: &Path) -> Status {
        if let Some(job) = self.current(root) {
            let mut status = job.state().clone();
            if status.phase.is_empty() && job.wake.load(Ordering::Acquire) {
                status.phase = "Vorgemerkt".into();
            }
            return status;
        }
        Status {
            error: self.failure.lock().unwrap().clone(),
            ..Status::default()
        }
    }
    pub fn detach(&self) {
        if let Some(job) = self.job.lock().unwrap().take() {
            job.stop.store(true, Ordering::Release);
        }
        *self.failure.lock().unwrap() = None;
    }
    pub fn wake(&self, root: &Path) {
        if let Some(job) = self.current(root) {
            job.wake.store(true, Ordering::Release);
        }
    }
    pub fn resolve(&self, root: &Path, id: &str, local: bool) -> Result<()> {
        self.current(root)
            .ok_or("Speicher nicht verbunden")?
            .resolve(id, local)
    }
    pub fn pause(&self, root: &Path, paused: bool) -> Result<()> {
        let job = self.current(root).ok_or("Kein Transfer aktiv")?;
        database(&job.db_path)?
            .execute("UPDATE state SET paused=? WHERE id=1", [paused])
            .map_err(sql_error)?;
        job.paused.store(paused, Ordering::Release);
        job.state().paused = paused;
        self.wake(root);
        Ok(())
    }
    pub fn fetch(
        &self,
        root: &Path,
        package: i64,
        file: Option<i64>,
        pin: bool,
        companions: bool,
    ) -> Result<()> {
        self.current(root)
            .ok_or("Speicher nicht verbunden")?
            .download(package, file, pin, companions)
    }
    pub fn start(
        &self,
        root: &Path,
        dir: &Path,
        setup: Option<Configuration>,
        valid: impl Fn() -> bool,
        on_change: impl Fn() + Send + 'static,
    ) -> Result<()> {
        let _setup = self
            .setup
            .lock()
            .map_err(|_| "Speicher wird eingerichtet")?;
        if !valid() {
            return Err("Bibliothek gewechselt".into());
        }
        let Some(id) = library_id(root, setup.is_some())? else {
            return Ok(());
        };
        let path = dir.join(format!("transfer-{id}.sqlite"));
        let explicit = setup.is_some();
        if !path.exists() && !explicit {
            return Ok(());
        }
        fs::create_dir_all(dir).map_err(io_error)?;
        let db = init(&path)?;
        let saved: Option<(String, bool)> = db
            .query_row("SELECT settings,paused FROM state WHERE id=1", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()
            .map_err(sql_error)?;
        let previous = saved
            .as_ref()
            .map(|(s, _)| {
                serde_json::from_str::<Settings>(s)
                    .map_err(|_| "Speichereinstellungen nicht lesbar")
            })
            .transpose()?;
        let Some(mut input) = setup.or_else(|| {
            previous.clone().map(|settings| Configuration {
                settings,
                ..Default::default()
            })
        }) else {
            return Ok(());
        };
        let cfg = input.settings;
        if previous
            .as_ref()
            .is_some_and(|p| p.namespace() != cfg.namespace())
        {
            return Err(
                "Für einen anderen Speicher bitte eine eigene Bibliothek verwenden.".into(),
            );
        }
        let entry = keyring::Entry::new("app.lootbag.transfers", &id)
            .map_err(|_| "Schlüsselbund nicht verfügbar")?;
        let stored = if previous.is_some() {
            match entry.get_password() {
                Ok(value) => Some(
                    serde_json::from_str::<Keys>(&value)
                        .map_err(|_| "Gespeicherte Zugangsdaten nicht lesbar")?,
                ),
                Err(keyring::Error::NoEntry)
                    if explicit
                        && (!cfg.s3 || (!input.access.is_empty() && !input.secret.is_empty()))
                        && (cfg.hub.is_empty() || !input.invitation.is_empty()) =>
                {
                    None
                }
                Err(keyring::Error::NoEntry) => {
                    return Err(
                        "Zugangsdaten fehlen. Gleichen Speicher mit neuen Zugangsdaten verbinden."
                            .into(),
                    )
                }
                Err(_) => return Err("Schlüsselbund nicht verfügbar".into()),
            }
        } else {
            None
        };
        let mut keys = match stored {
            Some(keys) => keys,
            None => Keys {
                device: random()?,
                secret: String::new(),
                access: String::new(),
            },
        };
        if !input.access.is_empty() || !input.secret.is_empty() {
            keys.access = std::mem::take(&mut input.access);
            keys.secret = std::mem::take(&mut input.secret);
        }
        let remote = Remote::new(&cfg, &keys)?;
        if explicit {
            if cfg.s3 {
                remote.probe()?;
            }
            if !input.invitation.is_empty() {
                remote.join(&input.invitation)?;
            }
            let existing = remote.head()?;
            if previous.is_none() && existing.is_some() {
                let other = Snapshot::decode(&remote.catalog()?.1, &remote.target)?;
                if other.has_data()
                    && Snapshot::collect(&mut Library::writable(root)?, &remote.target)?.has_data()
                {
                    return Err("Der Speicher enthält eine Bibliothek. Bitte mit einer leeren Bibliothek verbinden.".into());
                }
            }
            if !valid() {
                return Err("Bibliothek gewechselt".into());
            }
            entry
                .set_password(&serde_json::to_string(&keys).map_err(|_| "Schlüssel nicht lesbar")?)
                .map_err(|_| "Zugangsdaten können nicht im Schlüsselbund gespeichert werden")?;
            db.execute("INSERT INTO state(id,settings) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET settings=excluded.settings",[serde_json::to_string(&cfg).unwrap()]).map_err(sql_error)?;
        }
        let job = Arc::new(Job::new(
            root,
            path,
            cfg,
            remote,
            remote::device(&keys.device),
            saved.is_some_and(|(_, p)| p),
        ));
        job.refresh_cache(&db)?;
        let mut current = self.job.lock().unwrap();
        if !valid() {
            return Err("Bibliothek gewechselt".into());
        }
        if let Some(old) = current.replace(job.clone()) {
            old.stop.store(true, Ordering::Release);
        }
        *self.failure.lock().unwrap() = None;
        thread::spawn(move || job.run(on_change));
        Ok(())
    }
    pub fn failed(&self, message: String) {
        *self.failure.lock().unwrap() = Some(message);
    }
}
#[derive(Default, Deserialize)]
pub(crate) struct Configuration {
    settings: Settings,
    access: String,
    secret: String,
    invitation: String,
}

#[cfg(test)]
#[path = "transfer_tests.rs"]
mod tests;
