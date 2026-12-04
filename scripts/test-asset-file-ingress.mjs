import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AssetFileIngress,
  CHATGPT_FILE_ROOT_ID,
  createAssetFileLookup,
  downloadHttpsFile,
  validateAssetFileDownloadUrl,
} from "../dist/services/assets/fileIngress.js";
import { assetHash } from "../dist/services/assets/windowsAssetFiles.js";
import { ExternalRootSchema } from "../dist/services/externalRootsService.js";

const png = Buffer.from([
  0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,
  0x00,0x00,0x00,0x0d,0x49,0x48,0x44,0x52,
]);
const allowedHosts = ["files.example.test"];

test("file ingress rejects non-HTTPS and private literal URLs before download", async () => {
  for (const url of [
    "http://files.example.test/input.png",
    "https://127.0.0.1/input.png",
    "https://10.1.2.3/input.png",
    "https://localhost/input.png",
    "https://[::1]/input.png",
  ]) {
    assert.throws(() => validateAssetFileDownloadUrl(url, allowedHosts));
  }
  assert.throws(() =>
    validateAssetFileDownloadUrl(
      "https://attacker.example/input.png",
      allowedHosts,
    ),
  );
  assert.equal(
    validateAssetFileDownloadUrl(
      "https://files.example.test/input.png",
      allowedHosts,
    ).hostname,
    "files.example.test",
  );
});
test("a refused host file explains its reason and host to the caller, never the URL", async () => {
  Object.assign(process.env, { NODE_ENV: "test", OBSIDIAN_API_KEY: process.env.OBSIDIAN_API_KEY ?? "fixture-not-a-secret" });
  const { publicMcpToolErrorPayload } = await import("../dist/utils/internal/errorHandler.js");
  let downloads = 0;
  const ingress = new AssetFileIngress(true, allowedHosts, async () => {
    downloads++;
    return { bytes: png, contentType: "image/png" };
  });
  const refusal = await ingress
    .materialize({
      download_url: "https://Files.Other-Host.test/file-SECRET/path?sig=PRIVATE",
      file_id: "file_12345678",
      mime_type: "image/webp",
    })
    .then(() => assert.fail("a host outside the allowlist must be refused"), (error) => error);
  assert.equal(downloads, 0);
  const payload = publicMcpToolErrorPayload(refusal, {
    operation: "asset_import_plan",
    toolName: "asset_import_plan",
    params: {},
  });
  assert.equal(payload.error.code, "FORBIDDEN");
  assert.equal(payload.error.details.reasonCode, "asset_file_host_not_allowed");
  assert.equal(payload.error.details.refusedHost, "files.other-host.test");
  assert.match(payload.error.message, /MCP_ASSET_CHATGPT_FILE_HOSTS/u);
  assert.doesNotMatch(JSON.stringify(payload), /SECRET|PRIVATE|sig=/u);
});
test("disabled file ingress fails before downloader invocation", async () => {
  let downloads = 0;
  const ingress = new AssetFileIngress(false, allowedHosts, async () => {
    downloads++;
    return { bytes: png, contentType: "image/png" };
  });
  await assert.rejects(
    ingress.materialize({
      download_url: "https://files.example.test/input.png",
      file_id: "file_12345678",
      mime_type: "image/png",
      file_name: "input.png",
    }),
  );
  assert.equal(downloads, 0);
});

test("file ingress rejects a non-image host mime hint", async () => {
  let downloads = 0;
  const ingress = new AssetFileIngress(true, allowedHosts, async () => {
    downloads++;
    return { bytes: png, contentType: "image/png" };
  });
  await assert.rejects(
    ingress.materialize({
      download_url: "https://files.example.test/input.png",
      file_id: "file_12345678",
      mime_type: "text/plain",
      file_name: "input.png",
    }),
  );
  assert.equal(downloads, 0);
});
test("file ingress materializes one bounded host file as a durable synthetic source", async () => {
  let downloads = 0;
  const ingress = new AssetFileIngress(true, allowedHosts, async (url) => {
    downloads++;
    assert.equal(url.origin, "https://files.example.test");
    return { bytes: png, contentType: "image/png" };
  });
  const result = await ingress.materialize({
    download_url: "https://files.example.test/input.png?token=PRIVATE",
    file_id: "file_12345678",
    mime_type: "image/png",
    file_name: "input.png",
  });
  assert.equal(downloads, 1);
  assert.deepEqual(result.source, {
    rootId: CHATGPT_FILE_ROOT_ID,
    relativePath: "file_12345678",
    sha256: assetHash(png),
  });
  const policy = await result.provider.authorize(result.source);
  assert.match(policy, /^[a-f0-9]{64}$/u);
  assert.deepEqual(await result.provider.read(result.source), png);
  assert.equal(
    await result.provider.authorize({ ...result.source }),
    policy,
  );
  await assert.rejects(
    result.provider.read({ ...result.source, relativePath: "file_changed" }),
  );
});
test("stored ChatGPT file references remain authorizable for apply without re-downloading", async () => {
  const ingress = new AssetFileIngress(true, allowedHosts, async () => ({
    bytes: png,
    contentType: "image/png",
  }));
  const result = await ingress.materialize({
    download_url: "https://files.example.test/input.png",
    file_id: "file_abcdefgh",
    mime_type: "image/png",
  });
  assert.equal(ingress.isReference(result.source), true);
  const originalPolicy=ingress.authorizeReference(result.source);
  assert.match(originalPolicy, /^[a-f0-9]{64}$/u);
  const reconfigured = new AssetFileIngress(
    true,
    ["other-files.example.test"],
    async () => ({ bytes: png }),
  );
  assert.notEqual(
    reconfigured.authorizeReference(result.source),
    originalPolicy,
    "changing the approved host policy must invalidate the sealed source policy digest",
  );

  const disabled = new AssetFileIngress(false, allowedHosts, async () => ({
    bytes: png,
  }));
  assert.throws(() => disabled.authorizeReference(result.source));
});

test("synthetic ChatGPT identity cannot collide with configured ExternalRoot ids", () => {
  const legacyLike = ExternalRootSchema.safeParse({
    id: "chatgpt.file",
    path: process.cwd(),
    capabilities: ["visible", "readable"],
  });
  assert.equal(legacyLike.success, true);
  const reserved = ExternalRootSchema.safeParse({
    id: CHATGPT_FILE_ROOT_ID,
    path: process.cwd(),
    capabilities: ["visible", "readable"],
  });
  assert.equal(reserved.success, false);
});

test("custom HTTPS lookup honors Node all=true shape and validates every address", async () => {
  const lookup=createAssetFileLookup((_hostname,_options,callback)=>callback(null,[
    {address:"93.184.216.34",family:4},
    {address:"2606:4700:4700::1111",family:6},
  ]));
  const all=await new Promise((resolve,reject)=>lookup(
    "files.example.test",
    {all:true},
    (error,address)=>{
      if(error)reject(error);else resolve(address);
    },
  ));
  assert.ok(Array.isArray(all));
  assert.deepEqual(all,[
    {address:"93.184.216.34",family:4},
    {address:"2606:4700:4700::1111",family:6},
  ]);

  const one=await new Promise((resolve,reject)=>lookup(
    "files.example.test",
    {all:false},
    (error,address,family)=>{
      if(error)reject(error);else resolve({address,family});
    },
  ));
  assert.deepEqual(one,{address:"93.184.216.34",family:4});

  for(const blockedAddress of ["127.0.0.1","10.0.0.1","100.64.0.1","169.254.1.1","192.168.1.1","192.0.2.1","198.18.0.1","198.51.100.1","203.0.113.1","224.0.0.1","::1","fc00::1","fe80::1","fec0::1","::ffff:127.0.0.1","::ffff:7f00:1","2001:db8::1"]) {
   const blocked=createAssetFileLookup((_hostname,_options,callback)=>callback(null,[
    {address:"93.184.216.34",family:4},
    {address:blockedAddress,family:blockedAddress.includes(":")?6:4},
   ]));
   await assert.rejects(new Promise((resolve,reject)=>blocked(
    "files.example.test",
    {all:true},
    (error,address)=>{
      if(error)reject(error);else resolve(address);
    },
   )));
  }
});


test("host download has a wall-clock deadline even while the response remains active", async (t) => {
  const { default: axios } = await import("axios");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  t.mock.method(axios, "request", async (options) => {
    signal = options.signal;
    return await new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    });
  });
  const pending = downloadHttpsFile(new URL("https://files.example.test/input.png"));
  const rejected = assert.rejects(pending, (error) => error.details?.reason === "asset_file_download_failed");
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(14_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  await rejected;
});


test("host file IDs are bounded opaque identities across materialize and replay", async () => {
  const { AssetFileParamSchema } = await import("../dist/services/assets/assetImportContract.js");
  const ingress = new AssetFileIngress(true, allowedHosts, async () => ({ bytes: png }));
  for (const file_id of ["file-abc123", "file_12345678", "opaque:id/123", "x"]) {
    const file = { download_url: "https://files.example.test/input.png", file_id };
    assert.equal(AssetFileParamSchema.safeParse(file).success, true);
    const result = await ingress.materialize(file);
    assert.equal(result.source.relativePath, file_id);
    assert.match(await ingress.authorizeReference(result.source), /^[a-f0-9]{64}$/u);
  }
  for (const file_id of ["", "x".repeat(246), "file\nabc", "file\u0000abc"]) {
    const file = { download_url: "https://files.example.test/input.png", file_id };
    assert.equal(AssetFileParamSchema.safeParse(file).success, false);
    await assert.rejects(ingress.materialize(file));
  }
});
