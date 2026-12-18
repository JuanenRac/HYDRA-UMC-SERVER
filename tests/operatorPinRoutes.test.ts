// =============================================================================
// HYDRA-UMC-SERVER - tests/operatorPinRoutes.test.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// SPDX-License-Identifier: GPL-3.0-or-later
// =============================================================================
// /api/admin/operator-pin: off by default (404 and nothing signed), an administrator only, the proof of a recent sign-in with a one-time code first (always strict, whatever the
// maintenance settings say), then the confirmation, then a code typed now (never a recovery code), and every try audited with the reason and without the code or the key.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { OperatorPin, operatorPinSettings } from "../src/operatorPin.ts";
import { registerOperatorPinRoutes } from "../src/routes/operatorPinRoutes.ts";
import { SignInLedger, updateGuard, updateGuardSettings } from "../src/updateGuard.ts";

const vectors = JSON.parse(fs.readFileSync(new URL("./fixtures/operator-pin-order-vectors.json", import.meta.url), "utf8"));
type Handler = (req: any, res: any, next?: any) => Promise<unknown> | unknown;

function rig(options: { enabled?: boolean; role?: string; key?: boolean; maintenance?: Record<string, unknown>; waitS?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-pin-routes-"));
  const keyFile = path.join(dir, "pin.key");
  if (options.key !== false) fs.writeFileSync(keyFile, vectors.key);
  const settings = operatorPinSettings({ keyFile, spoolDir: path.join(dir, "spool") }, dir);
  const routes: Record<string, Handler[]> = {};
  const app: any = { get(p: string, ...h: Handler[]) { routes[`GET ${p}`] = h; }, post(p: string, ...h: Handler[]) { routes[`POST ${p}`] = h; }, put() {}, delete() {}, patch() {} };
  const events: any[] = [];
  const ledger = new SignInLedger();
  const secondFactor = new Set(["a1"]);
  const codes: string[] = [];
  const guard = updateGuard({
    settings: () => ({ ...updateGuardSettings(options.maintenance as any), requireReauth: true, requireTotp: true }),
    ledger: () => ledger,
    accountOf: (req) => req.user.id,
    secondFactorOn: (id) => secondFactor.has(id),
  });
  registerOperatorPinRoutes(app, {
    authenticate: ((req: any, _res: any, next: any) => { req.user = { id: "a1", username: "root", role: options.role ?? "admin" }; return next(); }) as any,
    requireAdmin: ((req: any, res: any, next: any) => (req.user?.role === "admin" ? next() : res.status(403).json({ error: "administrator required" }))) as any,
    enabled: () => options.enabled ?? true,
    guard,
    accountOf: (req) => req.user.id,
    totp: { verify: (_id, code) => { codes.push(String(code)); return code === "123456"; }, waitFor: () => options.waitS ?? 0 },
    audit: { record: (event: any) => { events.push(event); return null as any; } },
    pin: new OperatorPin({ settings: () => settings }),
  });
  const call = async (key: string, req: any) => {
    const res: any = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.set = (name: string, value: string) => { res.headers[name] = value; return res; };
    const done2 = new Promise<void>((resolve) => { res.json = (payload: unknown) => { res.body = payload; resolve(); return res; }; });
    const chain = routes[key];
    assert.ok(chain, `route ${key} is registered`);
    const run = async (index: number): Promise<unknown> => (index >= chain.length ? undefined : chain[index](req, res, () => run(index + 1)));
    await run(0);
    await Promise.race([done2, new Promise((r) => setTimeout(r, 300))]);
    return res;
  };
  return { call, events, ledger, codes, settings, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const RESET = "POST /api/admin/operator-pin/reset";
const GOOD = { code: "123456", confirm: true };

test("while the switch is off both routes answer 404, nothing is signed and nothing is audited", async () => {
  const { call, events, ledger, settings, done } = rig({ enabled: false });
  try {
    ledger.record("a1", true);
    assert.equal((await call("GET /api/admin/operator-pin", { query: {} })).statusCode, 404);
    assert.equal((await call(RESET, { body: GOOD })).statusCode, 404);
    assert.equal(fs.existsSync(settings.spoolDir), false);
    assert.equal(events.length, 0);
  } finally {
    done();
  }
});

test("a viewer or an operator never reaches the order", async () => {
  const { call, ledger, settings, done } = rig({ role: "operator" });
  try {
    ledger.record("a1", true);
    assert.equal((await call("GET /api/admin/operator-pin", { query: {} })).statusCode, 403);
    assert.equal((await call(RESET, { body: GOOD })).statusCode, 403);
    assert.equal(fs.existsSync(settings.spoolDir), false);
  } finally {
    done();
  }
});

test("the proof of a recent sign-in with a one-time code comes first, even when the maintenance settings turn it off", async () => {
  const { call, ledger, codes, settings, done } = rig({ maintenance: { requireReauth: false, requireTotp: false } });
  try {
    const none = await call(RESET, { body: GOOD });
    assert.equal(none.statusCode, 403);
    assert.equal(none.body.code, "REAUTH_REQUIRED");
    ledger.record("a1", false);
    const noCode = await call(RESET, { body: GOOD });
    assert.equal(noCode.body.code, "SECOND_FACTOR_REQUIRED");
    assert.deepEqual(codes, [], "the code is not even looked at before the proof");
    assert.equal(fs.existsSync(settings.spoolDir), false);
  } finally {
    done();
  }
});

test("without the confirmation or with a code that is not six digits nothing is signed", async () => {
  const { call, ledger, settings, done } = rig();
  try {
    ledger.record("a1", true);
    assert.equal((await call(RESET, { body: { code: "123456" } })).statusCode, 400);
    assert.equal((await call(RESET, { body: { code: "123456", confirm: "yes" } })).statusCode, 400);
    for (const code of ["", "12345", "1234567", "abcdef", "1234-5-6", 123456, null, undefined, "ABCDE-12345-12345-12345"]) {
      assert.equal((await call(RESET, { body: { code, confirm: true } })).statusCode, 400, String(code));
    }
    assert.equal((await call(RESET, { body: [] })).statusCode, 400);
    assert.equal((await call(RESET, { body: undefined })).statusCode, 400);
    assert.equal(fs.existsSync(settings.spoolDir), false);
  } finally {
    done();
  }
});

test("a wrong code is refused and audited without the code, and a run of wrong codes makes the account wait", async () => {
  const { call, events, ledger, settings, done } = rig();
  try {
    ledger.record("a1", true);
    const wrong = await call(RESET, { ip: "10.0.0.2", body: { code: "654321", confirm: true } });
    assert.equal(wrong.statusCode, 403);
    assert.equal(wrong.body.code, "TOTP_INVALID");
    assert.deepEqual(events.at(-1), { type: "operator-pin-reset", outcome: "refused", userId: "a1", username: "root", ip: "10.0.0.2", detail: { reason: "totp_invalid" } });
    assert.ok(!JSON.stringify(events).includes("654321"), "the code is not audited");
    assert.equal(fs.existsSync(settings.spoolDir), false);
  } finally {
    done();
  }
  const waiting = rig({ waitS: 30 });
  try {
    waiting.ledger.record("a1", true);
    const res = await waiting.call(RESET, { body: GOOD });
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers["Retry-After"], "30");
    assert.deepEqual(waiting.codes, [], "while the account waits the code is not tried");
  } finally {
    waiting.done();
  }
});

test("a right code after a recent sign-in with a code signs the order, answers 202, audits it and shows it as waiting", async () => {
  const { call, events, ledger, settings, done } = rig();
  try {
    ledger.record("a1", true);
    const res = await call(RESET, { ip: "10.0.0.2", body: GOOD });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.ordered, true);
    assert.equal(res.body.counter, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(settings.spoolDir, "order.json"), "utf8")), { op: 1, counter: 1, mac: vectors.macs["1"] });
    assert.deepEqual(events.at(-1), { type: "operator-pin-reset", outcome: "ok", userId: "a1", username: "root", ip: "10.0.0.2", detail: { counter: 1 } });
    const status = await call("GET /api/admin/operator-pin", { query: {} });
    assert.equal(status.statusCode, 200);
    assert.deepEqual(status.body.pending, { counter: 1, orderedAt: res.body.orderedAt });
    assert.equal(status.body.keyConfigured, true);
  } finally {
    done();
  }
});

test("a second order while one waits and an order with no key set up are refused with 409 and audited", async () => {
  const { call, events, ledger, done } = rig();
  try {
    ledger.record("a1", true);
    assert.equal((await call(RESET, { body: GOOD })).statusCode, 202);
    const again = await call(RESET, { body: GOOD });
    assert.equal(again.statusCode, 409);
    assert.equal(again.body.code, "ORDER_PENDING");
    assert.equal(events.at(-1).detail.reason, "ORDER_PENDING");
  } finally {
    done();
  }
  const noKey = rig({ key: false });
  try {
    noKey.ledger.record("a1", true);
    const res = await noKey.call(RESET, { body: GOOD });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, "KEY_NOT_SET");
    assert.equal((await noKey.call("GET /api/admin/operator-pin", { query: {} })).body.keyConfigured, false);
  } finally {
    noKey.done();
  }
});
