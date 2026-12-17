// Device-local, one-way project publishing. The game never supplies the ownership record.
use super::{credits_text, unique_name, write_new, BTreeMap, HashSet, Library, Member, Result};
use crate::library::{
    assets, file_identity, transfers::portable_path, unique_suffix, Canonical, SourcePreview,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

#[path = "godot_files.rs"]
mod files;

const STALE: &str = "Die Vorschau ist veraltet. Bitte erneut prüfen.";
const INVALID: &str = "Bitte die project.godot eines vorhandenen Godot-Projekts wählen.";
const UNSAFE: &str = "Unsicherer Zielpfad im Godot-Projekt.";
const LIMIT: usize = 50_000;
const PREFIX: &str = "assets/lootbag";

fn io_error(e: io::Error) -> String {
    format!("Godot-Dateivorgang fehlgeschlagen: {e}")
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Link {
    pub root: PathBuf,
    identity: String,
    // Preserve the name assigned to each membership even if a duplicate disappears.
    names: BTreeMap<String, String>,
    written: BTreeMap<String, String>,
}

pub(crate) fn settings_path(config: &Path, library: &Path, id: i64) -> Result<PathBuf> {
    let identity = file_identity(library, &fs::metadata(library).map_err(io_error)?)?;
    let key = hex::encode(Sha256::digest(format!(
        "{}:{identity}:{id}",
        library.display()
    )));
    Ok(config.join(format!("godot-{key}.json")))
}

pub(crate) fn load(path: &Path) -> Result<Option<Link>> {
    match fs::File::open(path) {
        Ok(file) => serde_json::from_reader(file.take(32 * 1024 * 1024))
            .map_err(|_| "Godot-Verknüpfung nicht lesbar.".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_error(e)),
    }
}

pub(crate) fn save(path: &Path, link: Option<&Link>) -> Result<()> {
    let tmp = path.with_extension(unique_suffix());
    let json = serde_json::to_vec(&link).map_err(|e| e.to_string())?;
    if json.len() >= 32 * 1024 * 1024 {
        return Err("Godot-Projekt enthält zu viele Dateien.".into());
    }
    write_new(&tmp, &json).map_err(io_error)?;
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(tmp);
        return Err(io_error(e));
    }
    Ok(())
}

fn project_identity(lib: &Library, root: &Path) -> Result<String> {
    let marker = root.join("project.godot");
    if !root.is_absolute()
        || !root.canonical().is_ok_and(|p| p == root)
        || !fs::symlink_metadata(&marker).is_ok_and(|m| m.is_file() && !files::link(&m))
    {
        return Err(INVALID.into());
    }
    let mut head = Vec::new();
    fs::File::open(&marker)
        .map_err(io_error)?
        .take(65536)
        .read_to_end(&mut head)
        .map_err(io_error)?;
    if !String::from_utf8_lossy(&head).lines().any(|line| {
        line.split_once('=').is_some_and(|(k, v)| {
            k.trim().trim_start_matches('\u{feff}') == "config_version"
                && v.trim().parse::<u32>().is_ok()
        })
    }) {
        return Err(INVALID.into());
    }
    let output = root.join(PREFIX);
    lib.validate_export_parent(&output)?;
    if lib.root().starts_with(&output)
        || lib.external_roots()?.iter().any(|p| p.starts_with(&output))
    {
        return Err(UNSAFE.into());
    }
    file_identity(root, &fs::metadata(root).map_err(io_error)?)
}

impl Link {
    pub fn same_project(&self, other: &Self) -> bool {
        self.root == other.root && self.identity == other.identity
    }

    pub fn connect(lib: &Library, marker: &Path) -> Result<Self> {
        if marker.file_name().and_then(|n| n.to_str()) != Some("project.godot") {
            return Err(INVALID.into());
        }
        let root = marker
            .parent()
            .ok_or(INVALID)?
            .canonical()
            .map_err(|_| INVALID)?;
        let identity = project_identity(lib, &root)?;
        Ok(Self {
            root,
            identity,
            names: BTreeMap::new(),
            written: BTreeMap::new(),
        })
    }

    fn validate(&self, lib: &Library) -> Result<()> {
        if project_identity(lib, &self.root)? != self.identity {
            return Err("Der Godot-Projektordner wurde ersetzt. Bitte neu verbinden.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum State {
    New,
    Update,
    Same,
    Conflict,
    Removed,
    Credits,
    Missing,
    Download,
    Package,
    Unsupported,
    Variant,
    Blocked,
}

#[derive(Serialize)]
pub(crate) struct Row {
    pub path: String,
    pub state: State,
    pub bytes: u64,
}

enum Source {
    File(PathBuf),
    Text(String),
}

struct Change {
    path: String,
    source: Source,
    hash: String,
}

#[derive(Serialize, Default)]
pub(crate) struct Plan {
    pub rows: Vec<Row>,
    pub token: String,
    #[serde(skip)]
    changes: Vec<Change>,
    #[serde(skip)]
    pub downloads: Vec<(i64, i64, bool)>,
}

fn valid(name: &str) -> bool {
    portable_path(name)
        && !name
            .split('/')
            .any(|p| p.starts_with('.') || p.chars().any(char::is_control))
}

fn supported(path: &str) -> bool {
    matches!(
        assets::candidate_format(Path::new(path)),
        Some(
            "PNG"
                | "JPEG"
                | "TGA"
                | "WEBP"
                | "WAV"
                | "OGG"
                | "MP3"
                | "GLB"
                | "GLTF"
                | "FBX"
                | "OBJ"
                | "TTF"
                | "OTF"
        )
    )
}

impl Plan {
    fn push(&mut self, path: String, state: State, bytes: u64) {
        self.rows.push(Row { path, state, bytes });
    }

    fn compare(&mut self, link: &Link, path: String, source: Source) -> Result<()> {
        if !valid(&path) || self.rows.len() >= LIMIT {
            return Err(UNSAFE.into());
        }
        let (hash, size) = match &source {
            Source::File(p) => files::hash(p)?,
            Source::Text(text) => (
                hex::encode(Sha256::digest(text.as_bytes())),
                text.len() as u64,
            ),
        };
        let target = files::destination(&link.root, &path, false)?;
        let current = files::current(&target)?;
        let state = match (link.written.get(&path), current.as_ref()) {
            (None, None) => State::New,
            (Some(last), Some(actual)) if last == actual => {
                if last == &hash {
                    State::Same
                } else {
                    State::Update
                }
            }
            _ => State::Conflict,
        };
        if matches!(state, State::New | State::Update) {
            self.changes.push(Change {
                path: path.clone(),
                source,
                hash,
            });
        }
        self.push(path, state, size);
        Ok(())
    }

    fn member(
        &mut self,
        lib: &Library,
        link: &mut Link,
        member: &Member,
        used: &mut HashSet<String>,
        cloud: bool,
    ) -> Result<bool> {
        let Some(file) = &member.file else {
            self.push(member.name.clone(), State::Missing, 0);
            return Ok(false);
        };
        let filename = &file.original_filename;
        let display = format!("{}{filename}", member.dir);
        let model = member.model.is_some();
        let problem = if member.variant_missing {
            Some(State::Variant)
        } else if !supported(filename) {
            Some(State::Unsupported)
        } else if !member.notes.is_empty() {
            // A substituted texture leaves a reference to the original path in the model.
            Some(State::Blocked)
        } else if member.missing.is_some() || file.source_preview.is_some() {
            if cloud
                && !member.external
                && file.source_preview != Some(SourcePreview::Pending)
                && (!file.available
                    || file.source_preview.is_some()
                    || file.kind == super::AssetKind::Model)
            {
                let package = file.kind == super::AssetKind::Model;
                self.downloads.push((member.package_id, file.id, package));
                Some(if package {
                    State::Package
                } else {
                    State::Download
                })
            } else {
                Some(State::Missing)
            }
        } else {
            None
        };
        if let Some(state) = problem {
            if state == State::Variant {
                self.push(format!("{}{}", member.dir, member.name), state, 0);
            } else {
                self.push(display, state, member.size_bytes);
            }
            return Ok(false);
        }
        if !valid(&display) || filename.contains('/') {
            return Err(UNSAFE.into());
        }
        let stem = Path::new(filename)
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or(UNSAFE)?;
        let extension = if model { "" } else { &filename[stem.len()..] };
        let key = format!(
            "{}:{}:{}:{display}",
            member.folder_id, member.package_id, member.asset_id
        );
        let name = link
            .names
            .entry(key)
            .or_insert_with(|| {
                format!(
                    "{}{}",
                    member.dir,
                    unique_name(used, &member.dir, stem, extension)
                )
            })
            .clone();
        if !valid(&name) {
            return Err(UNSAFE.into());
        }
        let start = self.rows.len();
        let pending = self.changes.len();
        if let Some((snapshot, extra)) = &member.model {
            let paths: std::collections::BTreeSet<_> = std::iter::once(&snapshot.entry_path)
                .chain(snapshot.declared_paths.iter())
                .chain(extra)
                .collect();
            let resources: std::collections::HashMap<_, _> = snapshot
                .resources
                .iter()
                .map(|r| (&r.relative_path, &r.path))
                .collect();
            for relative in paths {
                if !valid(relative)
                    || !(supported(relative)
                        || relative.to_lowercase().ends_with(".bin")
                        || relative.to_lowercase().ends_with(".mtl"))
                {
                    return Err(UNSAFE.into());
                }
                let source = resources.get(relative).ok_or(STALE)?;
                self.compare(
                    link,
                    format!("{name}/{relative}"),
                    Source::File(PathBuf::from(source)),
                )?;
            }
        } else {
            if !supported(&name) {
                return Err(UNSAFE.into());
            }
            let (source, preview) = lib.preview_location(file.id)?;
            if preview {
                return Err(STALE.into());
            }
            self.compare(link, name, Source::File(source))?;
        }
        // Never update a model without its locally edited textures or buffers.
        if self.rows[start..]
            .iter()
            .any(|r| r.state == State::Conflict)
        {
            self.changes.truncate(pending);
            for row in &mut self.rows[start..] {
                if matches!(row.state, State::New | State::Update) {
                    row.state = State::Blocked;
                }
            }
            return Ok(false);
        }
        Ok(true)
    }
}

impl Link {
    pub fn plan(&mut self, lib: &Library, folder: i64, english: bool, cloud: bool) -> Result<Plan> {
        self.validate(lib)?;
        let (project, members) = lib.project_members(folder)?;
        let mut used: HashSet<_> = self.names.values().map(|s| s.to_lowercase()).collect();
        let mut plan = Plan::default();
        let mut credits = BTreeMap::new();
        let mut complete = true;
        for member in &members {
            if plan.member(lib, self, member, &mut used, cloud)? {
                let (_, names) = credits
                    .entry((member.package.clone(), member.package_id))
                    .or_insert((&member.info, Vec::new()));
                if !names.contains(&member.name.as_str()) {
                    names.push(member.name.as_str())
                }
            } else {
                complete = false
            }
        }
        let seen: HashSet<_> = plan.rows.iter().map(|r| r.path.as_str()).collect();
        let removed: Vec<_> = self
            .written
            .keys()
            .filter(|p| p.as_str() != "CREDITS.md" && !seen.contains(p.as_str()))
            .cloned()
            .collect();
        // Keep attribution for files that remain in the game when a source goes away.
        if !credits.is_empty()
            && (complete && removed.is_empty() || !self.written.contains_key("CREDITS.md"))
        {
            plan.compare(
                self,
                "CREDITS.md".into(),
                Source::Text(credits_text(&project, &credits, english)),
            )?;
        } else if self.written.contains_key("CREDITS.md") {
            plan.push("CREDITS.md".into(), State::Credits, 0);
        }
        for path in removed {
            plan.push(path, State::Removed, 0)
        }
        let mut digest = Sha256::new();
        digest.update(
            serde_json::to_vec(&(&self, &plan.rows, &plan.downloads)).map_err(|e| e.to_string())?,
        );
        for change in &plan.changes {
            digest.update(change.hash.as_bytes())
        }
        plan.token = hex::encode(digest.finalize());
        Ok(plan)
    }

    pub fn apply(&self, lib: &Library, settings: &Path, plan: &Plan, token: &str) -> Result<()> {
        if plan.token != token || !plan.downloads.is_empty() {
            return Err(STALE.into());
        }
        if plan.changes.is_empty() {
            return Ok(());
        }
        self.validate(lib)?;
        files::publish(self, lib, settings, &plan.changes)
    }
}
