// =============================================================================
// HYDRA-UMC SERVER - tests/sweepOrphanedTmpFiles.test.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { sweepOrphanedTmpFiles } from "../src/settingsStore.ts";

test("temporary files left by an interrupted write are removed from the data folder and nothing else", () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-"));
  fs.mkdirSync(path.join(data, "inner"));
  for (const name of ["keep.json", "a.tmp", path.join("inner", "b.tmp")]) fs.writeFileSync(path.join(data, name), "x");
  const lines: string[] = [];
  sweepOrphanedTmpFiles(data, (line) => lines.push(line));
  sweepOrphanedTmpFiles(path.join(data, "missing"), (line) => lines.push(line));
  assert.deepEqual(fs.readdirSync(data).sort(), ["inner", "keep.json"]);
  assert.deepEqual(fs.readdirSync(path.join(data, "inner")), []);
  assert.equal(lines.length, 1);
});
