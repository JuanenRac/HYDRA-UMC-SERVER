import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSettingsStore } from "../src/settingsStore.ts";
import { pointsCopyOf } from "../src/settingsBackups.ts";

const tree = () => ({ controllers: [{ id: "c1", robots: [
  { id: 1, name: "One", recordedPoints: [{ n: 1 }, { n: 2 }, { n: 3 }] },
  { id: 2, name: "Two", recordedPoints: [{ n: 9 }] },
] }] });

async function damaged() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "points-"));
  const first = createSettingsStore(dir, { log: () => undefined });
  await first.queueSettingsWrite(tree());
  const file = first.getPointsPath("c1", 1);
  fs.writeFileSync(file, '[{"n":1},');
  return { dir, file };
}

test("a damaged points file is set aside and never replaced by an empty list", async () => {
  const { dir, file } = await damaged();
  const lines: string[] = [];
  const store = createSettingsStore(dir, { log: (m) => lines.push(m) });
  const settings = store.getSettings();
  assert.deepEqual(settings.controllers[0].robots[0].recordedPoints, []);
  assert.equal(settings.controllers[0].robots[1].recordedPoints.length, 1);
  settings.controllers[0].robots[1].name = "Renamed";
  await store.queueSettingsWrite(settings);
  store.loadFullSettingsFromDisk();
  await store.queueSettingsWrite(settings);
  assert.equal(fs.existsSync(file), false);
  const aside = fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith("1.json.corrupt-"));
  assert.equal(aside.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), aside[0]), "utf-8"), '[{"n":1},');
  assert.ok(lines.some((m) => m.includes("damaged")));
});

test("new points recorded for that robot are saved again", async () => {
  const { dir, file } = await damaged();
  const store = createSettingsStore(dir, { log: () => undefined });
  const settings = store.getSettings();
  settings.controllers[0].robots[0].recordedPoints = [{ n: 7 }];
  await store.queueSettingsWrite(settings);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf-8")), [{ n: 7 }]);
});

test("a file that cannot be read is left alone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "points-"));
  const first = createSettingsStore(dir, { log: () => undefined });
  await first.queueSettingsWrite(tree());
  const file = first.getPointsPath("c1", 1);
  // A directory in the place of the file: reading it fails with an error that is not "no such file".
  fs.rmSync(file);
  fs.mkdirSync(file);
  const store = createSettingsStore(dir, { log: () => undefined });
  const settings = store.getSettings();
  assert.deepEqual(settings.controllers[0].robots[0].recordedPoints, []);
  await store.queueSettingsWrite(settings);
  assert.ok(fs.statSync(file).isDirectory());
});

test("the automatic copy of the settings carries the points", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "points-"));
  const copies: string[] = [];
  const store = createSettingsStore(dir, { log: () => undefined, backupIntervalMs: 0, onBackup: (p) => copies.push(p) });
  await store.queueSettingsWrite(tree());
  await store.queueSettingsWrite(tree());
  assert.equal(JSON.parse(fs.readFileSync(path.join(pointsCopyOf(copies[0]), "c1", "1.json"), "utf-8")).length, 3);
});

test("the robots whose points file is damaged are reported, also after a restart", async () => {
  const { dir, file } = await damaged();
  const store = createSettingsStore(dir, { log: () => undefined });
  const settings = store.getSettings();
  assert.deepEqual(store.pointsProblems(settings), [{ controllerId: "c1", robotId: 1, kind: "damaged" }]);
  // A save after a restart, with the list still empty, does not create the file and so does not hide the problem.
  const restarted = createSettingsStore(dir, { log: () => undefined });
  const again = restarted.getSettings();
  await restarted.queueSettingsWrite({ ...again, pointsProblems: restarted.pointsProblems(again) });
  assert.equal(fs.existsSync(file), false);
  assert.equal(restarted.pointsProblems(again).length, 1);
  assert.equal(fs.readFileSync(restarted.getSettingsPath(), "utf-8").includes("pointsProblems"), false);
  again.controllers[0].robots[0].recordedPoints = [{ n: 7 }];
  await restarted.queueSettingsWrite(again);
  assert.deepEqual(restarted.pointsProblems(again), []);
});

test("a file that cannot be read is reported", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "points-"));
  const first = createSettingsStore(dir, { log: () => undefined });
  await first.queueSettingsWrite(tree());
  const file = first.getPointsPath("c1", 1);
  fs.rmSync(file);
  fs.mkdirSync(file);
  const store = createSettingsStore(dir, { log: () => undefined });
  assert.deepEqual(store.pointsProblems(store.getSettings()), [{ controllerId: "c1", robotId: 1, kind: "unreadable" }]);
});
