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

#[path = "engine_files.rs"]
mod files;

const STALE: &str = "Die Vorschau ist veraltet. Bitte erneut prüfen.";
const INVALID_GODOT: &str = "Bitte die project.godot eines vorhandenen Godot-Projekts wählen.";
const INVALID_UNITY: &str = "Bitte den Unity-Projektordner mit Assets und ProjectSettings wählen.";
const INVALID_UNREAL: &str =
    "Bitte die .uproject-Datei eines Unreal-Projekts mit Content-Ordner wählen.";
const UNSAFE: &str = "Unsicherer Zielpfad im Spielprojekt.";
const LIMIT: usize = 50_000;

fn io_error(e: io::Error) -> String {
    format!("Dateivorgang im Spielprojekt fehlgeschlagen: {e}")
}

#[derive(Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Engine {
    #[default]
    Godot,
    Unity,
    Unreal,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Link {
    root: PathBuf,
    identity: String,
    // Existing 0.6.0 links always point to Godot.
    #[serde(default)]
    engine: Engine,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    descriptor: Option<String>,
    // Preserve the name assigned to each membership even if a duplicate disappears.
    names: BTreeMap<String, String>,
    written: BTreeMap<String, String>,
}

impl Engine {
    fn prefix(self) -> &'static str {
        match self {
            Self::Godot => "assets/lootbag",
            Self::Unity => "Assets/Lootbag",
            Self::Unreal => "Content/Lootbag",
        }
    }

    pub(crate) fn settings_path(self, config: &Path, library: &Path, id: i64) -> Result<PathBuf> {
        let identity = file_identity(library, &fs::metadata(library).map_err(io_error)?)?;
        let key = hex::encode(Sha256::digest(format!(
            "{}:{identity}:{id}",
            library.display()
        )));
        let name = match self {
            Self::Godot => "godot",
            Self::Unity => "unity",
            Self::Unreal => "unreal",
        };
        Ok(config.join(format!("{name}-{key}.json")))
    }

    pub(crate) fn load(self, path: &Path) -> Result<Option<Link>> {
        let file = match fs::File::open(path) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(io_error(e)),
        };
        let link: Option<Link> = serde_json::from_reader(file.take(32 * 1024 * 1024))
            .map_err(|_| "Projektverknüpfung nicht lesbar.")?;
        if link.as_ref().is_some_and(|l| l.engine != self) {
            return Err("Projektverknüpfung nicht lesbar.".into());
        }
        Ok(link)
    }
}

pub(crate) fn save(path: &Path, link: Option<&Link>) -> Result<()> {
    let tmp = path.with_extension(unique_suffix());
    let json = serde_json::to_vec(&link).map_err(|e| e.to_string())?;
    if json.len() >= 32 * 1024 * 1024 {
        return Err("Spielprojekt enthält zu viele Dateien.".into());
    }
    write_new(&tmp, &json).map_err(io_error)?;
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(tmp);
        return Err(io_error(e));
    }
    Ok(())
}

fn directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !files::link(&m))
}

fn read_marker(path: &Path, error: &str, limit: u64) -> Result<Vec<u8>> {
    if !fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && !files::link(&m)) {
        return Err(error.into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(io_error)?
        .take(limit)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    Ok(bytes)
}

impl Link {
    pub fn project_path(self) -> PathBuf {
        match self.descriptor {
            Some(name) => self.root.join(name),
            None => self.root,
        }
    }

    fn project_identity(&self, lib: &Library) -> Result<String> {
        let root = &self.root;
        if !root.is_absolute() || !root.canonical().is_ok_and(|p| p == *root) || !directory(root) {
            return Err(UNSAFE.into());
        }
        match self.engine {
            Engine::Godot => {
                let head = read_marker(&root.join("project.godot"), INVALID_GODOT, 65536)?;
                if !String::from_utf8_lossy(&head).lines().any(|line| {
                    line.split_once('=').is_some_and(|(k, v)| {
                        k.trim().trim_start_matches('\u{feff}') == "config_version"
                            && v.trim().parse::<u32>().is_ok()
                    })
                }) {
                    return Err(INVALID_GODOT.into());
                }
            }
            Engine::Unity => {
                let settings = root.join("ProjectSettings");
                if !directory(&settings) || !directory(&root.join("Assets")) {
                    return Err(INVALID_UNITY.into());
                }
                let version =
                    read_marker(&settings.join("ProjectVersion.txt"), INVALID_UNITY, 4096)?;
                if !String::from_utf8_lossy(&version)
                    .trim_start_matches('\u{feff}')
                    .lines()
                    .any(|line| {
                        line.strip_prefix("m_EditorVersion:").is_some_and(|v| {
                            let mut parts = v.trim().split('.');
                            parts.next().is_some_and(|p| p.parse::<u32>().is_ok())
                                && parts.next().is_some_and(|p| p.parse::<u32>().is_ok())
                                && parts
                                    .next()
                                    .is_some_and(|p| p.starts_with(|c: char| c.is_ascii_digit()))
                        })
                    })
                {
                    return Err(INVALID_UNITY.into());
                }
            }
            Engine::Unreal => {
                let name = self.descriptor.as_deref().ok_or(INVALID_UNREAL)?;
                if !valid(name)
                    || name.contains('/')
                    || !name.to_ascii_lowercase().ends_with(".uproject")
                    || !directory(&root.join("Content"))
                {
                    return Err(INVALID_UNREAL.into());
                }
                let bytes = read_marker(&root.join(name), INVALID_UNREAL, 1024 * 1024 + 1)?;
                #[derive(Deserialize)]
                #[serde(rename_all = "PascalCase")]
                struct Project {
                    file_version: u32,
                }
                let json = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
                if bytes.len() > 1024 * 1024
                    || !serde_json::from_slice::<Project>(json).is_ok_and(|p| p.file_version > 0)
                {
                    return Err(INVALID_UNREAL.into());
                }
            }
        }
        let output = root.join(self.engine.prefix());
        lib.validate_export_parent(&output)?;
        if lib.root().starts_with(&output)
            || lib.external_roots()?.iter().any(|p| p.starts_with(&output))
        {
            return Err(UNSAFE.into());
        }
        file_identity(root, &fs::metadata(root).map_err(io_error)?)
    }

    pub fn same_project(&self, other: &Self) -> bool {
        self.engine == other.engine
            && self.descriptor == other.descriptor
            && self.root == other.root
            && self.identity == other.identity
    }

    pub fn connect(lib: &Library, engine: Engine, selected: &Path) -> Result<Self> {
        let (root, descriptor) = match engine {
            Engine::Godot => {
                if selected.file_name().and_then(|n| n.to_str()) != Some("project.godot") {
                    return Err(INVALID_GODOT.into());
                }
                (selected.parent().ok_or(INVALID_GODOT)?, None)
            }
            Engine::Unity => (selected, None),
            Engine::Unreal => {
                let name = selected
                    .file_name()
                    .and_then(|n| n.to_str())
                    .ok_or(INVALID_UNREAL)?;
                (
                    selected.parent().ok_or(INVALID_UNREAL)?,
                    Some(name.to_string()),
                )
            }
        };
        let mut link = Self {
            root: root.canonical().map_err(io_error)?,
            engine,
            descriptor,
            identity: String::new(),
            names: BTreeMap::new(),
            written: BTreeMap::new(),
        };
        link.identity = link.project_identity(lib)?;
        Ok(link)
    }

    fn validate(&self, lib: &Library) -> Result<()> {
        if self.project_identity(lib)? != self.identity {
            return Err("Der Projektordner wurde ersetzt. Bitte neu verbinden.".into());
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

impl Engine {
    fn supported(self, path: &str) -> bool {
        match assets::candidate_format(Path::new(path)) {
            Some(
                "PNG" | "JPEG" | "TGA" | "WAV" | "OGG" | "MP3" | "FBX" | "OBJ" | "TTF" | "OTF",
            ) => true,
            Some("GLB" | "GLTF") => self != Self::Unity,
            Some("PSD") => self != Self::Godot,
            Some("WEBP") => self == Self::Godot,
            Some("FLAC") => self == Self::Unreal,
            _ => false,
        }
    }

    fn member_name(
        self,
        used: &mut HashSet<String>,
        dir: &str,
        stem: &str,
        extension: &str,
    ) -> String {
        if self != Self::Unreal {
            return format!("{dir}{}", unique_name(used, dir, stem, extension));
        }
        // Unreal imports different extensions into the same package namespace.
        let dir = unreal_name(dir);
        let stem = unreal_name(stem);
        let mut path = format!("{dir}{stem}");
        let mut n = 1;
        while !used.insert(path.to_lowercase()) {
            n += 1;
            path = format!("{dir}{stem}_{n}");
        }
        format!("{path}{extension}")
    }
}

fn unreal_name(name: &str) -> String {
    name.replace(
        |c: char| !c.is_ascii_alphanumeric() && c != '/' && c != '_',
        "_",
    )
}

fn unreal_package(name: &str) -> String {
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    unreal_name(stem).to_lowercase()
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
        let target = files::destination(link, &path, false)?;
        let current = files::current(&target)?;
        let previous = link.written.get(&path);
        let state = match (previous, current.as_ref()) {
            _ if files::reserved(link.engine, &target, previous.is_none())? => State::Conflict,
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
        } else if !link.engine.supported(filename) {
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
            .or_insert_with(|| link.engine.member_name(used, &member.dir, stem, extension))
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
            // Keep the relative paths inside a model intact. Never publish only part of a model.
            let mut packages = HashSet::new();
            for relative in &paths {
                if !valid(relative) {
                    return Err(UNSAFE.into());
                }
                let companion = relative.to_ascii_lowercase().ends_with(".bin")
                    || relative.to_ascii_lowercase().ends_with(".mtl");
                if !companion
                    && (!link.engine.supported(relative)
                        || (link.engine == Engine::Unreal
                            && !packages.insert(unreal_package(relative))))
                {
                    self.push(display, State::Blocked, 0);
                    return Ok(false);
                }
            }
            for relative in paths {
                let source = resources.get(relative).ok_or(STALE)?;
                self.compare(
                    link,
                    format!("{name}/{relative}"),
                    Source::File(PathBuf::from(source)),
                )?;
            }
        } else {
            if !link.engine.supported(&name) {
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
        let mut used: HashSet<_> = self
            .names
            .values()
            .map(|s| {
                if self.engine == Engine::Unreal {
                    unreal_package(s)
                } else {
                    s.to_lowercase()
                }
            })
            .collect();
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
