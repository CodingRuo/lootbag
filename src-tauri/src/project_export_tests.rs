use super::*;
use crate::library::{Asset, CatalogQuery, FolderMember};
use rusqlite::Connection;
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};

struct Workspace(PathBuf);
impl Workspace {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "game-asset-project-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Self(path.canonical().unwrap())
    }
    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}
impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

const GLTF: &str = r#"{"asset":{"version":"2.0"},"buffers":[{"uri":"tree.bin","byteLength":4}]}"#;

fn write(path: PathBuf, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

/// "Pack" holds Hit.wav/Hit.ogg (one asset, two variants), a glTF with buffer and Gone.wav; "Other" another Hit.wav.
fn fixture(workspace: &Workspace) -> Library {
    write(workspace.path("Pack/Hit.wav"), b"pack wav");
    write(workspace.path("Pack/Hit.ogg"), b"pack ogg");
    write(workspace.path("Pack/Gone.wav"), b"gone");
    write(workspace.path("Pack/Tree/tree.gltf"), GLTF.as_bytes());
    write(workspace.path("Pack/Tree/tree.bin"), b"mesh");
    write(workspace.path("Other/Hit.wav"), b"other wav");
    let mut library = Library::create(&workspace.path("library")).unwrap();
    library.import_folder(&workspace.path("Pack")).unwrap();
    library.import_folder(&workspace.path("Other")).unwrap();
    library
}

fn assets(library: &Library) -> Vec<Asset> {
    library.query(CatalogQuery::default()).unwrap().items
}

fn find(library: &Library, name: &str, package: &str) -> Asset {
    assets(library)
        .into_iter()
        .find(|asset| asset.name == name && asset.package_name == package)
        .unwrap()
}

#[test]
fn migration_keeps_old_memberships_and_adds_variant_and_role() {
    let workspace = Workspace::new();
    let mut library = fixture(&workspace);
    let folder = library.create_folder("Game", None).unwrap();
    let hit = find(&library, "Hit", "Pack");
    library.add_to_folder(folder.id, hit.id).unwrap();
    drop(library);
    let connection = Connection::open(workspace.path("library/catalog.sqlite3")).unwrap();
    connection
        .execute_batch(
            "PRAGMA foreign_keys = OFF;
            CREATE TABLE old_members (folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
                asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE, PRIMARY KEY(folder_id, asset_id));
            INSERT INTO old_members SELECT folder_id, asset_id FROM folder_assets;
            DROP TABLE folder_assets; ALTER TABLE old_members RENAME TO folder_assets;
            PRAGMA user_version = 2;",
        )
        .unwrap();
    drop(connection);
    assert!(Library::open_read_only(&workspace.path("library")).is_err());
    let mut library = Library::open(&workspace.path("library")).unwrap();
    assert_eq!(
        find(&library, "Hit", "Pack").folder_members,
        [FolderMember {
            folder_id: folder.id,
            file_id: None,
            role: None
        }]
    );
    library
        .set_folder_member(folder.id, hit.id, None, Some("Treffer"))
        .unwrap();
    drop(library);
    let library = Library::open(&workspace.path("library")).unwrap();
    assert_eq!(
        find(&library, "Hit", "Pack").folder_members[0]
            .role
            .as_deref(),
        Some("Treffer")
    );
}

#[test]
fn role_and_variant_are_saved_validated_and_fall_back_when_the_variant_is_trashed() {
    let workspace = Workspace::new();
    let mut library = fixture(&workspace);
    let folder = library.create_folder("Game", None).unwrap();
    let hit = find(&library, "Hit", "Pack");
    let other = find(&library, "Hit", "Other");
    let ogg = hit
        .files
        .iter()
        .find(|file| file.format == "OGG")
        .unwrap()
        .id;
    library
        .set_folder_member(folder.id, hit.id, Some(ogg), Some("  Wald-Ambience "))
        .unwrap();
    assert_eq!(
        find(&library, "Hit", "Pack").folder_members,
        [FolderMember {
            folder_id: folder.id,
            file_id: Some(ogg),
            role: Some("Wald-Ambience".into())
        }]
    );
    assert!(library
        .set_folder_member(folder.id, hit.id, None, Some(&"x".repeat(81)))
        .is_err());
    assert!(library
        .set_folder_member(folder.id, hit.id, Some(other.files[0].id), None)
        .is_err());
    library.trash_file(ogg).unwrap();
    let member = &find(&library, "Hit", "Pack").folder_members[0];
    assert_eq!(
        (member.file_id, member.role.as_deref()),
        (None, Some("Wald-Ambience"))
    );
    library
        .set_folder_member(folder.id, hit.id, None, Some(""))
        .unwrap();
    assert_eq!(find(&library, "Hit", "Pack").folder_members[0].role, None);
}

#[test]
fn export_copies_chosen_variants_and_model_companions_with_a_manifest() {
    let workspace = Workspace::new();
    let mut library = fixture(&workspace);
    let game = library.create_folder("Game", None).unwrap();
    let sfx = library.create_folder("SFX", Some(game.id)).unwrap();
    let hit = find(&library, "Hit", "Pack");
    // OGG sorts first and is the default variant; WAV is chosen explicitly.
    let wav = hit.files.iter().find(|file| file.format == "WAV").unwrap();
    let other = find(&library, "Hit", "Other");
    let tree = find(&library, "tree", "Pack");
    let gone = find(&library, "Gone", "Pack");
    library
        .set_folder_member(sfx.id, hit.id, Some(wav.id), Some("Held"))
        .unwrap();
    library.add_to_folder(sfx.id, other.id).unwrap();
    library
        .set_folder_member(game.id, tree.id, None, Some("Baum"))
        .unwrap();
    library.add_to_folder(game.id, gone.id).unwrap();
    fs::remove_file(workspace.path("library").join(&gone.files[0].relative_path)).unwrap();
    let originals = assets(&library)
        .iter()
        .flat_map(|asset| asset.files.clone())
        .filter(|file| file.available)
        .map(|file| {
            let path = workspace.path("library").join(&file.relative_path);
            (fs::read(&path).unwrap(), path)
        })
        .collect::<Vec<_>>();

    let plan = library.plan_project_export(game.id).unwrap();
    assert_eq!((plan.project.as_str(), plan.asset_count), ("Game", 4));
    assert_eq!(plan.missing.len(), 1);
    assert!(
        plan.missing[0].starts_with("Gone (Pack)"),
        "{:?}",
        plan.missing
    );

    let exports = workspace.path("exports");
    fs::create_dir(&exports).unwrap();
    let ExportOutcome::Exported { path, .. } = library.export_project(game.id, &exports).unwrap()
    else {
        panic!("not exported");
    };
    let out = exports.join("Game");
    assert_eq!(PathBuf::from(path), out);
    // Same file name in one export folder gets a deterministic suffix (catalog order: Pack first).
    assert_eq!(fs::read(out.join("SFX/Hit.wav")).unwrap(), b"pack wav");
    assert_eq!(fs::read(out.join("SFX/Hit-2.wav")).unwrap(), b"other wav");
    assert!(!out.join("SFX/Hit.ogg").exists());
    assert_eq!(
        fs::read(out.join("tree/Tree/tree.gltf")).unwrap(),
        GLTF.as_bytes()
    );
    assert_eq!(fs::read(out.join("tree/Tree/tree.bin")).unwrap(), b"mesh");
    let manifest: Value =
        serde_json::from_slice(&fs::read(out.join("manifest.json")).unwrap()).unwrap();
    assert_eq!(manifest["project"], "Game");
    assert!(manifest["exportedAt"].as_str().unwrap().ends_with('Z'));
    let entries = manifest["assets"].as_array().unwrap();
    assert_eq!(entries.len(), 3);
    let first = &entries[0];
    assert_eq!(first["assetId"], tree.id);
    assert_eq!(
        (first["role"].as_str(), first["kind"].as_str()),
        (Some("Baum"), Some("model"))
    );
    assert_eq!(first["originalPath"], "Tree/tree.gltf");
    assert_eq!(
        first["exportedFiles"],
        json!(["tree/Tree/tree.bin", "tree/Tree/tree.gltf"])
    );
    assert_eq!(first["license"], Value::Null);
    let held = entries
        .iter()
        .find(|entry| entry["assetId"] == hit.id)
        .unwrap();
    assert_eq!(
        held["variant"],
        json!({ "fileId": wav.id, "format": "WAV", "file": "Hit.wav" })
    );
    assert_eq!(held["exportedFiles"], json!(["SFX/Hit.wav"]));
    let renamed = entries
        .iter()
        .find(|entry| entry["assetId"] == other.id)
        .unwrap();
    assert_eq!(renamed["exportedFiles"], json!(["SFX/Hit-2.wav"]));
    assert_eq!(held["package"], "Pack");
    assert_eq!(manifest["missing"][0]["assetId"], gone.id);

    let error = library.export_project(game.id, &exports).unwrap_err();
    assert!(error.contains("existiert bereits"), "{error}");
    assert!(library
        .export_project(game.id, &workspace.path("library/packages"))
        .is_err());
    assert!(!workspace.path("library/packages/Game").exists());
    for (bytes, path) in originals {
        assert_eq!(fs::read(path).unwrap(), bytes);
    }
}

#[test]
fn iso_timestamps_are_utc() {
    assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
    assert_eq!(iso_utc(951_782_400 + 3_723), "2000-02-29T01:02:03Z");
}

#[test]
fn fbx_and_obj_exports_include_referenced_textures_and_materials_only() {
    let workspace = Workspace::new();
    write(
        workspace.path("Kit/FBX/Crate.fbx"),
        // Also names the copied PNG and an unrelated "Old_Crate_Wood": the PSD still needs its note.
        b"Kaydara\0..\\..\\Textures\\Crate_Wood.PSD\0Crate_Wood.png\0Old_Crate_Wood.tga\0",
    );
    write(workspace.path("Kit/Textures/Crate_Wood.png"), b"wood");
    write(workspace.path("Kit/Textures/Unused.png"), b"unused");
    write(
        workspace.path("Kit/OBJ/Rock.obj"),
        b"mtllib rock mat.mtl\nv 0 0 0\n",
    );
    write(
        workspace.path("Kit/OBJ/rock mat.mtl"),
        b"newmtl a\nmap_Kd stone.tga\n",
    );
    write(workspace.path("Kit/OBJ/stone.tga"), b"stone");
    let mut library = Library::create(&workspace.path("library")).unwrap();
    library.import_folder(&workspace.path("Kit")).unwrap();
    let folder = library.create_folder("Props", None).unwrap();
    for name in ["Crate", "Rock"] {
        library
            .add_to_folder(folder.id, find(&library, name, "Kit").id)
            .unwrap();
    }
    let plan = library.plan_project_export(folder.id).unwrap();
    assert!(plan.missing.is_empty());
    assert_eq!(plan.substitutions, 1);
    let exports = workspace.path("exports");
    fs::create_dir(&exports).unwrap();
    library.export_project(folder.id, &exports).unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(exports.join("Props/manifest.json")).unwrap()).unwrap();
    assert_eq!(
        manifest["assets"][0]["exportedFiles"],
        json!(["Crate/FBX/Crate.fbx", "Crate/Textures/Crate_Wood.png"])
    );
    assert_eq!(
        manifest["assets"][1]["exportedFiles"],
        json!([
            "Rock/OBJ/Rock.obj",
            "Rock/OBJ/rock mat.mtl",
            "Rock/OBJ/stone.tga"
        ])
    );
    assert_eq!(
        manifest["assets"][0]["notes"],
        json!([
            "Textur Crate_Wood.PSD ersetzt durch Crate_Wood.png – Referenz im Modell unverändert"
        ])
    );
    assert_eq!(manifest["assets"][1]["notes"], json!([]));
    assert!(!exports.join("Props/Crate/Textures/Unused.png").exists());
    assert_eq!(
        fs::read(exports.join("Props/Rock/OBJ/stone.tga")).unwrap(),
        b"stone"
    );
}

#[test]
fn a_subfolder_named_like_the_manifest_moves_the_manifest_aside() {
    let workspace = Workspace::new();
    let mut library = fixture(&workspace);
    let game = library.create_folder("Game", None).unwrap();
    let sub = library
        .create_folder("Manifest.JSON", Some(game.id))
        .unwrap();
    library
        .add_to_folder(sub.id, find(&library, "Gone", "Pack").id)
        .unwrap();
    let exports = workspace.path("exports");
    fs::create_dir(&exports).unwrap();
    library.export_project(game.id, &exports).unwrap();
    let out = exports.join("Game");
    assert_eq!(
        fs::read(out.join("Manifest.JSON/Gone.wav")).unwrap(),
        b"gone"
    );
    let manifest: Value =
        serde_json::from_slice(&fs::read(out.join("manifest-2.json")).unwrap()).unwrap();
    assert_eq!(
        manifest["assets"][0]["exportedFiles"],
        json!(["Manifest.JSON/Gone.wav"])
    );
}

#[cfg(unix)]
#[test]
fn failed_copy_keeps_the_partial_export_and_names_it() {
    use std::os::unix::fs::PermissionsExt;
    let workspace = Workspace::new();
    let mut library = fixture(&workspace);
    let folder = library.create_folder("Game", None).unwrap();
    let gone = find(&library, "Gone", "Pack");
    let other = find(&library, "Hit", "Other");
    library.add_to_folder(folder.id, gone.id).unwrap();
    library.add_to_folder(folder.id, other.id).unwrap();
    // "Gone" sorts first and copies; "Hit" cannot be read.
    let unreadable = workspace
        .path("library")
        .join(&other.files[0].relative_path);
    fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).unwrap();
    let exports = workspace.path("exports");
    fs::create_dir(&exports).unwrap();
    let error = library.export_project(folder.id, &exports).unwrap_err();
    fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o644)).unwrap();
    let out = exports.join("Game");
    assert!(
        error.starts_with(&format!("Export unvollständig: {}", out.display())),
        "{error}"
    );
    // Nothing in the export folder is deleted: a file already there (ours or the user's) stays.
    assert_eq!(fs::read(out.join("Gone.wav")).unwrap(), b"gone");
}

#[test]
fn texture_notes_ignore_the_model_itself_and_other_names_containing_the_stem() {
    let workspace = Workspace::new();
    // Own file name, an LOD name and "Old Wood.tga" must not be mistaken for a missing "Wood" texture.
    write(
        workspace.path("Kit/Wood.fbx"),
        b"Kaydara\0Wood.fbx\0Wood.LOD0.fbx\0Textures\\Wood.png\0Textures\\Old Wood.tga\0",
    );
    write(workspace.path("Kit/Textures/Wood.png"), b"wood");
    let mut library = Library::create(&workspace.path("library")).unwrap();
    library.import_folder(&workspace.path("Kit")).unwrap();
    let folder = library.create_folder("Props", None).unwrap();
    library
        .add_to_folder(folder.id, find(&library, "Wood", "Kit").id)
        .unwrap();
    let plan = library.plan_project_export(folder.id).unwrap();
    assert_eq!(plan.substitutions, 0);
}

#[test]
fn mtl_texture_names_with_spaces_keep_their_whole_name() {
    let workspace = Workspace::new();
    write(
        workspace.path("Kit/Rock.obj"),
        b"mtllib rock.mtl\nv 0 0 0\n",
    );
    write(
        workspace.path("Kit/rock.mtl"),
        b"newmtl a\nmap_Kd Old Wood.tga\nmap_Bump textures/Bark Moss.tga\n",
    );
    // "Old Wood.tga" is missing but "Old Wood.png" exists: a note. "Wood.png" alone must not count.
    write(workspace.path("Kit/Old Wood.png"), b"old");
    write(workspace.path("Kit/Wood.png"), b"wood");
    write(workspace.path("Kit/textures/Bark Moss.tga"), b"bark");
    let mut library = Library::create(&workspace.path("library")).unwrap();
    library.import_folder(&workspace.path("Kit")).unwrap();
    let folder = library.create_folder("Props", None).unwrap();
    library
        .add_to_folder(folder.id, find(&library, "Rock", "Kit").id)
        .unwrap();
    let plan = library.plan_project_export(folder.id).unwrap();
    assert_eq!(plan.substitutions, 1);
    let exports = workspace.path("exports");
    fs::create_dir(&exports).unwrap();
    library.export_project(folder.id, &exports).unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(exports.join("Props/manifest.json")).unwrap()).unwrap();
    assert_eq!(
        manifest["assets"][0]["notes"],
        json!(["Textur Old Wood.tga ersetzt durch Old Wood.png – Referenz im Modell unverändert"])
    );
}

#[test]
fn a_texture_named_with_its_folder_exports_only_that_file() {
    let workspace = Workspace::new();
    write(
        workspace.path("Kit/Rock.obj"),
        b"mtllib rock.mtl\nv 0 0 0\n",
    );
    write(
        workspace.path("Kit/rock.mtl"),
        b"map_Kd Textures/albedo.png\n",
    );
    write(workspace.path("Kit/Textures/albedo.png"), b"rock");
    write(workspace.path("Kit/Other/albedo.png"), b"other");
    let mut library = Library::create(&workspace.path("library")).unwrap();
    library.import_folder(&workspace.path("Kit")).unwrap();
    let folder = library.create_folder("Props", None).unwrap();
    library
        .add_to_folder(folder.id, find(&library, "Rock", "Kit").id)
        .unwrap();
    let exports = workspace.path("exports");
    fs::create_dir(&exports).unwrap();
    library.export_project(folder.id, &exports).unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(exports.join("Props/manifest.json")).unwrap()).unwrap();
    let rock = manifest["assets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|asset| asset["name"] == "Rock")
        .unwrap();
    assert_eq!(
        rock["exportedFiles"],
        json!(["Rock/Rock.obj", "Rock/Textures/albedo.png", "Rock/rock.mtl"])
    );
}

#[test]
fn a_texture_reference_with_dot_dot_resolves_against_the_model_folder() {
    let workspace = Workspace::new();
    write(
        workspace.path("Kit/Crate.fbx"),
        b"Kaydara\0Models/../Textures/albedo.png\0",
    );
    write(workspace.path("Kit/Textures/albedo.png"), b"right");
    write(workspace.path("Kit/Models/Textures/albedo.png"), b"wrong");
    let mut library = Library::create(&workspace.path("library")).unwrap();
    library.import_folder(&workspace.path("Kit")).unwrap();
    let folder = library.create_folder("Props", None).unwrap();
    library
        .add_to_folder(folder.id, find(&library, "Crate", "Kit").id)
        .unwrap();
    let exports = workspace.path("exports");
    fs::create_dir(&exports).unwrap();
    library.export_project(folder.id, &exports).unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(exports.join("Props/manifest.json")).unwrap()).unwrap();
    assert_eq!(
        manifest["assets"][0]["exportedFiles"],
        json!(["Crate/Crate.fbx", "Crate/Textures/albedo.png"])
    );
}

#[test]
fn texture_paths_resolve_backslashes_and_never_leave_the_package() {
    let resolved = |text: &[u8], folder: &str| {
        let mut paths: Vec<_> = mentioned_paths(text, folder)
            .into_iter()
            .filter(|path| path.ends_with("/x"))
            .collect();
        paths.sort();
        paths
    };
    assert_eq!(
        resolved(b"\0..\\Textures\\X.png\0", "Models"),
        ["textures/x"]
    );
    assert_eq!(resolved(b"\0./Sub/../T/x.png\0", "A/B"), ["a/b/t/x"]);
    assert!(resolved(b"\0..\\..\\Textures\\x.png\0", "Models").is_empty());
    assert!(resolved(b"\0C:\\Art\\x.png\0", "").is_empty());
    // Escaping the package leaves only the stem: every same-named file is a candidate.
    let paths = ["Textures/x.png", "Models/Textures/x.png"];
    let stems = HashSet::from([b"x".to_vec()]);
    let qualified = mentioned_paths(b"\0..\\..\\Textures\\x.png\0", "Models");
    assert_eq!(stem_companions(&paths, &stems, &qualified), paths);
    let qualified = mentioned_paths(b"\0..\\Textures\\x.png\0", "Models");
    assert_eq!(
        stem_companions(&paths, &stems, &qualified),
        ["Textures/x.png"]
    );
}

#[test]
fn package_info_is_saved_listed_and_removed_with_the_package() {
    let workspace = Workspace::new();
    let mut library = fixture(&workspace);
    write(workspace.path("Lic/LICENSE.txt"), b"cc0");
    write(workspace.path("Lic/Docs/readme.md"), b"read");
    write(workspace.path("Lic/Docs/Deep/License.txt"), b"too deep");
    write(workspace.path("Lic/Beep.wav"), b"beep");
    let lic = library.import_folder(&workspace.path("Lic")).unwrap();
    let pack = find(&library, "Hit", "Pack").package_id;
    let info = PackageInfo {
        store: Some("itch.io".into()),
        license: Some("CC0".into()),
        purchased: Some("2025-01-31".into()),
        ..Default::default()
    };
    library.set_package_info(pack, &info).unwrap();
    assert_eq!(library.get_package_info(pack).unwrap().info, info);
    let listed = library.packages().unwrap();
    assert_eq!(listed.iter().find(|p| p.id == pack).unwrap().info, info);
    assert!(library
        .set_package_info(
            pack,
            &PackageInfo {
                url: Some("www.x.de".into()),
                ..Default::default()
            }
        )
        .is_err());
    assert!(library.set_package_info(9_999, &info).is_err());
    assert_eq!(
        library.get_package_info(lic.id).unwrap().license_files,
        ["LICENSE.txt", "Docs/readme.md"]
    );
    // Clearing every field removes the row.
    library.set_package_info(lic.id, &info).unwrap();
    library
        .set_package_info(lic.id, &PackageInfo::default())
        .unwrap();
    let rows = |library: &Library| -> i64 {
        library
            .connection
            .query_row("SELECT count(*) FROM package_info", [], |row| row.get(0))
            .unwrap()
    };
    assert_eq!(rows(&library), 1);
    library.trash_package(pack).unwrap();
    assert!(library.set_package_info(pack, &info).is_err());
    assert_eq!(rows(&library), 1);
    library.empty_trash().unwrap();
    assert_eq!(rows(&library), 0);
}

#[test]
fn export_writes_credits_and_licence_fields_and_counts_packages_without_licence() {
    let workspace = Workspace::new();
    let mut library = fixture(&workspace);
    let game = library.create_folder("Game", None).unwrap();
    // A subfolder named like the credits file moves CREDITS.md aside.
    let sub = library.create_folder("credits.md", Some(game.id)).unwrap();
    let hit = find(&library, "Hit", "Pack");
    let tree = find(&library, "tree", "Pack");
    let other = find(&library, "Hit", "Other");
    library.add_to_folder(game.id, hit.id).unwrap();
    library.add_to_folder(game.id, tree.id).unwrap();
    library.add_to_folder(sub.id, other.id).unwrap();
    library
        .set_package_info(
            hit.package_id,
            &PackageInfo {
                store: Some("Kenney".into()),
                url: Some("https://kenney.nl".into()),
                license: Some("CC0".into()),
                author: Some("Kenney Vleugels".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(
        library
            .plan_project_export(game.id)
            .unwrap()
            .packages_without_license,
        1
    );
    let exports = workspace.path("exports");
    fs::create_dir(&exports).unwrap();
    library.export_project(game.id, &exports).unwrap();
    let out = exports.join("Game");
    let credits = fs::read_to_string(out.join("CREDITS-2.md")).unwrap();
    assert_eq!(
        credits,
        "# Credits – Game\n\n## Other\n\n- Lizenz: nicht hinterlegt – bitte prüfen\n- Assets:\n  - Hit\n\n\
         ## Pack\n\n- Urheber: Kenney Vleugels\n- Lizenz: CC0\n- Shop: Kenney – https://kenney\\.nl\n- Assets:\n  - Hit\n  - tree\n"
    );
    let manifest: Value =
        serde_json::from_slice(&fs::read(out.join("manifest.json")).unwrap()).unwrap();
    let entry = |id: i64| {
        manifest["assets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["assetId"] == id)
            .unwrap()
            .clone()
    };
    assert_eq!(
        (
            entry(hit.id)["license"].as_str(),
            entry(hit.id)["author"].as_str(),
            entry(hit.id)["store"].as_str(),
            entry(hit.id)["url"].as_str()
        ),
        (
            Some("CC0"),
            Some("Kenney Vleugels"),
            Some("Kenney"),
            Some("https://kenney.nl")
        )
    );
    assert_eq!(entry(other.id)["license"], Value::Null);
}

#[test]
fn english_credits_preserve_original_names_and_flag_missing_licenses() {
    let info = PackageInfo {
        author: Some("Grüne Wiese".into()),
        store: Some("Wald".into()),
        ..Default::default()
    };
    let credits = BTreeMap::from([(("Paket".to_string(), 1), (&info, vec!["Bäume"]))]);
    assert_eq!(
        credits_text("Spiel", &credits, true),
        "# Credits – Spiel\n\n## Paket\n\n- Creator: Grüne Wiese\n- License: not specified – please check\n- Store: Wald\n- Assets:\n  - Bäume\n"
    );
}

#[test]
fn credits_write_names_and_package_info_as_literal_markdown() {
    let info = PackageInfo {
        author: Some("![x](https://evil.example/p.png)\n# Owned".into()),
        license: Some("<b>CC0</b> | *MIT* &copy;".into()),
        ..Default::default()
    };
    let credits = BTreeMap::from([(("[Pack]_1".to_string(), 1), (&info, vec!["a`b\\c-1.0+"]))]);
    assert_eq!(
        credits_text("Game #1", &credits, false),
        "# Credits – Game \\#1\n\n## \\[Pack\\]\\_1\n\n\
         - Urheber: \\!\\[x\\]\\(https://evil\\.example/p\\.png\\) \\# Owned\n\
         - Lizenz: \\<b\\>CC0\\</b\\> \\| \\*MIT\\* &amp;copy;\n- Assets:\n  - a\\`b\\\\c\\-1\\.0\\+\n"
    );
}

#[test]
fn licence_suggestions_come_from_managed_external_and_zip_packages() {
    use std::io::Write;
    let workspace = Workspace::new();
    let mut library = fixture(&workspace);
    let suggested = |library: &Library, id: i64| -> Vec<(String, String)> {
        library
            .get_package_info(id)
            .unwrap()
            .license_suggestions
            .into_iter()
            .map(|s| (s.license, s.file))
            .collect()
    };
    for name in ["Managed", "External"] {
        write(workspace.path(&format!("{name}/Beep.wav")), b"beep");
        write(
            workspace.path(&format!("{name}/License.txt")),
            b"Creative Commons Zero, CC0",
        );
        write(
            workspace.path(&format!("{name}/Docs/README.md")),
            b"Code: The MIT License",
        );
        write(
            workspace.path(&format!("{name}/Docs/License.pdf")),
            b"CC BY 4.0",
        );
        write(
            workspace.path(&format!("{name}/Docs/Deep/License.txt")),
            b"CC BY-SA 4.0",
        );
    }
    let expected = [
        ("CC0 1.0".to_owned(), "License.txt".to_owned()),
        ("MIT".to_owned(), "Docs/README.md".to_owned()),
    ];
    let managed = library.import_folder(&workspace.path("Managed")).unwrap();
    assert_eq!(suggested(&library, managed.id), expected);
    let external = library
        .reference_folder(&workspace.path("External"))
        .unwrap();
    // A link added later is listed by nobody and never read.
    #[cfg(unix)]
    std::os::unix::fs::symlink(
        workspace.path("Pack/Hit.wav"),
        workspace.path("External/Docs/Linked-license.txt"),
    )
    .unwrap();
    assert_eq!(suggested(&library, external.id), expected);

    let archive = workspace.path("Pack.zip");
    let mut zip = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
    for (name, text) in [
        ("Beep.wav", "beep"),
        (
            "Pack/LICENSE",
            "https://creativecommons.org/licenses/by/4.0/",
        ),
        ("Pack/Readme.txt", "Royalty free, made by Kenney"),
        ("Pack/Deep/License.txt", "CC0"),
        ("__MACOSX/License.txt", "MIT License"),
    ] {
        zip.start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
    let zipped = library.reference_zip(&archive).unwrap();
    let details = library.get_package_info(zipped.id).unwrap();
    assert_eq!(details.license_files, ["Pack/LICENSE", "Pack/Readme.txt"]);
    assert_eq!(
        suggested(&library, zipped.id),
        [("CC BY 4.0".to_owned(), "Pack/LICENSE".to_owned())]
    );
    assert!(details.license_suggestions[0]
        .excerpt
        .contains("licenses/by/4.0"));
    // A replaced source is not read.
    fs::write(&archive, b"changed").unwrap();
    assert!(library
        .get_package_info(zipped.id)
        .unwrap()
        .license_files
        .is_empty());
}

mod engine_tests {
    use super::*;
    use engine_sync::{Engine, Link, State};

    fn setup() -> (Workspace, Library, i64, PathBuf) {
        let w = Workspace::new();
        let mut lib = fixture(&w);
        let id = lib.create_folder("Game", None).unwrap().id;
        let marker = w.path("game/project.godot");
        write(
            marker.clone(),
            b"; Engine configuration file\nconfig_version=5\n",
        );
        let settings = Engine::Godot.settings_path(&w.0, lib.root(), id).unwrap();
        engine_sync::save(
            &settings,
            Some(&Link::connect(&lib, Engine::Godot, &marker).unwrap()),
        )
        .unwrap();
        (w, lib, id, settings)
    }
    fn preview(lib: &Library, id: i64, path: &Path) -> (Link, engine_sync::Plan) {
        let mut link = Engine::Godot.load(path).unwrap().unwrap();
        let plan = link.plan(lib, id, false, false).unwrap();
        (link, plan)
    }
    fn publish(lib: &Library, id: i64, path: &Path) -> engine_sync::Plan {
        let (link, plan) = preview(lib, id, path);
        link.apply(lib, path, &plan, &plan.token).unwrap();
        plan
    }
    fn state(plan: &engine_sync::Plan, path: &str) -> State {
        plan.rows.iter().find(|r| r.path == path).unwrap().state
    }

    #[test]
    fn godot_second_export_preserves_import_settings_and_skips_unchanged_files() {
        let (w, mut lib, id, settings) = setup();
        let sfx = lib.create_folder("SFX", Some(id)).unwrap();
        let asset = find(&lib, "Gone", "Pack");
        lib.add_to_folder(sfx.id, asset.id).unwrap();
        let file = w.path("game/assets/lootbag/SFX/Gone.wav");
        let (link, plan) = preview(&lib, id, &settings);
        assert!(!w.path("game/assets").exists());
        assert_eq!(state(&plan, "SFX/Gone.wav"), State::New);
        link.apply(&lib, &settings, &plan, &plan.token).unwrap();
        let modified = fs::metadata(&file).unwrap().modified().unwrap();
        write(file.with_extension("wav.import"), b"uid=stable");
        write(file.with_extension("wav.uid"), b"original");
        let again = publish(&lib, id, &settings);
        assert!(again.rows.iter().all(|r| r.state == State::Same));
        assert_eq!(fs::metadata(&file).unwrap().modified().unwrap(), modified);
        let source = lib.resolve_preview(asset.files[0].id).unwrap();
        fs::write(&source, b"changed").unwrap();
        let (link, plan) = preview(&lib, id, &settings);
        assert_eq!(state(&plan, "SFX/Gone.wav"), State::Update);
        fs::write(&source, b"another edit").unwrap();
        assert!(link.apply(&lib, &settings, &plan, &plan.token).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"gone");
        let (link, fresh) = preview(&lib, id, &settings);
        assert!(link.apply(&lib, &settings, &fresh, &plan.token).is_err());
        publish(&lib, id, &settings);
        assert_eq!(fs::read(&file).unwrap(), b"another edit");
        assert_eq!(
            fs::read(file.with_extension("wav.import")).unwrap(),
            b"uid=stable"
        );
        assert_eq!(
            fs::read(file.with_extension("wav.uid")).unwrap(),
            b"original"
        );
        engine_sync::save(&settings, None).unwrap();
        assert!(Engine::Godot.load(&settings).unwrap().is_none());
        assert!(file.is_file());
    }

    #[test]
    fn godot_conflicts_and_removals_never_overwrite_delete_or_renumber() {
        let (w, mut lib, id, settings) = setup();
        let a = find(&lib, "Hit", "Pack");
        let b = find(&lib, "Hit", "Other");
        let wav = a.files.iter().find(|f| f.format == "WAV").unwrap();
        lib.set_folder_member(id, a.id, Some(wav.id), None).unwrap();
        lib.add_to_folder(id, b.id).unwrap();
        let output = w.path("game/assets/lootbag");
        let first = output.join("Hit.wav");
        let second = output.join("Hit-2.wav");
        let (link, plan) = preview(&lib, id, &settings);
        write(first.clone(), b"foreign");
        assert!(link.apply(&lib, &settings, &plan, &plan.token).is_err());
        assert!(!second.exists());
        let plan = publish(&lib, id, &settings);
        assert_eq!(state(&plan, "Hit.wav"), State::Conflict);
        assert_eq!(fs::read(&first).unwrap(), b"foreign");
        assert_eq!(fs::read(&second).unwrap(), b"other wav");
        lib.remove_from_folder(id, a.id).unwrap();
        assert_eq!(
            state(&publish(&lib, id, &settings), "Hit-2.wav"),
            State::Same
        );
        fs::write(&second, b"local edit").unwrap();
        assert_eq!(
            state(&publish(&lib, id, &settings), "Hit-2.wav"),
            State::Conflict
        );
        assert_eq!(fs::read(&second).unwrap(), b"local edit");
        lib.remove_from_folder(id, b.id).unwrap();
        assert_eq!(
            state(&publish(&lib, id, &settings), "Hit-2.wav"),
            State::Removed
        );
        assert!(second.exists());
        lib.add_to_folder(id, b.id).unwrap();
        fs::remove_file(&second).unwrap();
        assert_eq!(
            state(&publish(&lib, id, &settings), "Hit-2.wav"),
            State::Conflict
        );
        assert!(!second.exists());
    }

    #[test]
    fn godot_protects_the_whole_model_when_a_buffer_was_edited() {
        let (w, mut lib, id, settings) = setup();
        let model = find(&lib, "tree", "Pack");
        lib.add_to_folder(id, model.id).unwrap();
        let plan = publish(&lib, id, &settings);
        let buffer = plan.rows.iter().find(|r| r.path.ends_with(".bin")).unwrap();
        let entry = plan
            .rows
            .iter()
            .find(|r| r.path.ends_with(".gltf"))
            .unwrap();
        let root = w.path("game/assets/lootbag");
        fs::write(root.join(&buffer.path), b"local").unwrap();
        fs::write(
            lib.resolve_preview(model.files[0].id).unwrap(),
            format!("{GLTF} "),
        )
        .unwrap();
        let plan = publish(&lib, id, &settings);
        assert_eq!(state(&plan, &buffer.path), State::Conflict);
        assert_eq!(state(&plan, &entry.path), State::Blocked);
        assert_eq!(fs::read_to_string(root.join(&entry.path)).unwrap(), GLTF);
    }

    #[test]
    fn godot_missing_s3_files_require_a_separate_download_and_variant_changes_are_explicit() {
        let (w, mut lib, id, settings) = setup();
        let a = find(&lib, "Hit", "Pack");
        let wav = a.files.iter().find(|f| f.format == "WAV").unwrap();
        lib.set_folder_member(id, a.id, Some(wav.id), None).unwrap();
        fs::remove_file(lib.resolve_preview(wav.id).unwrap()).unwrap();
        let mut link = Engine::Godot.load(&settings).unwrap().unwrap();
        let plan = link.plan(&lib, id, false, true).unwrap();
        assert_eq!(state(&plan, "Hit.wav"), State::Download);
        assert!(link.apply(&lib, &settings, &plan, &plan.token).is_err());
        assert!(!w.path("game/assets").exists());
        assert_eq!(
            state(&preview(&lib, id, &settings).1, "Hit.wav"),
            State::Missing
        );
        lib.trash_file(wav.id).unwrap();
        assert_eq!(preview(&lib, id, &settings).1.rows[0].state, State::Variant);
    }

    #[test]
    fn godot_rolls_back_if_it_cannot_persist_the_new_ownership_record() {
        let (w, mut lib, id, settings) = setup();
        let a = find(&lib, "Gone", "Pack");
        lib.add_to_folder(id, a.id).unwrap();
        publish(&lib, id, &settings);
        fs::write(lib.resolve_preview(a.files[0].id).unwrap(), b"update").unwrap();
        let b = find(&lib, "Hit", "Other");
        lib.add_to_folder(id, b.id).unwrap();
        let (link, p) = preview(&lib, id, &settings);
        assert!(link
            .apply(&lib, &w.path("missing/state.json"), &p, &p.token)
            .is_err());
        assert_eq!(
            fs::read(w.path("game/assets/lootbag/Gone.wav")).unwrap(),
            b"gone"
        );
        assert!(!w.path("game/assets/lootbag/Hit.wav").exists());
    }

    #[cfg(unix)]
    #[test]
    fn godot_rejects_replaced_roots_symlinks_and_unrelated_files() {
        let (w, mut lib, id, settings) = setup();
        let a = find(&lib, "Gone", "Pack");
        lib.add_to_folder(id, a.id).unwrap();
        let marker = w.path("other/project.godot");
        write(marker.clone(), b"not a project");
        assert!(Link::connect(&lib, Engine::Godot, &marker).is_err());
        let (mut link, p) = preview(&lib, id, &settings);
        std::os::unix::fs::symlink(w.path("other"), w.path("game/assets")).unwrap();
        assert!(link.apply(&lib, &settings, &p, &p.token).is_err());
        assert!(!w.path("other/lootbag").exists());
        fs::rename(w.path("game"), w.path("old")).unwrap();
        write(w.path("game/project.godot"), b"config_version=5");
        assert!(link.plan(&lib, id, false, false).is_err());
    }

    fn engine_projects(w: &Workspace) -> [(Engine, PathBuf, PathBuf); 2] {
        let unity = w.path("unity");
        write(
            unity.join("ProjectSettings/ProjectVersion.txt"),
            b"m_EditorVersion: 6000.7.0f1\n",
        );
        fs::create_dir(unity.join("Assets")).unwrap();
        let unreal = w.path("unreal/Runner.uproject");
        write(
            unreal.clone(),
            b"\xef\xbb\xbf{\"FileVersion\":3,\"EngineAssociation\":\"5.9\"}",
        );
        fs::create_dir(w.path("unreal/Content")).unwrap();
        [
            (Engine::Unity, unity, w.path("unity/Assets/Lootbag")),
            (Engine::Unreal, unreal, w.path("unreal/Content/Lootbag")),
        ]
    }

    #[test]
    fn old_godot_record_and_new_engine_targets_stay_independent() {
        let (w, mut lib, id, settings) = setup();
        let audio = find(&lib, "Gone", "Pack");
        lib.add_to_folder(id, audio.id).unwrap();
        publish(&lib, id, &settings);
        let mut old: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        old.as_object_mut().unwrap().remove("engine");
        write(settings.clone(), &serde_json::to_vec(&old).unwrap());
        assert_eq!(
            state(&preview(&lib, id, &settings).1, "Gone.wav"),
            State::Same
        );
        assert!(Engine::Unity.load(&settings).is_err());
        let targets = engine_projects(&w);
        for (engine, selected, output) in &targets {
            let path = engine.settings_path(&w.0, lib.root(), id).unwrap();
            assert_ne!(settings, path);
            let mut link = Link::connect(&lib, *engine, selected).unwrap();
            let plan = link.plan(&lib, id, false, false).unwrap();
            assert!(!output.exists());
            link.apply(&lib, &path, &plan, &plan.token).unwrap();
            assert_eq!(
                engine.load(&path).unwrap().unwrap().project_path(),
                *selected
            );
            assert_eq!(fs::read(output.join("Gone.wav")).unwrap(), b"gone");
        }
        let source = lib.resolve_preview(audio.files[0].id).unwrap();
        fs::write(&source, b"new audio").unwrap();
        for (engine, _, output) in &targets {
            let sidecar = if *engine == Engine::Unity {
                "Gone.wav.meta"
            } else {
                "Gone.uasset"
            };
            write(output.join(sidecar), b"engine import settings");
            let path = engine.settings_path(&w.0, lib.root(), id).unwrap();
            let mut link = engine.load(&path).unwrap().unwrap();
            let plan = link.plan(&lib, id, false, false).unwrap();
            assert_eq!(state(&plan, "Gone.wav"), State::Update);
            link.apply(&lib, &path, &plan, &plan.token).unwrap();
            assert_eq!(
                fs::read(output.join(sidecar)).unwrap(),
                b"engine import settings"
            );
            assert_eq!(fs::read(output.join("Gone.wav")).unwrap(), b"new audio");
            let mut link = engine.load(&path).unwrap().unwrap();
            assert_eq!(
                state(&link.plan(&lib, id, false, false).unwrap(), "Gone.wav"),
                State::Same
            );
            fs::write(output.join("Gone.wav"), b"local edit").unwrap();
            assert_eq!(
                state(&link.plan(&lib, id, false, false).unwrap(), "Gone.wav"),
                State::Conflict
            );
        }
        engine_sync::save(
            &Engine::Unity.settings_path(&w.0, lib.root(), id).unwrap(),
            None,
        )
        .unwrap();
        assert!(Engine::Unreal
            .load(&Engine::Unreal.settings_path(&w.0, lib.root(), id).unwrap())
            .unwrap()
            .is_some());
        assert_eq!(
            state(&preview(&lib, id, &settings).1, "Gone.wav"),
            State::Update
        );
    }

    #[test]
    fn protect_unrelated_engine_files_even_if_created_after_preview() {
        let (w, mut lib, id, _) = setup();
        lib.add_to_folder(id, find(&lib, "Gone", "Pack").id)
            .unwrap();
        for (engine, selected, output) in engine_projects(&w) {
            let mut link = Link::connect(&lib, engine, &selected).unwrap();
            let plan = link.plan(&lib, id, false, false).unwrap();
            let path = engine.settings_path(&w.0, lib.root(), id).unwrap();
            let sidecar = if engine == Engine::Unity {
                let folder_meta = output.with_extension("meta");
                write(folder_meta.clone(), b"foreign folder GUID");
                assert!(link.apply(&lib, &path, &plan, &plan.token).is_err());
                assert!(!output.exists());
                assert_eq!(fs::read(&folder_meta).unwrap(), b"foreign folder GUID");
                fs::remove_file(folder_meta).unwrap();
                "Gone.wav.meta"
            } else {
                "Gone.uasset"
            };
            write(output.join(sidecar), b"foreign");
            assert!(link.apply(&lib, &path, &plan, &plan.token).is_err());
            let conflict = link.plan(&lib, id, false, false).unwrap();
            assert_eq!(state(&conflict, "Gone.wav"), State::Conflict);
            assert!(!output.join("Gone.wav").exists());
            assert_eq!(fs::read(output.join(sidecar)).unwrap(), b"foreign");
        }
    }

    #[test]
    fn engine_project_markers_and_output_roots_are_checked_again_at_apply() {
        let (w, mut lib, id, _) = setup();
        lib.add_to_folder(id, find(&lib, "Gone", "Pack").id)
            .unwrap();
        let [(unity, folder, _), (unreal, descriptor, _)] = engine_projects(&w);
        assert!(Link::connect(&lib, unity, &folder.join("Assets")).is_err());
        assert!(Link::connect(&lib, unreal, &folder).is_err());
        assert!(Link::connect(&lib, unity, &descriptor).is_err());
        for (engine, selection, marker) in [
            (
                unity,
                &folder,
                folder.join("ProjectSettings/ProjectVersion.txt"),
            ),
            (unreal, &descriptor, descriptor.clone()),
        ] {
            let mut link = Link::connect(&lib, engine, selection).unwrap();
            let plan = link.plan(&lib, id, false, false).unwrap();
            fs::write(&marker, b"{}").unwrap();
            assert!(link
                .apply(&lib, &w.path("unused"), &plan, &plan.token)
                .is_err());
            assert!(Link::connect(&lib, engine, selection).is_err());
        }
    }

    #[test]
    fn plan_for_target_formats_and_unreal_package_names() {
        let (w, mut lib, id, _) = setup();
        write(w.path("New/Stone.wav"), b"wav");
        write(w.path("New/Stone.png"), b"png");
        lib.import_folder(&w.path("New")).unwrap();
        let sub = lib.create_folder("Desert props", Some(id)).unwrap();
        for a in assets(&lib).into_iter().filter(|a| a.package_name == "New") {
            lib.add_to_folder(sub.id, a.id).unwrap();
        }
        lib.add_to_folder(id, find(&lib, "tree", "Pack").id)
            .unwrap();
        let [(_, unity, _), (_, unreal, output)] = engine_projects(&w);
        let mut u = Link::connect(&lib, Engine::Unity, &unity).unwrap();
        let a = u.plan(&lib, id, false, false).unwrap();
        assert_eq!(state(&a, "tree.gltf"), State::Unsupported);
        assert_eq!(state(&a, "Desert props/Stone.wav"), State::New);
        let mut ue = Link::connect(&lib, Engine::Unreal, &unreal).unwrap();
        let b = ue.plan(&lib, id, false, false).unwrap();
        let settings = w.path("ue.json");
        assert!(ue.apply(&lib, &settings, &b, &a.token).is_err());
        ue.apply(&lib, &settings, &b, &b.token).unwrap();
        let mut names: Vec<_> = b
            .rows
            .iter()
            .filter(|r| r.path.starts_with("Desert_props/"))
            .map(|r| r.path.split('.').next().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, ["Desert_props/Stone", "Desert_props/Stone_2"]);
        assert!(b
            .rows
            .iter()
            .any(|r| r.path.ends_with("tree.bin") && output.join(&r.path).exists()));
        assert!(Engine::Unreal
            .load(&settings)
            .unwrap()
            .unwrap()
            .plan(&lib, id, false, false)
            .unwrap()
            .rows
            .iter()
            .all(|r| r.state == State::Same));
    }

    #[cfg(unix)]
    #[test]
    fn refuse_symlinked_engine_asset_folders() {
        let (w, mut lib, id, _) = setup();
        lib.add_to_folder(id, find(&lib, "Gone", "Pack").id)
            .unwrap();
        for (engine, selected, output) in engine_projects(&w) {
            let mut link = Link::connect(&lib, engine, &selected).unwrap();
            let plan = link.plan(&lib, id, false, false).unwrap();
            std::os::unix::fs::symlink(w.path("game"), &output).unwrap();
            assert!(link.plan(&lib, id, false, false).is_err());
            assert!(link
                .apply(&lib, &w.path("unused"), &plan, &plan.token)
                .is_err());
            assert!(!w.path("game/Gone.wav").exists());
        }
    }
}
