// =============================================================================
// HYDRA-UMC-SERVER - src/trajectoryGuard.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================

import { plainNumber } from "./plainNumber.js";
// The check of a recorded trajectory before it is played and while it is played, off unless the environment switches it on.
//
// Before: the trajectory must start where the robot is (within a tolerance), every value must be finite and every joint inside the range any robot of the
// family can turn, and no step between two points may be larger than the ceiling. While: before each point is applied, the step from where the robot
// actually is to that point is checked again, so a pose that changed under the playback (a jog, another writer) stops it instead of being followed.
// A refusal carries a stable code and the index of the point, never a repaired trajectory: nothing is skipped, shortened or clamped.
//
// Environment (all optional; the guard is OFF unless HYDRA_UMC_TRAJECTORY_GUARD is "1" or "true"):
//   HYDRA_UMC_TRAJECTORY_START_TOLERANCE   largest distance of the first point from the robot (degrees for joints, millimetres for a position), default 5
//   HYDRA_UMC_TRAJECTORY_MAX_JOINT_STEP    largest change of one joint between two points, degrees, default 45
//   HYDRA_UMC_TRAJECTORY_MAX_POSITION_STEP largest distance between two positions, millimetres, default 100
// A value that is not a number above zero is ignored and the default stays (the guard never becomes looser by a typo).

export const JOINT_KEYS = ["j1", "j2", "j3", "j4", "j5", "j6"] as const;
/** The widest any joint of the family turns, in degrees; the same ceiling the editing of recorded points uses. */
export const MAX_JOINT_ABS = 720;
export const MAX_POSITION_ABS = 100_000;

export interface GuardOptions {
  enabled: boolean;
  startTolerance: number;
  maxJointStep: number;
  maxPositionStep: number;
}

export type GuardCode = "not-finite" | "joint-out-of-range" | "position-out-of-range" | "start-too-far" | "step-too-large" | "point-unusable";
export type GuardVerdict = { ok: true } | { ok: false; code: GuardCode; index: number; detail: string };

const DEFAULTS = { startTolerance: 5, maxJointStep: 45, maxPositionStep: 100 } as const;

const positive = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = plainNumber(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export function guardOptionsFromEnv(env: Record<string, string | undefined>): GuardOptions {
  const flag = (env.HYDRA_UMC_TRAJECTORY_GUARD ?? "").trim().toLowerCase();
  return {
    enabled: flag === "1" || flag === "true",
    startTolerance: positive(env.HYDRA_UMC_TRAJECTORY_START_TOLERANCE, DEFAULTS.startTolerance),
    maxJointStep: positive(env.HYDRA_UMC_TRAJECTORY_MAX_JOINT_STEP, DEFAULTS.maxJointStep),
    maxPositionStep: positive(env.HYDRA_UMC_TRAJECTORY_MAX_POSITION_STEP, DEFAULTS.maxPositionStep),
  };
}

interface Target {
  joints: { key: string; value: number }[];
  position: { x: number; y: number; z: number } | null;
}

const isNumber = (value: unknown): value is number => typeof value === "number";

/** What a recorded point asks for: the joints it names (the compact [j1, j2, j3] form names three) and a position when it has x, y and z. */
function targetOf(raw: unknown): Target | null {
  if (Array.isArray(raw)) {
    const joints = raw.slice(0, 3).map((value, i) => ({ key: JOINT_KEYS[i], value: value as number }));
    return joints.length === 3 ? { joints, position: null } : null;
  }
  if (!raw || typeof raw !== "object") return null;
  const point = raw as Record<string, unknown>;
  const joints = JOINT_KEYS.filter((key) => point[key] !== undefined).map((key) => ({ key, value: point[key] as number }));
  const hasPosition = point.x !== undefined && point.y !== undefined && point.z !== undefined;
  if (joints.length === 0 && !hasPosition) return null;
  return { joints, position: hasPosition ? { x: point.x as number, y: point.y as number, z: point.z as number } : null };
}

function checkTarget(target: Target, index: number): GuardVerdict {
  for (const { key, value } of target.joints) {
    if (!isNumber(value) || !Number.isFinite(value)) return { ok: false, code: "not-finite", index, detail: `${key} is not a finite number` };
    if (Math.abs(value) > MAX_JOINT_ABS) return { ok: false, code: "joint-out-of-range", index, detail: `${key} is beyond +-${MAX_JOINT_ABS}` };
  }
  if (target.position) {
    for (const [axis, value] of Object.entries(target.position)) {
      if (!isNumber(value) || !Number.isFinite(value)) return { ok: false, code: "not-finite", index, detail: `${axis} is not a finite number` };
      if (Math.abs(value) > MAX_POSITION_ABS) return { ok: false, code: "position-out-of-range", index, detail: `${axis} is beyond +-${MAX_POSITION_ABS}` };
    }
  }
  return { ok: true };
}

/** The pose the robot is at: `joints` (j1..j6) and `pos` (x, y, z), as the robot object of the settings carries them. */
export interface CurrentPose {
  joints?: Record<string, unknown> | null;
  pos?: Record<string, unknown> | null;
}

/** How far a target is from the pose, per kind: the largest joint change in degrees and the distance of the positions in millimetres. An axis the robot does not report cannot be compared and is left out. */
function distances(current: CurrentPose, target: Target): { joint: number; position: number } {
  let joint = 0;
  for (const { key, value } of target.joints) {
    const at = current.joints?.[key];
    if (isNumber(at) && Number.isFinite(at)) joint = Math.max(joint, Math.abs(value - at));
  }
  let position = 0;
  if (target.position && current.pos) {
    const { x, y, z } = current.pos as Record<string, unknown>;
    if (isNumber(x) && isNumber(y) && isNumber(z) && Number.isFinite(x + y + z)) {
      position = Math.hypot(target.position.x - x, target.position.y - y, target.position.z - z);
    }
  }
  return { joint, position };
}

/** One step: from where the robot is to `raw`, against `limit` (the start tolerance for the first point, the step ceilings after that). */
function checkFrom(current: CurrentPose, raw: unknown, index: number, options: GuardOptions, first: boolean): GuardVerdict {
  const target = targetOf(raw);
  if (!target) return { ok: false, code: "point-unusable", index, detail: "the point names neither joints nor a position" };
  const range = checkTarget(target, index);
  if (!range.ok) return range;
  const far = distances(current, target);
  const jointLimit = first ? options.startTolerance : options.maxJointStep;
  const positionLimit = first ? options.startTolerance : options.maxPositionStep;
  const code: GuardCode = first ? "start-too-far" : "step-too-large";
  if (far.joint > jointLimit) return { ok: false, code, index, detail: `a joint differs by ${far.joint.toFixed(2)} degrees, the limit is ${jointLimit}` };
  if (far.position > positionLimit) return { ok: false, code, index, detail: `the position differs by ${far.position.toFixed(2)} mm, the limit is ${positionLimit}` };
  return { ok: true };
}

/** The check made while playing: the point about to be applied against the pose the robot has now. The first point of a run is held to the start tolerance. */
export function checkStep(current: CurrentPose, raw: unknown, index: number, options: GuardOptions, firstOfRun = false): GuardVerdict {
  if (!options.enabled) return { ok: true };
  return checkFrom(current, raw, index, options, firstOfRun);
}

/**
 * The check made before playing: every point from `fromIndex` on. The first one is compared with the pose of the robot (start tolerance), each of the
 * others with the point before it (step ceilings). The verdict names the first point that fails.
 */
export function checkRemaining(current: CurrentPose, points: readonly unknown[], fromIndex: number, options: GuardOptions): GuardVerdict {
  if (!options.enabled) return { ok: true };
  const start = Number.isInteger(fromIndex) && fromIndex >= 0 ? fromIndex : 0;
  let previous: CurrentPose = current;
  for (let index = start; index < points.length; index++) {
    const verdict = checkFrom(previous, points[index], index, options, index === start);
    if (!verdict.ok) return verdict;
    const target = targetOf(points[index]) as Target;
    previous = {
      joints: Object.fromEntries(target.joints.map(({ key, value }) => [key, value])),
      pos: target.position,
    };
  }
  return { ok: true };
}
