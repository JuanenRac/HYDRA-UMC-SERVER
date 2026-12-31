// =============================================================================
// HYDRA-UMC-SERVER - Tests of the spoken stop (src/routes/assistantRoutes.ts)
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0 - see LICENSE
// =============================================================================
// A stop said aloud is carried out by the server, and "stopped" is only said when every robot confirmed it.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";

let reply: Record<string, unknown> = {};

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

test("a spoken stop is carried out and its result is what is said", async () => {
  const voice = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(reply)); });
  });
  process.env.HYDRA_UMC_VOICE_UI_URL = await listen(voice);
  process.env.HYDRA_UMC_VOICE_UI_TOKEN = "test-token";
  // the address of the Voice UI is read when the module is loaded
  const { registerAssistantRoutes } = await import("../src/routes/assistantRoutes");
  const { makeTrustedNetworksGate, resolveTrustedNetworks } = await import("../src/trustedNetworks");

  const calls: string[] = [];
  let signedIn = true;
  // no range counts as the house, so the loopback of the test is "outside"
  let networks = resolveTrustedNetworks(false, { outside: "view", local: [] });
  const refusals: string[] = [];
  let outcome: { stoppedCount: number; failedCount: number; persisted: boolean } | Error = { stoppedCount: 2, failedCount: 0, persisted: true };
  const app = express();
  app.use(express.json());
  app.use(makeTrustedNetworksGate(() => networks, { record: (entry) => { refusals.push(entry.outcome); } }));
  registerAssistantRoutes(app, {
    authenticate: (req: any, res: any, next: () => void) => { if (!signedIn) return res.status(401).json({ error: "sign in" }); req.user = { id: "u1", username: "operator", role: "operator" }; next(); },
    getSettings: () => ({ controllers: [] }),
    security: { voiceOptions: () => ({}) } as any,
    stopAll: async (user: any) => {
      calls.push(user.username);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  const server = http.createServer(app);
  const base = await listen(server);
  const post = async (path: string, body: unknown) => (await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;
  const turn = { type: "voice_turn", requestId: "r1", source: "watch", transcript: "stop", locale: "es-ES", capturedAtUtc: new Date().toISOString() };
  const stopReply = { type: "assistant_reply", requestId: "r1", text: "Stop requested.", level: "WARNING", speak: true, requiresConfirmation: false, priority: "safety-stop", intent: { name: "stop", entities: {} } };

  try {
    reply = { ...stopReply };
    const done = await post("/api/voice/turn", turn);
    assert.deepEqual(calls, ["operator"]);
    assert.equal(done.messageCode, "stop_confirmed");
    assert.equal(done.textLanguage, "es");
    assert.deepEqual(done.stop, { executedBy: "server", confirmed: true, stoppedCount: 2, failedCount: 0, persisted: true });

    for (const failed of [{ stoppedCount: 1, failedCount: 1, persisted: true }, { stoppedCount: 0, failedCount: 0, persisted: true }, new Error("boom")]) {
      outcome = failed;
      reply = { ...stopReply };
      const not = await post("/api/voice/turn", turn);
      assert.equal(not.messageCode, "stop_unconfirmed");
      assert.equal(not.stop.confirmed, false);
      assert.match(not.text, /NO confirmada/);
    }

    // a stop that waits for a confirmation, and any other request, stop nothing
    calls.length = 0;
    outcome = { stoppedCount: 2, failedCount: 0, persisted: true };
    reply = { ...stopReply, priority: undefined, requiresConfirmation: true };
    assert.equal((await post("/api/voice/turn", turn)).stop, undefined);
    reply = { ...stopReply, priority: undefined, intent: { name: "go_home", entities: {} }, requiresConfirmation: true };
    assert.equal((await post("/api/voice/turn", turn)).stop, undefined);
    assert.equal(calls.length, 0);

    // the confirmation of a stop carries it out
    reply = { type: "confirmation_result", status: "confirmed", requestId: "r1", subject: "operator", intent: { name: "stop", entities: {} } };
    const confirmed = await post("/api/voice/confirm", { confirmationToken: "tok", locale: "en-GB" });
    assert.equal(confirmed.stop.confirmed, true);
    assert.equal(confirmed.text, "Stopped: every robot confirmed it.");
    reply = { type: "confirmation_result", status: "expired" };
    assert.equal((await post("/api/voice/confirm", { confirmationToken: "tok" })).stop, undefined);
    assert.equal(calls.length, 1);

    // from outside under the view policy a spoken stop is carried out, at once or on its confirmation
    networks = resolveTrustedNetworks(true, { outside: "view", local: [] });
    calls.length = 0;
    reply = { ...stopReply };
    assert.equal((await post("/api/voice/turn", turn)).stop.confirmed, true);
    reply = { type: "confirmation_result", status: "confirmed", requestId: "r1", subject: "operator", intent: { name: "stop", entities: {} } };
    assert.equal((await post("/api/voice/confirm", { confirmationToken: "tok" })).stop.confirmed, true);
    assert.equal(calls.length, 2);
    assert.equal(refusals.length, 0);

    // and any other spoken order is refused, with nothing of its answer
    reply = { ...stopReply, priority: undefined, intent: { name: "go_home", entities: {} }, requiresConfirmation: true, confirmationToken: "secret" };
    const refused = await post("/api/voice/turn", turn);
    assert.equal(refused.code, "remote-policy");
    assert.equal(refused.confirmationToken, undefined);
    reply = { type: "confirmation_result", status: "confirmed", requestId: "r1", subject: "operator", intent: { name: "go_home", entities: {} } };
    assert.equal((await post("/api/voice/confirm", { confirmationToken: "tok" })).code, "remote-policy");
    assert.deepEqual(refusals, ["refused", "refused"]);
    assert.equal(calls.length, 2);

    // a stop from outside still needs the caller signed in
    signedIn = false;
    reply = { ...stopReply };
    assert.equal((await post("/api/voice/turn", turn)).error, "sign in");
    assert.equal(calls.length, 2);
  } finally {
    server.close();
    voice.close();
    // the runtime announces the server on the network, which would keep the test process alive
    (await import("../src/runtime")).bonjour.destroy();
  }
});

test("the voice relay and the watch status answer from the data of the server", async () => {
  let status = 200;
  let answer: unknown = {};
  const voice = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(answer)); });
  });
  // the address of the Voice UI is the one the first test loaded the module with
  const { port } = new URL(process.env.HYDRA_UMC_VOICE_UI_URL as string);
  await new Promise<void>((resolve) => voice.listen(Number(port), "127.0.0.1", () => resolve()));
  const { registerAssistantRoutes } = await import("../src/routes/assistantRoutes");

  let user: unknown = { username: "operator", role: "operator" };
  const events: string[] = [];
  let watch = true;
  const app = express();
  app.use(express.json());
  registerAssistantRoutes(app, {
    authenticate: (req: any, _res: any, next: () => void) => { req.user = user; next(); },
    getSettings: () => ({ settings: { remoteAccess: { watch } }, controllers: [{ robots: [{ id: 3 }] }, {}] }),
    security: { voiceOptions: () => ({}) } as any,
    onVoiceEvent: (event) => events.push(event.event),
    nodeState: () => "normal",
    robotNews: () => ({ state: "live", ageS: 1 }),
    stopAll: async () => ({ stoppedCount: 1, failedCount: 0, persisted: true }),
  });
  const server = http.createServer(app);
  const base = await listen(server);
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  const turn = { type: "voice_turn", requestId: "r2", source: "watch", transcript: "status", locale: "en-GB", options: { x: 1 }, capturedAtUtc: new Date().toISOString() };
  const base_reply = { type: "assistant_reply", requestId: "r2", text: "Later.", level: "NOMINAL", speak: true, requiresConfirmation: false };

  try {
    for (const entities of [{}, { robot_id: "3" }, { robot_id: "9" }]) {
      answer = { ...base_reply, intent: { name: "status", entities } };
      const reply = await post("/api/voice/turn", turn);
      assert.equal(reply.body.messageCode, "status_report");
    }
    answer = { ...base_reply, intent: { name: "query_node", entities: { node: "motor1" } } };
    assert.equal((await post("/api/voice/turn", turn)).body.messageCode, "node_state");

    assert.equal((await post("/api/voice/turn", {})).status, 400);
    assert.equal((await post("/api/voice/confirm", {})).status, 400);
    answer = { type: "assistant_reply" };
    assert.equal((await post("/api/voice/turn", turn)).status, 502);
    answer = { type: "confirmation_result", status: "confirmed", subject: "someone-else", intent: { name: "stop" } };
    assert.ok((await post("/api/voice/confirm", { confirmationToken: "t" })).status >= 400);
    status = 500;
    assert.equal((await post("/api/voice/turn", turn)).status, 502);
    assert.equal((await post("/api/voice/confirm", { confirmationToken: "t" })).status, 502);
    status = 200;

    user = {};
    assert.equal((await post("/api/voice/confirm", { confirmationToken: "t" })).status, 403);
    user = { username: "operator" };

    const system = await (await fetch(`${base}/api/watch/system-status`)).json() as any;
    assert.equal(system.type, "system_status");

    watch = false;
    const asWatch = { "x-hydra-client": "watch" };
    assert.equal((await post("/api/voice/turn", turn, asWatch)).status, 404);
    assert.equal((await post("/api/voice/confirm", { confirmationToken: "t" }, asWatch)).status, 404);
    assert.equal((await fetch(`${base}/api/watch/system-status`, { headers: asWatch })).status, 404);

    await new Promise((resolve) => voice.close(resolve));
    voice.closeAllConnections();
    assert.equal((await post("/api/voice/turn", turn)).status, 503);
    assert.equal((await post("/api/voice/confirm", { confirmationToken: "t" })).status, 503);
    assert.ok(events.includes("turn"));
  } finally {
    server.close();
    voice.close();
  }
});
