// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// The numbers of the environment are plain ASCII digits: "0x50", "1e3", "80.0", "+80", "10abc" and digits of other scripts are not numbers.
import test from "node:test";
import assert from "node:assert/strict";
import { plainNumber, plainWhole } from "../src/plainNumber";
import { resolveListenPort } from "../src/listenPort";
import { resolveLogKeep, resolveLogMaxBytes } from "../src/logRotation";
import { intervalFrom } from "../src/telemetryProducer";
import { guardOptionsFromEnv } from "../src/trajectoryGuard";
import { retentionFromEnv } from "../src/ingestFeeds";
import { auditOptionsFromEnv } from "../src/auditLog";

const NOT_PLAIN = ["0x50", "1e3", "+80", "10abc", "8_0", "\u0668\u0660", "\uff18\uff10", "-1", "Infinity", "1".repeat(16), "", "  ", "abc"];

test("plainWhole and plainNumber read plain digits and nothing else", () => {
  assert.equal(plainWhole("80"), 80);
  assert.equal(plainWhole(" 4840 "), 4840);
  assert.equal(plainNumber("0.25"), 0.25);
  assert.equal(plainNumber("30"), 30);
  for (const text of NOT_PLAIN) {
    assert.ok(Number.isNaN(plainWhole(text)), text);
    assert.ok(Number.isNaN(plainNumber(text)), text);
  }
  assert.ok(Number.isNaN(plainWhole("80.0")));
  assert.ok(Number.isNaN(plainNumber("5.")));
  assert.ok(Number.isNaN(plainWhole(undefined)));
});

test("a listen port written in another notation is not used", () => {
  for (const text of ["0x50", "1e3", "80.0", "+80", "\u0668\u0660"]) {
    const r = resolveListenPort({ HYDRA_UMC_SERVER_PORT: text }, 4000);
    assert.equal(r.port, 4000, text);
  }
  assert.equal(resolveListenPort({ HYDRA_UMC_SERVER_PORT: "3100" }, 4000).port, 3100);
});

test("the log rotation settings keep their defaults for text that is not plain digits", () => {
  assert.equal(resolveLogKeep("5"), 5);
  assert.equal(resolveLogKeep("5abc"), 1);
  assert.equal(resolveLogKeep("1e1"), 1);
  assert.equal(resolveLogMaxBytes("131072"), 131072);
  assert.equal(resolveLogMaxBytes("131072abc"), 10 * 1024 * 1024);
  assert.equal(resolveLogMaxBytes("0x20000"), 10 * 1024 * 1024);
});

test("the telemetry interval, the guard limits, the retention and the audit limits ignore other notations", () => {
  const fallback = intervalFrom({});
  for (const text of ["0x1388", "5e3", "+5000"]) assert.equal(intervalFrom({ HYDRA_UMC_TELEMETRY_INTERVAL_MS: text }), fallback, text);
  for (const text of ["1e1", "0x10", "+9", "9abc"]) {
    const o = guardOptionsFromEnv({ HYDRA_UMC_TRAJECTORY_START_TOLERANCE: text });
    assert.equal(o.startTolerance, guardOptionsFromEnv({}).startTolerance, text);
  }
  for (const text of ["0x10", "1e1", "+9"]) {
    const r = retentionFromEnv("HYDRA_UMC_X", { HYDRA_UMC_X_RETENTION_DAYS: text });
    assert.equal(r.maxAgeDays, retentionFromEnv("HYDRA_UMC_X", {}).maxAgeDays, text);
    const a = auditOptionsFromEnv({ HYDRA_UMC_AUDIT_MAX_BYTES: text });
    assert.equal(a.maxBytes, auditOptionsFromEnv({}).maxBytes, text);
  }
});
