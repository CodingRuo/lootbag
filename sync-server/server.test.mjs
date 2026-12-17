import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomBytes, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { hub } from "./server.mjs";

async function start(t) {
  const dir = await mkdtemp(join(tmpdir(), "lootbag-hub-"));
  const api = hub(dir);
  const srv = createServer(api.handler).listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    await new Promise(done => srv.close(done));
    api.close();
    await rm(dir, {recursive:true, force:true});
  });
  return {api, url: "http://127.0.0.1:" + srv.address().port};
}

test("single-use approval, digest, replay, stale revision, persistence and revocation", async t => {
  const {api,url}=await start(t);
  const keys=generateKeyPairSync("ed25519");
  const id=keys.publicKey.export({format:"der",type:"spki"}).subarray(-32).toString("hex");
  function request(method,path,body="",prior="",offset=0) {
    const time=Math.floor(Date.now()/1000)+offset;
    const digest=createHash("sha256").update(body).digest("hex");
    const nonce=randomBytes(16).toString("hex");
    const signature=sign(null,Buffer.from([method,path,time,nonce,digest,prior].join("\n")),keys.privateKey);
    const headers={"x-device":id,"x-time":String(time),"x-digest":digest,"x-nonce":nonce,"x-signature":signature.toString("hex")};
    if(prior)headers[prior==="*"?"if-none-match":"if-match"]=prior;
    return (sent=body)=>fetch(url+path,{method,headers,body:method==="GET"?undefined:sent});
  }
  const catalog="/v1/catalog";
  assert.equal((await request("GET",catalog)()).status,403);
  const code=api.invite();
  assert.equal((await request("POST","/v1/join",code)()).status,204);
  assert.equal((await request("POST","/v1/join",code)()).status,403);
  assert.equal((await request("GET",catalog,"","",-300)()).status,403);
  const first=request("PUT",catalog,"v1","*");
  assert.equal((await first("v2")).status,400);
  const created=await first();
  assert.equal(created.status,200);
  assert.equal((await first()).status,409);
  assert.equal((await request("PUT",catalog,"v2","*")()).status,412);
  assert.equal((await request("PUT",catalog,"v2",created.headers.get("etag"))()).status,200);
  assert.equal((await request("PUT",catalog,"v3",created.headers.get("etag"))()).status,412);
  assert.equal(await (await request("GET",catalog)()).text(),"v2");
  assert.equal((await request("PUT","/v1/blocks/"+"0".repeat(64),"wrong")()).status,400);
  api.revoke(api.members()[0].device);
  assert.equal((await request("GET",catalog)()).status,403);
});

test("two real Rust clients against a disposable hub", {skip:!process.env.LOOTBAG_INTEGRATION}, async t=>{
  const {api,url}=await start(t);
  const child=spawn("cargo",["test","--manifest-path","src-tauri/Cargo.toml","--lib","library::transfers::tests::live_two_devices","--","--ignored","--exact"],{
    cwd:new URL("../",import.meta.url), stdio:"inherit",
    env:{...process.env,LOOTBAG_TEST_HUB:url,LOOTBAG_TEST_S3:"",LOOTBAG_TEST_FIRST:api.invite(),LOOTBAG_TEST_SECOND:api.invite()},
  });
  const [code]=await once(child,"exit");
  assert.equal(code,0);
  assert.equal(api.members().length,2);
});
