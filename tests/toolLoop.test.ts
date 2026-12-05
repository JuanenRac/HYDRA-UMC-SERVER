// =============================================================================
// HYDRA-UMC-SERVER - Tests of the tool loop of a language model (src/toolLoop.ts and its route)
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The model and the check service are stand-ins: nothing here talks to a real model.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { parseToolLoopConfig, runToolTurn, ToolLoopError, type ConfigState, type ToolLoopConfig, type TurnDeps } from "../src/toolLoop";
import { registerToolTurnRoutes } from "../src/routes/toolTurnRoutes";

const config: ToolLoopConfig = { modelUrl: "http://model.test", modelToken: "", toolServiceUrl: "http://check.test", maxRounds: 3, timeoutMs: 1000, execute: ["system_status"] };

/** `model` is what the model answers in each round; `check` judges a call. */
function stand(model: unknown[], check: (call: any) => unknown = (call) => ({ accepted: true, tool: call.tool, arguments: call.arguments ?? {}, reason: "" })) {
  const log: string[] = [];
  let reads = 0;
  const fetcher = (async (url: any, init: any) => {
    const address = String(url);
    log.push(address);
    let answer: unknown;
    if (address === "http://check.test/tools") answer = { tools: [] };
    else if (address === "http://check.test/tools/check") answer = check(JSON.parse(init.body).call);
    else answer = model.shift() ?? { answer: "done" };
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as typeof fetch;
  const deps: TurnDeps = { fetcher, checkHeaders: () => ({}), readers: { system_status: () => { reads++; return { cpu: 1 }; }, list_robots: () => { reads++; return []; } } };
  return { deps, log, reads: () => reads };
}

test("every call is checked before use, and a listed read-only tool is carried out", async () => {
  const { deps, log, reads } = stand([{ call: { tool: "system_status" } }, { answer: "all\u0007 good" }]);
  const turn = await runToolTurn(config, deps, "how is it", "en");
  assert.deepEqual([turn.stopped, turn.answer, turn.calls[0].status, reads()], ["answer", "all good", "executed", 1]);
  assert.deepEqual(log, ["http://check.test/tools", "http://model.test", "http://check.test/tools/check", "http://model.test"]);
});

test("a call the check refuses is not carried out", async () => {
  const { deps, reads } = stand([{ call: { tool: "system_status" } }], () => ({ accepted: false, tool: null, reason: "unknown_tool" }));
  const turn = await runToolTurn(config, deps, "x", "en");
  assert.deepEqual([turn.calls[0].status, turn.calls[0].reason, reads()], ["refused", "unknown_tool", 0]);
});

test("a tool that is not a listed reader is only proposed and ends the turn", async () => {
  for (const tool of ["move_robot", "list_robots"]) {
    const { deps, reads, log } = stand([{ call: { tool, arguments: { robot: 1 } } }, { call: { tool: "system_status" } }]);
    const turn = await runToolTurn(config, deps, "x", "en");
    assert.deepEqual([turn.stopped, turn.calls.length, turn.calls[0].status, reads()], ["needs_confirmation", 1, "needs_confirmation", 0]);
    assert.equal(log.filter((url) => url === "http://model.test").length, 1);
  }
});

test("a check that accepts another call, or answers nonsense, ends the turn with an error and executes nothing", async () => {
  for (const verdict of [{ accepted: true, tool: "other", arguments: {} }, { accepted: true, tool: "system_status" }, ["no"]]) {
    const { deps, reads } = stand([{ call: { tool: "system_status" } }], () => verdict);
    await assert.rejects(runToolTurn(config, deps, "x", "en"), ToolLoopError);
    assert.equal(reads(), 0);
  }
  for (const reply of [{ call: { tool: "system_status" }, answer: "x" }, {}, { answer: 3 }]) {
    const { deps } = stand([reply]);
    await assert.rejects(runToolTurn(config, deps, "x", "en"), ToolLoopError);
  }
});

test("the rounds are bounded", async () => {
  const { deps, reads } = stand(Array.from({ length: 10 }, () => ({ call: { tool: "system_status" } })));
  const turn = await runToolTurn(config, deps, "x", "en");
  assert.deepEqual([turn.stopped, turn.rounds, reads()], ["round_limit", 3, 3]);
});

test("the configuration is off by default and refused when it cannot be used", () => {
  assert.equal(parseToolLoopConfig(undefined).state, "off");
  assert.equal(parseToolLoopConfig({ modelUrl: "http://m" }).state, "off");
  const on = parseToolLoopConfig({ enabled: true, modelUrl: "http://m/" });
  assert.equal(on.state, "on");
  assert.deepEqual(on.state === "on" && [on.config.modelUrl, on.config.execute, on.config.maxRounds], ["http://m", [], 4]);
  for (const bad of [{}, { modelUrl: "file:///x" }, { modelUrl: "http://m", execute: ["move_robot"] }, { modelUrl: "http://m", maxRounds: 99 }, { modelUrl: "http://m", typo: 1 }, { modelUrl: "http://m", modelTokenEnv: "NOT_SET" }]) {
    assert.equal(parseToolLoopConfig({ enabled: true, ...bad }, {}).state, "unusable", JSON.stringify(bad));
  }
});

test("the route does not exist while off, checks the body and answers the turn when on", async () => {
  let state: ConfigState = { state: "off" };
  const { deps } = stand([{ answer: "hello" }]);
  const app = express();
  app.use(express.json());
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  registerToolTurnRoutes(app, { authenticate: pass, requireOperator: pass, readers: deps.readers, fetcher: deps.fetcher, config: () => state });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/assistant/tool-turn`;
  const post = (body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ text: "hi" })).status, 404);
    state = { state: "unusable", why: "x" };
    assert.equal((await post({ text: "hi" })).status, 503);
    state = { state: "on", config };
    assert.equal((await post({ text: "" })).status, 400);
    const answer = await post({ text: "hi", locale: "es" });
    assert.equal(answer.status, 200);
    assert.equal(((await answer.json()) as { answer: string }).answer, "hello");
  } finally {
    server.close();
  }
});
