use super::*;
use crate::library::{
    file_identity,
    imports::{record_asset, ImportRun, ImportedFile},
    path_text, unique_suffix, AssetPackage, ImportControl, ImportProgress,
};
use std::collections::{BTreeMap, HashSet};

pub(in crate::library) struct Source {
    pub root: PathBuf,
    pub relative: String,
    identity: String,
    pub stamp: String,
    pub size: u64,
    pub synced: bool,
}

impl Source {
    pub fn preview_path(&self) -> Result<PathBuf> {
        let (path, _, _) = self.file()?;
        Ok(dunce::simplified(&path).to_owned())
    }

    pub fn file(&self) -> Result<(PathBuf, String, u64)> {
        let missing =
            "Upload-Quelle fehlt oder hat sich geändert. Originalordner wiederherstellen.";
        let mut path = self.root.clone();
        let base = fs::symlink_metadata(&path).map_err(|_| missing)?;
        if !base.is_dir()
            || base.file_type().is_symlink()
            || path.canonicalize().map_err(|_| missing)? != self.root
        {
            return Err(missing.into());
        }
        for part in self.relative.split('/') {
            path.push(part);
            if fs::symlink_metadata(&path)
                .map_err(|_| missing)?
                .file_type()
                .is_symlink()
            {
                return Err(missing.into());
            }
        }
        let m = fs::symlink_metadata(&path).map_err(|_| missing)?;
        let stamp = crate::library::file_hashes::file_stamp(&m).ok_or(missing)?;
        if !m.is_file()
            || m.len() != self.size
            || stamp != self.stamp
            || file_identity(&path, &m)? != self.identity
        {
            return Err(missing.into());
        }
        Ok((path, stamp, m.len()))
    }
}

impl Library {
    // Look up just the requested file in this device's private journal. A path
    // from an imported catalog must never grant access to an arbitrary file.
    pub(in crate::library) fn upload_source(&self, path: &str) -> Result<Option<Source>> {
        let Some(db) = &self.upload_previews else {
            return Ok(None);
        };
        let mut query = db
            .prepare_cached(
                "SELECT path,package,root,relative,identity,stamp,bytes,0 FROM pending WHERE path=?1
                 UNION ALL
                 SELECT path,package,root,relative,identity,stamp,bytes,1 FROM preview_sources WHERE path=?1",
            )
            .map_err(sql_error)?;
        let mut rows = query.query([path]).map_err(sql_error)?;
        rows.next().map_err(sql_error)?.map(read_source).transpose()
    }
}

fn read_source(row: &rusqlite::Row<'_>) -> Result<Source> {
    let path: String = row.get(0).map_err(sql_error)?;
    let package: String = row.get(1).map_err(sql_error)?;
    let relative: String = row.get(3).map_err(sql_error)?;
    let root = PathBuf::from(row.get::<_, String>(2).map_err(sql_error)?);
    if !root.is_absolute()
        || !safe_path(&path)
        || package.split('/').count() != 2
        || path != format!("{package}/{relative}")
    {
        return Err("Ungültiger Auftrag".into());
    }
    Ok(Source {
        root,
        relative,
        identity: row.get(4).map_err(sql_error)?,
        stamp: row.get(5).map_err(sql_error)?,
        synced: row.get(7).map_err(sql_error)?,
        size: row
            .get::<_, i64>(6)
            .map_err(sql_error)?
            .try_into()
            .map_err(|_| "Ungültige Dateigröße")?,
    })
}

fn index(
    root: &Path,
    rel: &Path,
    prefix: &str,
    db: &Connection,
    files: &mut Vec<ImportedFile>,
    run: &mut ImportRun<'_>,
) -> Result<()> {
    for entry in fs::read_dir(root.join(rel)).map_err(io_error)? {
        run.check()?;
        let entry = entry.map_err(io_error)?;
        let next = rel.join(entry.file_name());
        let name = path_text(&next)?;
        let path = format!("{prefix}/{name}");
        if !safe_path(&path) || next.components().count() > 128 {
            return Err(format!(
                "Dateiname nicht für Mac und Windows geeignet: {name}"
            ));
        }
        let m = fs::symlink_metadata(entry.path()).map_err(io_error)?;
        if m.file_type().is_symlink() {
            return Err("Verknüpfungen werden nicht importiert".into());
        }
        if m.is_dir() {
            index(root, &next, prefix, db, files, run)?;
        } else if m.is_file() {
            if entry.file_name() == ".DS_Store" {
                continue;
            }
            let stamp = crate::library::file_hashes::file_stamp(&m).ok_or("Dateizeit fehlt")?;
            db.execute("INSERT INTO pending(path,package,root,relative,identity,stamp,bytes) VALUES(?,?,?,?,?,?,?)",params![path,prefix,path_text(root)?,name,file_identity(&entry.path(),&m)?,stamp,m.len() as i64]).map_err(sql_error)?;
            record_asset(next, m.len(), files)?;
            run.progress.total_bytes += m.len();
            run.progress.completed_entries += 1;
            run.progress.current_path = Some(name);
            run.report()?;
        } else {
            return Err("Nur reguläre Dateien können importiert werden".into());
        }
    }
    Ok(())
}

pub(super) fn queued(
    db: &Connection,
    packs: &HashSet<String>,
    base: &Snapshot,
) -> Result<BTreeMap<String, Source>> {
    let mut result = BTreeMap::new();
    let mut query = db
        .prepare("SELECT path,package,root,relative,identity,stamp,bytes,0 FROM pending")
        .map_err(sql_error)?;
    let mut rows = query.query([]).map_err(sql_error)?;
    while let Some(row) = rows.next().map_err(sql_error)? {
        let path: String = row.get(0).map_err(sql_error)?;
        let package: String = row.get(1).map_err(sql_error)?;
        if !packs.contains(&package) || base.files.contains_key(&path) {
            continue;
        }
        result.insert(path, read_source(row)?);
    }
    Ok(result)
}

impl Job {
    pub(crate) fn enable_previews(&self, lib: &mut Library) -> Result<()> {
        if lib.root != self.root || self.stop.load(Ordering::Acquire) {
            return Err("Bibliothek gewechselt".into());
        }
        let db =
            Connection::open_with_flags(&self.db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(sql_error)?;
        if db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pending) OR EXISTS(SELECT 1 FROM preview_sources)",
                [],
                |r| r.get::<_, bool>(0),
            )
            .map_err(sql_error)?
        {
            lib.upload_previews = Some(db);
        }
        Ok(())
    }

    // Capture identities once, before publishing any catalog rows. Never follow
    // a replaced source and never copy or delete the user's original folder.
    pub(crate) fn import_folder(
        &self,
        lib: &mut Library,
        path: &Path,
        control: &ImportControl,
        mut progress: impl FnMut(ImportProgress),
    ) -> Result<AssetPackage> {
        let source = path.canonicalize().map_err(io_error)?;
        let library = self.root.canonicalize().map_err(io_error)?;
        if !source.is_dir() || source.starts_with(&library) || library.starts_with(&source) {
            return Err("Separaten Quellordner auswählen".into());
        }
        let mut run = ImportRun::new(control, &mut progress);
        run.progress.stage = "indexing";
        let prefix = format!("packages/{}", unique_suffix());
        let name = path_text(Path::new(source.file_name().ok_or("Ordnername fehlt")?))?;
        let mut db = database(&self.db_path)?;
        let mut files = vec![];
        run.report()?;
        let tx = db.transaction().map_err(sql_error)?;
        index(&source, Path::new(""), &prefix, &tx, &mut files, &mut run)?;
        run.check()?;
        if self.stop.load(Ordering::Acquire) {
            return Err("Speicher gewechselt".into());
        }
        tx.commit().map_err(sql_error)?;
        let result = lib.save_import(
            name,
            path_text(&source)?,
            prefix.clone(),
            files,
            &mut run,
            false,
        );
        if result.is_err() {
            db.execute("DELETE FROM pending WHERE package=?", [prefix])
                .map_err(sql_error)?;
        }
        run.finish(&result);
        result
    }
}
