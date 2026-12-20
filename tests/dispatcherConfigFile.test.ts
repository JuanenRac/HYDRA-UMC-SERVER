// =============================================================================
// HYDRA-UMC SERVER - tests/dispatcherConfigFile.test.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DispatcherConfigError, readReplanOptions, writeReplanOptions } from "../src/dispatcherConfigFile.ts";

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "jd-file-"));

test("the two options are written and every other key of the file is kept", () => {
  const file = path.join(folder(), "dispatcher.json");
  fs.writeFileSync(file, JSON.stringify({ listen: "a", replan: { max_attempts: 3 } }));
  writeReplanOptions(file, { allowUnconfirmed: true, stopAckTimeoutSeconds: 45 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf-8")), { listen: "a", replan: { max_attempts: 3, allow_unconfirmed: true, stop_ack_timeout_seconds: 45 } });
  assert.deepEqual(readReplanOptions(file), { allowUnconfirmed: true, stopAckTimeoutSeconds: 45 });
});

test("a value out of range is refused and a write that cannot be done leaves nothing behind", () => {
  const dir = folder();
  assert.throws(() => writeReplanOptions(path.join(dir, "a.json"), { allowUnconfirmed: "yes" as unknown as boolean, stopAckTimeoutSeconds: 1 }), DispatcherConfigError);
  assert.throws(() => writeReplanOptions(path.join(dir, "a.json"), { allowUnconfirmed: false, stopAckTimeoutSeconds: 0 }), DispatcherConfigError);
  const blocker = path.join(dir, "blocker");
  fs.writeFileSync(blocker, "x");
  assert.throws(() => writeReplanOptions(path.join(blocker, "inside", "a.json"), { allowUnconfirmed: false, stopAckTimeoutSeconds: 5 }), DispatcherConfigError);
  assert.deepEqual(fs.readdirSync(dir), ["blocker"]);
});
