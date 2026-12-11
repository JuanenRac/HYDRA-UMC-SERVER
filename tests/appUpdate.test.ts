// =============================================================================
// HYDRA-UMC-SERVER - Unit tests for the update of the Android apps from the server (src/apkInfo.ts, src/appUpdate.ts and the routes)
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The APKs are built here: a zip with a binary manifest and a signature block that names a certificate. Nothing is signed for real (the server does not verify
// the signature; Android does). Not proved here: a phone or a watch installing what it downloads.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import express from "express";
import { ApkError, readApk } from "../src/apkInfo";
import { AppUpdates, appUpdateSettings, RELEASE_APP_SIGNER_SHA256 } from "../src/appUpdate";
import { registerAppUpdateRoutes } from "../src/routes/appUpdateRoutes";

const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
const u64 = (v: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const sized = (data: Buffer) => Buffer.concat([u32(data.length), data]);
const chunk = (type: number, headerSize: number, rest: Buffer) => Buffer.concat([u16(type), u16(headerSize), u32(8 + rest.length), rest]);

interface Spec { packageName?: string; versionCode?: number; versionName?: string; watch?: boolean; certificate?: string; unsigned?: boolean; utf16?: boolean; deflate?: boolean }

function manifest(spec: Spec): Buffer {
  const names = ["versionCode", "versionName", "name"];
  const strings = [...names, "package", "manifest", "uses-feature", spec.packageName ?? "com.hydraumc.control", spec.versionName ?? "1.2.3", "android.hardware.type.watch"];
  const at = (text: string) => strings.indexOf(text);
  const encoded = strings.map((s) => (spec.utf16
    ? Buffer.concat([u16(s.length), Buffer.from(s, "utf16le"), u16(0)])
    : Buffer.concat([Buffer.from([s.length, Buffer.byteLength(s)]), Buffer.from(s, "utf8"), Buffer.from([0])])));
  let offset = 0;
  const offsets = encoded.map((e) => { const o = offset; offset += e.length; return u32(o); });
  let body = Buffer.concat(encoded);
  body = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4)]);
  const pool = chunk(0x0001, 28, Buffer.concat([u32(strings.length), u32(0), u32(spec.utf16 ? 0 : 0x100), u32(28 + 4 * strings.length), u32(0), ...offsets, body]));
  const resources = chunk(0x0180, 8, Buffer.concat([u32(0x0101021b), u32(0x0101021c), u32(0x01010003)]));
  const attribute = (name: string, type: number, data: number, raw = -1) => Buffer.concat([u32(0xffffffff), u32(at(name)), u32(raw), u16(8), Buffer.from([0, type]), u32(data)]);
  const element = (name: string, attributes: Buffer[]) => chunk(0x0102, 16, Buffer.concat([u32(1), u32(0xffffffff), u32(0xffffffff), u32(at(name)), u16(20), u16(20), u16(attributes.length), u16(0), u16(0), u16(0), ...attributes]));
  const end = (name: string) => chunk(0x0103, 16, Buffer.concat([u32(1), u32(0xffffffff), u32(0xffffffff), u32(at(name))]));
  const version = spec.versionName ?? "1.2.3";
  const packageName = spec.packageName ?? "com.hydraumc.control";
  const root = element("manifest", [attribute("versionCode", 0x10, spec.versionCode ?? 10), attribute("versionName", 0x03, at(version), at(version)), attribute("package", 0x03, at(packageName), at(packageName))]);
  const feature = spec.watch ? [element("uses-feature", [attribute("name", 0x03, at("android.hardware.type.watch"), at("android.hardware.type.watch"))]), end("uses-feature")] : [];
  const rest = Buffer.concat([pool, resources, root, ...feature, end("manifest")]);
  return Buffer.concat([u16(3), u16(8), u32(8 + rest.length), rest]);
}

function apk(spec: Spec = {}): Buffer {
  const name = Buffer.from("AndroidManifest.xml");
  const plain = manifest(spec);
  const data = spec.deflate ? zlib.deflateRawSync(plain) : plain;
  const method = spec.deflate ? 8 : 0;
  const local = Buffer.concat([u32(0x04034b50), u16(20), u16(0), u16(method), u32(0), u32(0), u32(data.length), u32(plain.length), u16(name.length), u16(0), name, data]);
  const certificate = Buffer.from(spec.certificate ?? "certificate of the releases");
  const signed = Buffer.concat([sized(Buffer.alloc(0)), sized(sized(certificate)), sized(Buffer.alloc(0))]);
  const signer = Buffer.concat([sized(signed), sized(Buffer.alloc(0)), sized(Buffer.alloc(0))]);
  const value = sized(sized(signer));
  const pair = Buffer.concat([u64(4 + value.length), u32(0x7109871a), value]);
  const size = pair.length + 24;
  const block = spec.unsigned ? Buffer.alloc(0) : Buffer.concat([u64(size), pair, u64(size), Buffer.from("APK Sig Block 42")]);
  const directory = Buffer.concat([u32(0x02014b50), u16(20), u16(20), u16(0), u16(method), u32(0), u32(0), u32(data.length), u32(plain.length), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(0), name]);
  const eocd = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(1), u16(1), u32(directory.length), u32(local.length + block.length), u16(0)]);
  return Buffer.concat([local, block, directory, eocd]);
}

const certificateSha = (text = "certificate of the releases") => crypto.createHash("sha256").update(text).digest("hex");

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-apps-"));
  return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("the package, the version, the watch feature and the certificate are read from the APK", () => {
  const { dir, done } = scratch();
  try {
    for (const spec of [{}, { utf16: true }, { deflate: true }, { watch: true, versionCode: 31, versionName: "0.3.8" }]) {
      const file = path.join(dir, "a.apk");
      fs.writeFileSync(file, apk(spec));
      assert.deepEqual(readApk(file), { packageName: "com.hydraumc.control", versionName: (spec as Spec).versionName ?? "1.2.3", versionCode: (spec as Spec).versionCode ?? 10, watch: (spec as Spec).watch === true, signerSha256: [certificateSha()] });
    }
  } finally { done(); }
});

test("a file that is not a signed APK is refused", () => {
  const { dir, done } = scratch();
  try {
    const good = apk();
    for (const bytes of [Buffer.alloc(0), Buffer.from("not a zip at all, but long enough to be looked at"), apk({ unsigned: true }), good.subarray(0, good.length - 10), apk({ versionCode: 0 })]) {
      const file = path.join(dir, "a.apk");
      fs.writeFileSync(file, bytes);
      assert.throws(() => readApk(file), ApkError);
    }
    // every cut and every changed byte ends in a result or in a refusal, never in another error
    for (let i = 0; i < good.length; i += 7) {
      const damaged = Buffer.from(good);
      damaged[i] ^= 0xff;
      const file = path.join(dir, "a.apk");
      fs.writeFileSync(file, damaged);
      try { readApk(file); } catch (error) { assert.ok(error instanceof ApkError, `byte ${i}: ${error}`); }
    }
  } finally { done(); }
});

test("the update of the apps is off by default and a list of certificates that cannot be read accepts none", () => {
  assert.equal(appUpdateSettings(undefined).enabled, false);
  for (const value of ["true", 1, null]) assert.equal(appUpdateSettings({ enabled: value }).enabled, false);
  assert.equal(appUpdateSettings({}).maxBytes, 200 * 1024 * 1024);
  assert.deepEqual(appUpdateSettings({}).signers, [RELEASE_APP_SIGNER_SHA256]);
  assert.equal(appUpdateSettings({}).signerPinned, true);
  assert.equal(appUpdateSettings({ signerSha256: [] }).signerPinned, false);
  assert.deepEqual(appUpdateSettings({ signerSha256: ["AA:".repeat(31) + "AA"] }).signers, ["aa".repeat(32)]);
  for (const broken of ["nonsense", ["nonsense"], 5]) {
    const settings = appUpdateSettings({ signerSha256: broken });
    assert.equal(settings.signerPinned, true);
    assert.deepEqual(settings.signers, []);
  }
});

interface Options { enabled?: boolean; maintenance?: boolean; role?: string; guard?: boolean; signers?: string[]; maxMb?: number; free?: number }

async function bench(options: Options = {}) {
  const { dir, done } = scratch();
  const bundleDir = path.join(dir, "bundle");
  fs.mkdirSync(bundleDir);
  const folder = path.join(dir, "app-updates");
  const audit: Array<Record<string, any>> = [];
  const settings = { enabled: options.enabled !== false, bundleDir, signerSha256: options.signers ?? [], maxMb: options.maxMb ?? 1 };
  const apps = new AppUpdates({ settings: () => appUpdateSettings(settings), folder: () => folder, free: () => options.free ?? 10 * 1024 ** 3 });
  const app = express();
  app.use(express.json());
  registerAppUpdateRoutes(app, {
    authenticate: (req: any, res: any, next: any) => (req.headers.authorization ? ((req.user = { id: "u1", username: "root", role: options.role ?? "admin" }), next()) : res.status(401).json({ error: "no" })),
    requireAdmin: (req: any, res: any, next: any) => (req.user.role === "admin" ? next() : res.status(403).json({ error: "no" })),
    applyEnabled: () => options.maintenance !== false, apps,
    guard: options.guard === false ? (_req, res) => res.status(403).json({ code: "REAUTH_REQUIRED" }) : undefined,
    audit: { record: (event) => audit.push(event as any) }, limiter: (_req, _res, next) => next(),
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (route: string, signedIn = true) => fetch(base + route, { headers: signedIn ? { authorization: "x" } : {} });
  const upload = (body: Buffer, type = "application/octet-stream") => fetch(`${base}/api/admin/app-updates/upload`, { method: "POST", headers: { authorization: "x", "content-type": type }, body });
  const remove = (name: string) => fetch(`${base}/api/admin/app-updates/${name}`, { method: "DELETE", headers: { authorization: "x" } });
  const close = async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); done(); };
  const leftovers = () => (fs.existsSync(folder) ? fs.readdirSync(folder).filter((n) => n.endsWith(".part")) : []);
  return { get, upload, remove, close, audit, folder, bundleDir, leftovers };
}

test("switched off, every route answers 404; managing also needs the maintenance switch", async () => {
  const off = await bench({ enabled: false });
  try {
    for (const route of ["/api/app-updates", "/api/app-updates/phone/apk", "/api/admin/app-updates"]) assert.equal((await off.get(route)).status, 404, route);
    assert.equal((await off.upload(apk())).status, 404);
    assert.equal((await off.remove("phone")).status, 404);
  } finally { await off.close(); }
  const looking = await bench({ maintenance: false });
  try {
    assert.equal((await looking.get("/api/app-updates")).status, 200);
    assert.equal((await looking.get("/api/admin/app-updates")).status, 404);
    assert.equal((await looking.upload(apk())).status, 404);
  } finally { await looking.close(); }
});

test("only an administrator with a recent sign-in uploads, and any account downloads", async () => {
  for (const [options, status] of [[{ role: "operator" }, 403], [{ guard: false }, 403]] as const) {
    const b = await bench(options);
    try {
      assert.equal((await b.upload(apk())).status, status);
      assert.equal((await b.remove("phone")).status, status);
      assert.deepEqual((await (await b.get("/api/app-updates")).json()).apps, []);
    } finally { await b.close(); }
  }
  const b = await bench({ role: "viewer" });
  try {
    assert.equal((await b.get("/api/app-updates", false)).status, 401);
    assert.equal((await b.get("/api/app-updates/phone/apk", false)).status, 401);
  } finally { await b.close(); }
});

test("an uploaded APK is listed as the app its manifest says and is downloaded byte for byte", async () => {
  const b = await bench();
  try {
    const phone = apk({ versionCode: 81, versionName: "0.8.1.2" });
    const watch = apk({ versionCode: 31, versionName: "0.3.8", watch: true });
    assert.equal((await b.upload(phone)).status, 200);
    const answer = await (await b.upload(watch)).json();
    assert.equal(answer.maxBytes, 1024 * 1024);
    assert.equal(answer.signerPinned, false);
    assert.deepEqual(answer.apps.map((a: any) => [a.app, a.versionName, a.versionCode, a.source]), [["phone", "0.8.1.2", 81, "upload"], ["watch", "0.3.8", 31, "upload"]]);
    assert.equal(answer.apps[0].sha256, crypto.createHash("sha256").update(phone).digest("hex"));
    assert.deepEqual(answer.apps[0].signerSha256, [certificateSha()]);
    const got = await b.get("/api/app-updates/watch/apk");
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "application/octet-stream");
    assert.ok(Buffer.from(await got.arrayBuffer()).equals(watch));
    assert.equal((await b.get("/api/app-updates/tablet/apk")).status, 404);
    assert.deepEqual(b.audit.map((e) => [e.type, e.outcome, e.detail.app]), [["app-update", "ok", "phone"], ["app-update", "ok", "watch"]]);
    assert.equal((await b.remove("phone")).status, 200);
    assert.equal((await b.remove("phone")).status, 409);
    assert.equal((await b.get("/api/app-updates/phone/apk")).status, 404);
  } finally { await b.close(); }
});

test("an upload that is not wanted leaves what was there and nothing half written", async () => {
  const b = await bench();
  try {
    assert.equal((await b.upload(apk({ versionCode: 10 }))).status, 200);
    const cases: Array<[Buffer, number, string]> = [
      [apk({ versionCode: 10 }), 409, "app_not_newer"],
      [apk({ versionCode: 9 }), 409, "app_not_newer"],
      [apk({ versionCode: 11, certificate: "somebody else" }), 422, "app_signer_changed"],
      [apk({ versionCode: 11, packageName: "com.other.app" }), 422, "app_other_package"],
      [apk({ versionCode: 11, unsigned: true }), 422, "app_bad_file"],
      [Buffer.from("this is not an apk, whatever its name says"), 422, "app_bad_file"],
      [Buffer.alloc(0), 400, "app_missing"],
      [Buffer.alloc(1024 * 1024 + 1), 413, "app_too_large"],
    ];
    for (const [body, status, code] of cases) {
      const response = await b.upload(body);
      assert.deepEqual([response.status, (await response.json()).code], [status, code]);
    }
    assert.equal((await b.upload(apk({ versionCode: 11 }), "text/plain")).status, 415);
    assert.deepEqual((await (await b.get("/api/app-updates")).json()).apps.map((a: any) => a.versionCode), [10]);
    assert.deepEqual(b.leftovers(), []);
  } finally { await b.close(); }
  const full = await bench({ free: 10 });
  try { assert.equal((await full.upload(apk())).status, 507); } finally { await full.close(); }
});

test("a list of accepted certificates refuses every other one", async () => {
  const b = await bench({ signers: [certificateSha()] });
  try {
    assert.deepEqual((await (await b.upload(apk({ certificate: "somebody else" }))).json()).code, "app_signer_not_allowed");
    fs.writeFileSync(path.join(b.bundleDir, "phone.apk"), apk({ certificate: "somebody else", versionCode: 99 }));
    assert.deepEqual((await (await b.get("/api/app-updates")).json()).apps, []);
    assert.equal((await b.upload(apk())).status, 200);
  } finally { await b.close(); }
});

test("an app brought by an update bundle is offered, the higher version wins and a wrong file is not offered", async () => {
  const b = await bench();
  try {
    fs.writeFileSync(path.join(b.bundleDir, "phone.apk"), apk({ versionCode: 20, versionName: "2.0.0" }));
    // a watch app under the name of the phone one is not offered as anything
    fs.writeFileSync(path.join(b.bundleDir, "watch.apk"), apk({ versionCode: 5 }));
    let apps = (await (await b.get("/api/app-updates")).json()).apps;
    assert.deepEqual(apps.map((a: any) => [a.app, a.versionCode, a.source]), [["phone", 20, "bundle"]]);
    assert.equal((await b.upload(apk({ versionCode: 19 }))).status, 409);
    assert.equal((await b.upload(apk({ versionCode: 21 }))).status, 200);
    apps = (await (await b.get("/api/app-updates")).json()).apps;
    assert.deepEqual(apps.map((a: any) => [a.versionCode, a.source]), [[21, "upload"]]);
    assert.equal((await b.remove("phone")).status, 200);
    apps = (await (await b.get("/api/app-updates")).json()).apps;
    assert.deepEqual(apps.map((a: any) => [a.versionCode, a.source]), [[20, "bundle"]]);
    assert.equal((await b.remove("phone")).status, 409);
  } finally { await b.close(); }
});
