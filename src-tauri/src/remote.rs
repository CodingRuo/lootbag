use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signer, SigningKey};
use reqwest::{
    blocking::{Client, Response},
    redirect::Policy,
    Method, Url,
};
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle};
use std::io::Read;

pub(super) struct Remote {
    client: Client,
    bucket: Option<(Bucket, Credentials)>,
    hub: Option<Url>,
    key: SigningKey,
    pub target: String,
}

fn endpoint(input: &str) -> Result<Url> {
    let url = Url::parse(input).map_err(|_| "Ungültige Serveradresse")?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    if !(url.scheme() == "https" || (local && url.scheme() == "http"))
        || url.path() != "/"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "HTTPS-Adresse ohne Pfad oder Anmeldedaten erforderlich (HTTP nur auf localhost)"
                .into(),
        );
    }
    Ok(url)
}

pub(super) fn device(key: &[u8; 32]) -> String {
    digest(SigningKey::from_bytes(key).verifying_key().as_bytes())[..20].to_string()
}

impl Remote {
    pub fn new(cfg: &Settings, keys: &Keys) -> Result<Self> {
        let hub = (!cfg.hub.is_empty())
            .then(|| endpoint(&cfg.hub))
            .transpose()?;
        let (bucket, target) = if cfg.s3 {
            if keys.access.is_empty()
                || keys.secret.is_empty()
                || cfg.bucket.is_empty()
                || cfg.region.is_empty()
                || !cfg
                    .bucket
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-".contains(&c))
                || cfg.bucket.starts_with('.')
            {
                return Err("Bucket, Region und S3-Zugangsdaten prüfen".into());
            }
            let url = endpoint(&cfg.endpoint)?;
            let target = digest(format!("{url}{}", cfg.bucket).as_bytes());
            let style = if cfg.virtual_host {
                UrlStyle::VirtualHost
            } else {
                UrlStyle::Path
            };
            let bucket = Bucket::new(url, style, cfg.bucket.clone(), cfg.region.clone())
                .map_err(|_| "S3-Endpunkt ungültig")?;
            (
                Some((bucket, Credentials::new(&keys.access, &keys.secret))),
                target,
            )
        } else {
            if hub.is_none() {
                return Err("Bitte S3 oder einen Sync-Server einrichten".into());
            }
            (None, "hub".into())
        };
        let client = Client::builder()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|_| "HTTPS nicht verfügbar")?;
        Ok(Self {
            client,
            bucket,
            hub,
            key: SigningKey::from_bytes(&keys.device),
            target,
        })
    }

    fn send(
        &self,
        method: Method,
        name: &str,
        data: Vec<u8>,
        prior: Option<&str>,
    ) -> Result<Response> {
        let use_hub =
            self.hub.is_some() && (self.bucket.is_none() || name == "catalog" || name == "join");
        let mut req = if use_hub {
            let path = format!("/v1/{name}");
            let url = self
                .hub
                .as_ref()
                .unwrap()
                .join(&path)
                .map_err(|_| "Sync-Adresse ungültig")?;
            let time = seconds();
            let nonce = hex::encode(random::<16>()?);
            let hash = digest(&data);
            let msg = format!(
                "{method}\n{path}\n{time}\n{nonce}\n{hash}\n{}",
                prior.unwrap_or("")
            );
            let signature = self.key.sign(msg.as_bytes());
            self.client
                .request(method.clone(), url)
                .header("x-device", hex::encode(self.key.verifying_key().as_bytes()))
                .header("x-time", time)
                .header("x-nonce", nonce)
                .header("x-digest", hash)
                .header("x-signature", hex::encode(signature.to_bytes()))
        } else {
            let (bucket, cred) = self.bucket.as_ref().ok_or("Kein Speicher eingerichtet")?;
            let object = format!("lootbag/v1/{name}");
            let ttl = Duration::from_secs(300);
            let url = match method {
                Method::PUT => {
                    let mut put = bucket.put_object(Some(cred), &object);
                    let checksum = STANDARD.encode(Sha256::digest(&data));
                    put.headers_mut()
                        .insert("x-amz-checksum-sha256", checksum.clone());
                    if let Some(tag) = prior {
                        put.headers_mut().insert(condition(tag), tag);
                    }
                    return check(
                        self.client
                            .put(put.sign(ttl))
                            .header("x-amz-checksum-sha256", checksum),
                        method,
                        data,
                        prior,
                    );
                }
                Method::HEAD => bucket.head_object(Some(cred), &object).sign(ttl),
                _ => bucket.get_object(Some(cred), &object).sign(ttl),
            };
            self.client.request(method.clone(), url)
        };
        if let Some(tag) = prior {
            req = req.header(condition(tag), tag);
        }
        check(req, method, data, None)
    }

    pub fn join(&self, code: &str) -> Result<()> {
        if self.hub.is_none() || code.len() != 48 || !code.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("Einladung ungültig".into());
        }
        let res = self.send(Method::POST, "join", code.as_bytes().to_vec(), None)?;
        if !res.status().is_success() {
            return Err("Einladung abgelehnt".into());
        }
        Ok(())
    }

    pub fn probe(&self) -> Result<()> {
        // This deterministic test block never contains user data. Check both
        // permissions even if catalog requests go to a separate hub.
        let bytes = b"lootbag/v1".to_vec();
        let hash = digest(&bytes);
        self.put(&hash, bytes)?;
        self.get(&hash)?;
        Ok(())
    }

    pub fn head(&self) -> Result<Option<String>> {
        let r = self.send(Method::HEAD, "catalog", vec![], None)?;
        if r.status() == 404 {
            Ok(None)
        } else {
            Ok(Some(etag(&r)?))
        }
    }

    pub fn catalog(&self) -> Result<(String, Vec<u8>)> {
        let r = self.send(Method::GET, "catalog", vec![], None)?;
        Ok((etag(&r)?, read(r, MAX_CATALOG)?))
    }

    pub fn publish(&self, data: Vec<u8>, prior: Option<&str>) -> Result<String> {
        if data.len() > MAX_CATALOG {
            return Err("Katalog zu groß für den Sync-Server".into());
        }
        let res = self.send(Method::PUT, "catalog", data, Some(prior.unwrap_or("*")))?;
        etag(&res)
    }
    pub fn put(&self, hash: &str, bytes: Vec<u8>) -> Result<()> {
        let r = self.send(Method::PUT, &format!("blocks/{hash}"), bytes, None)?;
        if !r.status().is_success() {
            return Err("Speicher nicht gefunden".into());
        }
        Ok(())
    }
    pub fn get(&self, hash: &str) -> Result<Vec<u8>> {
        if !valid_hash(hash) {
            return Err("Ungültige Block-ID".into());
        }
        let bytes = read(
            self.send(Method::GET, &format!("blocks/{hash}"), vec![], None)?,
            CHUNK,
        )?;
        if digest(&bytes) != hash {
            return Err("Prüfsumme des Downloads stimmt nicht".into());
        }
        Ok(bytes)
    }
}

fn condition(etag: &str) -> &'static str {
    if etag == "*" {
        "if-none-match"
    } else {
        "if-match"
    }
}

fn check(
    mut req: reqwest::blocking::RequestBuilder,
    method: Method,
    data: Vec<u8>,
    prior: Option<&str>,
) -> Result<Response> {
    if let Some(tag) = prior {
        req = req.header(condition(tag), tag);
    }
    if matches!(method, Method::PUT | Method::POST) {
        req = req.body(data);
    }
    // Never propagate request URLs (a signed S3 URL grants temporary access).
    let res = req
        .send()
        .map_err(|_| "Verbindung fehlgeschlagen. Netzwerk und Zertifikat prüfen.")?;
    match res.status().as_u16() {
        200..=299 => Ok(res),
        404 if matches!(method, Method::GET | Method::HEAD) => Ok(res),
        401 | 403 => Err("Zugriff abgelehnt. Einladung, Rechte und Gerätezeit prüfen.".into()),
        409 | 412 => {
            Err("Der entfernte Stand wurde geändert. Erneuter Abgleich erforderlich.".into())
        }
        status => Err(format!("Speicher antwortet mit HTTP {status}")),
    }
}
fn etag(r: &Response) -> Result<String> {
    let tag = r
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .ok_or("Katalogversion fehlt")?;
    if tag.len() > 160 || !tag.starts_with('"') || !tag.ends_with('"') {
        return Err("Ungültige Katalogversion".into());
    }
    Ok(tag.to_owned())
}
fn read(r: Response, max: usize) -> Result<Vec<u8>> {
    if !r.status().is_success() {
        return Err("Datei im Speicher nicht gefunden".into());
    }
    let mut buf = vec![];
    r.take(max as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|_| "Download unterbrochen")?;
    if buf.len() > max {
        return Err("Download über Größenlimit".into());
    }
    Ok(buf)
}
