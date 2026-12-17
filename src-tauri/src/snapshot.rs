use super::*;
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{params_from_iter, types::ValueRef, Connection, TransactionBehavior};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::io::Read;

pub(super) type Files = BTreeMap<String, FileRecord>;
type Rows = BTreeMap<String, Vec<Value>>;

// Only portable user data crosses the boundary. No SQL, credentials, machine paths,
// file identities, derived indexes or external references in the wire format.
const TABLES: &[(&str, &str, usize, &str)] = &[
    ("packages", "id,name,relative_path", 1, "id IN managed"),
    (
        "assets",
        "id,package_id,name,original_folder",
        1,
        "package_id IN managed",
    ),
    (
        "asset_files",
        "id,asset_id,original_filename,relative_path,format,size_bytes",
        1,
        "asset_id IN owned",
    ),
    ("folders", "id,name,parent_id", 1, "1"),
    (
        "folder_assets",
        "folder_id,asset_id,file_id,role",
        2,
        "asset_id IN owned",
    ),
    ("asset_tags", "asset_id,tag", 2, "asset_id IN owned"),
    ("package_tags", "package_id,tag", 2, "package_id IN managed"),
    (
        "package_info",
        "package_id,store,url,license,author,purchased,version,notes",
        1,
        "package_id IN managed",
    ),
    ("saved_searches", "id,name,query_json,created", 1, "1"),
    (
        "trash",
        "id,package_id,file_id,deleted_at",
        1,
        "package_id IN managed OR file_id IN (SELECT id FROM asset_files WHERE asset_id IN owned)",
    ),
];

#[derive(Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Snapshot {
    pub target: String,
    tables: BTreeMap<String, Rows>,
    pub files: Files,
}

fn row_key(row: &[Value], n: usize) -> String {
    Value::Array(row[..n].to_vec()).to_string()
}

fn gather(db: &Connection) -> Result<BTreeMap<String, Rows>> {
    let mut result = BTreeMap::new();
    for &(table, columns, key, filter) in TABLES {
        let sql=format!("WITH managed AS (SELECT id FROM packages WHERE id NOT IN (SELECT package_id FROM external_sources)),
          owned AS (SELECT id FROM assets WHERE package_id IN managed)
          SELECT {columns} FROM {table} WHERE {filter}");
        let mut stmt = db.prepare(&sql).map_err(sql_error)?;
        let n = stmt.column_count();
        let mut rows = stmt.query([]).map_err(sql_error)?;
        let mut map = Rows::new();
        while let Some(row) = rows.next().map_err(sql_error)? {
            let mut cells = Vec::with_capacity(n);
            for i in 0..n {
                cells.push(match row.get_ref(i).map_err(sql_error)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(x) => Value::from(x),
                    ValueRef::Text(s) => {
                        Value::from(std::str::from_utf8(s).map_err(|_| "Ungültiger Katalogtext")?)
                    }
                    _ => return Err("Unerwarteter Katalogwert".into()),
                });
            }
            map.insert(row_key(&cells, key), cells);
        }
        result.insert(table.to_owned(), map);
    }
    Ok(result)
}

fn merge_map<T: Clone + Eq>(
    base: &BTreeMap<String, T>,
    local: &BTreeMap<String, T>,
    remote: &BTreeMap<String, T>,
    name: &str,
    choose: impl Fn(&str, &T, &T) -> Option<bool>,
) -> Result<BTreeMap<String, T>> {
    let mut out = local.clone();
    for key in base.keys().chain(remote.keys()) {
        let old = base.get(key);
        let theirs = remote.get(key);
        let ours = local.get(key);
        if theirs == old || theirs == ours {
            continue;
        }
        if ours != old {
            match ours.zip(theirs).and_then(|(a, b)| choose(key, a, b)) {
                Some(true) => continue,
                Some(false) => (),
                None => {
                    return Err(format!(
                        "Konflikt in {name}. Beide Stände bleiben erhalten."
                    ))
                }
            }
        }
        if let Some(row) = theirs {
            out.insert(key.clone(), row.clone());
        } else {
            out.remove(key);
        }
    }
    Ok(out)
}

impl Snapshot {
    pub fn collect(lib: &mut Library, target: &str) -> Result<Self> {
        let tx = lib.connection.transaction().map_err(sql_error)?;
        let tables = gather(&tx)?;
        tx.commit().map_err(sql_error)?;
        Ok(Self {
            target: target.into(),
            tables,
            files: Files::new(),
        })
    }
    pub fn packages(&self) -> impl Iterator<Item = &str> {
        self.tables
            .get("packages")
            .into_iter()
            .flat_map(|m| m.values())
            .filter_map(|row| row[2].as_str())
    }
    pub fn same_tables(&self, other: &Self) -> bool {
        self.tables == other.tables
    }
    pub fn has_data(&self) -> bool {
        self.tables.values().any(|rows| !rows.is_empty())
    }
    pub fn tracked(&self) -> HashSet<&str> {
        self.tables
            .get("asset_files")
            .into_iter()
            .flat_map(|m| m.values())
            .filter_map(|r| r[3].as_str())
            .collect()
    }
    pub fn encode(&self) -> Result<Vec<u8>> {
        let raw = serde_json::to_vec(self).map_err(|_| "Katalog kann nicht geschrieben werden")?;
        let mut zip = GzEncoder::new(vec![], Compression::fast());
        if raw.len() as u64 > MAX_RAW {
            return Err("Katalog überschreitet das Größenlimit".into());
        }
        std::io::Write::write_all(&mut zip, &raw).map_err(io_error)?;
        zip.finish().map_err(io_error)
    }
    pub fn decode(bytes: &[u8], target: &str) -> Result<Self> {
        let mut raw = vec![];
        GzDecoder::new(bytes)
            .take(MAX_RAW + 1)
            .read_to_end(&mut raw)
            .map_err(io_error)?;
        if raw.len() as u64 > MAX_RAW {
            return Err("Katalog zu groß".into());
        }
        let snapshot: Self =
            serde_json::from_slice(&raw).map_err(|_| "Ungültiger Cloud-Katalog")?;
        if snapshot.target != target {
            return Err("Der Server verwendet einen anderen Dateispeicher.".into());
        }
        snapshot.validate()?;
        Ok(snapshot)
    }
    pub fn merge(&self, base: &Self, remote: &Self, job: Option<&Job>) -> Result<Self> {
        let mut result = self.clone();
        let empty = Rows::new();
        for &(name, _, _, _) in TABLES {
            result.tables.insert(
                name.into(),
                merge_map(
                    base.tables.get(name).unwrap_or(&empty),
                    &self.tables[name],
                    &remote.tables[name],
                    name,
                    |key, a, b| {
                        let job = job?;
                        let label = match name {
                            "assets" => "Asset",
                            "package_info" => "Paketinformationen",
                            "folders" => "Projektordner",
                            "folder_assets" => "Projektzuordnung",
                            "saved_searches" => "Gespeicherte Suche",
                            _ => return None,
                        };
                        // Decisions apply only to these exact two records.
                        let id = digest(&serde_json::to_vec(&(name, key, a, b)).ok()?);
                        if let Some(value) = job.choices.lock().unwrap().get(&id).copied() {
                            return Some(value);
                        }
                        let describe = |values: &[Value]| {
                            values
                                .iter()
                                .skip(1)
                                .filter(|v| !v.is_null())
                                .map(|v| {
                                    v.as_str()
                                        .map(str::to_owned)
                                        .unwrap_or_else(|| v.to_string())
                                })
                                .collect::<Vec<_>>()
                                .join(" · ")
                        };
                        job.state().conflict = Some(Conflict {
                            id,
                            local: describe(a),
                            remote: describe(b),
                            label: label.into(),
                        });
                        None
                    },
                )?,
            );
        }
        result.files = merge_map(
            &base.files,
            &self.files,
            &remote.files,
            "Dateien",
            |_, _, _| None,
        )?;
        result.validate()?;
        Ok(result)
    }

    pub fn validate(&self) -> Result<()> {
        let bad = "Ungültige oder unvollständige Bibliothek";
        if self.tables.len() != TABLES.len() {
            return Err(bad.into());
        }
        for &(name, cols, n, _) in TABLES {
            let count = cols.split(',').count();
            for (key, row) in self.tables.get(name).ok_or(bad)? {
                if row.len() != count
                    || key != &row_key(row, n)
                    || !row[0].as_i64().is_some_and(|x| x > 0 && x < 1 << 53)
                    || row
                        .iter()
                        .any(|v| !(v.is_string() || v.is_null() || v.is_i64()))
                {
                    return Err(bad.into());
                }
            }
        }
        let packages: HashSet<_> = self.packages().collect();
        if packages.len() != self.tables["packages"].len()
            || packages
                .iter()
                .any(|path| !safe_path(path) || path.split('/').count() != 2)
        {
            return Err(bad.into());
        }
        let mut unique = HashSet::new();
        for (path, file) in &self.files {
            if !safe_path(path)
                || !packages.contains(
                    path.split('/')
                        .take(2)
                        .collect::<Vec<_>>()
                        .join("/")
                        .as_str(),
                )
                || path.split('/').count() < 3
                || !unique.insert(path.to_lowercase())
                || file.chunks.len() as u64 != file.size.div_ceil(CHUNK as u64)
                || file.chunks.iter().any(|c| !valid_hash(c))
            {
                return Err(bad.into());
            }
        }
        for row in self.tables["asset_files"].values() {
            let a = self.tables["assets"]
                .get(&row_key(&row[1..], 1))
                .ok_or(bad)?;
            let p = self.tables["packages"]
                .get(&row_key(&a[1..], 1))
                .ok_or(bad)?;
            let path = row[3].as_str().ok_or(bad)?;
            // An asset can be opened in its OS default application. Apply the
            // same format allowlist to remote rows as to a native import.
            let format = crate::library::assets::candidate_format(Path::new(path)).ok_or(bad)?;
            if !path.starts_with(&format!("{}/", p[2].as_str().ok_or(bad)?))
                || self.files.get(path).map(|f| f.size) != Some(row[5].as_u64().ok_or(bad)?)
                || path.rsplit('/').next() != row[2].as_str()
                || row[4].as_str() != Some(format)
            {
                return Err(bad.into());
            }
        }
        for row in self.tables["folders"].values() {
            let name = row[1].as_str().ok_or(bad)?;
            if name.is_empty()
                || name.contains(['/', '\\', ':'])
                || name.chars().any(char::is_control)
                || name.chars().count() > 256
                || matches!(name, "." | "..")
            {
                return Err(bad.into());
            }
            let mut parent = &row[2];
            let mut depth = 0;
            while !parent.is_null() {
                depth += 1;
                if depth > 256 {
                    return Err(bad.into());
                }
                parent = &self.tables["folders"]
                    .get(&row_key(std::slice::from_ref(parent), 1))
                    .ok_or(bad)?[2];
            }
        }
        Ok(())
    }

    // Only the delta is applied. SQLite enforces the local schema and all references.
    pub fn apply(&self, lib: &mut Library, before: &Self) -> Result<bool> {
        if self.tables == before.tables {
            return Ok(false);
        }
        self.validate()?;
        let tx = lib
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_error)?;
        if gather(&tx)? != before.tables {
            return Err("Lokale Änderungen werden beim nächsten Abgleich berücksichtigt.".into());
        }
        tx.execute_batch("PRAGMA defer_foreign_keys=ON")
            .map_err(sql_error)?;
        for &(name, cols, n, _) in TABLES.iter().rev() {
            let where_sql = cols
                .split(',')
                .take(n)
                .map(|k| format!("{k}=?"))
                .collect::<Vec<_>>()
                .join(" AND ");
            let mut del = tx
                .prepare(&format!("DELETE FROM {name} WHERE {where_sql}"))
                .map_err(sql_error)?;
            for (key, row) in &before.tables[name] {
                if !self.tables[name].contains_key(key) {
                    del.execute(params_from_iter(row.iter().take(n).map(sql_value)))
                        .map_err(sql_error)?;
                }
            }
        }
        for &(name, cols, n, _) in TABLES {
            let names = cols.split(',').collect::<Vec<_>>();
            let marks = vec!["?"; names.len()].join(",");
            let source = if name == "packages" {
                (",source_path", ",'Sync'")
            } else {
                ("", "")
            };
            let mut add = tx
                .prepare(&format!(
                    "INSERT INTO {name}({cols}{}) VALUES ({marks}{})",
                    source.0, source.1
                ))
                .map_err(sql_error)?;
            let sets = names
                .iter()
                .map(|k| format!("{k}=?"))
                .collect::<Vec<_>>()
                .join(",");
            let filter = names[..n]
                .iter()
                .map(|k| format!("{k}=?"))
                .collect::<Vec<_>>()
                .join(" AND ");
            let mut edit = tx
                .prepare(&format!("UPDATE {name} SET {sets} WHERE {filter}"))
                .map_err(sql_error)?;
            for (key, row) in &self.tables[name] {
                match before.tables[name].get(key) {
                    Some(old) if old == row => (),
                    Some(_) => {
                        edit.execute(params_from_iter(
                            row.iter().chain(row.iter().take(n)).map(sql_value),
                        ))
                        .map_err(sql_error)?;
                    }
                    None => {
                        add.execute(params_from_iter(row.iter().map(sql_value)))
                            .map_err(sql_error)?;
                    }
                }
            }
        }
        if gather(&tx)? != self.tables {
            return Err("Konflikt mit lokalen Daten. Abgleich gestoppt.".into());
        }
        tx.commit().map_err(sql_error)?;
        Ok(true)
    }
}
const MAX_RAW: u64 = 256 * 1024 * 1024;
fn sql_value(v: &Value) -> rusqlite::types::Value {
    if let Some(x) = v.as_i64() {
        x.into()
    } else if let Some(s) = v.as_str() {
        s.to_owned().into()
    } else {
        rusqlite::types::Value::Null
    }
}
