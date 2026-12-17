use super::{AppHandle, Result};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::ipc::Channel;

static INSTALLING: AtomicBool = AtomicBool::new(false);

pub(super) fn installing() -> bool {
    INSTALLING.load(Ordering::Acquire)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    current: String,
    available: Option<String>,
    downloaded: bool,
    installed: bool,
}

#[derive(serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Action {
    Status,
    Check,
    Download,
    Install,
}

#[tauri::command]
pub(super) async fn app_update(
    app: AppHandle,
    action: Action,
    version: Option<String>,
    progress: Channel<u8>,
) -> Result<Option<Status>> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        if cfg!(debug_assertions)
            || !std::env::current_exe().is_ok_and(|path| path.ends_with("Contents/MacOS/lootbag"))
        {
            return Ok(None);
        }
        super::background(move || mac::run(app, action, version, progress).map(Some)).await
    }
    #[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
    {
        let _ = (app, action, version, progress);
        Ok(None)
    }
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
mod mac {
    use super::*;
    use reqwest::blocking::Client;
    use std::{io::Read, sync::Mutex, time::Duration};
    use tauri_plugin_updater::{Update, UpdaterExt};

    struct Pending {
        release: Update,
        bytes: Option<Vec<u8>>,
        installed: bool,
    }

    // One app instance owns the verified download, even if the user switches libraries.
    static PENDING: Mutex<Option<Pending>> = Mutex::new(None);

    fn fetch(url: &str, limit: usize, progress: Option<&Channel<u8>>) -> Result<Vec<u8>> {
        let mut response = Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(if progress.is_some() {
                300
            } else {
                15
            }))
            .build()
            .map_err(|_| "network")?
            .get(url)
            .send()
            .map_err(|_| "network")?;
        if response.status() != reqwest::StatusCode::OK {
            return Err("network".into());
        }
        let total = response.content_length().unwrap_or(0);
        if total > limit as u64 {
            return Err("invalid".into());
        }
        let mut bytes = Vec::new();
        let mut buf = [0; 65536];
        let mut last = 0;
        loop {
            let count = response.read(&mut buf).map_err(|_| "network")?;
            if count == 0 {
                break;
            }
            if bytes.len() + count > limit {
                return Err("invalid".into());
            }
            bytes.extend_from_slice(&buf[..count]);
            if let Some(channel) = progress.filter(|_| total > 0) {
                let percent = (bytes.len() as u64 * 100 / total).min(100) as u8;
                if percent > last {
                    let _ = channel.send(percent);
                    last = percent;
                }
            }
        }
        Ok(bytes)
    }

    fn validate_url(endpoint: &str, version: &str, url: &str) -> Result<()> {
        let base = endpoint.strip_suffix("/latest.json").ok_or("invalid")?;
        if url != format!("{base}/Lootbag-{version}-aarch64.app.tar.gz") {
            return Err("invalid".into());
        }
        Ok(())
    }

    fn check(app: &AppHandle) -> Result<Option<Pending>> {
        let endpoint = app.config().plugins.0["updater"]["endpoints"][0]
            .as_str()
            .ok_or("invalid")?;
        let manifest = fetch(endpoint, 64 * 1024, None)?;
        let updater = app.updater().map_err(|_| "invalid")?;
        // Tauri selects the platform and enforces a newer, signature-bound version.
        let Some(release) = updater
            .restore_update(serde_json::from_slice(&manifest).map_err(|_| "invalid")?)
            .map_err(|_| "invalid")?
        else {
            return Ok(None);
        };
        validate_url(endpoint, &release.version, release.download_url.as_str())?;
        Ok(Some(Pending {
            release,
            bytes: None,
            installed: false,
        }))
    }

    pub(super) fn run(
        app: AppHandle,
        action: Action,
        version: Option<String>,
        progress: Channel<u8>,
    ) -> Result<Status> {
        let mut state = PENDING.try_lock().map_err(|_| "busy")?;
        let pending = state.as_ref();
        match action {
            Action::Status => {}
            Action::Check if pending.is_some_and(|p| p.installed || p.bytes.is_some()) => {}
            Action::Check => *state = check(&app)?,
            Action::Download | Action::Install => {
                let p = state
                    .as_mut()
                    .filter(|p| !p.installed && Some(&p.release.version) == version.as_ref())
                    .ok_or("stale")?;
                if p.bytes.is_none() {
                    let bytes = fetch(
                        p.release.download_url.as_str(),
                        128 * 1024 * 1024,
                        Some(&progress),
                    )?;
                    p.release.verify(&bytes).map_err(|_| "signature")?;
                    p.bytes = Some(bytes);
                }
                if action == Action::Install {
                    let bytes = p.bytes.as_deref().ok_or("stale")?;
                    INSTALLING.store(true, Ordering::Release);
                    let result = p.release.install(bytes);
                    INSTALLING.store(false, Ordering::Release);
                    result.map_err(|_| "install")?;
                    p.installed = true;
                    p.bytes = None;
                }
            }
        }
        Ok(Status {
            current: app.package_info().version.to_string(),
            available: state.as_ref().map(|p| p.release.version.clone()),
            downloaded: state.as_ref().is_some_and(|p| p.bytes.is_some()),
            installed: state.as_ref().is_some_and(|p| p.installed),
        })
    }

    #[test]
    fn download_stays_on_the_configured_origin_and_matches_the_announced_version() {
        let feed = "https://updates.example/latest.json";
        let file = "https://updates.example/Lootbag-0.5.0-aarch64.app.tar.gz";
        assert!(validate_url(feed, "0.5.0", file).is_ok());
        assert!(validate_url(feed, "0.6.0", file).is_err());
        assert!(validate_url(feed, "0.5.0", &file.replace("example", "example.org")).is_err());
        assert!(validate_url(feed, "0.5.0", &format!("{file}?extra")).is_err());
    }
}
