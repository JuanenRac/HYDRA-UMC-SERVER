// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerRobotRoutes } from "../src/routes/robotRoutes.ts";

type Handler = (req: any, res: any) => unknown;

function setup(options: { enabled: boolean; abort?: { code: string; index: number; detail: string; at: number } | null; withHook?: boolean }) {
  const handlers: Record<string, Handler> = {};
  const app: any = { get(route: string, ...chain: unknown[]) { handlers[route] = chain[chain.length - 1] as Handler; }, post() { return undefined; } };
  registerRobotRoutes(app, {
    authenticate: () => undefined,
    getSettings: () => ({}),
    findRobotById: (id: number) => (id === 1 ? { id: 1 } : null),
    findControllerIdForRobot: () => "c1",
    isReservationActive: () => false,
    appendReservationHistory: () => undefined,
    queueSettingsWrite: async () => undefined,
    broadcastRobotDelta: () => undefined,
    DEFAULT_RESERVATION_TTL_MS: 60_000,
    MAX_RESERVATION_TTL_MS: 600_000,
    ...(options.withHook === false ? {} : { guardAbort: { enabled: () => options.enabled, last: (id: number) => (id === 1 ? options.abort ?? null : null) } }),
  } as any);
  const call = (id: string) => {
    let status = 200;
    let json: any;
    const res = { status(code: number) { status = code; return res; }, json(body: unknown) { json = body; return res; } };
    handlers["/api/robot/:id/guard-abort"]({ params: { id } }, res);
    return { status, json };
  };
  return { call };
}

test("the cause of the last refusal of the guard is read with its point and its time", () => {
  const at = Date.UTC(2026, 0, 2, 3, 4, 5);
  const { call } = setup({ enabled: true, abort: { code: "step-too-large", index: 7, detail: "joint j2 moves 40 degrees in one step", at } });
  const answer = call("1");
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json, { robotId: 1, abort: { code: "step-too-large", index: 7, detail: "joint j2 moves 40 degrees in one step", at: "2026-01-02T03:04:05.000Z" } });
});

test("a robot that was never refused answers abort null", () => {
  const { call } = setup({ enabled: true, abort: null });
  assert.deepEqual(call("1").json, { robotId: 1, abort: null });
});

test("an unknown robot answers 404", () => {
  const { call } = setup({ enabled: true, abort: null });
  assert.equal(call("9").status, 404);
});

test("with the guard off, or without the hook, the route does not exist", () => {
  assert.equal(setup({ enabled: false, abort: { code: "not-finite", index: 0, detail: "x", at: 0 } }).call("1").status, 404);
  assert.equal(setup({ enabled: true, withHook: false }).call("1").status, 404);
});
