// =============================================================================
// HYDRA-UMC-SERVER - src/safetyLimits.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The limits every client is held to, kept in the server so they cannot differ from one client to
// another: the size of a jog, the range of an absolute jog, the highest heated-bed target, whether
// a jog has to be armed first, and whether a claim has to name its controller. An administrator
// edits them (PUT /api/admin/safety-limits); they are saved through the transactional store
// (data/safety-limits.json, committed with the journal). Defaults are the prudent ones, the
// arming is off by default, and no value can be set beyond the hard ceilings below.
import fs from "node:fs";
import path from "node:path";
import { commitFiles } from "./transactionalFiles";
import { refuseDamagedConfig } from "./configFileGuard";
import { MOTION_HARD, MotionConfigError, defaultMotionConfig, mergeMotionConfig, type MotionConfig } from "./motionV2";

export interface JogLimits {
  /** Largest relative jog of one command (millimetres or degrees, the unit of the axis). */
  maxAmount: number;
  /** Largest absolute position an absolute jog may ask for, in either direction. */
  maxAbsolute: number;
}
export interface TemperatureLimits {
  /** Highest heated-bed target in degrees Celsius. */
  bedMaxC: number;
}
export interface SafetyConfig {
  jog: { armRequired: boolean; armTtlMs: number; default: JogLimits; models: Record<string, Partial<JogLimits>> };
  temperature: { default: TemperatureLimits; models: Record<string, Partial<TemperatureLimits>> };
  claims: { requireControllerId: boolean };
  /** The audit record of the changes that matter (GET /api/audit). On by default; the environment may lock it off. */
  audit: { enabled: boolean; motionIntervalSeconds: number };
  /** The motion request of version 2.0 (presets, switches). Off as shipped; a section that is not valid is not used at all. */
  motion: MotionConfig;
}

export const HARD_LIMITS = {
  jogMaxAmount: 1000,
  jogMaxAbsolute: 10000,
  armTtlMs: { min: 1000, max: 600_000 },
  bedMaxC: 300,
  /** How often a stream of jog commands of one account on one robot is recorded (0 = the stream is not recorded; the discrete commands always are). */
  auditMotionIntervalSeconds: { min: 0, max: 3600 },
  /** The ceilings of the motion request of version 2.0: no preset and no request can go above them. */
  motion: MOTION_HARD,
} as const;

export function defaultSafetyConfig(): SafetyConfig {
  return {
    jog: { armRequired: false, armTtlMs: 60_000, default: { maxAmount: 100, maxAbsolute: 1000 }, models: {} },
    temperature: { default: { bedMaxC: 110 }, models: {} },
    claims: { requireControllerId: false },
    audit: { enabled: true, motionIntervalSeconds: 10 },
    motion: defaultMotionConfig(),
  };
}

export class SafetyLimitsError extends Error {}

/** "Parol6 (6-DOF)" and "parol6" name the same model. */
export function modelKey(model: unknown): string {
  return String(model ?? "").split("(")[0].trim().toLowerCase();
}

function positive(value: unknown, name: string, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > max) {
    throw new SafetyLimitsError(`${name} must be a number above 0 and at most ${max}`);
  }
  return value;
}

function section(name: string, value: unknown, allowed: string[]): any {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SafetyLimitsError(`${name} must be an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new SafetyLimitsError(`unknown setting "${name}.${key}"`);
  return value;
}

function modelTable<T>(raw: unknown, name: string, check: (entry: any, label: string) => Partial<T>): Record<string, Partial<T>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new SafetyLimitsError(`${name} must be an object keyed by model`);
  const out: Record<string, Partial<T>> = {};
  for (const [key, entry] of Object.entries(raw)) {
    const k = modelKey(key);
    if (!k || k.length > 64) throw new SafetyLimitsError(`${name} has an invalid model name`);
    out[k] = check(entry, `${name}.${key}`);
  }
  return out;
}

const jogEntry = (entry: unknown, label: string): Partial<JogLimits> => {
  const e = section(label, entry, ["maxAmount", "maxAbsolute"]);
  const out: Partial<JogLimits> = {};
  if (e.maxAmount !== undefined) out.maxAmount = positive(e.maxAmount, `${label}.maxAmount`, HARD_LIMITS.jogMaxAmount);
  if (e.maxAbsolute !== undefined) out.maxAbsolute = positive(e.maxAbsolute, `${label}.maxAbsolute`, HARD_LIMITS.jogMaxAbsolute);
  return out;
};
const tempEntry = (entry: unknown, label: string): Partial<TemperatureLimits> => {
  const e = section(label, entry, ["bedMaxC"]);
  const out: Partial<TemperatureLimits> = {};
  if (e.bedMaxC !== undefined) out.bedMaxC = positive(e.bedMaxC, `${label}.bedMaxC`, HARD_LIMITS.bedMaxC);
  return out;
};

/** Merges a partial change into `current`; throws SafetyLimitsError for anything invalid. A `models` table in the patch replaces the whole table. */
export function mergeSafetyConfig(current: SafetyConfig, patch: any): SafetyConfig {
  const body = section("body", patch, ["jog", "temperature", "claims", "audit", "motion"]);
  const next: SafetyConfig = JSON.parse(JSON.stringify(current));
  next.motion = next.motion ?? defaultMotionConfig();
  if (body.jog !== undefined) {
    const jog = section("jog", body.jog, ["armRequired", "armTtlMs", "default", "models"]);
    if (jog.armRequired !== undefined) {
      if (typeof jog.armRequired !== "boolean") throw new SafetyLimitsError("jog.armRequired must be true or false");
      next.jog.armRequired = jog.armRequired;
    }
    if (jog.armTtlMs !== undefined) {
      if (typeof jog.armTtlMs !== "number" || !Number.isFinite(jog.armTtlMs) || jog.armTtlMs < HARD_LIMITS.armTtlMs.min || jog.armTtlMs > HARD_LIMITS.armTtlMs.max) {
        throw new SafetyLimitsError(`jog.armTtlMs must be between ${HARD_LIMITS.armTtlMs.min} and ${HARD_LIMITS.armTtlMs.max}`);
      }
      next.jog.armTtlMs = jog.armTtlMs;
    }
    if (jog.default !== undefined) next.jog.default = { ...next.jog.default, ...jogEntry(jog.default, "jog.default") };
    if (jog.models !== undefined) next.jog.models = modelTable<JogLimits>(jog.models, "jog.models", jogEntry);
  }
  if (body.temperature !== undefined) {
    const t = section("temperature", body.temperature, ["default", "models"]);
    if (t.default !== undefined) next.temperature.default = { ...next.temperature.default, ...tempEntry(t.default, "temperature.default") };
    if (t.models !== undefined) next.temperature.models = modelTable<TemperatureLimits>(t.models, "temperature.models", tempEntry);
  }
  if (body.claims !== undefined) {
    const c = section("claims", body.claims, ["requireControllerId"]);
    if (c.requireControllerId !== undefined) {
      if (typeof c.requireControllerId !== "boolean") throw new SafetyLimitsError("claims.requireControllerId must be true or false");
      next.claims.requireControllerId = c.requireControllerId;
    }
  }
  if (body.audit !== undefined) {
    const a = section("audit", body.audit, ["enabled", "motionIntervalSeconds"]);
    if (a.enabled !== undefined) {
      if (typeof a.enabled !== "boolean") throw new SafetyLimitsError("audit.enabled must be true or false");
      next.audit.enabled = a.enabled;
    }
    if (a.motionIntervalSeconds !== undefined) {
      const r = HARD_LIMITS.auditMotionIntervalSeconds;
      if (typeof a.motionIntervalSeconds !== "number" || !Number.isInteger(a.motionIntervalSeconds) || a.motionIntervalSeconds < r.min || a.motionIntervalSeconds > r.max) {
        throw new SafetyLimitsError(`audit.motionIntervalSeconds must be a whole number between ${r.min} and ${r.max}`);
      }
      next.audit.motionIntervalSeconds = a.motionIntervalSeconds;
    }
  }
  if (body.motion !== undefined) {
    try {
      next.motion = mergeMotionConfig(next.motion, body.motion);
    } catch (error) {
      if (error instanceof MotionConfigError) throw new SafetyLimitsError(error.message);
      throw error;
    }
  }
  return next;
}

/**
 * Reads the saved file. A missing one gives the defaults (a fresh install). One that is there and cannot be understood (damaged, or holding
 * a value that is refused) stops the start with a copy kept next to it, because the defaults are not the limits an administrator saved (the jog
 * arming and the lowered limits would be gone without a word); HYDRA_UMC_ALLOW_DAMAGED_CONFIG=1 starts on the defaults all the same.
 */
export function loadSafetyConfig(file: string, log: (m: string) => void = () => undefined): SafetyConfig {
  const defaults = defaultSafetyConfig();
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
    refuseDamagedConfig(file, `it could not be read: ${(error as Error).message}`, log);
    return defaults;
  }
  quarantineMotion(raw, file, log);
  // A setting this version does not know (written by a newer version, then rolled back) is ignored
  // on its own: the settings it does know keep their saved values instead of all falling back.
  for (let attempt = 0; attempt < 64; attempt++) {
    try {
      return mergeSafetyConfig(defaults, raw);
    } catch (error) {
      const unknown = /^unknown setting "(.+)"$/.exec((error as Error).message);
      if (unknown && dropKey(raw, unknown[1].split(".")[0] === "body" ? unknown[1].split(".").slice(1) : unknown[1].split("."))) {
        log(`[SAFETY] ${file} holds a setting this version does not know ("${unknown[1]}"); it is ignored.`);
        continue;
      }
      refuseDamagedConfig(file, `it holds an invalid value: ${(error as Error).message}`, log);
      return defaults;
    }
  }
  return defaults;
}

/**
 * The motion section is the one part of the file that fails CLOSED on its own: when it holds anything this version does not accept (a value out of range, an unknown
 * key, a type it does not carry out), version 2.0 stays off (the switch is false), the reason is logged, and the rest of the file keeps its saved values.
 */
function quarantineMotion(raw: unknown, file: string, log: (m: string) => void): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("motion" in raw)) return;
  try {
    mergeMotionConfig(defaultMotionConfig(), (raw as Record<string, unknown>).motion);
  } catch (error) {
    log(`[SAFETY] the motion section of ${file} is not valid (${error instanceof Error ? error.message : "unknown error"}); motion requests of version 2.0 stay off and the rest of the file is used.`);
    delete (raw as Record<string, unknown>).motion;
  }
}

/** Removes the key at `path` (below the body) from the parsed file; false when the path does not lead to one. */
function dropKey(root: unknown, path: string[]): boolean {
  let node: any = root;
  for (const part of path.slice(0, -1)) {
    if (typeof node !== "object" || node === null || !(part in node)) return false;
    node = node[part];
  }
  const last = path[path.length - 1];
  if (typeof node !== "object" || node === null || !(last in node)) return false;
  delete node[last];
  return true;
}

export class SafetyLimits {
  private config: SafetyConfig;
  private file: string;

  constructor(private dataPath: string, private log: (message: string) => void = () => undefined) {
    this.file = path.join(dataPath, "safety-limits.json");
    this.config = loadSafetyConfig(this.file, log);
  }

  get(): SafetyConfig {
    return this.config;
  }

  jogFor(model: unknown): JogLimits {
    return { ...this.config.jog.default, ...(this.config.jog.models[modelKey(model)] ?? {}) };
  }

  temperatureFor(model: unknown): TemperatureLimits {
    return { ...this.config.temperature.default, ...(this.config.temperature.models[modelKey(model)] ?? {}) };
  }

  /** Applies a change and saves it through the journal; the previous limits stay if the save fails. */
  async update(patch: any, actor: string): Promise<SafetyConfig> {
    const next = mergeSafetyConfig(this.config, patch);
    await commitFiles(path.join(this.dataPath, ".txn"), [{ path: this.file, content: JSON.stringify(next, null, 2) }]);
    this.config = next;
    this.log(`[SAFETY] ${actor} changed the safety limits: ${JSON.stringify(patch)}`);
    return next;
  }

  /**
   * Lowers every heated-bed target of a settings tree that is above its limit to the limit (in
   * place) and says what it changed, so no client can store a target the server would not accept.
   */
  clampTemperatures(settings: any): { robotId: unknown; requested: number; applied: number }[] {
    const changes: { robotId: unknown; requested: number; applied: number }[] = [];
    for (const controller of Array.isArray(settings?.controllers) ? settings.controllers : []) {
      for (const robot of Array.isArray(controller?.robots) ? controller.robots : []) {
        const bed = robot?.heatedBed;
        if (!bed || typeof bed.targetTemp !== "number") continue;
        const max = this.temperatureFor(robot.model).bedMaxC;
        if (!Number.isFinite(bed.targetTemp) || bed.targetTemp > max) {
          const applied = Number.isFinite(bed.targetTemp) ? max : 0;
          changes.push({ robotId: robot.id, requested: bed.targetTemp, applied });
          bed.targetTemp = applied;
        }
      }
    }
    if (changes.length) this.log(`[SAFETY] ${changes.length} heated-bed target(s) lowered to the limit of their model.`);
    return changes;
  }
}

/** The explicit arming of the jog: in memory only (a restart disarms everything), bound to the account and the controller that armed it. */
export class JogArming {
  private armed = new Map<number, { userId: unknown; controllerId?: string; expiresAt: number }>();

  arm(robotId: number, userId: unknown, controllerId: string | undefined, ttlMs: number): number {
    const expiresAt = Date.now() + ttlMs;
    this.armed.set(robotId, { userId, controllerId, expiresAt });
    return expiresAt;
  }

  disarm(robotId: number): void {
    this.armed.delete(robotId);
  }

  isArmed(robotId: number, userId: unknown, controllerId: string | undefined): boolean {
    const entry = this.armed.get(robotId);
    if (!entry) return false;
    if (entry.expiresAt <= Date.now()) {
      this.armed.delete(robotId);
      return false;
    }
    return entry.userId === userId && entry.controllerId === controllerId;
  }

  expiresAt(robotId: number): number | null {
    const entry = this.armed.get(robotId);
    return entry && entry.expiresAt > Date.now() ? entry.expiresAt : null;
  }
}
