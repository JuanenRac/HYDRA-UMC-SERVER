// =============================================================================
// HYDRA-UMC-SERVER - Tests of the node stop and of the stop and data safety of the server
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import test, { mock } from "node:test";
import express from "express";
import { holdMotionState, NodeHolds, type NodeStopConfig } from "../src/nodeStop.ts";
import { registerNodeStopRoutes } from "../src/routes/nodeStopRoutes.ts";
import { registerCommandRoutes } from "../src/routes/commandRoutes.ts";
import { registerBridgeRoutes } from "../src/routes/bridgeRoutes.ts";
import { settleRestartedPlayback } from "../src/restartSafety.ts";
import { createPlayback } from "../src/playback.ts";
import { commitFiles, recoverTransactions } from "../src/transactionalFiles.ts";
import { settingsPayloadProblem } from "../src/requestBody.ts";
import { SecurityConfig, type SecurityFile } from "../src/securityConfig.ts";
import { outsideVerdict, resolveTrustedNetworks } from "../src/trustedNetworks.ts";

const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), "hydra-stop-"));
const settingsTree = () => ({
  controllers: [{ id: "c1", robots: [
    { id: 1, name: "A1", model: "generic", pos: { x: 0, y: 0, z: 0 }, joints: { j1: 0 }, valves: [true], pumps: [true], playbackState: { isPlaying: true, playing: true } },
  ] }],
});

async function serve(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, route: string) => {
    const response = await fetch(`${base}${route}`, { method });
    return { status: response.status, json: (await response.json().catch(() => null)) as any };
  };
  return { call, close: () => { server.closeAllConnections(); server.close(); } };
}

function nodeApp(dir: string, config: NodeStopConfig, physical: () => string) {
  const settings = settingsTree();
  const holds = new NodeHolds(dir);
  const stopped: number[] = [];
  const app = express();
  const pass = (req: any, _res: any, next: () => void) => { req.user = { id: "u1", username: "watchdog", role: "admin" }; next(); };
  registerNodeStopRoutes(app, {
    authenticate: pass, requireAdmin: pass, config: () => config, holds, getSettings: () => settings, physicalStop: physical,
    stopServerPlayback: (id) => { stopped.push(id); }, queueSettingsWrite: async () => undefined, broadcastRobotDelta: () => undefined, industrialLog: () => undefined,
  });
  return { app, settings, holds, stopped };
}

test("a node is held only after it was stopped and, unless configured otherwise, the emergency stop reads latched", async () => {
  const dir = temporary();
  let physical = "unknown";
  const t = nodeApp(dir, { robots: { "cell-a": [1], "ghost": [9] } }, () => physical);
  const s = await serve(t.app);
  try {
    assert.equal((await s.call("GET", "/api/robots/other/state")).status, 404);
    assert.equal((await s.call("POST", "/api/robots/other/hold")).status, 404);
    assert.equal((await s.call("GET", "/api/robots/cell-a/state")).json.state, "running");
    assert.equal((await s.call("POST", "/api/robots/cell-a/hold")).json.state, "stopping");
    const robot = t.settings.controllers[0].robots[0] as any;
    assert.deepEqual([robot.enabled, robot.playbackState.isPlaying, robot.valves, robot.pumps, t.stopped], [false, false, [false], [false], [1]]);
    physical = "latched";
    assert.equal((await s.call("GET", "/api/robots/cell-a/state")).json.state, "held");
    assert.equal((await s.call("GET", "/api/robots/ghost/state")).json.state, "unknown");
    // a restart keeps the hold; the release brings back what the hold disabled
    assert.equal(new NodeHolds(dir).holdsRobot(1), true);
    assert.equal((await s.call("POST", "/api/robots/cell-a/release")).status, 200);
    assert.equal(robot.enabled, true);
    assert.equal((await s.call("GET", "/api/robots/cell-a/state")).json.state, "running");
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("with confirm server the hold itself is enough", async () => {
  const dir = temporary();
  const t = nodeApp(dir, { robots: { "cell-a": [1] }, confirm: "server" }, () => "unknown");
  const s = await serve(t.app);
  try {
    assert.equal((await s.call("POST", "/api/robots/cell-a/hold")).json.state, "held");
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a whole-tree write does not move a stopped robot nor end a node hold", () => {
  const current = settingsTree();
  (current.controllers[0].robots[0] as any).enabled = false;
  const payload = settingsTree();
  Object.assign(payload.controllers[0].robots[0], { pos: { x: 77, y: 0, z: 0 }, valves: [true, true], enabled: true });
  assert.deepEqual(holdMotionState(current, payload, () => "node"), [1]);
  const robot = payload.controllers[0].robots[0] as any;
  assert.deepEqual([robot.pos.x, robot.valves, robot.enabled], [0, [true], false]);
});

function commands(robot: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  let handler: any;
  const app: any = { post(route: string, ...handlers: unknown[]) { if (route === "/api/robot/:id/command") handler = handlers[handlers.length - 1]; } };
  registerCommandRoutes(app, {
    authenticate: () => undefined, getSettings: () => ({ controllers: [{ id: "c1", robots: [robot] }] }), industrialLog: () => undefined,
    isReservationActive: () => false, queueSettingsWrite: async () => undefined, broadcastRobotDelta: () => undefined,
    startServerPlayback: () => undefined, stopServerPlayback: () => undefined, ...extra,
  } as any);
  return async (body: unknown) => {
    let status = 200;
    let json: any;
    const res: any = { setHeader: () => undefined, status(code: number) { status = code; return res; }, json(value: any) { json = value; return res; } };
    await handler({ params: { id: "1" }, body, user: { id: "a", username: "a", role: "admin" } }, res);
    return { status, json };
  };
}

test("pause on an idle robot does not mark it as running", async () => {
  const robot: any = { id: 1, playbackState: { isPlaying: false, playing: false } };
  await commands(robot)({ command: "pause" });
  assert.equal(robot.playbackState.isPlaying, false);
});

test("joints outside the model or under a playback are refused", async () => {
  const joints = { j1: 0, j2: 700, j3: 0, j4: 0, j5: 0, j6: 0 };
  const robot: any = { id: 1, model: "generic", joints: {}, playbackState: {} };
  assert.equal((await commands(robot)({ command: "joints", params: { joints } })).status, 422);
  robot.playbackState = { isPlaying: true, playing: true };
  assert.equal((await commands(robot)({ command: "joints", params: { joints: { ...joints, j2: 0 } } })).status, 409);
  assert.deepEqual(robot.joints, {});
});

test("a robot of a held node cannot be enabled by itself", async () => {
  const robot: any = { id: 1, enabled: false };
  const r = await commands(robot, { heldByNode: () => true, robotEnableAllowed: () => true })({ command: "enable" });
  assert.equal(r.status, 423);
  assert.equal(robot.enabled, false);
});

test("with the global stop on only stop, pause and status reach a machine", async () => {
  const sent: string[] = [];
  const app = express();
  const pass = (_req: any, _res: any, next: () => void) => next();
  registerBridgeRoutes(app, {
    authenticate: pass, requireOperator: pass, bridgeGatewayGate: pass, motionLatched: () => true,
    gateway: { ensureStarted: () => undefined, command: async (_name: string, verb: string) => { sent.push(verb); return { status: 202, body: {} }; } } as any,
  });
  const s = await serve(app);
  try {
    assert.equal((await s.call("POST", "/api/bridges/cnc/cmd/resume")).status, 423);
    assert.equal((await s.call("POST", "/api/bridges/cnc/cmd/stop")).status, 202);
    assert.deepEqual(sent, ["stop"]);
  } finally {
    s.close();
  }
});

test("a playback that was running when the server stopped is loaded as stopped", () => {
  const settings = settingsTree();
  assert.deepEqual(settleRestartedPlayback(settings), [1]);
  assert.equal(settings.controllers[0].robots[0].playbackState.isPlaying, false);
});

test("a null point stops the playback instead of ending the server", () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const robot: any = { id: 1, joints: {}, pos: {}, playbackState: { isPlaying: true, playing: true, activeStep: 0, speed: 100 }, recordedPoints: [null] };
    const playback = createPlayback({ getSettings: () => ({ controllers: [{ id: "c1", robots: [robot] }] }), queueSettingsWrite: async () => undefined, broadcastRobotDelta: () => undefined });
    playback.startServerPlayback(1);
    mock.timers.tick(600);
    assert.equal(robot.playbackState.isPlaying, false);
  } finally {
    mock.timers.reset();
  }
});

test("a write left pending is not rolled forward over a newer one", async () => {
  const dir = temporary();
  try {
    const root = path.join(dir, ".txn");
    const file = path.join(dir, "settings.json");
    await assert.rejects(commitFiles(root, [{ path: file, content: "old" }], { afterCommit: () => { throw new Error("cut"); } }));
    await commitFiles(root, [{ path: file, content: "new" }]);
    recoverTransactions(root);
    assert.equal(fs.readFileSync(file, "utf-8"), "new");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a tree without its list of controllers cannot replace the settings", () => {
  assert.notEqual(settingsPayloadProblem({ serverName: "cell" }, settingsTree()), null);
  assert.equal(settingsPayloadProblem({ controllers: [] }), null);
});

test("saving an option keeps what was added to the file by hand", () => {
  let stored: any = {};
  const security = new SecurityConfig({ env: {}, load: () => structuredClone(stored), save: (file: SecurityFile) => { stored = structuredClone(file); }, tlsActive: false });
  stored = { maintenance: { marker: "by-hand" } };
  security.update({ infoAuth: true }, "admin");
  assert.deepEqual(stored.maintenance, { marker: "by-hand" });
});

test("a refused change of options does not write the file of the dispatcher", () => {
  const dir = temporary();
  try {
    const file = path.join(dir, "dispatcher.json");
    fs.writeFileSync(file, "{}");
    const security = new SecurityConfig({ env: { jobDispatcherConfig: file }, load: () => ({}), save: () => undefined, tlsActive: false });
    assert.throws(() => security.update({ jobDispatcher: { replan: { allowUnconfirmed: true } }, confirm: true, rateLimits: { loginMax: -5 } }, "admin"), /loginMax/);
    assert.equal(fs.readFileSync(file, "utf-8"), "{}");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every route that writes and asks for an administrator is refused from outside the trusted networks", () => {
  const source = new URL("../src/", import.meta.url);
  const files = ["server.ts", ...fs.readdirSync(new URL("routes/", source)).map((name) => `routes/${name}`)];
  const routes: [string, string][] = [];
  for (const file of files) {
    for (const line of fs.readFileSync(new URL(file, source), "utf-8").split("\n")) {
      const found = /app\.(post|put|delete|patch)\(\s*"(\/api\/[^"]+)".*requireAdmin/.exec(line);
      if (found) routes.push([found[1].toUpperCase(), found[2].replace(/:\w+/g, "x")]);
    }
  }
  assert.ok(routes.length > 10);
  const settings = resolveTrustedNetworks(true, {});
  assert.deepEqual(routes.filter(([method, route]) => outsideVerdict(settings, method, route).allowed), []);
});
