// =============================================================================
// HYDRA-UMC-SERVER - Unit tests for the update from an uploaded bundle (src/updateBundle.ts and its routes)
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The root helper of HYDRA-UMC-OS is replaced by a double that takes the request and the file the way the real one does (the real one is proved on a simulated device in
// its own repository): evidence is `simulator`. Not proved here: a real upload to a CM5.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { AddressInfo } from "node:net";
import express from "express";
import { FLEET_SCHEMA, FLEET_UPLOAD_NAME, FleetUpdate, fleetSettings } from "../src/fleetUpdate";
import { BundleUploadError, bundleUploadSettings, receiveBundle } from "../src/updateBundle";
import { registerUpdateBundleRoutes } from "../src/routes/updateBundleRoutes";

const PLAN_ID = "a".repeat(32);
const NOW = Date.parse("2030-01-01T00:01:00Z");

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-bundle-"));
  return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const settingsOf = (patch: Record<string, unknown> = {}) => bundleUploadSettings({ enabled: true, ...patch });

const report = (extra: Record<string, unknown> = {}, downgrade = false) => ({
  schema: FLEET_SCHEMA, id: "1", mode: "plan", state: "planned", startedAt: "2030-01-01T00:00:00Z", updatedAt: "2030-01-01T00:00:00Z", error: "", stoppedAt: "", requireSignedTags: false,
  disk: { rootFreeMb: 5000, workspaceFreeMb: null }, helper: "root", planId: PLAN_ID, totpRequired: true, source: "bundle", bundle: { name: "spring", downgrade, rolledBack: null, detail: "" },
  services: [{ name: "datalake", kind: "svc", repo: "HYDRA-UMC-DATALAKE", installed: "0.2.6", latest: "v0.2.7", action: "update", reason: "", state: "waiting", step: "", detail: "", error: "", order: 0, log: [], downgrade, changes: ["More"] }],
  ...extra,
});

interface Options { downgrade?: boolean; refused?: string; silent?: boolean; enabled?: boolean; apply?: boolean; role?: string; helper?: boolean; maxMb?: number; free?: number; guard?: boolean }

/** The server routes with a helper that answers like the one of the device. */
async function bench(options: Options = {}) {
  const { dir, done } = scratch();
  const fleetConfig = fleetSettings({ helper: options.helper !== false }, dir);
  const folder = path.dirname(fleetConfig.stateFile);
  const requests: Array<Record<string, unknown>> = [];
  const seenUploads: string[] = [];
  const audit: Array<Record<string, any>> = [];
  const passwords: string[] = [];
  const fleet = new FleetUpdate({
    settings: () => fleetConfig, runnerPrefix: () => [], dataPath: dir, now: () => NOW, newId: () => "req1",
    sleep: async () => {
      if (options.silent || !fs.existsSync(fleetConfig.requestFile)) return;
      const request = JSON.parse(fs.readFileSync(fleetConfig.requestFile, "utf8"));
      requests.push(request);
      fs.rmSync(fleetConfig.requestFile);
      const upload = path.join(folder, FLEET_UPLOAD_NAME);
      seenUploads.push(fs.readFileSync(upload, "utf8"));
      fs.rmSync(upload);
      fs.writeFileSync(fleetConfig.stateFile, JSON.stringify(options.refused ? report({ error: options.refused, services: [], planId: "" }) : report({}, options.downgrade)));
      fs.writeFileSync(fleetConfig.answerFile, JSON.stringify({ id: request.id, command: request.command, exit: options.refused ? 3 : 0 }));
    },
  });
  const app = express();
  app.use(express.json());
  const pass = (_req: any, _res: any, next: any) => next();
  registerUpdateBundleRoutes(app, {
    authenticate: (req: any, res: any, next: any) => (req.headers.authorization ? ((req.user = { id: "u1", username: "root", role: options.role ?? "admin" }), next()) : res.status(401).json({ error: "no" })),
    requireAdmin: (req: any, res: any, next: any) => (req.user.role === "admin" ? next() : res.status(403).json({ error: "no" })),
    applyEnabled: () => options.apply !== false, settings: () => settingsOf({ enabled: options.enabled !== false, maxMb: options.maxMb ?? 1 }), folder: () => folder, fleet,
    checkPassword: async (_user, password) => { passwords.push(password); return password === "right horse"; },
    guard: options.guard === false ? (_req, res) => res.status(403).json({ code: "REAUTH_REQUIRED" }) : undefined,
    audit: { record: (event) => audit.push(event as any) }, free: () => options.free ?? 10 * 1024 ** 3, limiter: pass,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/update-bundle`;
  const upload = (body: string | Buffer, headers: Record<string, string> = {}) =>
    fetch(`${base}/upload`, { method: "POST", headers: { authorization: "x", "content-type": "application/octet-stream", ...headers }, body });
  const install = (body: Record<string, unknown>) =>
    fetch(`${base}/install`, { method: "POST", headers: { authorization: "x", "content-type": "application/json" }, body: JSON.stringify(body) });
  const close = async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); done(); };
  return { base, upload, install, close, requests, seenUploads, audit, passwords, folder, fleetConfig };
}

const leftovers = (folder: string) => fs.readdirSync(folder).filter((name) => name.startsWith(FLEET_UPLOAD_NAME));

test("the upload is off by default and its limits stay within bounds", () => {
  assert.equal(bundleUploadSettings(undefined).enabled, false);
  for (const value of ["true", 1, null]) assert.equal(bundleUploadSettings({ enabled: value }).enabled, false);
  assert.equal(bundleUploadSettings({}).maxBytes, 512 * 1024 * 1024);
  assert.equal(bundleUploadSettings({ maxMb: 999_999 }).maxBytes, 2048 * 1024 * 1024);
  assert.equal(bundleUploadSettings({ maxMb: 0 }).maxBytes, 1024 * 1024);
  assert.equal(bundleUploadSettings({ minFreeMb: -5 }).minFreeBytes, 100 * 1024 * 1024);
});

test("a file is stored whole or not at all: too large, empty, cut short or without room leaves nothing", async () => {
  const { dir, done } = scratch();
  try {
    const settings = { enabled: true, maxBytes: 10, minFreeBytes: 0 };
    const big = () => Readable.from([Buffer.alloc(6), Buffer.alloc(6)]);
    const refused = async (promise: Promise<number>, status: number) =>
      assert.rejects(promise, (e: unknown) => e instanceof BundleUploadError && e.status === status);
    await refused(receiveBundle(big(), { folder: dir, settings }), 413);
    await refused(receiveBundle(big(), { folder: dir, settings, announced: 11 }), 413);
    await refused(receiveBundle(Readable.from([]), { folder: dir, settings }), 400);
    await refused(receiveBundle(Readable.from([Buffer.alloc(3)]), { folder: dir, settings, announced: 5 }), 400);
    await refused(receiveBundle(Readable.from([Buffer.alloc(8)]), { folder: dir, settings, announced: 8, free: () => 15 }), 507);
    await refused(receiveBundle(Readable.from([Buffer.alloc(8)]), { folder: dir, settings, free: () => 15 }), 507);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(await receiveBundle(Readable.from([Buffer.from("12345")]), { folder: dir, settings, announced: 5 }), 5);
    assert.equal(fs.readFileSync(path.join(dir, FLEET_UPLOAD_NAME), "utf8"), "12345");
    assert.deepEqual(fs.readdirSync(dir), [FLEET_UPLOAD_NAME]);
  } finally { done(); }
});

test("switched off, without maintenance, signed out or not an administrator, nothing is received", async () => {
  for (const [options, status] of [[{ enabled: false }, 404], [{ apply: false }, 404], [{ role: "operator" }, 403]] as const) {
    const b = await bench(options);
    try {
      assert.equal((await b.upload("x")).status, status);
      assert.equal((await b.install({ confirm: true, planId: PLAN_ID })).status, status);
      assert.equal(b.requests.length, 0);
    } finally { await b.close(); }
  }
  const b = await bench();
  try {
    assert.equal((await fetch(`${b.base}/upload`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: "x" })).status, 401);
  } finally { await b.close(); }
});

test("an upload goes to the helper, answers versions and changes, installs nothing and is written to the audit log", async () => {
  const b = await bench();
  try {
    const answer = await b.upload("the bundle");
    assert.equal(answer.status, 200);
    const body = await answer.json() as any;
    assert.equal(body.report.bundle.name, "spring");
    assert.deepEqual(body.report.services[0].changes, ["More"]);
    assert.deepEqual(b.seenUploads, ["the bundle"]);
    assert.deepEqual(b.requests.map((r) => r.command), ["bundle-plan"]);
    assert.deepEqual(leftovers(b.folder), []);
    assert.equal(b.audit.at(-1)?.type, "update-bundle");
    assert.equal(b.audit.at(-1)?.outcome, "ok");
    const seen = await (await fetch(b.base, { headers: { authorization: "x" } })).json() as any;
    assert.equal(seen.report.planId, PLAN_ID);
    assert.equal(seen.maxBytes, 1024 * 1024);
  } finally { await b.close(); }
});

test("a file the helper refuses answers 422 with the reason and leaves nothing", async () => {
  const b = await bench({ refused: "bundle_signature_invalid" });
  try {
    const answer = await b.upload("not signed");
    assert.equal(answer.status, 422);
    assert.equal((await answer.json() as any).code, "bundle_signature_invalid");
    assert.deepEqual(leftovers(b.folder), []);
    assert.equal(b.audit.at(-1)?.outcome, "refused");
  } finally { await b.close(); }
});

test("too large, no room, the wrong type, no helper and a helper that does not answer are refused", async () => {
  const cases: Array<[Options, string | Buffer, Record<string, string>, number]> = [
    [{}, Buffer.alloc(1024 * 1024 + 1), {}, 413],
    [{ free: 1000 }, "x", {}, 507],
    [{}, "x", { "content-type": "text/plain" }, 415],
    [{ helper: false }, "x", {}, 409],
    [{ silent: true }, "x", {}, 502],
  ];
  for (const [options, body, headers, status] of cases) {
    const b = await bench(options);
    try {
      assert.equal((await b.upload(body, headers)).status, status, JSON.stringify(options));
      if (fs.existsSync(b.folder)) assert.deepEqual(leftovers(b.folder), []);
    } finally { await b.close(); }
  }
});

test("installing needs confirm, the identifier of what was seen and the proof of a recent sign-in", async () => {
  const b = await bench();
  try {
    assert.equal((await b.install({ confirm: true, planId: PLAN_ID })).status, 409, "nothing was uploaded");
    await b.upload("x");
    assert.equal((await b.install({ planId: PLAN_ID })).status, 400);
    assert.equal((await b.install({ confirm: true, planId: "b".repeat(32) })).status, 409);
    assert.equal((await b.install({ confirm: true, planId: PLAN_ID })).status, 400, "the one-time code is missing");
    assert.equal(fs.existsSync(b.fleetConfig.requestFile), false);
    const done = await b.install({ confirm: true, planId: PLAN_ID, code: "123456" });
    assert.equal(done.status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(b.fleetConfig.requestFile, "utf8")), { v: 1, id: "req1", command: "bundle-install", names: [], planId: PLAN_ID, code: "123456" });
    assert.equal(b.passwords.length, 0, "a newer version asks no second password");
    assert.equal(JSON.stringify(b.audit).includes("123456"), false);
  } finally { await b.close(); }
  const guarded = await bench({ guard: false });
  try {
    await guarded.upload("x");
    assert.equal((await guarded.install({ confirm: true, planId: PLAN_ID, code: "123456" })).status, 403);
    assert.equal(fs.existsSync(guarded.fleetConfig.requestFile), false);
  } finally { await guarded.close(); }
});

test("an older version asks the password of the administrator again, and it is never written down", async () => {
  const b = await bench({ downgrade: true });
  try {
    await b.upload("x");
    const without = await b.install({ confirm: true, planId: PLAN_ID, code: "123456" });
    assert.equal(without.status, 403);
    assert.equal((await without.json() as any).code, "PASSWORD_REQUIRED");
    const wrong = await b.install({ confirm: true, planId: PLAN_ID, code: "123456", password: "wrong pony" });
    assert.equal((await wrong.json() as any).code, "PASSWORD_WRONG");
    assert.equal(fs.existsSync(b.fleetConfig.requestFile), false);
    assert.equal((await b.install({ confirm: true, planId: PLAN_ID, code: "123456", password: "right horse" })).status, 200);
    const request = JSON.parse(fs.readFileSync(b.fleetConfig.requestFile, "utf8"));
    assert.equal(request.downgrade, true);
    assert.equal("password" in request, false);
    assert.equal(/wrong pony|right horse/.test(JSON.stringify(b.audit)), false);
  } finally { await b.close(); }
});

test("the look at an uploaded bundle never starts the update from GitHub", async () => {
  const { dir, done } = scratch();
  try {
    const settings = fleetSettings({ helper: true }, dir);
    fs.mkdirSync(path.dirname(settings.stateFile), { recursive: true });
    fs.writeFileSync(settings.stateFile, JSON.stringify(report()));
    const fleet = new FleetUpdate({ settings: () => settings, runnerPrefix: () => [], dataPath: dir, now: () => NOW });
    await assert.rejects(fleet.apply(undefined, { code: "123456" }), /uploaded package/);
    assert.equal(fs.existsSync(settings.requestFile), false);
  } finally { done(); }
});
