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

  const calls: string[] = [];
  let outcome: { stoppedCount: number; failedCount: number; persisted: boolean } | Error = { stoppedCount: 2, failedCount: 0, persisted: true };
  const app = express();
  app.use(express.json());
  registerAssistantRoutes(app, {
    authenticate: (req: any, _res: any, next: () => void) => { req.user = { id: "u1", username: "operator", role: "operator" }; next(); },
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
  } finally {
    server.close();
    voice.close();
    // the runtime announces the server on the network, which would keep the test process alive
    (await import("../src/runtime")).bonjour.destroy();
  }
});
