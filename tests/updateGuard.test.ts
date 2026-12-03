import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { SecurityConfig, SecurityConfigError, type SecurityFile } from "../src/securityConfig.ts";
import { registerFleetUpdateRoutes } from "../src/routes/fleetUpdateRoutes.ts";
import { registerSelfUpdateRoutes } from "../src/routes/selfUpdateRoutes.ts";
import { registerMaintenanceRoutes } from "../src/routes/maintenanceRoutes.ts";
import { GUARD_DEFAULT_SECONDS, SignInLedger, guardRefusal, signInLedger, updateGuard, updateGuardSettings } from "../src/updateGuard.ts";

// The proof asked before the programs of the device are updated from Studio: a recent sign-in of the same account, with a one-time code. See src/updateGuard.ts.

const both = { requireReauth: true, requireTotp: true, seconds: 300 };

test("the settings default to the strict side and are cut to their limits", () => {
  assert.deepEqual(updateGuardSettings(undefined), { requireReauth: true, requireTotp: true, seconds: GUARD_DEFAULT_SECONDS });
  assert.deepEqual(updateGuardSettings({ requireReauth: false, requireTotp: false, reauthSeconds: 5 }), { requireReauth: false, requireTotp: false, seconds: 30 });
  assert.equal(updateGuardSettings({ reauthSeconds: 99999 }).seconds, 3600);
  assert.equal(updateGuardSettings({ reauthSeconds: Number.NaN }).seconds, GUARD_DEFAULT_SECONDS);
  assert.equal(updateGuardSettings({ requireReauth: "no" as unknown as boolean }).requireReauth, true);
});

test("the ledger remembers the last sign-in of an account for the window and forgets older ones", () => {
  let now = 1_000_000;
  const ledger = new SignInLedger(() => now);
  assert.equal(ledger.recent("a", 300), null);
  ledger.record("a", true);
  ledger.record("b", false);
  assert.deepEqual(ledger.recent("a", 300), { secondFactor: true });
  assert.deepEqual(ledger.recent("b", 300), { secondFactor: false });
  now += 299_000;
  assert.notEqual(ledger.recent("a", 300), null);
  now += 2_000;
  assert.equal(ledger.recent("a", 300), null);
  ledger.record("a", true);
  ledger.forget("a");
  assert.equal(ledger.recent("a", 300), null);
});

test("the ledger never holds more than its limit of accounts", () => {
  const ledger = new SignInLedger(() => 0);
  for (let i = 0; i < 700; i++) ledger.record(`u${i}`, false);
  assert.equal(ledger.recent("u0", 10), null);
  assert.notEqual(ledger.recent("u699", 10), null);
});

test("an update needs a recent sign-in and, with the second factor asked, a code in it from an account that has the factor on", () => {
  let now = 0;
  const ledger = new SignInLedger(() => now);
  assert.equal(guardRefusal(both, ledger, "a", false)!.code, "SECOND_FACTOR_NOT_SET_UP");
  assert.equal(guardRefusal(both, ledger, "a", true)!.code, "REAUTH_REQUIRED");
  ledger.record("a", false);
  assert.equal(guardRefusal(both, ledger, "a", true)!.code, "SECOND_FACTOR_REQUIRED");
  ledger.record("a", true);
  assert.equal(guardRefusal(both, ledger, "a", true), null);
  now += 301_000;
  assert.equal(guardRefusal(both, ledger, "a", true)!.code, "REAUTH_REQUIRED");
  // the password alone is enough when the second factor is not asked; nothing is asked when both are off
  const passwordOnly = { requireReauth: true, requireTotp: false, seconds: 300 };
  assert.equal(guardRefusal(passwordOnly, ledger, "a", false)!.code, "REAUTH_REQUIRED");
  ledger.record("a", false);
  assert.equal(guardRefusal(passwordOnly, ledger, "a", false), null);
  assert.equal(guardRefusal({ requireReauth: false, requireTotp: false, seconds: 300 }, new SignInLedger(), "z", false), null);
  // another account never uses the sign-in of this one
  assert.equal(guardRefusal(passwordOnly, ledger, "other", false)!.code, "REAUTH_REQUIRED");
});

test("the middleware lets a proven request through and answers 403 with the code otherwise, reporting the refusal", () => {
  const ledger = new SignInLedger();
  const refusals: string[] = [];
  const guard = updateGuard({ settings: () => both, ledger: () => ledger, accountOf: (req) => req.user.id, secondFactorOn: () => true, refused: (_req, r) => refusals.push(r.code) });
  const run = (req: any) => {
    const res: any = { statusCode: 200, status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; return this; } };
    let passed = false;
    guard(req, res, () => { passed = true; });
    return { res, passed };
  };
  const first = run({ user: { id: "a" } });
  assert.equal(first.passed, false);
  assert.equal(first.res.statusCode, 403);
  assert.equal(first.res.body.code, "REAUTH_REQUIRED");
  assert.match(first.res.body.error, /Sign in again/);
  ledger.record("a", true);
  assert.equal(run({ user: { id: "a" } }).passed, true);
  assert.deepEqual(refusals, ["REAUTH_REQUIRED"]);
});

test("without a ledger of its own the middleware reads the one the sign-in route writes", () => {
  const guard = updateGuard({ settings: () => both, accountOf: (req) => req.user.id, secondFactorOn: () => true });
  const run = (id: string) => {
    const res: any = { status() { return this; }, json() { return this; } };
    let passed = false;
    guard({ user: { id } }, res, () => { passed = true; });
    return passed;
  };
  assert.equal(run("shared-account"), false);
  signInLedger().record("shared-account", true);
  assert.equal(run("shared-account"), true);
  signInLedger().forget("shared-account");
});

type Handler = (req: any, res: any, next?: any) => Promise<unknown> | unknown;

function fakeApp() {
  const routes: Record<string, Handler[]> = {};
  const app: any = {
    get(p: string, ...h: Handler[]) { routes[`GET ${p}`] = h; },
    post(p: string, ...h: Handler[]) { routes[`POST ${p}`] = h; },
    put() {}, delete() {}, patch() {},
  };
  const call = async (key: string, req: any) => {
    const res: any = new EventEmitter();
    res.statusCode = 200;
    res.status = (code: number) => { res.statusCode = code; return res; };
    const finished = new Promise<void>((resolve) => { res.json = (payload: unknown) => { res.body = payload; resolve(); return res; }; });
    const chain = routes[key];
    assert.ok(chain, `route ${key} is registered`);
    const run = async (index: number): Promise<unknown> => (index >= chain.length ? undefined : chain[index](req, res, () => run(index + 1)));
    await run(0);
    await Promise.race([finished, new Promise((r) => setTimeout(r, 100))]);
    return res;
  };
  return { app, call };
}

const authenticate = ((req: any, _res: any, next: any) => { req.user = { id: "u1", username: "root", role: "admin" }; return next(); }) as any;
const requireAdmin = ((_req: any, _res: any, next: any) => next()) as any;

test("the routes that apply, take up or go back stop at the guard before touching anything, and the look and the 404 of a switch that is off come first", async () => {
  const touched: string[] = [];
  const fleet: any = {
    busy: false, read: () => null, plan: async () => { touched.push("plan"); return null; },
    apply: async () => { touched.push("apply"); return {}; }, resume: async () => { touched.push("resume"); return {}; }, rollback: async () => { touched.push("rollback"); return {}; },
  };
  const self: any = { report: async () => ({}), current: async () => null, start: async () => { touched.push("self"); return { id: "j" }; } };
  const { app, call } = fakeApp();
  const deny = ((_req: any, res: any) => res.status(403).json({ error: "no", code: "REAUTH_REQUIRED" })) as any;
  let applyOn = true;
  registerFleetUpdateRoutes(app, { authenticate, requireAdmin, lookEnabled: () => true, applyEnabled: () => applyOn, fleet, guard: deny });
  registerSelfUpdateRoutes(app, { authenticate, requireAdmin, lookEnabled: () => true, applyEnabled: () => applyOn, selfUpdate: self, guard: deny });
  const body = { confirm: true, services: ["datalake"], service: "datalake", component: "server" };
  for (const key of ["POST /api/admin/fleet-update/apply", "POST /api/admin/fleet-update/resume", "POST /api/admin/self-update/apply", "POST /api/admin/self-update/rollback"]) {
    const res = await call(key, { query: {}, body });
    assert.equal(res.statusCode, 403, key);
    assert.equal(res.body.code, "REAUTH_REQUIRED", key);
  }
  assert.deepEqual(touched, []);
  // the look is not behind the guard
  assert.equal((await call("POST /api/admin/fleet-update/plan", { query: {}, body: {} })).statusCode, 200);
  assert.deepEqual(touched, ["plan"]);
  // while applying is off the answer is the 404 of the switch, not the guard's
  applyOn = false;
  assert.equal((await call("POST /api/admin/fleet-update/apply", { query: {}, body })).statusCode, 404);
});

test("install, go back and prune of the maintenance routes stop at the guard too, and the status does not", async () => {
  const ran: string[] = [];
  const maintenance: any = { run: async (action: string) => { ran.push(action); return { ok: true, exitCode: 0, stdout: "", stderr: "", timedOut: false }; } };
  const { app, call } = fakeApp();
  const deny = ((_req: any, res: any) => res.status(403).json({ error: "no", code: "REAUTH_REQUIRED" })) as any;
  registerMaintenanceRoutes(app, { authenticate, requireAdmin, enabled: () => true, maintenance, guard: deny });
  for (const action of ["install", "rollback", "prune"]) {
    const res = await call(`POST /api/admin/maintenance/${action}`, { query: {}, body: { confirm: true, package: "x.tgz", component: "server" } });
    assert.equal(res.statusCode, 403, action);
    assert.equal(res.body.code, "REAUTH_REQUIRED", action);
  }
  assert.deepEqual(ran, []);
  assert.equal((await call("GET /api/admin/maintenance/status", { query: {}, body: {} })).statusCode, 200);
  assert.deepEqual(ran, ["status"]);
});

function makeConfig(initial: SecurityFile = {}) {
  let stored: SecurityFile = { ...initial };
  const config = new SecurityConfig({ env: {}, load: () => ({ ...stored }), save: (file) => { stored = { ...file }; }, tlsActive: false, log: () => {} });
  return { config, stored: () => stored };
}
const bad400 = (e: unknown) => e instanceof SecurityConfigError && e.status === 400;

test("the proof of a recent sign-in is shown in the configuration, can be tuned, and turning it off needs the confirmation", () => {
  const { config, stored } = makeConfig();
  assert.deepEqual(config.snapshot().maintenance.requireReauth, { value: true });
  assert.deepEqual(config.snapshot().maintenance.requireTotp, { value: true });
  assert.deepEqual(config.snapshot().maintenance.reauthSeconds, { value: 300 });
  const tuned = config.update({ maintenance: { reauthSeconds: 120 } }, "root");
  assert.equal(tuned.snapshot.maintenance.reauthSeconds.value, 120);
  for (const seconds of [10, 4000, 90.5, "60"]) assert.throws(() => config.update({ maintenance: { reauthSeconds: seconds } }, "root"), bad400, String(seconds));
  assert.throws(() => config.update({ maintenance: { requireTotp: false } }, "root"), bad400);
  assert.throws(() => config.update({ maintenance: { requireReauth: "no", confirm: true } }, "root"), bad400);
  const off = config.update({ maintenance: { requireTotp: false, confirm: true } }, "root");
  assert.ok(off.warnings.includes("update_guard_weakened"));
  assert.equal(off.snapshot.maintenance.requireTotp.value, false);
  assert.equal(stored().maintenance?.requireTotp, false);
  // turning it back on needs nothing, and an untouched switch is not weakened again
  const on = config.update({ maintenance: { requireTotp: true } }, "root");
  assert.equal(on.warnings.includes("update_guard_weakened"), false);
  assert.equal(on.snapshot.maintenance.requireTotp.value, true);
});
