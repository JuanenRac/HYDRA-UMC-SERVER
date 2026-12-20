// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import { test } from "node:test";
import { aiAccessAdminOnly, EXACT_SERVICE_REQUESTS, isConfirmationStep, isForwardable, READ_ONLY_SERVICE_PATHS, registerLocalAiRoutes } from "../src/routes/localAiRoutes.ts";
import { personHeader } from "../src/serviceIdentity.ts";
import { plainHttpProblem } from "../src/listenPort.ts";

function chainFor(deps: { adminOnly?: boolean }) {
  let chain: any[] = [];
  const app: any = { all(route: string, ...handlers: any[]) { if (route.startsWith("/api/ai/")) chain = handlers; } };
  const authenticate = () => undefined;
  const requireAdmin = (_req: any, res: any) => { res.status(403).json({ error: "admin only" }); };
  registerLocalAiRoutes(app, { authenticate, requireAdmin, ...deps } as any);
  return { chain, authenticate };
}

function run(gate: any, user: any) {
  let status = 200;
  let passed = false;
  const res: any = { status(code: number) { status = code; return res; }, json() { return res; } };
  gate({ user }, res, () => { passed = true; });
  return { status, passed };
}

test("the relay stays open to any signed-in user unless the installation limits it", () => {
  assert.equal(aiAccessAdminOnly(undefined), false);
  assert.equal(aiAccessAdminOnly(""), false);
  assert.equal(aiAccessAdminOnly("user"), false);
  assert.equal(aiAccessAdminOnly(" Admin "), true);
  const { chain, authenticate } = chainFor({});
  assert.equal(chain[0], authenticate);
  assert.deepEqual(run(chain[1], { role: "operator" }), { status: 200, passed: true });
});

test("with the admin limit the relay is refused to anyone else", () => {
  const { chain } = chainFor({ adminOnly: true });
  assert.deepEqual(run(chain[1], { role: "operator" }), { status: 403, passed: false });
});

test("the limit can be switched at run time", () => {
  let adminOnly = false;
  const { chain } = chainFor({ adminOnly: () => adminOnly } as any);
  assert.deepEqual(run(chain[1], { role: "operator" }), { status: 200, passed: true });
  adminOnly = true;
  assert.deepEqual(run(chain[1], { role: "operator" }), { status: 403, passed: false });
});

test("the data lake is reached read-only: a read of a listed path, nothing else", () => {
  for (const path of READ_ONLY_SERVICE_PATHS.datalake) {
    assert.equal(isForwardable("datalake", "GET", path), true, path);
    assert.equal(isForwardable("datalake", "HEAD", path), true, path);
  }
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal(isForwardable("datalake", method, "/query"), false, method);
    assert.equal(isForwardable("datalake", method, "/ingest"), false, method);
  }
  for (const path of ["/ingest", "/ingest/batch", "/retention", "/retention/apply", "/", "/query/", "/Query", "/query/../retention"]) {
    assert.equal(isForwardable("datalake", "GET", path), false, path);
  }
});

test("the planner and the dispatcher are reached only for the exact requests listed: the dry run of a plan and the estimates", () => {
  for (const request of EXACT_SERVICE_REQUESTS["semantic-planner"]) {
    const [method, path] = request.split(" ");
    assert.equal(isForwardable("semantic-planner", method, path), true, request);
  }
  for (const [method, path] of [["GET", "/plan/simulate"], ["POST", "/release"], ["POST", "/propose"], ["POST", "/plan/simulate/"], ["DELETE", "/plan/simulate"], ["POST", "/health"], ["POST", "/Plan/simulate"], ["GET", "/plan/trajectory-check"], ["PUT", "/plan/trajectory-check"], ["POST", "/plan/trajectory-check/"], ["POST", "/plan/trajectory-check/../release"], ["POST", "/Plan/trajectory-check"]]) {
    assert.equal(isForwardable("semantic-planner", method, path), false, `${method} ${path}`);
  }
  assert.equal(isForwardable("semantic-planner", "POST", "/plan/trajectory-check"), true, "the check of a plan as a trajectory executes nothing and is reached like the dry run");
  assert.equal(isForwardable("job-dispatcher", "GET", "/dispatch/eta"), true);
  assert.equal(isForwardable("job-dispatcher", "GET", "/health"), true);
  for (const [method, path] of [["POST", "/dispatch"], ["POST", "/jobs/submit"], ["GET", "/jobs"], ["POST", "/dispatch/eta"], ["POST", "/robots"], ["POST", "/jobs/stop-ack"], ["GET", "/dispatch/eta/../jobs"], ["PUT", "/dispatch/eta"]]) {
    assert.equal(isForwardable("job-dispatcher", method, path), false, `${method} ${path}`);
  }
});

test("the data lake window statistics can be probed for, and nothing of the downsampling is opened", () => {
  assert.equal(isForwardable("datalake", "GET", "/windows"), true);
  for (const path of ["/rollups", "/downsample", "/downsample/apply"]) assert.equal(isForwardable("datalake", "GET", path), false, path);
  assert.equal(isForwardable("datalake", "POST", "/windows"), false);
});

test("the other services are forwarded as they always were", () => {
  assert.equal(isForwardable("anomaly-detector", "POST", "/detect"), true);
});

test("the cognitive node and the VLA engine are reached only for the requests of the list", () => {
  assert.equal(isForwardable("cognitive-node", "GET", "/family-status"), true);
  assert.equal(isForwardable("vla-engine", "POST", "/tokens/encode"), true);
  assert.equal(isForwardable("vla-engine", "POST", "/confirmations/abc-1/confirm"), true);
  for (const [service, method, path] of [["cognitive-node", "POST", "/autonomy/evaluate"], ["cognitive-node", "POST", "/npu/acquire"], ["vla-engine", "DELETE", "/anything"], ["vla-engine", "POST", "/confirmations/abc/confirm/../x"], ["vla-engine", "POST", "/confirmations/a/b/confirm"]]) {
    assert.equal(isForwardable(service, method, path), false, `${method} ${path}`);
  }
});

test("a step of a confirmation is signed with the name of the person, never with the name of the server", () => {
  const env = { HYDRA_UMC_SERVICE_IDENTITY: "1", JWT_SECRET: "k7Qm2vX9pL4sW8nR3tY6uB1cE5hJ0dFgAzOiNqMe" };
  const header = personHeader({ username: "ana", role: "operator" }, env).authorization;
  assert.equal(JSON.parse(Buffer.from(header.split(".")[1], "base64url").toString("utf8")).username, "ana");
  assert.deepEqual(personHeader({ username: "ana", role: "viewer" }, env), {});
  assert.deepEqual(personHeader({ username: "hydra-umc-server", role: "operator" }, env), {});
  assert.deepEqual(personHeader(undefined, env), {});
  assert.equal(isConfirmationStep("vla-engine", "POST", "/confirmations/pending"), false);
});

test("plain HTTP to the network warns in production and can be refused", () => {
  assert.match(plainHttpProblem({}, "production", false).warning ?? "", /TLS is off/);
  assert.deepEqual(plainHttpProblem({}, "production", true), {});
  assert.deepEqual(plainHttpProblem({}, "development", false), {});
  assert.match(plainHttpProblem({ HYDRA_UMC_REQUIRE_TLS: "1" }, "production", false).refuse ?? "", /TLS is off/);
});
