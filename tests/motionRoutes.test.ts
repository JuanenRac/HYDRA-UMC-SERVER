// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerCommandRoutes } from "../src/routes/commandRoutes.ts";
import { registerMotionRoutes } from "../src/routes/motionRoutes.ts";
import { defaultSafetyConfig, mergeSafetyConfig } from "../src/safetyLimits.ts";

const JOINTS = { j1: 0, j2: -25, j3: 20, j4: 0, j5: 0, j6: 0 };

function setup(motion: Record<string, unknown> | null, latched = false) {
  const settings: any = {
    controllers: [{ id: "c1", cameras: [], robots: [{ id: 1, name: "A1", model: "Generic Arm", pos: { x: 0, y: 0, z: 0, a: 0, b: 0, c: 0 }, joints: {}, valves: [false], pumps: [false], playbackState: { speed: 100 } }] }],
  };
  const routes = new Map<string, any>();
  const app: any = {
    post(route: string, ...handlers: unknown[]) { routes.set(`POST ${route}`, handlers[handlers.length - 1]); },
    get(route: string, ...handlers: unknown[]) { routes.set(`GET ${route}`, handlers[handlers.length - 1]); },
  };
  const config = motion === null ? defaultSafetyConfig() : mergeSafetyConfig(defaultSafetyConfig(), { motion });
  const events: any[] = [];
  const safety = { get: () => config, jogFor: () => ({ maxAmount: 100, maxAbsolute: 1000 }) };
  const audit = { record: (event: any) => { events.push(event); return null; } };
  const commands = registerCommandRoutes(app, {
    authenticate: () => undefined, getSettings: () => settings, industrialLog: () => undefined, isReservationActive: () => false,
    queueSettingsWrite: async () => undefined, broadcastRobotDelta: () => undefined, startServerPlayback: () => undefined, stopServerPlayback: () => undefined,
    safety, audit, motionLatched: () => latched,
  } as any);
  registerMotionRoutes(app, { authenticate: () => undefined, getSettings: () => settings, safety, audit, runCommand: commands.runCommand, motionLatched: () => latched } as any);
  const call = async (key: string, req: any) => {
    let status = 200;
    let body: any;
    const res: any = {
      setHeader() {}, status(code: number) { status = code; return res; }, json(value: any) { body = value; return res; },
    };
    await routes.get(key)({ params: { id: "1" }, headers: {}, user: { id: "u1", username: "alice", role: "operator" }, ip: "127.0.0.1", ...req }, res);
    return { status, body };
  };
  return { call, events, settings };
}

const joint = (over: Record<string, unknown> = {}) => ({ schema_version: "2.0", motion_type: "joint", target: { joints: { ...JOINTS } }, ...over });

test("while the switch is off the capability says false and the route answers 404 motion-v2-disabled", async () => {
  const t = setup(null);
  assert.deepEqual((await t.call("GET /api/motion/capability", {})).body, { motion_v2: false });
  const answer = await t.call("POST /api/robot/:id/motion", { body: joint() });
  assert.equal(answer.status, 404);
  assert.equal(answer.body.code, "motion-v2-disabled");
  assert.deepEqual(t.settings.controllers[0].robots[0].joints, {});
});

test("version 1 commands work exactly as before while the switch is off or on", async () => {
  for (const motion of [null, { enabled: true }]) {
    const t = setup(motion);
    const answer = await t.call("POST /api/robot/:id/command", { body: { command: "play" } });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.success, true);
    assert.equal(answer.body.effective, undefined);
  }
});

test("with the switch on, the capability announces it and a joint request is clipped, answered and carried out", async () => {
  const t = setup({ enabled: true });
  assert.deepEqual((await t.call("GET /api/motion/capability", {})).body, { motion_v2: true, allowed_types: ["joint", "jog", "home", "stop_ramp"], max_preset: "slow" });
  const answer = await t.call("POST /api/robot/:id/motion", { body: joint({ preset: "fast", tcp_speed_limit_mm_s: 250, request_id: "mv-1" }) });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.success, true);
  assert.equal(answer.body.request_id, "mv-1");
  assert.equal(answer.body.effective.tcp_speed_limit_mm_s, 50);
  assert.ok(answer.body.clipped.some((item: any) => item.field === "preset" && item.applied === "slow"));
  assert.ok(answer.body.clipped.some((item: any) => item.field === "tcp_speed_limit_mm_s" && item.requested === 250 && item.applied === 50));
  assert.deepEqual(t.settings.controllers[0].robots[0].joints, JOINTS);
  assert.ok(t.events.some((event) => event.type === "robot-motion-v2" && event.outcome === "ok" && event.detail.request_id === "mv-1"));
});

test("a request that is not understood is refused whole and nothing moves", async () => {
  const t = setup({ enabled: true });
  for (const body of [joint({ tcp_speed_limit_mm_s: 0 }), joint({ turbo: true }), joint({ motion_type: "stop" }), { ...joint(), schema_version: "1.0" }, joint({ motion_type: "linear", target: { pose: { x: 1, y: 2, z: 3, a: 0, b: 0, c: 0, frame: "base" } } })]) {
    const answer = await t.call("POST /api/robot/:id/motion", { body });
    assert.equal(answer.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(t.settings.controllers[0].robots[0].joints, {});
  assert.ok(t.events.some((event) => event.type === "robot-motion-v2" && event.outcome === "refused"));
});

test("a joint outside the range of the model, a dry run and a repeated request id", async () => {
  const t = setup({ enabled: true });
  const outside = await t.call("POST /api/robot/:id/motion", { body: joint({ target: { joints: { ...JOINTS, j1: 9000 } }, request_id: "mv-2" }) });
  assert.equal(outside.status, 400);
  assert.equal(outside.body.code, "joint-out-of-range");
  const dry = await t.call("POST /api/robot/:id/motion", { body: joint({ dry_run: true }) });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.dry_run, true);
  assert.deepEqual(t.settings.controllers[0].robots[0].joints, {});
  assert.equal((await t.call("POST /api/robot/:id/motion", { body: joint({ request_id: "mv-3" }) })).status, 200);
  const again = await t.call("POST /api/robot/:id/motion", { body: joint({ request_id: "mv-3" }) });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "duplicate-request");
});

test("the latch of the global stop and an unknown robot refuse a request; a home and a stop ramp use the version 1 commands", async () => {
  const latched = setup({ enabled: true }, true);
  assert.equal((await latched.call("POST /api/robot/:id/motion", { body: joint() })).status, 423);
  const t = setup({ enabled: true });
  assert.equal((await t.call("POST /api/robot/:id/motion", { params: { id: "9" }, body: joint() })).status, 404);
  assert.equal((await t.call("POST /api/robot/:id/motion", { body: { schema_version: "2.0", motion_type: "home", target: {} } })).status, 200);
  const ramp = await t.call("POST /api/robot/:id/motion", { body: { schema_version: "2.0", motion_type: "stop_ramp", target: {} } });
  assert.equal(ramp.status, 200);
  assert.equal(ramp.body.effective.stop_ramp_ms, 400);
});

test("a version 1 refusal passes through unchanged and the request id can be used again", async () => {
  const t = setup({ enabled: true });
  t.settings.controllers[0].robots[0].enabled = false;
  const refused = await t.call("POST /api/robot/:id/motion", { body: joint({ request_id: "mv-4" }) });
  assert.equal(refused.status, 423);
  assert.equal(refused.body.code, "robot-disabled");
  t.settings.controllers[0].robots[0].enabled = true;
  assert.equal((await t.call("POST /api/robot/:id/motion", { body: joint({ request_id: "mv-4" }) })).status, 200);
});
