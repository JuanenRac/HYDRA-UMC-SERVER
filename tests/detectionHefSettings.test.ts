// =============================================================================
// HYDRA-UMC SERVER - tests/detectionHefSettings.test.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { writeDetectionHefSettings } from "../src/detectionHefSettings.ts";

test("the detection file is written whole, and a write that cannot be done leaves nothing behind", () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "hef-"));
  const written = writeDetectionHefSettings(data, true);
  assert.equal(fs.readFileSync(written, "utf-8"), '{"acceptLoadedReports":true}\n');
  fs.mkdirSync(path.join(data, "taken", "inside"), { recursive: true });
  assert.throws(() => writeDetectionHefSettings(data, false, "taken"));
  assert.throws(() => writeDetectionHefSettings(data, false, "a\0b"));
  assert.equal(fs.readdirSync(data).some((name) => name.endsWith(".tmp")), false);
});
