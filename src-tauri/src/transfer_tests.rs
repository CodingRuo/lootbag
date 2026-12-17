use super::*;
use crate::library::{unique_suffix, SourcePreview};
use std::io::Write;

struct Workspace(PathBuf);
impl Workspace {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("lootbag-sync-{}", unique_suffix()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn new_job(root: &Path, cfg: Settings, invitation: Option<String>) -> Job {
    let path = root.join("test-state.sqlite");
    let db = init(&path).unwrap();
    db.execute(
        "INSERT OR IGNORE INTO state(id,settings) VALUES(1,'{}')",
        [],
    )
    .unwrap();
    let keys = Keys {
        device: random().unwrap(),
        access: std::env::var("LOOTBAG_TEST_ACCESS").unwrap_or_default(),
        secret: std::env::var("LOOTBAG_TEST_SECRET").unwrap_or_default(),
    };
    let remote = Remote::new(&cfg, &keys).unwrap();
    if let Some(code) = invitation {
        remote.join(&code).unwrap();
        assert!(remote.join(&code).is_err());
    }
    Job::new(root, path, cfg, remote, remote::device(&keys.device), false)
}

#[test]
fn rejects_unsafe_destinations_and_cleartext() {
    for name in [
        "../path",
        "packages/../f",
        "packages/a/C:foo",
        "packages/a/CON.wav",
        "packages/a/..\\outside",
        "packages/.import-1/x",
        "packages/a//b",
    ] {
        assert!(!safe_path(name));
    }
    let keys = Keys {
        device: random().unwrap(),
        access: String::new(),
        secret: String::new(),
    };
    for addr in [
        "http://example.org",
        "https://example.org/?test=1",
        "file:///tmp",
        "https://example.org/other",
    ] {
        assert!(Remote::new(
            &Settings {
                hub: addr.into(),
                ..Default::default()
            },
            &keys
        )
        .is_err());
    }
}

#[test]
fn projection_merges_disjoint_changes_and_rejects_stale_apply() {
    let ws = Workspace::new();
    let mut lib = Library::create(&ws.0.join("a")).unwrap();
    let base = Snapshot::collect(&mut lib, "hub").unwrap();
    let old = base.encode().unwrap();
    assert!(Snapshot::decode(&old, "other").is_err());
    assert!(Snapshot::decode(b"bad", "hub").is_err());
    lib.create_folder("A", None).unwrap();
    let first = Snapshot::collect(&mut lib, "hub").unwrap();
    let mut b = Library::create(&ws.0.join("b")).unwrap();
    b.create_folder("B", None).unwrap();
    let second = Snapshot::collect(&mut b, "hub").unwrap();
    assert!(first.merge(&base, &second, None).is_err());
    assert!(second.apply(&mut lib, &base).is_err());
    assert_eq!(lib.folders().unwrap()[0].name, "A");
}

#[test]
fn restored_and_duplicate_bytes_only_count_towards_progress() {
    let part = CHUNK as u64;
    let mut status = Status {
        done: 54 * part,
        ..Default::default()
    };
    let start = Instant::now();
    status.uploaded(part, start);
    assert_eq!(status.rate, 0);
    status.done += part;
    status.uploaded(part, start + Duration::from_secs(2));
    assert_eq!(status.done, 57 * part);
    assert_eq!(status.rate, part / 2);
}

#[test]
fn direct_import_rechecks_source_before_upload() {
    let ws = Workspace::new();
    let mut lib = Library::create(&ws.0.join("library")).unwrap();
    let job = new_job(
        lib.root(),
        Settings {
            hub: "http://127.0.0.1:1".into(),
            ..Default::default()
        },
        None,
    );
    let src = ws.0.join("source");
    fs::create_dir(&src).unwrap();
    fs::write(src.join("music.wav"), b"original").unwrap();
    let pack = job
        .import_folder(
            &mut lib,
            &src,
            &crate::library::ImportControl::default(),
            |_| {},
        )
        .unwrap();
    let (asset, file): (i64, i64) = lib
        .connection
        .query_row("SELECT asset_id,id FROM asset_files", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    // Export and drag connections cannot resolve the external original.
    assert!(lib.resolve_preview(file).is_err());
    let mut preview = Library::open_read_only(lib.root()).unwrap();
    job.enable_previews(&mut preview).unwrap();
    let card = || preview.files_for_assets(&[asset]).unwrap()[&asset][0].clone();
    assert!(card().available);
    assert_eq!(card().source_preview, Some(SourcePreview::Pending));
    assert_eq!(
        fs::read(preview.resolve_preview(file).unwrap()).unwrap(),
        b"original"
    );
    fs::write(src.join("music.wav"), b"changed content").unwrap();
    assert!(!card().available);
    assert!(preview.resolve_preview(file).is_err());
    let db = database(&job.db_path).unwrap();
    let mut snapshot = Snapshot::collect(&mut lib, "hub").unwrap();
    let err = job
        .upload(&db, &mut snapshot, &Snapshot::default())
        .unwrap_err();
    assert!(err.contains("Upload-Quelle"));
    assert!(snapshot.files.is_empty());
    assert!(!lib.root().join(pack.relative_path).exists());
    assert_eq!(fs::read(src.join("music.wav")).unwrap(), b"changed content");
}

#[test]
fn local_preview_survives_publication_but_not_remote_changes() {
    let ws = Workspace::new();
    let mut lib = Library::create(&ws.0.join("library")).unwrap();
    let cfg = Settings {
        hub: "http://127.0.0.1:1".into(),
        ..Default::default()
    };
    let job = new_job(lib.root(), cfg.clone(), None);
    let src = ws.0.join("source");
    fs::create_dir_all(src.join("mesh")).unwrap();
    fs::write(
        src.join("mesh/tree.gltf"),
        br#"{"asset":{"version":"2.0"},"buffers":[{"uri":"tree.bin","byteLength":3}]}"#,
    )
    .unwrap();
    fs::write(src.join("mesh/tree.bin"), b"abc").unwrap();
    let pack = job
        .import_folder(
            &mut lib,
            &src,
            &crate::library::ImportControl::default(),
            |_| {},
        )
        .unwrap();
    let id = lib
        .connection
        .query_row("SELECT id FROM asset_files", [], |r| r.get(0))
        .unwrap();
    let mut published = Snapshot::collect(&mut lib, "hub").unwrap();
    for file in ["mesh/tree.gltf", "mesh/tree.bin"] {
        let bytes = fs::read(src.join(file)).unwrap();
        published.files.insert(
            format!("{}/{file}", pack.relative_path),
            FileRecord {
                size: bytes.len() as u64,
                chunks: vec![digest(&bytes)],
            },
        );
    }
    drop(job);
    let job = new_job(lib.root(), cfg, None);
    job.paused.store(true, Ordering::Release);
    let mut preview = Library::writable(lib.root()).unwrap();
    job.enable_previews(&mut preview).unwrap();
    fs::write(src.join("mesh/late.png"), b"not part of the import").unwrap();
    let model = preview.model_resources(id).unwrap();
    assert!(model.upload_preview);
    assert_eq!(model.resources.len(), 2);
    assert!(model
        .resources
        .iter()
        .any(|r| r.relative_path == "mesh/tree.bin"));
    assert!(!lib.root().join(&pack.relative_path).exists());
    #[cfg(unix)]
    {
        fs::rename(src.join("mesh"), src.join("old")).unwrap();
        std::os::unix::fs::symlink(src.join("old"), src.join("mesh")).unwrap();
        assert!(preview.resolve_preview(id).is_err());
        fs::remove_file(src.join("mesh")).unwrap();
        fs::rename(src.join("old"), src.join("mesh")).unwrap();
    }
    let later = ws.0.join("later");
    fs::create_dir(&later).unwrap();
    fs::write(later.join("ambient.wav"), b"sample").unwrap();
    job.import_folder(
        &mut lib,
        &later,
        &crate::library::ImportControl::default(),
        |_| {},
    )
    .unwrap();
    let second = lib
        .connection
        .query_row(
            "SELECT id FROM asset_files WHERE original_filename='ambient.wav'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let db = database(&job.db_path).unwrap();
    job.save_checkpoint(
        &db,
        "v1",
        &published.encode().unwrap(),
        &Snapshot::default(),
        &published,
    )
    .unwrap();
    assert!(preview.resolve_preview(second).is_ok());
    assert_eq!(preview.model_resources(id).unwrap().resources.len(), 2);
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM pending", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    let mut reopened = Library::open_read_only(lib.root()).unwrap();
    job.enable_previews(&mut reopened).unwrap();
    assert!(reopened.preview_location(id).unwrap().1);
    assert!(lib.resolve_preview(id).is_err());

    // Metadata-only updates preserve the permission. Changed or removed remote
    // files invalidate it even with an unchanged original of the same size.
    let mut changed = published.clone();
    changed
        .files
        .get_mut(&format!("{}/mesh/tree.bin", pack.relative_path))
        .unwrap()
        .chunks = vec![digest(b"XYZ")];
    job.save_checkpoint(&db, "v2", &changed.encode().unwrap(), &published, &changed)
        .unwrap();
    let model = reopened.model_resources(id).unwrap();
    assert_eq!(model.resources.len(), 1);
    assert!(!model.errors.is_empty());
    job.save_checkpoint(&db, "v3", &[], &changed, &Snapshot::default())
        .unwrap();
    assert!(reopened.resolve_preview(id).is_err());
    assert!(reopened.resolve_preview(second).is_ok());
    assert!(src.join("mesh/tree.gltf").is_file());
}

#[test]
fn synced_variants_have_distinct_trash_ids_and_checked_formats() {
    use crate::library::{BulkAction, BulkSelection};
    let ws = Workspace::new();
    let lib = Library::create(&ws.0.join("library")).unwrap();
    library_id(lib.root(), true).unwrap();
    let mut lib = Library::writable(lib.root()).unwrap();
    let src = ws.0.join("source");
    fs::create_dir(&src).unwrap();
    for name in ["music.wav", "music.ogg"] {
        fs::write(src.join(name), []).unwrap();
    }
    let pack = lib.import_folder(&src).unwrap();
    let asset_id = lib
        .connection
        .query_row("SELECT id FROM assets", [], |row| row.get(0))
        .unwrap();
    let result = lib
        .bulk_assets(&[BulkSelection::Asset { asset_id }], BulkAction::Trash)
        .unwrap();
    assert_eq!(result.file_count, 2);
    let mut snapshot = Snapshot::collect(&mut lib, "hub").unwrap();
    for name in ["music.wav", "music.ogg"] {
        snapshot.files.insert(
            format!("{}/{name}", pack.relative_path),
            FileRecord {
                size: 0,
                chunks: vec![],
            },
        );
    }
    snapshot.validate().unwrap();
    let mut raw = serde_json::to_value(snapshot).unwrap();
    let first = raw["tables"]["asset_files"]
        .as_object_mut()
        .unwrap()
        .values_mut()
        .next()
        .unwrap();
    first[4] = "PNG".into();
    let invalid: Snapshot = serde_json::from_value(raw).unwrap();
    assert!(invalid.validate().is_err());
}

#[test]
#[ignore = "uses an isolated, empty test hub or S3 bucket"]
fn live_two_devices() {
    let ws = Workspace::new();
    let hub = std::env::var("LOOTBAG_TEST_HUB").unwrap_or_default();
    let endpoint = std::env::var("LOOTBAG_TEST_S3").unwrap_or_default();
    let cfg = Settings {
        hub,
        s3: !endpoint.is_empty(),
        endpoint,
        region: "us-east-1".into(),
        bucket: std::env::var("LOOTBAG_TEST_BUCKET").unwrap_or_default(),
        ..Default::default()
    };
    let a = Library::create(&ws.0.join("a")).unwrap();
    let b = Library::create(&ws.0.join("b")).unwrap();
    library_id(a.root(), true).unwrap();
    library_id(b.root(), true).unwrap();
    let mut a = Library::writable(a.root()).unwrap();
    let mut b = Library::writable(b.root()).unwrap();
    let left = new_job(
        a.root(),
        cfg.clone(),
        std::env::var("LOOTBAG_TEST_FIRST").ok(),
    );
    let right = new_job(
        b.root(),
        cfg.clone(),
        std::env::var("LOOTBAG_TEST_SECOND").ok(),
    );
    assert!(
        left.remote.head().unwrap().is_none(),
        "Never reuse a populated test store"
    );
    if cfg.s3 {
        left.remote.probe().unwrap();
    }
    let src = ws.0.join("Sound pack");
    fs::create_dir(&src).unwrap();
    let mut f = fs::File::create(src.join("music.wav")).unwrap();
    let chunk = vec![7u8; CHUNK];
    f.write_all(&chunk).unwrap();
    f.write_all(&chunk).unwrap();
    f.write_all(b"tail").unwrap();
    drop(f);
    fs::write(src.join("license.txt"), "Test credit").unwrap();
    let pack = if cfg.s3 {
        let pkg = left
            .import_folder(
                &mut a,
                &src,
                &crate::library::ImportControl::default(),
                |_| {},
            )
            .unwrap();
        assert!(!a.root().join(&pkg.relative_path).exists());
        pkg
    } else {
        a.import_folder(&src).unwrap()
    };
    let id = a
        .connection
        .query_row("SELECT id FROM assets", [], |row| row.get::<_, i64>(0))
        .unwrap();
    let file = a
        .connection
        .query_row("SELECT id FROM asset_files", [], |row| row.get::<_, i64>(0))
        .unwrap();
    a.annotate_asset(id, "Menu", &["night".into()]).unwrap();
    let folder = a.create_folder("Game", None).unwrap();
    a.add_to_folder(folder.id, id).unwrap();
    let external = ws.0.join("Private");
    fs::create_dir(&external).unwrap();
    fs::write(external.join("other.wav"), "Private").unwrap();
    a.reference_folder(&external).unwrap();
    left.paused.store(true, Ordering::Release);
    assert!(left.sync().is_err());
    let mut preview = Library::open_read_only(a.root()).unwrap();
    if cfg.s3 {
        left.enable_previews(&mut preview).unwrap();
        assert!(preview.preview_location(file).unwrap().1);
    }
    left.paused.store(false, Ordering::Release);
    left.sync().unwrap();
    if cfg.s3 {
        let mut reopened = Library::open_read_only(a.root()).unwrap();
        left.enable_previews(&mut reopened).unwrap();
        assert_eq!(
            reopened.files_for_assets(&[id]).unwrap()[&id][0].source_preview,
            Some(SourcePreview::Synced)
        );
        assert!(reopened.preview_location(file).unwrap().1);
        assert!(a.resolve_preview(file).is_err());
    }
    assert_eq!(
        database(&left.db_path)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM verified", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        3
    );
    let stale = left.remote.head().unwrap().unwrap();
    if cfg.s3 {
        fs::rename(&src, ws.0.join("original-moved")).unwrap();
        assert!(preview.resolve_preview(file).is_err());
        left.sync().unwrap();
        assert!(!a.root().join(&pack.relative_path).exists());
    }
    assert!(right.sync().unwrap());
    assert_eq!(b.folders().unwrap()[0].name, "Game");
    assert_eq!(b.packages().unwrap().len(), 1);
    assert!(b.resolve_preview(file).is_err());
    let game = ws.0.join("godot");
    fs::create_dir(&game).unwrap();
    let marker = game.join("project.godot");
    fs::write(&marker, "config_version=5").unwrap();
    use crate::library::engine_sync::{Engine, Link};
    let mut link = Link::connect(&b, Engine::Godot, &marker).unwrap();
    let settings = ws.0.join("link.json");
    if cfg.s3 {
        let pending = link.plan(&b, folder.id, false, true).unwrap();
        assert_eq!(pending.downloads, [(pack.id, file, false)]);
        assert!(link.apply(&b, &settings, &pending, &pending.token).is_err());
        assert!(!game.join("assets").exists());
    }
    right.download(pack.id, Some(file), false, false).unwrap();
    let ready = link.plan(&b, folder.id, false, cfg.s3).unwrap();
    link.apply(&b, &settings, &ready, &ready.token).unwrap();
    assert_eq!(
        fs::read(game.join("assets/lootbag/music.wav")).unwrap(),
        fs::read(b.resolve_preview(file).unwrap()).unwrap()
    );
    assert_eq!(
        fs::read(b.resolve_preview(file).unwrap()).unwrap(),
        fs::read(if cfg.s3 {
            ws.0.join("original-moved/music.wav")
        } else {
            src.join("music.wav")
        })
        .unwrap()
    );
    let companion = b.root().join(&pack.relative_path).join("license.txt");
    assert!(!companion.exists());
    right.download(pack.id, None, true, false).unwrap();
    assert_eq!(fs::read_to_string(&companion).unwrap(), "Test credit");
    assert_eq!(right.state().pinned, vec![pack.relative_path.clone()]);
    right.download(pack.id, None, false, false).unwrap();
    assert!(right.state().pinned.is_empty());
    assert!(companion.exists());
    b.annotate_asset(id, "Background", &["calm".into()])
        .unwrap();
    a.annotate_package(pack.id, &["ambient".into()]).unwrap();
    right.sync().unwrap();
    assert!(left.remote.publish(vec![0], Some(&stale)).is_err());
    assert!(left.sync().unwrap());
    right.sync().unwrap();
    assert_eq!(b.packages().unwrap()[0].tags, vec!["ambient"]);
    assert_eq!(
        a.connection
            .query_row("SELECT name FROM assets WHERE id=?", [id], |r| r
                .get::<_, String>(0))
            .unwrap(),
        "Background"
    );
    left.sync().unwrap();
    assert_eq!(left.state().total, 0);
    a.create_folder("From Windows", None).unwrap();
    b.create_folder("From macOS", None).unwrap();
    left.sync().unwrap();
    right.sync().unwrap();
    left.sync().unwrap();
    assert_eq!(a.folders().unwrap().len(), 3);
    assert_eq!(b.folders().unwrap().len(), 3);
    a.annotate_asset(id, "One", &[]).unwrap();
    b.annotate_asset(id, "Two", &[]).unwrap();
    left.sync().unwrap();
    assert!(right.sync().unwrap_err().contains("Konflikt"));
    assert_eq!(
        b.connection
            .query_row("SELECT name FROM assets WHERE id=?", [id], |r| r
                .get::<_, String>(0))
            .unwrap(),
        "Two"
    );
    let conflict = right.state().conflict.clone().unwrap();
    assert!(right.resolve("outdated", true).is_err());
    right.resolve(&conflict.id, true).unwrap();
    right.sync().unwrap();
    left.sync().unwrap();
    assert_eq!(
        a.connection
            .query_row("SELECT name FROM assets WHERE id=?", [id], |r| r
                .get::<_, String>(0))
            .unwrap(),
        "Two"
    );
}

#[test]
#[ignore = "uses an isolated S3 bucket and 1 GiB of temporary disk"]
fn interrupted_s3_upload() {
    let ws = Workspace::new();
    let mut lib = Library::create(&ws.0.join("a")).unwrap();
    let cfg = Settings {
        s3: true,
        region: "us-east-1".into(),
        endpoint: std::env::var("LOOTBAG_TEST_S3").unwrap(),
        bucket: std::env::var("LOOTBAG_TEST_BUCKET").unwrap(),
        ..Default::default()
    };
    let first = Arc::new(new_job(lib.root(), cfg.clone(), None));
    assert!(first.remote.head().unwrap().is_none());
    let src = ws.0.join("Big pack");
    fs::create_dir(&src).unwrap();
    let mut f = fs::File::create(src.join("music.wav")).unwrap();
    for n in 0..32 {
        f.write_all(&vec![n; CHUNK]).unwrap();
    }
    drop(f);
    let pack = first
        .import_folder(
            &mut lib,
            &src,
            &crate::library::ImportControl::default(),
            |_| {},
        )
        .unwrap();
    let worker = first.clone();
    let task = thread::spawn(move || worker.sync());
    while first.state().done == 0 && !task.is_finished() {
        thread::sleep(Duration::from_millis(20));
    }
    first.paused.store(true, Ordering::Release);
    assert!(task.join().unwrap().is_err());
    let db = database(&first.db_path).unwrap();
    let count = db
        .query_row("SELECT COUNT(*) FROM verified", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap();
    assert!(count > 0 && count < 32);
    assert!(first.remote.head().unwrap().is_none());
    drop(first);
    println!("confirmed before restart {count}/32 parts");
    // Make any repeated confirmation of a previously verified part fail this check.
    db.execute_batch("CREATE TRIGGER no_reupload BEFORE INSERT ON verified WHEN EXISTS(SELECT 1 FROM verified WHERE hash=new.hash) BEGIN SELECT RAISE(ABORT,'Already transferred'); END").unwrap();
    let second = new_job(lib.root(), cfg, None);
    second.sync().unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM verified", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        32
    );
    assert!(!lib.root().join(&pack.relative_path).exists());
    second.download(pack.id, None, true, false).unwrap();
    let mut input = fs::File::open(lib.root().join(pack.relative_path).join("music.wav")).unwrap();
    for n in 0..32 {
        let mut buf = vec![0; CHUNK];
        std::io::Read::read_exact(&mut input, &mut buf).unwrap();
        assert!(buf.iter().all(|byte| *byte == n));
    }
}
