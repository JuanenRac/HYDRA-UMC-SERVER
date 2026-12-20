// =============================================================================
// HYDRA-UMC SERVER - tests/orchestratorConfigFile.test.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { OrchestratorConfigError, readRetryServer, writeRetryServer } from "../src/orchestratorConfigFile.ts";

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "orch-file-"));

test("retry_server is on unless the file says false, and writing it keeps every other key", () => {
  const file = path.join(folder(), "orchestrator.json");
  assert.equal(readRetryServer(file), true);
  fs.writeFileSync(file, JSON.stringify({ listen: "a", estop: { timeout_s: 3 } }));
  writeRetryServer(file, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf-8")), { listen: "a", estop: { timeout_s: 3, retry_server: false } });
  assert.equal(readRetryServer(file), false);
});

test("a file that is not a JSON object is left as it is and a failed write leaves nothing behind", () => {
  const dir = folder();
  const bad = path.join(dir, "bad.json");
  for (const text of ["{", "[1]"]) {
    fs.writeFileSync(bad, text);
    assert.throws(() => writeRetryServer(bad, true), OrchestratorConfigError);
    assert.equal(fs.readFileSync(bad, "utf-8"), text);
  }
  fs.writeFileSync(bad, "  ");
  assert.equal(readRetryServer(bad), true);
  assert.throws(() => readRetryServer(dir), OrchestratorConfigError);
  assert.throws(() => writeRetryServer(path.join(dir, "a.json"), "yes" as unknown as boolean), OrchestratorConfigError);
  assert.throws(() => writeRetryServer(path.join(bad, "inside", "a.json"), true), OrchestratorConfigError);
  assert.deepEqual(fs.readdirSync(dir), ["bad.json"]);
});
