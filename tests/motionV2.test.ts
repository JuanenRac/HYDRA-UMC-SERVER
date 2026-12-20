// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  MotionConfigError, MotionRefusedError, MotionRequestError, RecentRequestIds, defaultMotionConfig, defaultPresets, effectiveMotion, mergeMotionConfig,
  profileFor, profileIssues, v1CommandFor, validateMotionProfile, validateMotionRequest,
} from "../src/motionV2.ts";
import { defaultSafetyConfig, loadSafetyConfig, mergeSafetyConfig, SafetyLimitsError } from "../src/safetyLimits.ts";

const sdk = path.join(process.env.HYDRA_UMC_SDK_ROOT ?? path.join(process.cwd(), "..", "HYDRA-UMC-SDK"), "conformance", "motion");
const schemaVectors = path.join(sdk, "schema-vectors.json");
const clipVectors = path.join(sdk, "clip-vectors.json");
const JOINTS = { j1: 0, j2: -25, j3: 20, j4: 0, j5: 0, j6: 0 };
const request = (over: Record<string, unknown> = {}) => ({ schema_version: "2.0", motion_type: "joint", target: { joints: { ...JOINTS } }, ...over });
const profile = (over: Record<string, unknown> = {}) => ({ schema_version: "2.0", ...defaultPresets(), enabled: true, ...over });

test("the shared schema vectors of the SDK get their verdict", { skip: !fs.existsSync(schemaVectors) }, () => {
  const doc = JSON.parse(fs.readFileSync(schemaVectors, "utf8"));
  const check = { MotionRequest: validateMotionRequest, MotionProfile: validateMotionProfile } as Record<string, (value: unknown) => void>;
  for (const contract of Object.keys(check)) {
    for (const entry of doc[contract].valid) assert.doesNotThrow(() => check[contract](entry.payload), `${contract} valid: ${entry.name}`);
    for (const entry of doc[contract].invalid) assert.throws(() => check[contract](entry.payload), MotionRequestError, `${contract} invalid: ${entry.name}`);
  }
});

test("the shared clip vectors of the SDK give the same effective values", { skip: !fs.existsSync(clipVectors) }, () => {
  const doc = JSON.parse(fs.readFileSync(clipVectors, "utf8"));
  assert.ok(doc.cases.length >= 10);
  for (const item of doc.cases) {
    const result = effectiveMotion(item.request, item.profile);
    assert.deepEqual(result.effective, item.effective, item.name);
    assert.deepEqual(result.clipped, item.clipped, item.name);
  }
  for (const item of doc.refused) assert.throws(() => effectiveMotion(item.request, item.profile), (error: unknown) => error instanceof MotionRequestError || error instanceof MotionRefusedError, item.name);
});

test("a value that is not understood refuses the whole request, and no zero or null means no limit", () => {
  for (const name of ["speed_pct", "accel_pct", "tcp_speed_limit_mm_s", "stop_min_speed_mm_s", "max_plans", "max_attempts", "deadline_ms", "valid_for_ms", "stop_ramp_ms"]) {
    for (const bad of [0, null, "5", true, Number.NaN, Infinity]) {
      assert.throws(() => validateMotionRequest(request({ [name]: bad })), MotionRequestError, `${name} = ${String(bad)}`);
    }
  }
  assert.throws(() => validateMotionRequest(request({ motion_type: "stop" })), MotionRequestError);
  assert.throws(() => validateMotionRequest(request({ turbo: true })), MotionRequestError);
  assert.throws(() => validateMotionRequest(null), MotionRequestError);
});

test("the machine is off unless it says otherwise, and a type that is not allowed is refused", () => {
  assert.throws(() => effectiveMotion(request(), profile({ enabled: false })), MotionRefusedError);
  const { enabled: _enabled, ...withoutSwitch } = profile();
  assert.throws(() => effectiveMotion(request(), withoutSwitch), MotionRefusedError);
  assert.throws(() => effectiveMotion(request(), profile({ allowedTypes: [] })), MotionRefusedError);
});

test("a request can only tighten, ten thousand cases with a fixed seed", () => {
  let state = 20261202;
  const rand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const uniform = (low: number, high: number) => Math.round((low + rand() * (high - low)) * 1000) / 1000;
  const names = ["slow", "medium", "fast"] as const;
  for (let i = 0; i < 10000; i++) {
    const machine: any = profile({ maxPreset: names[Math.floor(rand() * 3)] });
    const asked: any = request({ preset: [...names, "custom"][Math.floor(rand() * 4)] });
    if (rand() < 0.8) asked.speed_pct = uniform(1, 100);
    if (rand() < 0.8) asked.tcp_speed_limit_mm_s = uniform(1, 250);
    if (rand() < 0.8) asked.end_tolerance = { pos_mm: uniform(0.01, 5), rot_deg: uniform(0.01, 5) };
    if (rand() < 0.8) asked.end_settle_ms = Math.floor(rand() * 5001);
    if (rand() < 0.8) asked.stop_ramp_ms = 20 + Math.floor(rand() * 1981);
    if (rand() < 0.8) asked.deadline_ms = 100 + Math.floor(rand() * 599900);
    const { effective } = effectiveMotion(asked, machine);
    const ceiling = machine[effective.limits_of as string];
    assert.ok(names.indexOf(effective.limits_of as any) <= names.indexOf(machine.maxPreset), String(i));
    assert.ok((effective.tcp_speed_limit_mm_s as number) <= Math.min(ceiling.tcp_speed_limit_mm_s, 250), String(i));
    assert.ok((effective.speed_pct as number) <= ceiling.speed_pct, String(i));
    assert.ok((effective.end_tolerance as any).pos_mm <= ceiling.end_tolerance.pos_mm, String(i));
    assert.ok((effective.end_settle_ms as number) >= ceiling.end_settle_ms, String(i));
    assert.ok((effective.stop_ramp_ms as number) >= ceiling.stop_ramp_ms, String(i));
    assert.ok((effective.deadline_ms as number) <= ceiling.deadline_ms, String(i));
    if ("tcp_speed_limit_mm_s" in asked) assert.ok((effective.tcp_speed_limit_mm_s as number) <= asked.tcp_speed_limit_mm_s, String(i));
  }
});

test("a request becomes a version 1 command, and linear and circular are not carried out", () => {
  assert.deepEqual(v1CommandFor(effectiveMotion(request(), profile()).effective), { command: "joints", params: { joints: JOINTS } });
  const jog = effectiveMotion(request({ motion_type: "jog", target: { axis: "x", amount: 3 } }), profile()).effective;
  assert.deepEqual(v1CommandFor(jog), { command: "jog", params: { axis: "x", amount: 3, absolute: false, target: "robot" } });
  assert.equal(v1CommandFor(effectiveMotion(request({ motion_type: "home", target: {} }), profile()).effective).command, "reset");
  assert.equal(v1CommandFor(effectiveMotion(request({ motion_type: "stop_ramp", target: {} }), profile()).effective).command, "pause");
  assert.throws(() => v1CommandFor({ motion_type: "linear", target: {} }), MotionRefusedError);
});

test("the motion section is off as shipped, strict, and refuses what this server does not carry out", () => {
  const base = defaultSafetyConfig();
  assert.equal(base.motion.enabled, false);
  assert.equal(base.motion.maxPreset, "slow");
  assert.equal(mergeSafetyConfig(base, { motion: { enabled: true } }).motion.enabled, true);
  for (const bad of [
    { enabled: "yes" }, { maxPreset: "custom" }, { turbo: 1 }, { allowedTypes: ["linear"] }, { allowedTypes: ["jog", "jog"] },
    { presets: { slow: { tcp_speed_limit_mm_s: 0 } } }, { presets: { fast: { tcp_speed_limit_mm_s: 251 } } }, { presets: { slow: { tcp_speed_limit_mm_s: 200 } } },
    { presets: { slow: { end_tolerance: null } } }, { presets: { turbo: {} } }, { requireEvidenceToComplete: false }, { defaultPreset: "fast" },
    { models: { parol6: { presets: { slow: { deadline_ms: 5 } } } } },
  ]) {
    assert.throws(() => mergeSafetyConfig(base, { motion: bad }), SafetyLimitsError, JSON.stringify(bad));
  }
  const raised = mergeMotionConfig(defaultMotionConfig(), { maxPreset: "fast", presets: { slow: { tcp_speed_limit_mm_s: 40 } }, models: { "Parol6 (6-DOF)": { presets: { slow: { tcp_speed_limit_mm_s: 20 } } } } });
  assert.equal(profileFor(raised, "parol6").slow.tcp_speed_limit_mm_s, 20);
  assert.equal(profileFor(raised, "other").slow.tcp_speed_limit_mm_s, 40);
  assert.deepEqual(profileIssues(profileFor(raised, "parol6")), []);
});

test("a motion section that is not valid keeps version 2.0 off and the rest of the file in force", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "motion-cfg-"));
  try {
    const file = path.join(dir, "safety-limits.json");
    const lines: string[] = [];
    fs.writeFileSync(file, JSON.stringify({ jog: { armRequired: true }, motion: { enabled: true, presets: { fast: { tcp_speed_limit_mm_s: 9999 } } } }));
    const loaded = loadSafetyConfig(file, (line) => lines.push(line));
    assert.equal(loaded.motion.enabled, false);
    assert.equal(loaded.jog.armRequired, true);
    assert.ok(lines.some((line) => line.includes("motion section")));
    fs.writeFileSync(file, JSON.stringify({ motion: { enabled: true } }));
    assert.equal(loadSafetyConfig(file).motion.enabled, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a repeated request id is told apart until it is forgotten or old", () => {
  const ids = new RecentRequestIds(1000, 3);
  assert.equal(ids.remember("a", 0), true);
  assert.equal(ids.remember("a", 10), false);
  ids.forget("a");
  assert.equal(ids.remember("a", 20), true);
  assert.equal(ids.remember("a", 5000), true);
  for (const key of ["b", "c", "d"]) ids.remember(key, 6000);
  assert.equal(ids.remember("b", 6001), false);
});
