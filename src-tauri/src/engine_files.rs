use super::*;
use std::io::Write;

pub(super) fn link(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    m.file_type().is_symlink()
}

// Walk from the validated project, including the engine-specific output directory on every write.
pub(super) fn destination(binding: &Link, name: &str, create: bool) -> Result<PathBuf> {
    if !valid(name) {
        return Err(UNSAFE.into());
    }
    let root = &binding.root;
    let relative = Path::new(binding.engine.prefix()).join(name);
    let mut parent = root.to_owned();
    for component in relative.parent().ok_or(UNSAFE)?.components() {
        parent.push(component);
        match fs::symlink_metadata(&parent) {
            Ok(m) if m.is_dir() && !link(&m) => continue,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            _ => return Err(UNSAFE.into()),
        }
        // Unity also assigns GUIDs to folders. Do not claim a deleted folder's GUID.
        if binding.engine == Engine::Unity && reserved(Engine::Unity, &parent, true)? {
            return Err(
                "Für einen fehlenden Unity-Ordner ist noch eine .meta-Datei vorhanden.".into(),
            );
        }
        if !create {
            break;
        }
        fs::create_dir(&parent).map_err(io_error)?;
    }
    Ok(root.join(relative))
}

// An orphaned Unity GUID or an existing Unreal package must not be adopted by a new source.
pub(super) fn reserved(engine: Engine, dest: &Path, new: bool) -> Result<bool> {
    let exists = |path: PathBuf| -> Result<bool> {
        match fs::symlink_metadata(path) {
            Ok(m) if link(&m) || !m.is_file() => Err(UNSAFE.into()),
            Ok(_) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(io_error(e)),
        }
    };
    match engine {
        Engine::Godot => Ok(false),
        Engine::Unity => {
            let mut meta = dest.as_os_str().to_owned();
            meta.push(".meta");
            Ok(exists(meta.into())? && new)
        }
        Engine::Unreal => {
            if !engine.supported(dest.to_str().ok_or(UNSAFE)?) {
                return Ok(false);
            }
            let stem = dest.file_stem().and_then(|s| s.to_str()).ok_or(UNSAFE)?;
            let package = dest.with_file_name(unreal_name(stem));
            Ok(exists(package.with_extension("umap"))?
                || (exists(package.with_extension("uasset"))? && new))
        }
    }
}

pub(super) fn hash(path: &Path) -> Result<(String, u64)> {
    let meta = fs::symlink_metadata(path).map_err(io_error)?;
    if link(&meta) || !meta.is_file() {
        return Err(UNSAFE.into());
    }
    let mut input = fs::File::open(path).map_err(io_error)?;
    let mut hash = Sha256::new();
    let len = io::copy(&mut input, &mut hash).map_err(io_error)?;
    if len != meta.len() {
        return Err(STALE.into());
    }
    Ok((hex::encode(hash.finalize()), len))
}

pub(super) fn current(path: &Path) -> Result<Option<String>> {
    match fs::symlink_metadata(path) {
        Ok(_) => hash(path).map(|(h, _)| Some(h)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_error(e)),
    }
}

fn stage(source: &Source, to: &Path, expected: &str) -> Result<()> {
    let mut out = fs::File::create_new(to).map_err(io_error)?;
    match source {
        Source::File(p) => {
            let mut input = fs::File::open(p).map_err(io_error)?;
            io::copy(&mut input, &mut out).map_err(io_error)?;
        }
        Source::Text(text) => out.write_all(text.as_bytes()).map_err(io_error)?,
    }
    out.sync_all().map_err(io_error)?;
    if hash(to)?.0 != expected {
        return Err(STALE.into());
    }
    Ok(())
}

pub(super) fn publish(
    binding: &Link,
    lib: &Library,
    settings: &Path,
    changes: &[Change],
) -> Result<()> {
    // All copies and backups stay on the destination volume, outside the asset tree or hidden from the importer.
    let tmp = binding.root.join(format!(".lootbag-{}", unique_suffix()));
    fs::create_dir(&tmp).map_err(io_error)?;
    let mut published = 0;
    let result = (|| {
        for (i, c) in changes.iter().enumerate() {
            stage(&c.source, &tmp.join(i.to_string()), &c.hash)?;
        }
        binding.validate(lib)?;
        for (i, c) in changes.iter().enumerate() {
            let dest = destination(binding, &c.path, false)?;
            let previous = binding.written.get(&c.path);
            if current(&dest)?.as_ref() != previous
                || reserved(binding.engine, &dest, previous.is_none())?
            {
                return Err(STALE.to_string());
            }
            if previous.is_some() {
                fs::hard_link(&dest, tmp.join(format!("old-{i}"))).map_err(io_error)?;
            }
        }
        for (i, c) in changes.iter().enumerate() {
            let dest = destination(binding, &c.path, true)?;
            if reserved(
                binding.engine,
                &dest,
                !binding.written.contains_key(&c.path),
            )? {
                return Err(STALE.into());
            }
            let staged = tmp.join(i.to_string());
            if let Some(last) = binding.written.get(&c.path) {
                if current(&dest)?.as_ref() != Some(last) {
                    return Err(STALE.into());
                }
                fs::rename(staged, &dest).map_err(io_error)?;
            } else {
                // create-if-absent, including on case-insensitive volumes
                fs::hard_link(staged, &dest).map_err(io_error)?;
            }
            published += 1;
        }
        let mut next = binding.clone();
        for c in changes {
            next.written.insert(c.path.clone(), c.hash.clone());
        }
        save(settings, Some(&next))
    })();
    if result.is_err() {
        for (i, c) in changes[..published].iter().enumerate().rev() {
            let rollback = (|| -> Result<()> {
                let dest = destination(binding, &c.path, false)?;
                if current(&dest)?.as_ref() != Some(&c.hash) {
                    return Err(STALE.into());
                }
                if binding.written.contains_key(&c.path) {
                    fs::rename(tmp.join(format!("old-{i}")), dest).map_err(io_error)
                } else {
                    fs::remove_file(dest).map_err(io_error)
                }
            })();
            if rollback.is_err() {
                return Err(format!("Projektsicherung aufbewahrt: {}", tmp.display()));
            }
        }
    }
    for i in 0..changes.len() {
        let _ = fs::remove_file(tmp.join(i.to_string()));
        let _ = fs::remove_file(tmp.join(format!("old-{i}")));
    }
    let _ = fs::remove_dir(tmp);
    result
}
