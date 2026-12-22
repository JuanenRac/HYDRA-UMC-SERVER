// =============================================================================
// HYDRA-UMC-SERVER - Boundary and failure tests for src/tableCommand.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The table move is checked whole before anything changes: exact limits, loose input types, the order of the checks and the shape of the result.
import test from "node:test";
import assert from "node:assert/strict";
import { applyTableMove, planTableMove } from "../src/tableCommand";

const limits = { maxAmount: 100, maxAbsolute: 1000 };
const robot = (x = 0, y = 0, trz?: number): any => ({ hasXYTable: true, xyTable: { pos: { x, y } }, pos: trz === undefined ? {} : { trz } });
const failure = (plan: ReturnType<typeof planTableMove>): { error: string; code: string } => {
  assert.equal(plan.ok, false);
  return plan as { error: string; code: string };
};

test("planTableMove: a robot without a configured table is refused first, before the parameters are read", () => {
  for (const missing of [null, undefined, {}, { hasXYTable: false, xyTable: { pos: {} } }, { hasXYTable: true }, { hasXYTable: true, xyTable: {} }, { hasXYTable: 0, xyTable: { pos: {} } }]) {
    assert.equal(failure(planTableMove(missing, { x: "bad", mode: "nope" }, limits)).code, "table-missing");
  }
  assert.equal(planTableMove({ hasXYTable: 1, xyTable: { pos: {} } }, { x: 1, y: 1 }, limits).ok, true);
});

test("planTableMove: the mode is checked before the numbers and only the two words are accepted", () => {
  for (const mode of ["ABSOLUTE", "Relative", "", " absolute", "absolute\n", null, 0, false, ["absolute"]]) {
    assert.equal(failure(planTableMove(robot(), { x: "bad", y: 1, mode }, limits)).code, "table-invalid", String(mode));
  }
  const defaulted = planTableMove(robot(5, 5), { x: 10, y: 10 }, limits);
  assert.deepEqual(defaulted, { ok: true, mode: "absolute", x: 10, y: 10 });
});

test("planTableMove: x and y must be real finite numbers, not text, booleans, NaN or infinity", () => {
  for (const bad of ["5", "", " 7 ", true, false, null, undefined, NaN, Infinity, -Infinity, [], {}, [3], 5n]) {
    assert.equal(failure(planTableMove(robot(), { x: bad, y: 1 }, limits)).code, "table-invalid", `x ${String(bad)}`);
    assert.equal(failure(planTableMove(robot(), { x: 1, y: bad }, limits)).code, "table-invalid", `y ${String(bad)}`);
  }
  assert.equal(failure(planTableMove(robot(), undefined, limits)).code, "table-invalid");
  assert.equal(failure(planTableMove(robot(), null, limits)).code, "table-invalid");
  assert.equal(failure(planTableMove(robot(), { y: 1 }, limits)).code, "table-invalid");
});

test("planTableMove: rz is optional, but a present rz must be finite (null is not the same as absent)", () => {
  for (const bad of [null, "3", NaN, Infinity, true]) {
    const refused = failure(planTableMove(robot(), { x: 1, y: 1, rz: bad }, limits));
    assert.equal(refused.code, "table-invalid", String(bad));
    assert.equal(refused.error, "rz must be a finite number");
  }
  const plan = planTableMove(robot(), { x: 1, y: 1, rz: undefined }, limits);
  assert.equal(plan.ok, true);
  assert.equal("rz" in plan, false);
});

test("planTableMove: an absolute move may reach exactly the limit and not a hair beyond, on every axis and sign", () => {
  for (const axis of ["x", "y", "rz"] as const) {
    for (const sign of [1, -1]) {
      const at = planTableMove(robot(), { x: 0, y: 0, [axis]: sign * 1000 }, limits);
      assert.equal(at.ok, true, `${axis} ${sign} at the limit`);
      const over = failure(planTableMove(robot(), { x: 0, y: 0, [axis]: sign * 1000.0001 }, limits));
      assert.equal(over.code, "table-out-of-limit", `${axis} ${sign} over the limit`);
      assert.match(over.error, new RegExp(`^${axis} ${String(sign * 1000.0001).replace(".", "\\.")} is outside \\+-1000 for a absolute table move`));
    }
  }
});

test("planTableMove: a relative step is held to the largest jog, and the end position to the largest absolute position", () => {
  assert.equal(planTableMove(robot(), { x: 100, y: -100, mode: "relative" }, limits).ok, true);
  const tooBig = failure(planTableMove(robot(), { x: 100.0001, y: 0, mode: "relative" }, limits));
  assert.equal(tooBig.code, "table-out-of-limit");
  assert.equal(tooBig.error, "x 100.0001 is outside +-100 for a relative table move on this model");
  // the step is fine, the place it ends in is not
  const end = failure(planTableMove(robot(950, 0), { x: 100, y: 0, mode: "relative" }, limits));
  assert.equal(end.error, "the table would end at x 1050, outside +-1000 for this model");
  assert.equal(planTableMove(robot(900, -900), { x: 100, y: -100, mode: "relative" }, limits).ok, true);
  assert.equal(failure(planTableMove(robot(900, -900), { x: 100, y: -100.5, mode: "relative" }, limits)).code, "table-out-of-limit");
});

test("planTableMove: a relative rz adds to the current rotation and uses the same step limit", () => {
  const plan = planTableMove(robot(0, 0, 10), { x: 0, y: 0, rz: 5, mode: "relative" }, limits);
  assert.deepEqual(plan, { ok: true, mode: "relative", x: 0, y: 0, rz: 15 });
  assert.equal(failure(planTableMove(robot(0, 0, 10), { x: 0, y: 0, rz: 101, mode: "relative" }, limits)).code, "table-out-of-limit");
  assert.equal(failure(planTableMove(robot(0, 0, 990), { x: 0, y: 0, rz: 20, mode: "relative" }, limits)).error, "the table would end at rz 1010, outside +-1000 for this model");
});

test("planTableMove: a current position that is missing or not finite counts as zero", () => {
  const broken: any = { hasXYTable: true, xyTable: { pos: { x: NaN, y: "12" } }, pos: { trz: Infinity } };
  assert.deepEqual(planTableMove(broken, { x: 5, y: 6, rz: 7, mode: "relative" }, limits), { ok: true, mode: "relative", x: 5, y: 6, rz: 7 });
  const bare: any = { hasXYTable: true, xyTable: { pos: {} } };
  assert.deepEqual(planTableMove(bare, { x: 1, y: 2, rz: 3, mode: "relative" }, limits), { ok: true, mode: "relative", x: 1, y: 2, rz: 3 });
});

test("planTableMove: the first axis over the limit is the one reported, x then y then rz", () => {
  assert.match(failure(planTableMove(robot(), { x: 2000, y: 2000, rz: 2000 }, limits)).error, /^x 2000 /);
  assert.match(failure(planTableMove(robot(), { x: 0, y: 2000, rz: 2000 }, limits)).error, /^y 2000 /);
  assert.match(failure(planTableMove(robot(), { x: 0, y: 0, rz: 2000 }, limits)).error, /^rz 2000 /);
});

test("planTableMove: a rotation of zero is kept in the answer, and the keys come in a fixed order", () => {
  const plan = planTableMove(robot(), { x: 1, y: 2, rz: 0 }, limits);
  assert.deepEqual(Object.keys(plan), ["ok", "mode", "x", "y", "rz"]);
  assert.deepEqual(Object.keys(planTableMove(robot(), { x: 1, y: 2 }, limits)), ["ok", "mode", "x", "y"]);
});

test("planTableMove: a refused move changes nothing in the robot or the parameters", () => {
  const target = robot(10, 20, 30);
  const params = { x: 5000, y: 1, mode: "absolute" };
  const robotBefore = structuredClone(target);
  const paramsBefore = structuredClone(params);
  failure(planTableMove(target, params, limits));
  assert.deepEqual(target, robotBefore);
  assert.deepEqual(params, paramsBefore);
});

test("applyTableMove: moves the table and the target position, keeps the other keys and gives the patch to broadcast", () => {
  const target: any = { hasXYTable: true, xyTable: { pos: { x: 1, y: 2, z: 9 }, speed: 4 }, pos: { tx: 0, ty: 0, trz: 15, other: "kept" } };
  const patch = applyTableMove(target, { ok: true, mode: "absolute", x: 7, y: 8 });
  assert.deepEqual(target.xyTable.pos, { x: 7, y: 8, z: 9 });
  assert.equal(target.xyTable.speed, 4);
  assert.deepEqual(target.pos, { tx: 7, ty: 8, trz: 15, other: "kept" });
  assert.equal(patch.xyTable, target.xyTable);
  assert.equal(patch.pos, target.pos);
  assert.deepEqual(Object.keys(patch), ["xyTable", "pos"]);
});

test("applyTableMove: the rotation changes only when the plan has one (zero counts) and a robot with no position gets one", () => {
  const target: any = { xyTable: { pos: { x: 0, y: 0 } } };
  applyTableMove(target, { ok: true, mode: "absolute", x: 1, y: 2 });
  assert.deepEqual(target.pos, { tx: 1, ty: 2 });
  applyTableMove(target, { ok: true, mode: "absolute", x: 3, y: 4, rz: 0 });
  assert.deepEqual(target.pos, { tx: 3, ty: 4, trz: 0 });
  applyTableMove(target, { ok: true, mode: "relative", x: 5, y: 6 });
  assert.deepEqual(target.pos, { tx: 5, ty: 6, trz: 0 });
});
