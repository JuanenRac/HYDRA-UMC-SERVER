// =============================================================================
// HYDRA-UMC-SERVER - tests/operatorPin.test.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// SPDX-License-Identifier: GPL-3.0-or-later
// =============================================================================
// The order that resets the operator PIN of the display (src/operatorPin.ts): the MAC is the one of the shared vectors of the SDK, a counter is never given twice, an order waits
// for the display and is replaced only when it is old, the key is read from its file and is never in the answer, and a spool file that is not exactly what the Jetson writes is
// not believed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { COUNTER_MAX, KEY_BYTES, ORDER_TAG, OP_RESET, OperatorPin, OperatorPinError, PENDING_SECONDS, operatorPinSettings, orderMac, readKey } from "../src/operatorPin.ts";

const vectors = JSON.parse(fs.readFileSync(new URL("./fixtures/operator-pin-order-vectors.json", import.meta.url), "utf8"));
const KEY = Buffer.from(vectors.key, "hex");

function rig(options: { key?: string | null; now?: () => number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-pin-"));
  const keyFile = path.join(dir, "pin.key");
  if (options.key !== null) fs.writeFileSync(keyFile, options.key ?? `${vectors.key}\n`);
  const settings = operatorPinSettings({ keyFile, spoolDir: path.join(dir, "spool") }, dir);
  const pin = new OperatorPin({ settings: () => settings, now: options.now });
  return { dir, settings, pin, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const refused = (code: string, status: number) => (e: unknown) => e instanceof OperatorPinError && e.code === code && e.status === status;

test("the MAC is the one of the vectors of the SDK", () => {
  assert.equal(vectors.tag, ORDER_TAG);
  assert.equal(KEY.length, KEY_BYTES);
  for (const [counter, mac] of Object.entries(vectors.macs)) assert.equal(orderMac(KEY, OP_RESET, Number(counter)).toString("hex"), mac, counter);
  assert.equal(vectors.op_reset, OP_RESET);
  assert.throws(() => orderMac(Buffer.alloc(31), OP_RESET, 1), RangeError);
});

test("the settings have defaults under the data folder and ignore what is not text", () => {
  const settings = operatorPinSettings(undefined, "/data");
  assert.equal(settings.keyFile, undefined);
  assert.equal(settings.spoolDir, path.resolve("/data", "pin-order"));
  assert.equal(settings.counterFile, path.join("/data", "operator-pin-counter.json"));
  assert.equal(operatorPinSettings({ keyFile: 5 as unknown as string, spoolDir: "bad\0dir" }, "/data").keyFile, undefined);
  assert.equal(operatorPinSettings({ spoolDir: "bad\0dir" }, "/data").spoolDir, path.resolve("/data", "pin-order"));
  assert.equal(operatorPinSettings({ keyFile: " /k " }, "/data").keyFile, "/k");
});

test("the key is read from a file of 64 hexadecimal digits and from nothing else", () => {
  const { dir, done } = rig({ key: null });
  try {
    const write = (name: string, text: string) => { const file = path.join(dir, name); fs.writeFileSync(file, text); return file; };
    assert.deepEqual(readKey(write("good", `${vectors.key}\r\n`)), KEY);
    assert.deepEqual(readKey(write("upper", vectors.key.toUpperCase())), KEY);
    for (const [name, text] of Object.entries({ short: "00".repeat(31), long: "00".repeat(33), other: "zz".repeat(32), words: "a key", empty: "", huge: "00".repeat(300) })) assert.equal(readKey(write(name, text)), null, name);
    assert.equal(readKey(undefined), null);
    assert.equal(readKey(path.join(dir, "missing")), null);
    assert.equal(readKey(dir), null, "a folder is not a key");
  } finally {
    done();
  }
});

test("an order is signed with the key, left in the spool folder and shown as waiting, and the key is nowhere in the answers", () => {
  const { settings, pin, done } = rig();
  try {
    assert.deepEqual(pin.status(), { enabled: true, keyConfigured: true, pending: null, last: null });
    const accepted = pin.issue();
    assert.equal(accepted.ordered, true);
    assert.equal(accepted.counter, 1);
    const order = JSON.parse(fs.readFileSync(path.join(settings.spoolDir, "order.json"), "utf8"));
    assert.deepEqual(order, { op: 1, counter: 1, mac: vectors.macs["1"] });
    assert.deepEqual(pin.status().pending, { counter: 1, orderedAt: accepted.orderedAt });
    for (const text of [JSON.stringify(accepted), JSON.stringify(pin.status())]) assert.ok(!text.includes(vectors.key) && !text.includes(settings.keyFile ?? "?"), "no key and no path");
  } finally {
    done();
  }
});

test("no key set up means no order, and nothing is written", () => {
  for (const key of [null, "not a key", "00".repeat(31)]) {
    const { settings, pin, done } = rig({ key });
    try {
      assert.equal(pin.status().keyConfigured, false);
      assert.throws(() => pin.issue(), refused("KEY_NOT_SET", 409));
      assert.equal(fs.existsSync(settings.spoolDir), false);
      assert.equal(fs.existsSync(settings.counterFile), false);
    } finally {
      done();
    }
  }
});

test("an order that waits blocks the next one until it is old, and a counter is never given twice", () => {
  let now = Date.now();
  const { settings, pin, done } = rig({ now: () => now });
  try {
    assert.equal(pin.issue().counter, 1);
    assert.throws(() => pin.issue(), refused("ORDER_PENDING", 409));
    now += (PENDING_SECONDS - 1) * 1000;
    assert.throws(() => pin.issue(), refused("ORDER_PENDING", 409));
    now += 2000;
    assert.equal(pin.issue().counter, 2, "an old order is replaced by a newer counter");
    assert.deepEqual(JSON.parse(fs.readFileSync(settings.counterFile, "utf8")), { counter: 2 });
    fs.unlinkSync(path.join(settings.spoolDir, "order.json"));
    assert.equal(pin.issue().counter, 3, "the counter lives in its own file, not in the spool folder");
  } finally {
    done();
  }
});

test("the next counter is above the last result the display reported", () => {
  const { settings, pin, done } = rig();
  try {
    fs.mkdirSync(settings.spoolDir, { recursive: true });
    fs.writeFileSync(path.join(settings.spoolDir, "result.json"), JSON.stringify({ counter: 41, result: "replay", at: "2000-01-01T00:00:00Z" }));
    assert.deepEqual(pin.status().last, { counter: 41, result: "replay", at: "2000-01-01T00:00:00Z" });
    assert.equal(pin.issue().counter, 42);
  } finally {
    done();
  }
});

test("the counter is refused when it would pass the largest the display counts", () => {
  const { settings, pin, done } = rig();
  try {
    fs.writeFileSync(settings.counterFile, JSON.stringify({ counter: COUNTER_MAX }));
    assert.throws(() => pin.issue(), refused("COUNTER_USED_UP", 409));
    fs.writeFileSync(settings.counterFile, JSON.stringify({ counter: COUNTER_MAX - 1 }));
    assert.equal(pin.issue().counter, COUNTER_MAX);
  } finally {
    done();
  }
});

test("a spool file that is not exactly what is written is not believed", () => {
  const { settings, pin, done } = rig();
  try {
    fs.mkdirSync(settings.spoolDir, { recursive: true });
    const order = path.join(settings.spoolDir, "order.json");
    const result = path.join(settings.spoolDir, "result.json");
    const mac = "0".repeat(64);
    for (const text of ["{", "[]", "1", JSON.stringify({ op: 1, counter: 5 }), JSON.stringify({ op: 2, counter: 5, mac }), JSON.stringify({ op: 1, counter: 0, mac }), JSON.stringify({ op: 1, counter: 5, mac: "0".repeat(63) }),
      JSON.stringify({ op: 1, counter: 5, mac, extra: 1 }), JSON.stringify({ op: 1, counter: 1.5, mac }), JSON.stringify({ op: 1, counter: 5, mac: "A".repeat(64) }), " ".repeat(600)]) {
      fs.writeFileSync(order, text);
      assert.equal(pin.status().pending, null, text.slice(0, 40));
    }
    for (const text of ["{", "[]", JSON.stringify({ counter: 5, result: "fine", at: "x" }), JSON.stringify({ counter: 0, result: "applied", at: "x" }), JSON.stringify({ counter: 5, result: "applied" }), JSON.stringify({ counter: 5, result: "applied", at: "x".repeat(50) })]) {
      fs.writeFileSync(result, text);
      assert.equal(pin.status().last, null, text.slice(0, 40));
    }
    fs.rmSync(order);
    fs.mkdirSync(order);
    assert.equal(pin.status().pending, null, "a folder is not an order");
  } finally {
    done();
  }
});
