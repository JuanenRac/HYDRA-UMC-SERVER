// =============================================================================
// HYDRA-UMC-SERVER - src/motionV2.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The motion request of version 2.0 (the MotionRequest and MotionProfile contracts of the SDK), off by default. Evidence: simulator: nothing here has moved a real
// robot, and the numbers of the default presets are a starting point, not measured values.
//
// The rules, in the order they matter:
//  - A request that holds any value this file does not understand is refused WHOLE: an unknown version, type or preset, a field outside the contract, a number out of
//    its range, a value of the wrong type. Nothing is ignored or repaired, and no zero or null means "no limit".
//  - A request can only TIGHTEN what the machine allows. effectiveMotion() takes the stricter of the request and the preset for every field and says what it changed.
//    The server is the one place that clips; a client that clips differently loosens nothing.
//  - The emergency stop (stop, stop-all) is a version 1 command and never goes through here. stop_ramp is a controlled hold, not a safety stop.
//  - Everything is off until the machine turns it on: `enabled` is false as shipped, and effectiveMotion() refuses while it is.
// The same rules, case by case, are in the SDK (conformance/motion/clip-vectors.json and schema-vectors.json), which tests/motionV2.test.ts replays.

export const MOTION_TYPES = ["joint", "linear", "circular", "jog", "home", "stop_ramp"] as const;
export type MotionType = (typeof MOTION_TYPES)[number];
/** The types this server can carry out. linear and circular need an inverse kinematics validated per model and stay refused. */
export const IMPLEMENTED_MOTION_TYPES: readonly MotionType[] = ["joint", "jog", "home", "stop_ramp"];
export const PRESET_NAMES = ["slow", "medium", "fast"] as const;
export type PresetName = (typeof PRESET_NAMES)[number];

/** The hard ceilings: no file and no request can go above them. */
export const MOTION_HARD = {
  tcpSpeedMmS: 250,
  endToleranceMinMm: 0.01,
  endToleranceMaxMm: 5,
  stopRampMinMs: 20,
  stopRampMaxMs: 2000,
  maxPlans: 5,
  maxAttempts: 3,
} as const;
export const DEFAULT_VALID_FOR_MS = 5000;

export interface MotionPreset {
  tcp_speed_limit_mm_s: number;
  speed_pct: number;
  accel_pct: number;
  end_tolerance: { pos_mm: number; rot_deg: number };
  end_settle_ms: number;
  stop_ramp_ms: number;
  stop_min_speed_mm_s: number;
  deadline_ms: number;
}

/** The presets of departure: values to start from, not measured ones. */
export function defaultPresets(): Record<PresetName, MotionPreset> {
  return {
    slow: { tcp_speed_limit_mm_s: 50, speed_pct: 30, accel_pct: 30, end_tolerance: { pos_mm: 0.5, rot_deg: 0.5 }, end_settle_ms: 300, stop_ramp_ms: 400, stop_min_speed_mm_s: 2, deadline_ms: 120000 },
    medium: { tcp_speed_limit_mm_s: 150, speed_pct: 60, accel_pct: 60, end_tolerance: { pos_mm: 1, rot_deg: 1 }, end_settle_ms: 200, stop_ramp_ms: 300, stop_min_speed_mm_s: 5, deadline_ms: 60000 },
    fast: { tcp_speed_limit_mm_s: 250, speed_pct: 100, accel_pct: 100, end_tolerance: { pos_mm: 2, rot_deg: 2 }, end_settle_ms: 100, stop_ramp_ms: 250, stop_min_speed_mm_s: 10, deadline_ms: 30000 },
  };
}

/** The MotionProfile contract of the SDK: the presets of one machine or model and the switches. */
export interface MotionProfile {
  schema_version: "2.0";
  slow: MotionPreset;
  medium: MotionPreset;
  fast: MotionPreset;
  maxPreset?: PresetName;
  defaultPreset?: PresetName;
  allowedTypes?: MotionType[];
  enabled?: boolean;
}

/** A request is not understood: it is refused whole (400). */
export class MotionRequestError extends Error {
  constructor(message: string, readonly code: string = "invalid-motion-request") {
    super(message);
  }
}
/** The request is well formed but the machine does not take it (the switch is off, or the type is not allowed). */
export class MotionRefusedError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

const IDENTIFIER = /^[A-Za-z0-9._:-]{1,64}$/;
const JOINT_NAMES = ["j1", "j2", "j3", "j4", "j5", "j6"];
const POSE_FIELDS = ["x", "y", "z", "a", "b", "c", "frame"];
const AXES = ["x", "y", "z", "a", "b", "c"];
const REQUEST_FIELDS = [
  "schema_version", "motion_type", "target", "preset", "speed_pct", "accel_pct", "end_tolerance", "end_settle_ms", "stop_ramp_ms", "stop_min_speed_mm_s",
  "tcp_speed_limit_mm_s", "max_plans", "max_attempts", "deadline_ms", "valid_for_ms", "request_id", "seq", "dry_run",
];
const PRESET_FIELDS = ["tcp_speed_limit_mm_s", "speed_pct", "accel_pct", "end_tolerance", "end_settle_ms", "stop_ramp_ms", "stop_min_speed_mm_s", "deadline_ms"];
const TARGET_FIELDS = ["joints", "pose", "via", "axis", "amount", "absolute"];
const TARGET_RULES: Record<MotionType, { needed: string[]; optional: string[] }> = {
  joint: { needed: ["joints"], optional: [] },
  linear: { needed: ["pose"], optional: [] },
  circular: { needed: ["via", "pose"], optional: [] },
  jog: { needed: ["axis", "amount"], optional: ["absolute"] },
  home: { needed: [], optional: [] },
  stop_ramp: { needed: [], optional: [] },
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const has = (object: Record<string, unknown>, name: string): boolean => Object.prototype.hasOwnProperty.call(object, name);
const fail = (message: string): never => {
  throw new MotionRequestError(message);
};

function onlyFields(object: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(object).filter((name) => !allowed.includes(name)).sort();
  if (unknown.length) fail(`${label}: unsupported field(s): ${unknown.join(", ")}`);
}
function needFields(object: Record<string, unknown>, needed: readonly string[], label: string): void {
  for (const name of needed) if (!has(object, name)) fail(`${label}: missing required field: ${name}`);
}
function realIn(object: Record<string, unknown>, name: string, low?: number, high?: number): number {
  const value = object[name];
  if (typeof value !== "number" || !Number.isFinite(value)) return fail(`${name} must be a finite number`);
  if (low !== undefined && value < low) return fail(`${name} must be at least ${low}`);
  if (high !== undefined && value > high) return fail(`${name} must be at most ${high}`);
  return value;
}
function wholeIn(object: Record<string, unknown>, name: string, low: number, high?: number): number {
  const value = object[name];
  if (typeof value !== "number" || !Number.isInteger(value) || value < low || (high !== undefined && value > high)) {
    return fail(`${name} must be an integer from ${low}${high !== undefined ? ` to ${high}` : ""}`);
  }
  return value;
}
function oneOf(object: Record<string, unknown>, name: string, allowed: readonly string[]): string {
  const value = object[name];
  if (typeof value !== "string" || !allowed.includes(value)) return fail(`${name} must be one of ${allowed.join(", ")}`);
  return value;
}
function version(object: Record<string, unknown>): void {
  if (object.schema_version !== "2.0") fail("schema_version must be '2.0'");
}
function checkPose(value: unknown, label: string): void {
  if (!isObject(value)) return fail(`${label} must be an object`);
  needFields(value, POSE_FIELDS, label);
  onlyFields(value, POSE_FIELDS, label);
  for (const name of POSE_FIELDS.slice(0, -1)) realIn(value, name);
  if (typeof value.frame !== "string" || !IDENTIFIER.test(value.frame)) fail(`${label}.frame must be 1 to 64 letters, digits, dots, colons, dashes or underscores`);
}
function checkTolerance(value: unknown, label: string): void {
  if (!isObject(value)) return fail(`${label} must be an object`);
  needFields(value, ["pos_mm", "rot_deg"], label);
  onlyFields(value, ["pos_mm", "rot_deg"], label);
  realIn(value, "pos_mm", MOTION_HARD.endToleranceMinMm, MOTION_HARD.endToleranceMaxMm);
  realIn(value, "rot_deg", MOTION_HARD.endToleranceMinMm, MOTION_HARD.endToleranceMaxMm);
}

/** The checks of the MotionRequest contract (version 2.0). Throws MotionRequestError for anything it does not understand: the whole request is refused. */
export function validateMotionRequest(payload: unknown): asserts payload is Record<string, unknown> {
  if (!isObject(payload)) return fail("payload must be an object");
  needFields(payload, ["schema_version", "motion_type", "target"], "payload");
  onlyFields(payload, REQUEST_FIELDS, "payload");
  version(payload);
  const motionType = oneOf(payload, "motion_type", MOTION_TYPES) as MotionType;
  const target = payload.target;
  if (!isObject(target)) return fail("target must be an object");
  onlyFields(target, TARGET_FIELDS, "target");
  const rule = TARGET_RULES[motionType];
  needFields(target, rule.needed, "target");
  onlyFields(target, [...rule.needed, ...rule.optional], `target of a ${motionType} move`);
  if (has(target, "joints")) {
    const joints = target.joints;
    if (!isObject(joints)) return fail("target.joints must be an object");
    needFields(joints, JOINT_NAMES, "target.joints");
    onlyFields(joints, JOINT_NAMES, "target.joints");
    for (const name of JOINT_NAMES) realIn(joints, name);
  }
  if (has(target, "pose")) checkPose(target.pose, "target.pose");
  if (has(target, "via")) checkPose(target.via, "target.via");
  if (has(target, "axis")) oneOf(target, "axis", AXES);
  if (has(target, "amount")) realIn(target, "amount");
  if (has(target, "absolute") && typeof target.absolute !== "boolean") fail("target.absolute must be true or false");
  if (has(payload, "preset")) oneOf(payload, "preset", [...PRESET_NAMES, "custom"]);
  for (const name of ["speed_pct", "accel_pct"]) if (has(payload, name)) realIn(payload, name, 1, 100);
  if (has(payload, "end_tolerance")) checkTolerance(payload.end_tolerance, "end_tolerance");
  if (has(payload, "end_settle_ms")) wholeIn(payload, "end_settle_ms", 0, 5000);
  if (has(payload, "stop_ramp_ms")) wholeIn(payload, "stop_ramp_ms", MOTION_HARD.stopRampMinMs, MOTION_HARD.stopRampMaxMs);
  if (has(payload, "stop_min_speed_mm_s")) realIn(payload, "stop_min_speed_mm_s", 0.5, 50);
  if (has(payload, "tcp_speed_limit_mm_s")) realIn(payload, "tcp_speed_limit_mm_s", 1, MOTION_HARD.tcpSpeedMmS);
  if (has(payload, "max_plans")) wholeIn(payload, "max_plans", 1, MOTION_HARD.maxPlans);
  if (has(payload, "max_attempts")) wholeIn(payload, "max_attempts", 1, MOTION_HARD.maxAttempts);
  if (has(payload, "deadline_ms")) wholeIn(payload, "deadline_ms", 100, 600000);
  if (has(payload, "valid_for_ms")) wholeIn(payload, "valid_for_ms", 100, 60000);
  if (has(payload, "request_id") && !(typeof payload.request_id === "string" && IDENTIFIER.test(payload.request_id))) {
    fail("request_id must be 1 to 64 letters, digits, dots, colons, dashes or underscores");
  }
  if (has(payload, "seq")) wholeIn(payload, "seq", 1);
  if (has(payload, "dry_run") && typeof payload.dry_run !== "boolean") fail("dry_run must be true or false");
}

function checkPreset(value: unknown, label: string): void {
  if (!isObject(value)) return fail(`${label} must be an object`);
  needFields(value, PRESET_FIELDS, label);
  onlyFields(value, PRESET_FIELDS, label);
  realIn(value, "tcp_speed_limit_mm_s", 1, MOTION_HARD.tcpSpeedMmS);
  realIn(value, "speed_pct", 1, 100);
  realIn(value, "accel_pct", 1, 100);
  checkTolerance(value.end_tolerance, `${label}.end_tolerance`);
  wholeIn(value, "end_settle_ms", 0, 5000);
  wholeIn(value, "stop_ramp_ms", MOTION_HARD.stopRampMinMs, MOTION_HARD.stopRampMaxMs);
  realIn(value, "stop_min_speed_mm_s", 0.5, 50);
  wholeIn(value, "deadline_ms", 100, 600000);
}

/** The checks of the MotionProfile contract (version 2.0): three complete presets, every number a ceiling within the hard ceilings. */
export function validateMotionProfile(payload: unknown): asserts payload is MotionProfile {
  if (!isObject(payload)) return fail("payload must be an object");
  needFields(payload, ["schema_version", "slow", "medium", "fast"], "payload");
  onlyFields(payload, ["schema_version", ...PRESET_NAMES, "maxPreset", "defaultPreset", "allowedTypes", "enabled"], "payload");
  version(payload);
  for (const name of PRESET_NAMES) checkPreset(payload[name], name);
  for (const name of ["maxPreset", "defaultPreset"]) if (has(payload, name)) oneOf(payload, name, PRESET_NAMES);
  if (has(payload, "allowedTypes")) {
    const types = payload.allowedTypes;
    if (!Array.isArray(types)) return fail("allowedTypes must be a list");
    if (!types.every((item) => typeof item === "string" && (MOTION_TYPES as readonly string[]).includes(item))) fail(`allowedTypes must only hold ${MOTION_TYPES.join(", ")}`);
    if (new Set(types).size !== types.length) fail("allowedTypes must not repeat a type");
  }
  if (has(payload, "enabled") && typeof payload.enabled !== "boolean") fail("enabled must be true or false");
}

export interface ClippedValue {
  field: string;
  requested: unknown;
  applied: unknown;
  reason: string;
}
export interface EffectiveMotion {
  effective: Record<string, unknown>;
  clipped: ClippedValue[];
}

const deepCopy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * The request as the machine will take it. Every field takes the stricter of the request and the preset (a lower speed, a tighter tolerance, a longer settle,
 * a ramp that is not shorter than the minimum, a shorter deadline); a field the request does not carry takes the value of the preset, never "no limit".
 * `clipped` lists every value the request asked for and did not get. Throws MotionRequestError for a request or a profile that does not validate and
 * MotionRefusedError while the profile is not enabled or when the type is not allowed.
 */
export function effectiveMotion(request: unknown, profile: unknown): EffectiveMotion {
  validateMotionRequest(request);
  validateMotionProfile(profile);
  const asked = request as Record<string, any>;
  const machine = profile as MotionProfile;
  if (machine.enabled !== true) throw new MotionRefusedError("motion requests of version 2.0 are off", "motion-v2-disabled");
  const allowed = machine.allowedTypes ?? ["joint", "jog", "home", "stop_ramp"];
  if (!allowed.includes(asked.motion_type)) throw new MotionRefusedError(`motion type ${asked.motion_type} is not allowed on this machine`, "motion-type-not-allowed");
  const rank = (name: PresetName): number => PRESET_NAMES.indexOf(name);
  const highest: PresetName = machine.maxPreset ?? "slow";
  const named: string = asked.preset ?? machine.defaultPreset ?? "slow";
  const clipped: ClippedValue[] = [];
  let base: PresetName = named === "custom" ? highest : (named as PresetName);
  if (rank(base) > rank(highest)) {
    base = highest;
    clipped.push({ field: "preset", requested: named, applied: base, reason: "above the highest preset the machine allows" });
  }
  const limit = machine[base];
  const clip = (field: string, requested: unknown, applied: number, reason: string): number => {
    if (requested !== applied) clipped.push({ field, requested, applied, reason });
    return applied;
  };
  const lower = (name: keyof MotionPreset & string, reason = "above the ceiling of the preset"): number => {
    const ceiling = limit[name] as number;
    return has(asked, name) ? clip(name, asked[name], Math.min(asked[name], ceiling), reason) : ceiling;
  };
  const higher = (name: keyof MotionPreset & string, reason: string): number => {
    const floor = limit[name] as number;
    return has(asked, name) ? clip(name, asked[name], Math.max(asked[name], floor), reason) : floor;
  };
  const tolerance = { ...limit.end_tolerance };
  if (has(asked, "end_tolerance")) {
    for (const name of ["pos_mm", "rot_deg"] as const) {
      tolerance[name] = clip(`end_tolerance.${name}`, asked.end_tolerance[name], Math.min(asked.end_tolerance[name], limit.end_tolerance[name]), "looser than the preset");
    }
  }
  const effective: Record<string, unknown> = {
    schema_version: "2.0",
    motion_type: asked.motion_type,
    target: deepCopy(asked.target),
    preset: named === "custom" ? "custom" : base,
    limits_of: base,
    speed_pct: lower("speed_pct"),
    accel_pct: lower("accel_pct"),
    end_tolerance: tolerance,
    end_settle_ms: higher("end_settle_ms", "shorter than the preset"),
    stop_ramp_ms: higher("stop_ramp_ms", "shorter than the minimum of the machine"),
    stop_min_speed_mm_s: lower("stop_min_speed_mm_s", "above the threshold of the preset"),
    tcp_speed_limit_mm_s: lower("tcp_speed_limit_mm_s"),
    max_plans: asked.max_plans ?? 1,
    max_attempts: asked.max_attempts ?? 1,
    deadline_ms: lower("deadline_ms", "longer than the preset allows"),
    valid_for_ms: asked.valid_for_ms ?? DEFAULT_VALID_FOR_MS,
    dry_run: asked.dry_run ?? false,
  };
  for (const name of ["request_id", "seq"]) if (has(asked, name)) effective[name] = asked[name];
  return { effective, clipped };
}

/** The version 1 command that carries a request out, so that every protection of the command route (claims, revision, arming, disabled robots, limits of the jog) applies unchanged. */
export function v1CommandFor(effective: Record<string, any>): { command: string; params: Record<string, unknown> } {
  const target = effective.target as Record<string, any>;
  switch (effective.motion_type as MotionType) {
    case "joint":
      return { command: "joints", params: { joints: { ...target.joints } } };
    case "jog":
      return { command: "jog", params: { axis: target.axis, amount: target.amount, absolute: target.absolute === true, target: "robot" } };
    case "home":
      return { command: "reset", params: { target: "robot" } };
    case "stop_ramp":
      return { command: "pause", params: { paused: true } };
    default:
      throw new MotionRefusedError(`motion type ${effective.motion_type} is not carried out by this server`, "motion-type-not-allowed");
  }
}

/** The request ids seen lately, so that a repeat of one (a late replay of a jog after a stop, a double click) is harmless. */
export class RecentRequestIds {
  private seen = new Map<string, number>();
  constructor(private ttlMs = 10 * 60_000, private max = 2000) {}

  /** Forgets an id (the request it belonged to was refused, so a retry with the same id is not a repeat). */
  forget(key: string): void {
    this.seen.delete(key);
  }

  /** True when the id was not seen in the last ttl (and now it is); false for a repeat. */
  remember(key: string, now: number): boolean {
    for (const [stored, at] of this.seen) {
      if (now - at <= this.ttlMs) break;
      this.seen.delete(stored);
    }
    if (this.seen.has(key)) return false;
    if (this.seen.size >= this.max) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(key, now);
    return true;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The motion section of the safety file (data/safety-limits.json): the presets a request is clipped to and the switches. Every number is a ceiling, none is zero or
// unlimited, and nothing can go above MOTION_HARD. The master switch is off as shipped. A section that is not valid is not used at all (see loadSafetyConfig).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface MotionConfig {
  /** The master switch: false as shipped. While false the server refuses version 2.0 requests (404 motion-v2-disabled) and announces motion_v2 false. */
  enabled: boolean;
  /** The highest preset the machine allows (slow until the owner raises it). */
  maxPreset: PresetName;
  defaultPreset: PresetName;
  /** The types the machine takes; only the ones this server carries out (IMPLEMENTED_MOTION_TYPES) can be listed. */
  allowedTypes: MotionType[];
  presets: Record<PresetName, MotionPreset>;
  /** Per model (the key is the model name without its parenthesis, in lower case): the values of a preset that differ from the default ones. */
  models: Record<string, Partial<Record<PresetName, Partial<MotionPreset>>>>;
  /** A move counts as completed only with evidence that the tool stayed inside the tolerance (the server never invents COMPLETED); it cannot be turned off. */
  requireEvidenceToComplete: boolean;
  /** Whether every version 2.0 request and every clipped value is recorded in the audit record. */
  audit: boolean;
}

/** A motion section this version does not accept. */
export class MotionConfigError extends Error {}

export function defaultMotionConfig(): MotionConfig {
  return {
    enabled: false,
    maxPreset: "slow",
    defaultPreset: "slow",
    allowedTypes: [...IMPLEMENTED_MOTION_TYPES],
    presets: defaultPresets(),
    models: {},
    requireEvidenceToComplete: true,
    audit: true,
  };
}

const modelKeyOf = (model: unknown): string => String(model ?? "").split("(")[0].trim().toLowerCase();

/** The profile (the MotionProfile contract) that applies to a robot model: the presets of the machine with the values the model changes. */
export function profileFor(config: MotionConfig, model: unknown): MotionProfile {
  const overrides = config.models[modelKeyOf(model)] ?? {};
  const merged = (name: PresetName): MotionPreset => {
    const base = config.presets[name];
    const over = overrides[name] ?? {};
    return { ...base, ...over, end_tolerance: { ...base.end_tolerance, ...(over.end_tolerance ?? {}) } } as MotionPreset;
  };
  return {
    schema_version: "2.0",
    slow: merged("slow"),
    medium: merged("medium"),
    fast: merged("fast"),
    maxPreset: config.maxPreset,
    defaultPreset: config.defaultPreset,
    allowedTypes: [...config.allowedTypes],
    enabled: config.enabled,
  };
}

/** What the schema cannot say about a valid profile: the presets must not get stricter as they get faster, and the default may not be above the highest. */
export function profileIssues(profile: MotionProfile): string[] {
  const issues: string[] = [];
  const pairs: [PresetName, PresetName][] = [["slow", "medium"], ["medium", "fast"]];
  for (const [lowerName, upperName] of pairs) {
    const a = profile[lowerName];
    const b = profile[upperName];
    for (const name of ["tcp_speed_limit_mm_s", "speed_pct", "accel_pct", "stop_min_speed_mm_s"] as const) {
      if (a[name] > b[name]) issues.push(`${lowerName}.${name} is above ${upperName}.${name}`);
    }
    for (const name of ["pos_mm", "rot_deg"] as const) {
      if (a.end_tolerance[name] > b.end_tolerance[name]) issues.push(`${lowerName}.end_tolerance.${name} is looser than ${upperName}'s`);
    }
  }
  if (PRESET_NAMES.indexOf(profile.defaultPreset ?? "slow") > PRESET_NAMES.indexOf(profile.maxPreset ?? "slow")) issues.push("defaultPreset is above maxPreset");
  return issues;
}

function configSection(name: string, value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isObject(value)) throw new MotionConfigError(`${name} must be an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new MotionConfigError(`unknown setting "${name}.${key}"`);
  return value;
}

function partialPreset(value: unknown, label: string): Partial<MotionPreset> {
  const entry = configSection(label, value, PRESET_FIELDS);
  if (has(entry, "end_tolerance")) {
    const tolerance = configSection(`${label}.end_tolerance`, entry.end_tolerance, ["pos_mm", "rot_deg"]);
    return { ...entry, end_tolerance: tolerance } as unknown as Partial<MotionPreset>;
  }
  return entry as unknown as Partial<MotionPreset>;
}

function partialPresets(value: unknown, label: string): Partial<Record<PresetName, Partial<MotionPreset>>> {
  const table = configSection(label, value, PRESET_NAMES);
  const out: Partial<Record<PresetName, Partial<MotionPreset>>> = {};
  for (const name of PRESET_NAMES) if (has(table, name)) out[name] = partialPreset(table[name], `${label}.${name}`);
  return out;
}

/** Merges a change into `current`. Throws MotionConfigError for anything this version does not accept: the whole section is refused, nothing is half applied. */
export function mergeMotionConfig(current: MotionConfig, patch: unknown): MotionConfig {
  const body = configSection("motion", patch, ["enabled", "maxPreset", "defaultPreset", "allowedTypes", "presets", "models", "requireEvidenceToComplete", "audit"]);
  const next: MotionConfig = deepCopy(current);
  if (has(body, "enabled")) {
    if (typeof body.enabled !== "boolean") throw new MotionConfigError("motion.enabled must be true or false");
    next.enabled = body.enabled;
  }
  for (const name of ["maxPreset", "defaultPreset"] as const) {
    if (!has(body, name)) continue;
    const wanted = body[name];
    if (typeof wanted !== "string" || !(PRESET_NAMES as readonly string[]).includes(wanted)) throw new MotionConfigError(`motion.${name} must be one of ${PRESET_NAMES.join(", ")}`);
    next[name] = wanted as PresetName;
  }
  if (has(body, "allowedTypes")) {
    const types = body.allowedTypes;
    if (!Array.isArray(types) || !types.every((item) => typeof item === "string" && (IMPLEMENTED_MOTION_TYPES as readonly string[]).includes(item))) {
      throw new MotionConfigError(`motion.allowedTypes must be a list of ${IMPLEMENTED_MOTION_TYPES.join(", ")} (linear and circular need an inverse kinematics validated per model and are not carried out)`);
    }
    if (new Set(types).size !== types.length) throw new MotionConfigError("motion.allowedTypes must not repeat a type");
    next.allowedTypes = [...types] as MotionType[];
  }
  if (has(body, "presets")) {
    const partial = partialPresets(body.presets, "motion.presets");
    for (const name of PRESET_NAMES) {
      const over = partial[name];
      if (over) next.presets[name] = { ...next.presets[name], ...over, end_tolerance: { ...next.presets[name].end_tolerance, ...(over.end_tolerance ?? {}) } } as MotionPreset;
    }
  }
  if (has(body, "models")) {
    if (!isObject(body.models)) throw new MotionConfigError("motion.models must be an object keyed by model");
    const models: MotionConfig["models"] = {};
    for (const [name, entry] of Object.entries(body.models)) {
      const key = modelKeyOf(name);
      if (!key || key.length > 64) throw new MotionConfigError("motion.models has an invalid model name");
      const section = configSection(`motion.models.${name}`, entry, ["presets"]);
      models[key] = has(section, "presets") ? partialPresets(section.presets, `motion.models.${name}.presets`) : {};
    }
    next.models = models;
  }
  if (has(body, "requireEvidenceToComplete")) {
    if (body.requireEvidenceToComplete !== true) throw new MotionConfigError("motion.requireEvidenceToComplete cannot be turned off: a move counts as completed only with evidence");
    next.requireEvidenceToComplete = true;
  }
  if (has(body, "audit")) {
    if (typeof body.audit !== "boolean") throw new MotionConfigError("motion.audit must be true or false");
    next.audit = body.audit;
  }
  // What was built is checked as the contract says: complete presets, every number inside the hard ceilings, presets that do not get stricter as they get faster.
  for (const model of [undefined, ...Object.keys(next.models)]) {
    const profile = profileFor(next, model);
    const label = model === undefined ? "motion" : `motion.models.${model}`;
    try {
      validateMotionProfile(profile);
    } catch (error) {
      if (error instanceof MotionRequestError) throw new MotionConfigError(`${label}: ${error.message}`);
      throw error;
    }
    const issues = profileIssues(profile);
    if (issues.length) throw new MotionConfigError(`${label}: ${issues.join("; ")}`);
  }
  return next;
}
