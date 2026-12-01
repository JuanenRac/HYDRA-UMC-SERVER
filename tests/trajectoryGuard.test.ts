// =============================================================================
// HYDRA-UMC-SERVER - Unit tests for the trajectory guard
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The check of a recorded trajectory before it is played and while it is played (src/trajectoryGuard.ts): off unless the environment switches it on, a
// refusal with a stable code and the index of the point, nothing repaired; and its use by the playback engine (src/playback.ts) with a stand-in clock.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { checkRemaining, checkStep, guardOptionsFromEnv } from "../src/trajectoryGuard.ts";
import { createPlayback } from "../src/playback.ts";

const on = guardOptionsFromEnv({ HYDRA_UMC_TRAJECTORY_GUARD: "1" });
const at = (j1: number) => ({ joints: { j1, j2: 0, j3: 0, j4: 0, j5: 0, j6: 0 }, pos: { x: 0, y: 0, z: 0 } });

test("the guard is off unless the environment says 1 or true, and a bad number keeps the default", () => {
  assert.equal(guardOptionsFromEnv({}).enabled, false);
  assert.equal(guardOptionsFromEnv({ HYDRA_UMC_TRAJECTORY_GUARD: "0" }).enabled, false);
  assert.equal(guardOptionsFromEnv({ HYDRA_UMC_TRAJECTORY_GUARD: "yes" }).enabled, false);
  assert.equal(guardOptionsFromEnv({ HYDRA_UMC_TRAJECTORY_GUARD: "true" }).enabled, true);
  const options = guardOptionsFromEnv({ HYDRA_UMC_TRAJECTORY_GUARD: "1", HYDRA_UMC_TRAJECTORY_MAX_JOINT_STEP: "-3", HYDRA_UMC_TRAJECTORY_START_TOLERANCE: "abc", HYDRA_UMC_TRAJECTORY_MAX_POSITION_STEP: "250" });
  assert.deepEqual([options.maxJointStep, options.startTolerance, options.maxPositionStep], [45, 5, 250]);
});

test("a disabled guard accepts anything", () => {
  const off = guardOptionsFromEnv({});
  assert.deepEqual(checkRemaining(at(0), [{ j1: Number.NaN }], 0, off), { ok: true });
  assert.deepEqual(checkStep(at(0), { j1: 9999 }, 0, off), { ok: true });
});

test("a trajectory that starts where the robot is, with small steps, passes", () => {
  const points = [{ j1: 2 }, { j1: 30 }, { j1: 60 }, { j1: 90 }];
  assert.deepEqual(checkRemaining(at(0), points, 0, on), { ok: true });
});

test("a trajectory that starts far from the robot is refused at its first point", () => {
  const verdict = checkRemaining(at(0), [{ j1: 40 }, { j1: 41 }], 0, on);
  assert.deepEqual([verdict.ok, !verdict.ok && verdict.code, !verdict.ok && verdict.index], [false, "start-too-far", 0]);
});

test("a step that is too large is named by the later point, for joints and for positions", () => {
  const joints = checkRemaining(at(0), [{ j1: 1 }, { j1: 80 }], 0, on);
  assert.deepEqual(joints.ok ? null : [joints.code, joints.index], ["step-too-large", 1]);
  const positions = checkRemaining(at(0), [{ x: 1, y: 0, z: 0 }, { x: 500, y: 0, z: 0 }], 0, on);
  assert.deepEqual(positions.ok ? null : [positions.code, positions.index], ["step-too-large", 1]);
});

test("a value that is not finite, a joint beyond the range and a point that names nothing are refused whole", () => {
  for (const [point, code] of [
    [{ j1: Number.NaN }, "not-finite"], [{ j1: Number.POSITIVE_INFINITY }, "not-finite"], [{ j1: "3" }, "not-finite"],
    [{ j1: 721 }, "joint-out-of-range"], [{ x: 0, y: 0, z: 1e9 }, "position-out-of-range"], [{ a: 1 }, "point-unusable"], [null, "point-unusable"], [[1, 2], "point-unusable"],
  ] as const) {
    const verdict = checkRemaining(at(0), [point], 0, on);
    assert.equal(verdict.ok ? "ok" : verdict.code, code, JSON.stringify(point));
  }
});

test("the compact triplet is three joints and a resume checks only from the step it resumes at", () => {
  assert.deepEqual(checkRemaining(at(0), [[1, 2, 3]], 0, on), { ok: true });
  const points = [{ j1: 170 }, { j1: 171 }];
  assert.equal(checkRemaining(at(170), points, 0, on).ok, true);
  assert.equal(checkRemaining(at(0), points, 1, on).ok, false);
});

test("an axis the robot does not report cannot be compared and is left out, a bad index starts at zero", () => {
  assert.deepEqual(checkRemaining({ joints: {}, pos: null }, [{ j1: 100 }], 0, on), { ok: true });
  assert.equal(checkRemaining(at(0), [{ j1: 100 }], -4, on).ok, false);
});

test("the step checked while playing is held to the start tolerance only for the first point of a run", () => {
  assert.equal(checkStep(at(0), { j1: 30 }, 5, on, false).ok, true);
  assert.equal(checkStep(at(0), { j1: 30 }, 0, on, true).ok, false);
});

// --- the playback engine ----------------------------------------------------------------------------------------------

function engine(points: unknown[], j1 = 0) {
  const robot: any = { id: 1, name: "arm", joints: { j1, j2: 0, j3: 0, j4: 0, j5: 0, j6: 0 }, pos: { x: 0, y: 0, z: 0 }, playbackState: { isPlaying: true, playing: true, activeStep: 0, speed: 100 }, recordedPoints: points };
  const settings: any = { controllers: [{ id: "c1", robots: [robot] }] };
  const deltas: any[] = [];
  const playback = createPlayback({ getSettings: () => settings, queueSettingsWrite: async () => {}, broadcastRobotDelta: (d) => { deltas.push(...d); } });
  return { robot, playback, deltas };
}

function withGuard<T>(value: string | undefined, run: () => T): T {
  const before = process.env.HYDRA_UMC_TRAJECTORY_GUARD;
  if (value === undefined) delete process.env.HYDRA_UMC_TRAJECTORY_GUARD;
  else process.env.HYDRA_UMC_TRAJECTORY_GUARD = value;
  try {
    return run();
  } finally {
    if (before === undefined) delete process.env.HYDRA_UMC_TRAJECTORY_GUARD;
    else process.env.HYDRA_UMC_TRAJECTORY_GUARD = before;
  }
}

test("with the guard off the playback is as before, whatever the points", () => {
  withGuard(undefined, () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      const { robot, playback } = engine([{ j1: 300 }]);
      playback.startServerPlayback(1);
      mock.timers.tick(600);
      assert.equal(robot.joints.j1, 300);
      assert.equal(playback.getGuardAbort(1), null);
      playback.stopServerPlayback(1);
    } finally {
      mock.timers.reset();
    }
  });
});

test("with the guard on a trajectory that starts far away is refused before anything moves, with the cause kept", () => {
  withGuard("1", () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      const { robot, playback } = engine([{ j1: 90 }, { j1: 91 }]);
      playback.startServerPlayback(1);
      mock.timers.tick(1200);
      assert.equal(robot.joints.j1, 0, "nothing moved");
      assert.equal(robot.playbackState.isPlaying, false);
      assert.equal(robot.playbackState.activeStep, -1);
      assert.equal(playback.getGuardAbort(1)?.code, "start-too-far");
      assert.equal(playback.getGuardAbort(1)?.index, 0);
    } finally {
      mock.timers.reset();
    }
  });
});

test("with the guard on a good trajectory plays to its end", () => {
  withGuard("1", () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      const { robot, playback } = engine([{ j1: 2 }, { j1: 30 }, { j1: 60 }]);
      playback.startServerPlayback(1);
      mock.timers.tick(600 * 3);
      assert.equal(robot.joints.j1, 60);
      playback.stopServerPlayback(1);
    } finally {
      mock.timers.reset();
    }
  });
});

test("a pose that changes under the playback stops it at the next tick, with the cause kept", () => {
  withGuard("1", () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      const { robot, playback, deltas } = engine([{ j1: 2 }, { j1: 30 }, { j1: 60 }]);
      playback.startServerPlayback(1);
      mock.timers.tick(600);
      assert.equal(robot.joints.j1, 2);
      robot.joints.j1 = -120; // somebody else moved the robot
      mock.timers.tick(600);
      assert.equal(robot.joints.j1, -120, "the point was not applied");
      assert.equal(robot.playbackState.isPlaying, false);
      assert.equal(playback.getGuardAbort(1)?.code, "step-too-large");
      assert.equal(playback.getGuardAbort(1)?.index, 1);
      assert.equal(deltas.at(-1).patch.playbackState.isPlaying, false);
      mock.timers.tick(1200);
      assert.equal(robot.joints.j1, -120, "no timer is left");
    } finally {
      mock.timers.reset();
    }
  });
});
