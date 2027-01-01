// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import rateLimit from "express-rate-limit";
import { bodyErrorHandler, bodyRateLimitOptions, makeBodyParser, settingsPayloadProblem } from "../src/requestBody.ts";
import { registerSettingsRoutes } from "../src/routes/settings.ts";
import { registerCameraRoutes } from "../src/routes/cameraRoutes.ts";
import { registerWorksRoutes } from "../src/routes/worksRoutes.ts";

const tree = { controllers: [{ id: "c1", robots: [] }] };
const asAdmin = (req: any, _res: any, next: any) => { req.user = { id: "a", username: "boss", role: "admin" }; next(); };
const signedIn = (req: any, res: any, next: any) => (req.headers.authorization ? asAdmin(req, res, next) : res.status(401).json({ error: "Access denied: No token provided" }));

async function serve(app: express.Express, run: (url: string) => Promise<void>): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("only a non-empty object with a list of controllers can replace the settings tree", () => {
  assert.equal(settingsPayloadProblem(tree), null);
  assert.equal(settingsPayloadProblem({ serverName: "cell" }), null);
  assert.equal(settingsPayloadProblem({ serverName: "cell" }, { controllers: [] }), null);
  assert.notEqual(settingsPayloadProblem({ serverName: "cell" }, { controllers: [{ id: 1 }] }), null);
  for (const bad of [undefined, null, "text", 7, [], [tree], {}, { controllers: "all" }, { controllers: [null] }, { controllers: [[]] }]) {
    assert.notEqual(settingsPayloadProblem(bad), null, JSON.stringify(bad) ?? "undefined");
  }
});

test("POST /api/settings without a JSON body answers 400 and writes nothing", async () => {
  const written: unknown[] = [];
  const app = express();
  app.use(rateLimit(bodyRateLimitOptions()));
  app.use(makeBodyParser(signedIn));
  registerSettingsRoutes(app, { authenticate: signedIn, requireAdmin: asAdmin, loadFullSettingsFromDisk: () => tree, applySettingsUpdate: async (payload: unknown) => { written.push(payload); } });
  await serve(app, async (url) => {
    const auth = { authorization: "Bearer x" };
    for (const request of [
      { headers: auth },
      { headers: { ...auth, "content-type": "text/plain" }, body: JSON.stringify(tree) },
      { headers: { ...auth, "content-type": "application/json" }, body: "{}" },
      { headers: { ...auth, "content-type": "application/json" }, body: "[]" },
    ]) {
      const answer = await fetch(`${url}/api/settings`, { method: "POST", ...request });
      assert.equal(answer.status, 400, JSON.stringify(request));
    }
    assert.equal(written.length, 0);
    const good = await fetch(`${url}/api/settings`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(tree) });
    assert.equal(good.status, 200);
    assert.deepEqual(written, [tree]);
  });
});

test("a large body is read from a signed-in caller only, and an unreadable body answers JSON without internals", async () => {
  const sizes: number[] = [];
  const app = express();
  app.use(rateLimit(bodyRateLimitOptions()));
  app.use(makeBodyParser(signedIn, { small: "1kb", large: "8kb" }));
  app.use(bodyErrorHandler);
  app.all(["/api/settings", "/api/other"], (req, res) => { sizes.push(JSON.stringify(req.body ?? null).length); res.json({ ok: true }); });
  await serve(app, async (url) => {
    const json = { "content-type": "application/json" };
    const auth = { ...json, authorization: "Bearer x" };
    const big = JSON.stringify({ text: "x".repeat(4000) });
    const post = (route: string, headers: Record<string, string>, body: string) => fetch(`${url}${route}`, { method: "POST", headers, body });
    assert.equal((await post("/api/settings", json, big)).status, 401);
    assert.equal(sizes.length, 0, "nothing reached the route");
    assert.equal((await post("/api/settings", auth, big)).status, 200);
    assert.equal((await post("/api/other", auth, big)).status, 413);
    const broken = await post("/api/other", json, "{nope");
    assert.equal(broken.status, 400);
    assert.deepEqual(await broken.json(), { error: "invalid request body" });
  });
});

test("POST /api/upload-work does not let a work replace the listing of its folder", async () => {
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-works-"));
  const app = express();
  app.use(express.json());
  registerWorksRoutes(app, { authenticate: asAdmin, requireAdmin: asAdmin, infoAccess: asAdmin, dataPath, getSettings: () => tree });
  try {
    await serve(app, async (url) => {
      const save = (body: unknown) => fetch(`${url}/api/upload-work`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal((await save({ folderPath: "WORKS/r1", fileName: "a.json", content: [1] })).status, 200);
      assert.equal((await save({ folderPath: "WORKS/r1", fileName: "Index.JSON", content: {} })).status, 403);
      assert.equal((await save({ folderPath: "WORKS/r1", fileName: "b.json" })).status, 400);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataPath, "WORKS", "r1", "index.json"), "utf-8")), ["a.json"]);
    });
  } finally {
    fs.rmSync(dataPath, { recursive: true, force: true });
  }
});

test("the media routes serve and delete only a file of the folder of that camera", async () => {
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-media-"));
  const app = express();
  app.use(express.json());
  const { resolveWithinDataDir } = registerWorksRoutes(app, { authenticate: asAdmin, requireAdmin: asAdmin, infoAccess: asAdmin, dataPath, getSettings: () => tree });
  registerCameraRoutes(app, { authenticate: asAdmin, requireAdmin: asAdmin, mediaAccess: asAdmin, issueMediaTicket: () => ({ ticket: "t", expiresInSeconds: 1 }), dataPath, resolveWithinDataDir, cameraProcesses: new Map() });
  const kept = path.join(dataPath, "users.json");
  fs.writeFileSync(kept, "[]");
  fs.mkdirSync(path.join(dataPath, "camera-media", "1", "snapshots"), { recursive: true });
  fs.writeFileSync(path.join(dataPath, "camera-media", "1", "snapshots", "a.jpg"), "jpeg");
  try {
    await serve(app, async (url) => {
      const media = (name: string, method = "GET") => fetch(`${url}/api/camera/media/1/snapshots/${encodeURIComponent(name)}`, { method });
      assert.equal(await (await media("a.jpg")).text(), "jpeg");
      assert.equal((await media(kept)).status, 404);
      assert.equal((await media(kept, "DELETE")).status, 404);
      assert.ok(fs.existsSync(kept), "a file outside the media folder stays");
      assert.equal((await media("a.jpg", "DELETE")).status, 200);
    });
  } finally {
    fs.rmSync(dataPath, { recursive: true, force: true });
  }
});

test("the routes of large bodies have a budget per address, and the other routes do not", async () => {
  const app = express();
  app.use(rateLimit(bodyRateLimitOptions(() => ({ enabled: true, apiMax: 3, apiWindowMs: 60_000 }))));
  app.use(makeBodyParser(signedIn));
  app.use(bodyErrorHandler);
  app.all(["/api/settings", "/api/other"], (_req, res) => { res.json({ ok: true }); });
  await serve(app, async (url) => {
    const headers = { "content-type": "application/json", authorization: "Bearer x" };
    const post = (route: string) => fetch(`${url}${route}`, { method: "POST", headers, body: "{}" });
    const answers: number[] = [];
    for (let i = 0; i < 5; i++) answers.push((await post("/api/settings")).status);
    assert.deepEqual(answers, [200, 200, 200, 429, 429]);
    const refused = await post("/api/settings");
    assert.equal(refused.status, 429);
    assert.equal(((await refused.json()) as { error: string }).error.startsWith("Too many requests"), true);
    for (let i = 0; i < 5; i++) assert.equal((await post("/api/other")).status, 200, "a small route is not counted");
  });
});

test("the budget of the large bodies is off with the other limits", async () => {
  const app = express();
  app.use(rateLimit(bodyRateLimitOptions(() => ({ enabled: false, apiMax: 1, apiWindowMs: 60_000 }))));
  app.use(makeBodyParser(signedIn));
  app.all("/api/settings", (_req, res) => { res.json({ ok: true }); });
  await serve(app, async (url) => {
    const headers = { "content-type": "application/json", authorization: "Bearer x" };
    for (let i = 0; i < 4; i++) assert.equal((await fetch(`${url}/api/settings`, { method: "POST", headers, body: "{}" })).status, 200);
  });
});
