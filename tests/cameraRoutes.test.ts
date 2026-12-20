// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import express from "express";
import { DEFAULT_RECORDING_LIMITS, type RecordingLimits } from "../src/recordingLimits.ts";
import { registerCameraRoutes } from "../src/routes/cameraRoutes.ts";
import { cameraStreamPort } from "../src/serverPolicy.ts";

// Camera 8 is the one these tests serve from a local stand-in of the streamer (port 8107); camera 7 has nothing behind it.
const LIVE = 8;
const SILENT = 7;
const BOUNDARY = "hydraumcframe";

const asAdmin = (req: any, _res: any, next: any) => { req.user = { id: "a", username: "boss", role: "admin" }; next(); };
const open = (_req: any, _res: any, next: any) => next();

let dataDir = "";
let limits: RecordingLimits = { ...DEFAULT_RECORDING_LIMITS };
let upstreamMode: "frames" | "error" = "frames";
let upstream: http.Server;
let api: http.Server;
let base = "";

function frame(text: string): Buffer {
  const body = Buffer.from(text);
  return Buffer.concat([Buffer.from(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${body.length}\r\n\r\n`), body, Buffer.from("\r\n")]);
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camera-routes-"));
  upstream = http.createServer((req, res) => {
    if (req.url !== "/stream") { res.writeHead(404).end(); return; }
    if (upstreamMode === "error") { res.writeHead(500).end(); return; }
    res.writeHead(200, { "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}` });
    const timer = setInterval(() => { res.write(frame("JPEG")); }, 15);
    res.write(frame("JPEG"));
    res.on("close", () => clearInterval(timer));
  });
  await new Promise<void>((resolve) => upstream.listen(cameraStreamPort(LIVE), "127.0.0.1", resolve));

  const app = express();
  app.use(express.json());
  registerCameraRoutes(app, {
    authenticate: asAdmin,
    requireAdmin: asAdmin,
    mediaAccess: open,
    issueMediaTicket: (username) => ({ ticket: `t-${username}`, expiresInSeconds: 60 }),
    dataPath: dataDir,
    resolveWithinDataDir: (...segments) => {
      const target = path.resolve(dataDir, ...segments);
      return target.startsWith(dataDir) ? target : null;
    },
    cameraProcesses: new Map([["1", { status: "running", lastError: null, port: 8100 }], ["2", { status: "failed", lastError: "no device", port: 8101 }]]),
    recordingLimits: () => limits,
  });
  api = http.createServer(app);
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

after(() => {
  api.closeAllConnections();
  api.close();
  upstream.closeAllConnections();
  upstream.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(base + url, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* a body that is not JSON */ }
  return { status: response.status, json };
}

test("the ticket for a picture names the signed-in account", async () => {
  const { status, json } = await call("POST", "/api/camera/ticket");
  assert.equal(status, 200);
  assert.deepEqual(json, { ticket: "t-boss", expiresInSeconds: 60 });
});

test("a camera id that is not between 1 and the maximum is refused by every camera route", async () => {
  for (const [method, url] of [
    ["GET", "/api/camera/0/stream"],
    ["GET", "/api/camera/abc/stream"],
    ["POST", "/api/camera/0/snapshot"],
    ["POST", "/api/camera/99/recording/start"],
    ["POST", "/api/camera/x/recording/stop"],
    ["POST", "/api/camera/0/ptz"],
  ]) {
    const { status, json } = await call(method, url, method === "GET" ? undefined : {});
    assert.equal(status, 400, `${method} ${url}`);
    assert.match(json.error, /camera id must be an integer/);
  }
});

test("a camera with no local stream answers 503 on the picture, the photo and the recording", async () => {
  for (const [method, url] of [
    ["GET", `/api/camera/${SILENT}/stream`],
    ["POST", `/api/camera/${SILENT}/snapshot`],
    ["POST", `/api/camera/${SILENT}/recording/start`],
  ]) {
    const { status, json } = await call(method, url);
    assert.equal(status, 503, `${method} ${url}`);
    assert.match(json.error, /No camera stream running locally/);
  }
  assert.equal((await call("POST", `/api/camera/${SILENT}/recording/stop`)).status, 404);
});

test("a stream that answers with an error is a 502 for the picture", async () => {
  upstreamMode = "error";
  try {
    const { status } = await call("GET", `/api/camera/${LIVE}/stream`);
    assert.equal(status, 502);
    assert.equal((await call("POST", `/api/camera/${LIVE}/snapshot`)).status, 503);
  } finally {
    upstreamMode = "frames";
  }
});

test("the live picture is the multipart stream of the camera, passed on", async () => {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/camera/${LIVE}/stream`, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /multipart\/x-mixed-replace/);
  assert.equal(response.headers.get("pragma"), "no-cache");
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.ok(first.value && first.value.length > 0);
  assert.match(Buffer.from(first.value).toString("latin1"), /JPEG/);
  controller.abort();
  await reader.cancel().catch(() => {});
});

test("a photo is saved, listed, served and deleted, and a name that leaves the folder is not found", async () => {
  const shot = await call("POST", `/api/camera/${LIVE}/snapshot`);
  assert.equal(shot.status, 200);
  assert.equal(shot.json.success, true);
  assert.equal(shot.json.sizeBytes, 4);
  const filename: string = shot.json.filename;
  assert.ok(fs.existsSync(path.join(dataDir, "camera-media", String(LIVE), "snapshots", filename)));

  const listed = await call("GET", "/api/camera/media");
  assert.equal(listed.status, 200);
  const item = listed.json.items.find((entry: any) => entry.filename === filename);
  assert.equal(item.cameraId, LIVE);
  assert.equal(item.kind, "snapshots");
  assert.equal(item.recording, false);

  const served = await fetch(`${base}/api/camera/media/${LIVE}/snapshots/${filename}`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/jpeg");
  assert.equal(await served.text(), "JPEG");

  assert.equal((await call("GET", `/api/camera/media/0/snapshots/${filename}`)).status, 400);
  assert.equal((await call("GET", `/api/camera/media/${LIVE}/documents/${filename}`)).status, 400);
  assert.equal((await call("GET", `/api/camera/media/${LIVE}/snapshots/missing.jpg`)).status, 404);
  assert.equal((await call("GET", `/api/camera/media/${LIVE}/snapshots/.hidden`)).status, 404);
  assert.equal((await call("GET", `/api/camera/media/${LIVE}/snapshots/..%2F..%2Fsecret`)).status, 404);
  assert.equal((await call("DELETE", `/api/camera/media/${LIVE}/documents/${filename}`)).status, 400);
  assert.equal((await call("DELETE", `/api/camera/media/${LIVE}/snapshots/missing.jpg`)).status, 404);

  const gone = await call("DELETE", `/api/camera/media/${LIVE}/snapshots/${filename}`);
  assert.deepEqual(gone.json, { success: true, cameraId: LIVE, kind: "snapshots", filename });
  assert.equal((await call("DELETE", `/api/camera/media/${LIVE}/snapshots/${filename}`)).status, 404);
});

test("a recording is started once, stopped with its frame count, served as a multipart body and deleted with its metadata", async () => {
  const started = await call("POST", `/api/camera/${LIVE}/recording/start`);
  assert.equal(started.status, 200);
  assert.equal(started.json.success, true);
  const filename: string = started.json.filename;
  assert.equal((await call("POST", `/api/camera/${LIVE}/recording/start`)).status, 409);

  // while it runs the recording says so and cannot be deleted
  await new Promise((resolve) => setTimeout(resolve, 120));
  const during = await call("GET", "/api/camera/media");
  assert.equal(during.json.items.find((entry: any) => entry.filename === filename).recording, true);
  assert.equal((await call("DELETE", `/api/camera/media/${LIVE}/recordings/${filename}`)).status, 409);

  const stopped = await call("POST", `/api/camera/${LIVE}/recording/stop`);
  assert.equal(stopped.status, 200);
  assert.equal(stopped.json.filename, filename);
  assert.equal((await call("POST", `/api/camera/${LIVE}/recording/stop`)).status, 404);

  const after = await call("GET", "/api/camera/media");
  const item = after.json.items.find((entry: any) => entry.filename === filename);
  assert.equal(item.recording, false);
  assert.ok(item.frameCount >= 1, JSON.stringify(item));
  assert.ok(item.durationMs >= 0);
  const names = after.json.items.map((entry: any) => entry.filename);
  assert.ok(!names.some((name: string) => name.endsWith(".json")), "the metadata file is not an item of its own");

  const served = await fetch(`${base}/api/camera/media/${LIVE}/recordings/${filename}`);
  assert.equal(served.status, 200);
  assert.match(served.headers.get("content-type") ?? "", new RegExp(`boundary=${BOUNDARY}`));
  assert.match(await served.text(), /JPEG/);

  const sidecar = path.join(dataDir, "camera-media", String(LIVE), "recordings", `${filename}.json`);
  assert.ok(fs.existsSync(sidecar));
  assert.equal((await call("DELETE", `/api/camera/media/${LIVE}/recordings/${filename}`)).status, 200);
  assert.ok(!fs.existsSync(sidecar));
});

test("a recording that reaches its limit ends by itself with its metadata, and a full quota refuses a new one", async () => {
  limits = { enabled: true, maxSeconds: 600, maxBytes: 200, quotaBytes: 5_000_000_000 };
  const started = await call("POST", `/api/camera/${LIVE}/recording/start`);
  assert.equal(started.status, 200);
  const filename: string = started.json.filename;
  const dir = path.join(dataDir, "camera-media", String(LIVE), "recordings");
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(path.join(dir, `${filename}.json`)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fs.existsSync(path.join(dir, `${filename}.json`)), "the metadata is written when the limit stops the recording");
  assert.equal((await call("POST", `/api/camera/${LIVE}/recording/stop`)).status, 404);

  limits = { enabled: true, maxSeconds: 600, maxBytes: 500_000_000, quotaBytes: 1 };
  const full = await call("POST", `/api/camera/${LIVE}/recording/start`);
  assert.equal(full.status, 507);
  assert.equal(full.json.code, "RECORDING_QUOTA");
  limits = { ...DEFAULT_RECORDING_LIMITS };
});

test("the status of the capture processes is listed by camera", async () => {
  const { status, json } = await call("GET", "/api/cameras/status");
  assert.equal(status, 200);
  assert.deepEqual(json, { "1": { status: "running", lastError: null, port: 8100 }, "2": { status: "failed", lastError: "no device", port: 8101 } });
});

test("the discovery of an RTSP path and the pan-tilt-zoom control refuse a missing or a wrong host", async () => {
  for (const url of ["/api/camera/discover-rtsp-path", "/api/camera/1/ptz"]) {
    const missing = await call("POST", url, {});
    assert.equal(missing.status, 400, url);
    assert.equal(missing.json.error, "host is required");
    const blank = await call("POST", url, { host: "   " });
    assert.equal(blank.status, 400, url);
    const wrong = await call("POST", url, { host: "bad host/../x" });
    assert.equal(wrong.status, 400, url);
    assert.match(wrong.json.error, /host name or an IP address/);
  }
});

test("a pan-tilt-zoom command that the camera does not take is a 502 with its reason", async () => {
  // a loopback port with nothing behind it: both known conventions fail at once
  const { status, json } = await call("POST", "/api/camera/1/ptz", { host: "127.0.0.1", port: 1, pan: 500, tilt: "x", zoom: -500, channel: 2 });
  assert.equal(status, 502);
  assert.equal(json.ok, false);
  assert.equal(typeof json.error, "string");
});

test("the list of USB cameras answers with a list, whatever the machine has installed", async () => {
  const { status, json } = await call("GET", "/api/camera/discover-usb-devices");
  assert.ok([200, 500, 503].includes(status), String(status));
  assert.ok(Array.isArray(json.devices));
});
