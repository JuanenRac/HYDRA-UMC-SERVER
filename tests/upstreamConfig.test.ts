// =============================================================================
// HYDRA-UMC SERVER - tests/upstreamConfig.test.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
import assert from "node:assert/strict";
import { test } from "node:test";
import { isAssistantReplyForRequest, validateVoiceTurnPayload } from "../src/upstreamConfig.ts";

const turn = { type: "voice_turn", requestId: "r-1", transcript: "stop", locale: "en" };

test("a voice turn is accepted only with every field in range", () => {
  assert.equal(validateVoiceTurnPayload(turn), null);
  for (const payload of [null, [], "x", { ...turn, type: "other" }, { ...turn, requestId: "a b" }, { ...turn, transcript: "  " },
    { ...turn, transcript: "x".repeat(501) }, { ...turn, locale: "e" }]) {
    assert.equal(typeof validateVoiceTurnPayload(payload), "string");
  }
});

test("a reply counts only for its own request and with every field", () => {
  const reply = { type: "assistant_reply", requestId: "r-1", text: "done", level: "info", speak: false, requiresConfirmation: false };
  assert.equal(isAssistantReplyForRequest(reply, "r-1"), true);
  assert.equal(isAssistantReplyForRequest(reply, "r-2"), false);
  for (const payload of [null, [], { ...reply, type: "x" }, { ...reply, text: "" }, { ...reply, speak: "no" }]) {
    assert.equal(isAssistantReplyForRequest(payload, "r-1"), false);
  }
});
