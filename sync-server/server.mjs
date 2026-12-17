import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTLS } from "node:https";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const sha = data => createHash("sha256").update(data).digest("hex");
const random = () => randomBytes(24).toString("hex");
const fingerprint = id => sha(Buffer.from(id, "hex")).slice(0, 20);
const publicKey = /^[a-f0-9]{64}$/;
const ttl = 120;
const maxManifest = 64 * 1024 * 1024;
const now = () => Math.floor(Date.now() / 1000);

export function hub(dir) {
  mkdirSync(resolve(dir, "blocks"), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(dir, "hub.sqlite"));
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;' +
    'CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, joined INTEGER);' +
    'CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, expires INTEGER);' +
    'CREATE TABLE IF NOT EXISTS used (nonce TEXT PRIMARY KEY, expires INTEGER);' +
    'CREATE TABLE IF NOT EXISTS catalog (id INTEGER PRIMARY KEY, etag TEXT, body BLOB);');
  const allowed = id => !!db.prepare("SELECT 1 FROM devices WHERE id=?").get(id);
  function invite() {
    const code = random();
    db.prepare("DELETE FROM invites WHERE expires<?").run(now());
    db.prepare("INSERT INTO invites VALUES (?,?)").run(sha(code), now()+600);
    return code;
  }
  const members = () => db.prepare("SELECT * FROM devices").all().map(row => ({ device: fingerprint(row.id), joined: new Date(row.joined*1000).toISOString() }));
  function revoke(name) {
    const row = db.prepare("SELECT id FROM devices").all().find(row => fingerprint(row.id) === name);
    if (!row) throw Error("Unknown device");
    db.prepare("DELETE FROM devices WHERE id=?").run(row.id);
  }

  let pending = 0;
  async function handle(req, res) {
    const { method, url, headers: h } = req;
    const end = (status, data) => { res.writeHead(status); res.end(data); };
    res.setHeader("Cache-Control", "no-store");
    if (method === "GET" && url === "/health") return end(200, "ok");
    if (pending >= 24) return end(503);
    const block = /^\/v1\/blocks\/([0-9a-f]{64})$/.exec(url)?.[1];
    const join = url === "/v1/join" && method === "POST";
    if (!join && (!(block || url === "/v1/catalog") || !["PUT","GET","HEAD"].includes(method))) return end(404);

    const id = h["x-device"], time = h["x-time"], nonce = h["x-nonce"], hash = h["x-digest"];
    const prior = h["if-match"] || h["if-none-match"] || "";
    if (!publicKey.test(id) || !publicKey.test(hash) || !/^[0-9]{10}$/.test(time) ||
        Math.abs(now()-Number(time)) > ttl || !/^[0-9a-f]{32}$/.test(nonce) ||
        !/^[0-9a-f]{128}$/.test(h["x-signature"]) || (!join && !allowed(id))) return end(403);
    const key = createPublicKey({ format: "der", type: "spki", key: Buffer.from("302a300506032b6570032100"+id, "hex") });
    const text = [method,url,time,nonce,hash,prior].join("\n");
    if (!verify(null, Buffer.from(text), key, Buffer.from(h["x-signature"],"hex"))) return end(403);
    const length = Number(h["content-length"] ?? 0);
    if (!Number.isSafeInteger(length) || length < 0 || h["transfer-encoding"] ||
        length > (join ? 128 : block ? 16*1024*1024 : maxManifest)) return end(413);
    if (method === "GET" || method === "HEAD") {
      if (length || hash !== sha("")) return end(400);
      if (block) {
        const path = resolve(dir, "blocks", block);
        if (!existsSync(path)) return end(404);
        res.setHeader("Content-Length", statSync(path).size);
        if (method === "HEAD") return end(200);
        return pipeline(createReadStream(path), res);
      }
      const row = db.prepare(method === "HEAD" ? "SELECT etag FROM catalog WHERE id=1" : "SELECT * FROM catalog WHERE id=1").get();
      if (!row) return end(404);
      res.setHeader("ETag", row.etag);
      return end(200, row.body);
    }
    pending++;
    try {
      const parts = [];
      for await (const part of req) parts.push(part);
      const data = Buffer.concat(parts);
      if (data.length !== length || sha(data) !== hash || (block && hash !== block)) return end(400);
      if (Math.abs(now()-Number(time)) > ttl || (!join && !allowed(id))) return end(403);
      db.prepare("DELETE FROM used WHERE expires<?").run(now());
      if (!db.prepare("INSERT OR IGNORE INTO used VALUES (?,?)").run(nonce,now()+2*ttl).changes) return end(409);
      if (join) {
        db.exec("BEGIN IMMEDIATE");
        try {
          if (!db.prepare("DELETE FROM invites WHERE hash=? AND expires>=?").run(hash,now()).changes) {
            db.exec("ROLLBACK");
            return end(403);
          }
          db.prepare("INSERT OR IGNORE INTO devices VALUES (?,?)").run(id,now());
          db.exec("COMMIT");
        } catch (e) { db.exec("ROLLBACK"); throw e; }
        return end(204);
      }
      if (block) {
        const path = resolve(dir, "blocks", block);
        if (!existsSync(path)) {
          const tmp = path + "." + random();
          const file = await open(tmp, "wx", 0o600);
          try {
            try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
            await rename(tmp, path);
          } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
        }
        return end(204);
      }
      const etag = '"' + hash + '"';
      const changed = h["if-none-match"] === "*" && !h["if-match"]
        ? db.prepare("INSERT OR IGNORE INTO catalog VALUES (1,?,?)").run(etag,data)
        : db.prepare("UPDATE catalog SET etag=?,body=? WHERE id=1 AND etag=?").run(etag,data,prior);
      if (!changed.changes) return end(412);
      res.setHeader("ETag", etag);
      end(200);
    } finally { pending--; }
  }
  return { invite, members, revoke, close: () => db.close(), handler: (req,res) => {
    handle(req,res).catch(() => {
      if (!res.headersSent) { res.writeHead(500); res.end(); } else res.destroy();
    });
  }};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const api = hub(process.env.LOOTBAG_DATA || "./data");
  const [, , command = "serve", name] = process.argv;
  if (command === "invite") process.stdout.write(api.invite()+"\n");
  else if (command === "devices") console.table(api.members());
  else if (command === "revoke") api.revoke(name);
  else if (command === "serve") {
    const { TLS_CERT, TLS_KEY, HOST = "127.0.0.1", PORT = "7465" } = process.env;
    if (!TLS_CERT && HOST !== "127.0.0.1" && process.env.LOOPBACK_PROXY !== "1") throw Error("Set up TLS or a loopback proxy");
    const srv = TLS_CERT || TLS_KEY ? createTLS({cert:readFileSync(TLS_CERT),key:readFileSync(TLS_KEY),minVersion:"TLSv1.2"},api.handler) : createServer(api.handler);
    srv.maxConnections = 128;
    srv.requestTimeout = 120000;
    srv.listen(Number(PORT), HOST);
  } else throw Error("Expected serve, invite, devices or revoke");
}
