// =============================================================================
// HYDRA-UMC-SERVER - tests/jogPosition.test.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerCommandRoutes } from "../src/routes/commandRoutes.ts";
import { homePositionFor } from "../src/modelHome.ts";

function setup(model: string) {
  const robot: any = { id: 1, name: "A", model, pos: { x: 100, y: 200, z: 300, a: 0, b: 0, c: 0 }, joints: { j1: 0, j2: 0, j3: 0, j4: 0, j5: 0, j6: 0 }, playbackState: {} };
  const posts: Record<string, any> = {};
  const app: any = { post(route: string, ...h: unknown[]) { posts[route] = h[h.length - 1]; }, get() {}, put() {} };
  registerCommandRoutes(app, {
    authenticate: () => undefined, getSettings: () => ({ controllers: [{ id: "c1", robots: [robot] }] }), isReservationActive: () => false, industrialLog: () => undefined,
    queueSettingsWrite: async () => undefined, broadcastRobotDelta: () => undefined, startServerPlayback: () => undefined, stopServerPlayback: () => undefined,
  } as any);
  const jog = async (params: any) => {
    const res: any = { setHeader() {}, status() { return res; }, json() { return res; }, send() { return res; } };
    await posts["/api/robot/:id/command"]({ headers: {}, params: { id: "1" }, body: { command: "jog", params }, user: { id: "u", username: "a", role: "operator" }, query: {}, ip: "10.0.0.9" }, res);
    return robot.pos;
  };
  return jog;
}

const joints = { j1: 5, j2: 0, j3: 0, j4: 0, j5: 0, j6: 0 };

test("a jog that carries the tool position stores it instead of the old position plus the amount", async () => {
  const pos = await setup("Parol6 (6-DOF)")({ axis: "x", amount: 0, joints, position: { x: 99.5, y: 208.9, z: 300 } });
  assert.deepEqual({ x: pos.x, y: pos.y, z: pos.z }, { x: 99.5, y: 208.9, z: 300 });
});

test("a position without joints, not finite or absurdly far is not stored", async () => {
  for (const params of [
    { axis: "x", amount: 0, joints, position: { x: NaN, y: 1, z: 1 } },
    { axis: "x", amount: 0, joints, position: { x: 1e9, y: 1, z: 1 } },
    { axis: "x", amount: 0, joints, position: { x: 1, y: 1 } },
  ]) assert.deepEqual((await setup("Parol6 (6-DOF)")(params)).x, 100);
});

test("the home position of the AR4 is on the negative side of Y, as its 3D model is", () => {
  assert.ok(homePositionFor("AR4 (6-DOF)").y < 0);
});
