use super::*;
use crate::library::{
    file_hashes::file_stamp, imports::create_safe_directories, managed_dir, path_text,
    unique_suffix,
};
use std::collections::{BTreeMap, HashSet};
use std::io::{Read, Seek, Write};
use std::sync::mpsc::sync_channel;

fn local_file(root: &Path, path: &str) -> Result<Option<(PathBuf, String, u64)>> {
    if !safe_path(path) {
        return Err("Ungültiger Dateipfad".into());
    }
    let mut full = root.to_owned();
    for component in path.split('/') {
        full.push(component);
        match fs::symlink_metadata(&full) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err("Verknüpfungen werden nicht übertragen".into())
            }
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(io_error(e)),
        }
    }
    let m = fs::symlink_metadata(&full).map_err(io_error)?;
    if !m.is_file() || m.file_type().is_symlink() {
        return Err("Keine reguläre Datei".into());
    }
    Ok(Some((
        full,
        file_stamp(&m).ok_or("Dateizeit fehlt")?,
        m.len(),
    )))
}

fn walk(job: &Job, dir: &str, paths: &mut Vec<(String, String, u64)>) -> Result<()> {
    job.check()?;
    if !safe_path(dir) {
        return Err("Nicht portabler Paketpfad".into());
    }
    let Some(full) = managed_dir(&job.root, dir) else {
        if job.root.join(dir).try_exists().map_err(io_error)? {
            return Err("Paketordner nicht sicher".into());
        }
        return Ok(());
    };
    for entry in fs::read_dir(full).map_err(io_error)? {
        job.check()?;
        let e = entry.map_err(io_error)?;
        let name = path_text(Path::new(&e.file_name()))?;
        if name.starts_with(".lootbag-part-") || name == ".DS_Store" {
            continue;
        }
        let path = format!("{dir}/{name}");
        if !safe_path(&path) {
            return Err(format!(
                "Dateiname nicht für Mac und Windows geeignet: {name}"
            ));
        }
        let kind = e.file_type().map_err(io_error)?;
        if kind.is_dir() {
            walk(job, &path, paths)?;
        } else if kind.is_file() {
            if let Some((_, stamp, size)) = local_file(&job.root, &path)? {
                paths.push((path, stamp, size));
            }
        } else {
            return Err("Verknüpfungen werden nicht übertragen".into());
        }
    }
    Ok(())
}

fn remember(
    db: &Connection,
    path: &str,
    stamp: &str,
    record: &FileRecord,
    cached: bool,
) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO local VALUES(?,?,?,?,?)",
        params![
            path,
            stamp,
            serde_json::to_string(record).unwrap(),
            cached,
            seconds() as i64
        ],
    )
    .map_err(sql_error)?;
    Ok(())
}

impl Job {
    fn throttle(&self, size: u64) -> Result<()> {
        let cap = self.settings.limit_mbps as u64;
        if cap == 0 {
            return self.check();
        }
        let wait_until = {
            let mut gate = self.bandwidth.lock().unwrap();
            let start = (*gate).max(Instant::now());
            *gate = start + Duration::from_secs_f64(size as f64 / (cap as f64 * 1_000_000.0));
            start
        };
        while Instant::now() < wait_until {
            self.check()?;
            thread::sleep(
                wait_until
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(100)),
            );
        }
        Ok(())
    }
    pub(super) fn upload(
        &self,
        db: &Connection,
        snapshot: &mut Snapshot,
        base: &Snapshot,
    ) -> Result<()> {
        let mut paths = Vec::new();
        let packs = snapshot
            .packages()
            .map(str::to_owned)
            .collect::<HashSet<_>>();
        let current = snapshot.tracked();
        let old = base.tracked();
        let mut files = base
            .files
            .iter()
            .filter(|(p, _)| {
                let mut pieces = p.split('/');
                let pack = format!("packages/{}", pieces.nth(1).unwrap_or_default());
                packs.contains(&pack) && (!old.contains(p.as_str()) || current.contains(p.as_str()))
            })
            .map(|(p, r)| (p.clone(), r.clone()))
            .collect::<BTreeMap<_, _>>();
        let queued = cloud_import::queued(db, &packs, base)?;
        for prefix in packs {
            walk(self, &prefix, &mut paths)?;
        }
        let mut pending = Vec::new();
        let mut total = 0;
        for (path, source) in &queued {
            pending.push((path.clone(), source.stamp.clone(), source.size));
            total += source.size;
        }
        let mut lookup = db
            .prepare("SELECT record FROM local WHERE path=? AND stamp=?")
            .map_err(sql_error)?;
        for (path, stamp, size) in paths {
            self.check()?;
            if queued.contains_key(&path) {
                return Err("Lokale Datei kollidiert mit ausstehendem Upload".into());
            }
            if old.contains(path.as_str()) && !current.contains(path.as_str()) {
                continue;
            }
            let stored: Option<String> = lookup
                .query_row(params![path, stamp], |row| row.get(0))
                .optional()
                .map_err(sql_error)?;
            if let Some(record) = stored {
                files.insert(
                    path,
                    serde_json::from_str(&record)
                        .map_err(|_| "Lokaler Transferstatus beschädigt")?,
                );
            } else {
                total += size;
                pending.push((path, stamp, size));
            }
        }
        if pending.is_empty() {
            snapshot.files = files;
            return Ok(());
        }
        {
            let mut s = self.state();
            s.phase = "Upload".into();
            s.total = total;
        }
        // The producer streams at most two waiting blocks. No network request owns
        // a catalog transaction. Commit each verified block before the next retry.
        let (send, recv) = sync_channel::<(String, Vec<u8>)>(2);
        let recv = Arc::new(Mutex::new(recv));
        let failed = AtomicBool::new(false);
        let mut known = HashSet::new();
        let mut resume=db.prepare("SELECT hash FROM partial JOIN verified USING(hash) WHERE path=? AND stamp=? AND part=?").map_err(sql_error)?;
        let mut checkpoint = db
            .prepare("INSERT OR REPLACE INTO partial VALUES (?,?,?,?)")
            .map_err(sql_error)?;
        let mut completed = vec![];
        thread::scope(|scope| -> Result<()> {
            let mut handles = vec![];
            for _ in 0..4 {
                let recv = recv.clone();
                let failed = &failed;
                handles.push(scope.spawn(move || -> Result<()> {
                    let db = database(&self.db_path)?;
                    loop {
                        let next = recv.lock().unwrap().recv();
                        let Ok((hash, buf)) = next else {
                            return Ok(());
                        };
                        if failed.load(Ordering::Acquire) {
                            return Ok(());
                        }
                        let n = buf.len() as u64;
                        self.throttle(n)?;
                        if let Err(e) = self.remote.put(&hash, buf) {
                            failed.store(true, Ordering::Release);
                            return Err(e);
                        }
                        db.execute("INSERT OR IGNORE INTO verified VALUES(?)", [hash])
                            .map_err(sql_error)?;
                        self.state().uploaded(n, Instant::now());
                    }
                }));
            }
            drop(recv);
            let produce = (|| -> Result<()> {
                for (path, stamp, size) in pending {
                    self.check()?;
                    let (full, actual, len) = match queued.get(&path) {
                        Some(source) => source.file()?,
                        None => {
                            local_file(&self.root, &path)?.ok_or("Datei nicht mehr vorhanden")?
                        }
                    };
                    if stamp != actual || len != size {
                        return Err("Datei wurde geändert".into());
                    }
                    let mut file = fs::File::open(full).map_err(io_error)?;
                    let mut chunks = vec![];
                    let mut left = size;
                    while left > 0 {
                        self.check()?;
                        if failed.load(Ordering::Acquire) {
                            return Err("Upload unterbrochen".into());
                        }
                        let n = left.min(CHUNK as u64);
                        // Skip disk reads as well as network traffic for confirmed parts of large files.
                        let part = chunks.len() as i64;
                        if size > CHUNK as u64 {
                            let saved: Option<String> = resume
                                .query_row(params![path, stamp, part], |r| r.get(0))
                                .optional()
                                .map_err(sql_error)?;
                            if let Some(hash) = saved {
                                file.seek_relative(n as i64).map_err(io_error)?;
                                chunks.push(hash);
                                self.state().done += n;
                                left -= n;
                                continue;
                            }
                        }
                        let mut buf = vec![0; n as usize];
                        file.read_exact(&mut buf).map_err(io_error)?;
                        let hash = digest(&buf);
                        if size > CHUNK as u64 {
                            checkpoint
                                .execute(params![path, stamp, part, hash])
                                .map_err(sql_error)?;
                        }
                        chunks.push(hash.clone());
                        if known.insert(hash.clone())
                            && !db
                                .query_row(
                                    "SELECT EXISTS(SELECT 1 FROM verified WHERE hash=?)",
                                    [&hash],
                                    |r| r.get::<_, bool>(0),
                                )
                                .map_err(sql_error)?
                        {
                            send.send((hash, buf)).map_err(|_| "Upload unterbrochen")?;
                        } else {
                            self.state().done += n;
                        }
                        left -= n;
                    }
                    completed.push((path, stamp, FileRecord { size, chunks }));
                }
                Ok(())
            })();
            drop(send);
            for handle in handles {
                handle.join().map_err(|_| "Transfer fehlgeschlagen")??;
            }
            produce
        })?;
        let tx = db.unchecked_transaction().map_err(sql_error)?;
        for (path, stamp, file) in completed {
            if let Some(source) = queued.get(&path) {
                source.file()?;
                files.insert(path, file);
                continue;
            }
            if !local_file(&self.root, &path)?.is_some_and(|(_, s, _)| s == stamp) {
                return Err("Datei während des Uploads geändert".into());
            }
            remember(&tx, &path, &stamp, &file, false)?;
            if file.size > CHUNK as u64 {
                tx.execute("DELETE FROM partial WHERE path=?", [&path])
                    .map_err(sql_error)?;
            }
            files.insert(path, file);
        }
        tx.commit().map_err(sql_error)?;
        snapshot.files = files;
        Ok(())
    }

    pub(super) fn check_local_files(
        &self,
        db: &Connection,
        local: &Snapshot,
        merged: &Snapshot,
    ) -> Result<()> {
        for (p, file) in &merged.files {
            if local.files.get(p) == Some(file) {
                continue;
            }
            if let Some((_, stamp, _)) = local_file(&self.root, p)? {
                let cached: bool = db
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM local WHERE path=? AND cached=1 AND stamp=?)",
                        params![p, stamp],
                        |r| r.get(0),
                    )
                    .map_err(sql_error)?;
                if !cached {
                    return Err(
                        "Dateikonflikt mit einer lokalen Kopie. Original bleibt erhalten.".into(),
                    );
                }
                self.discard(db, p, &stamp)?;
            }
        }
        Ok(())
    }

    fn discard(&self, db: &Connection, path: &str, stamp: &str) -> Result<()> {
        if let Some((full, current, _)) = local_file(&self.root, path)? {
            if stamp != current {
                return Err("Geänderte Datei bleibt lokal erhalten".into());
            }
            // A user may have edited a cached file and preserved its size and timestamp.
            let record: String = db
                .query_row(
                    "SELECT record FROM local WHERE path=? AND cached=1 AND stamp=?",
                    params![path, stamp],
                    |r| r.get(0),
                )
                .map_err(sql_error)?;
            let record: FileRecord =
                serde_json::from_str(&record).map_err(|_| "Cache-Daten beschädigt")?;
            let mut file = fs::File::open(&full).map_err(io_error)?;
            let mut left = record.size;
            for expected in record.chunks {
                let mut bytes = vec![0; left.min(CHUNK as u64) as usize];
                file.read_exact(&mut bytes).map_err(io_error)?;
                if digest(&bytes) != expected {
                    return Err("Geänderte Datei bleibt lokal erhalten".into());
                }
                left -= bytes.len() as u64;
            }
            if left != 0 || file.metadata().map_err(io_error)?.len() != record.size {
                return Err("Dateigröße geändert".into());
            }
            drop(file);
            fs::remove_file(full).map_err(io_error)?;
        }
        db.execute("DELETE FROM local WHERE path=? AND cached=1", [path])
            .map_err(sql_error)?;
        Ok(())
    }

    pub(super) fn refresh_cache(&self, db: &Connection) -> Result<()> {
        let pinned = db
            .prepare("SELECT package FROM pins")
            .map_err(sql_error)?
            .query_map([], |r| r.get(0))
            .map_err(sql_error)?
            .collect::<std::result::Result<Vec<String>, _>>()
            .map_err(sql_error)?;
        let size: i64 = db
            .query_row(
                "SELECT coalesce(sum(json_extract(record,'$.size')),0) FROM local WHERE cached=1",
                [],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        let mut s = self.state();
        s.pinned = pinned;
        s.cache_bytes = size as u64;
        Ok(())
    }
    pub(super) fn trim(&self, db: &Connection) -> Result<()> {
        self.refresh_cache(db)?;
        let mut used = self.state().cache_bytes;
        let limit = self.settings.cache_gb as u64 * 1024 * 1024 * 1024;
        if limit == 0 || used <= limit {
            return Ok(());
        }
        let mut stmt=db.prepare("SELECT path,stamp,json_extract(record,'$.size') FROM local WHERE cached=1 AND touched<? AND NOT EXISTS(SELECT 1 FROM pins WHERE instr(path,package||'/')=1) ORDER BY touched").map_err(sql_error)?;
        let rows = stmt
            .query_map([(seconds() as i64).saturating_sub(300)], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? as u64,
                ))
            })
            .map_err(sql_error)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(sql_error)?;
        for (path, stamp, size) in rows {
            if used <= limit {
                break;
            }
            if self.discard(db, &path, &stamp).is_ok() {
                used = used.saturating_sub(size);
            }
        }
        self.refresh_cache(db)
    }

    pub(super) fn download(
        &self,
        package: i64,
        file: Option<i64>,
        pin: bool,
        companions: bool,
    ) -> Result<()> {
        let _guard = self
            .download_lock
            .lock()
            .map_err(|_| "Download-Sperre nicht verfügbar")?;
        let lib = Library::writable(&self.root)?;
        let prefix:String=lib.connection.query_row("SELECT relative_path FROM active_packages WHERE id=? AND id NOT IN(SELECT package_id FROM external_sources)",[package],|r|r.get(0)).map_err(|_|"Kein verwaltetes Paket")?;
        let db = database(&self.db_path)?;
        if file.is_none() && !pin {
            db.execute("DELETE FROM pins WHERE package=?", [prefix])
                .map_err(sql_error)?;
            return self.trim(&db);
        }
        let (_, snap) = self.checkpoint(&db)?;
        let single = if let Some(id) = file {
            let (path,format):(String,String)=lib.connection.query_row("SELECT f.relative_path,f.format FROM active_asset_files f JOIN assets a ON a.id=f.asset_id WHERE f.id=? AND a.package_id=?",params![id,package],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|_|"Asset ist nicht mehr verfügbar")?;
            if companions || matches!(format.as_str(), "OBJ" | "FBX" | "GLB" | "GLTF") {
                None
            } else {
                Some(path)
            }
        } else {
            None
        };
        let prefix_slash = format!("{prefix}/");
        self.state().downloads += 1;
        let result = (|| {
            let mut found = false;
            for (p, record) in &snap.files {
                if !p.starts_with(&prefix_slash) || single.as_ref().is_some_and(|f| p != f) {
                    continue;
                }
                found = true;
                if local_file(&self.root, p)?.is_some() {
                    db.execute(
                        "UPDATE local SET touched=? WHERE path=?",
                        params![seconds() as i64, p],
                    )
                    .map_err(sql_error)?;
                    continue;
                }
                self.fetch_file(&db, p, record)?;
            }
            if !found {
                return Err(
                    "Paket noch nicht im entfernten Speicher. Nach dem Abgleich erneut laden."
                        .into(),
                );
            }
            if pin {
                db.execute("INSERT OR IGNORE INTO pins VALUES(?)", [prefix])
                    .map_err(sql_error)?;
            }
            self.trim(&db)
        })();
        self.state().downloads -= 1;
        result
    }

    fn fetch_file(&self, db: &Connection, path: &str, record: &FileRecord) -> Result<()> {
        let relative = Path::new(path);
        if !safe_path(path) {
            return Err("Unsicherer Zielpfad".into());
        }
        create_safe_directories(&self.root, relative.parent().ok_or("Zielordner fehlt")?)?;
        let final_path = self.root.join(path);
        let tmp = final_path.with_file_name(format!(".lootbag-part-{}", unique_suffix()));
        let mut output = fs::File::create_new(&tmp).map_err(io_error)?;
        let result = (|| {
            let mut size = 0;
            for group in record.chunks.chunks(4) {
                if self.stop.load(Ordering::Acquire) {
                    return Err("Bibliothek gewechselt".into());
                }
                thread::scope(|scope| -> Result<()> {
                    let reads = group
                        .iter()
                        .map(|hash| scope.spawn(|| self.remote.get(hash)))
                        .collect::<Vec<_>>();
                    for read in reads {
                        let buf = read.join().map_err(|_| "Download fehlgeschlagen")??;
                        size += buf.len() as u64;
                        if size > record.size {
                            return Err("Ungültige Dateigröße".into());
                        }
                        output.write_all(&buf).map_err(io_error)?;
                    }
                    Ok(())
                })?;
            }
            if size != record.size || self.stop.load(Ordering::Acquire) {
                return Err("Download unvollständig".into());
            }
            output.sync_all().map_err(io_error)?;
            drop(output);
            // Never replace a file created concurrently, including a case alias.
            fs::hard_link(&tmp, &final_path).map_err(io_error)?;
            let (_, stamp, _) = local_file(&self.root, path)?.ok_or("Download fehlt")?;
            remember(db, path, &stamp, record, true)
        })();
        let _ = fs::remove_file(tmp);
        result
    }
}
