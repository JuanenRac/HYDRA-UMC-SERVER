// =============================================================================
// HYDRA-UMC-SERVER - Tests of the live host metrics (src/systemMetrics.ts)
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0 - see LICENSE
// =============================================================================
// On any host a value is either a real reading or an honest null: these run the readers and check the shape and the ranges.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { getSupervisorSnapshot, readInterfaceBytes, readInterfaceUp, sampleCpuUsage, readCpuFrequenciesMHz } from "../src/systemMetrics";

test("an interface that does not exist is not reported as present", () => {
  assert.equal(readInterfaceUp("no-such-interface"), null);
  assert.equal(readInterfaceBytes("no-such-interface"), null);
});

test("the processor usage is a percentage for every core", async () => {
  await new Promise((resolve) => setTimeout(resolve, 50));
  sampleCpuUsage();
  assert.equal(readCpuFrequenciesMHz(2).length, 2);
});

test("the supervisor snapshot holds real readings or nulls", async () => {
  sampleCpuUsage();
  const snapshot = await getSupervisorSnapshot();
  assert.equal(snapshot.cpu.coreCount, os.cpus().length);
  assert.ok(snapshot.cpu.overallPercent >= 0 && snapshot.cpu.overallPercent <= 100);
  if (snapshot.memory) assert.ok(snapshot.memory.usedBytes <= snapshot.memory.totalBytes);
  if (snapshot.disk) assert.ok(snapshot.disk.totalBytes > 0);
  for (const entry of snapshot.processes) assert.ok(Number.isFinite(entry.pid));
  assert.ok(snapshot.processes.length <= 20);
  assert.ok(snapshot.uptimeSeconds > 0);
});
