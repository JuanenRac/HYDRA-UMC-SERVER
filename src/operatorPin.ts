// =============================================================================
// HYDRA-UMC-SERVER - src/operatorPin.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The order that makes the display of the H757 forget its operator PIN. The server signs it and leaves it in a folder; the Jetson that is wired to the display
// carries it without holding the key; the display checks it itself and writes back what it did (the contract is docs/OPERATOR_PIN_ORDER.md of the SDK and the
// vectors are tests/fixtures/operator-pin-order-vectors.json).
//
//   order.json    {"op": 1, "counter": N, "mac": "<64 hex>"}      written here, read and carried by the Jetson, removed when the display answers
//   result.json   {"counter": N, "result": "applied" | ..., "at"}  written by the Jetson from what the display reports, read here
//
// The MAC is HMAC-SHA256(key, TAG || op || counter as 4 bytes little endian) with a key of 32 bytes kept in a file of this machine as 64 hexadecimal digits; the
// key is never logged, never answered and never in the configuration file (only the path of its file is, and that path is never answered either). The counter only
// grows: it is saved BEFORE the order is written, so a crash cannot make two orders share one. Everything here is off unless `operatorPin.enabled` is on.
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OperatorPinFile } from "./securityConfig";

export const ORDER_TAG = "hydra-umc/operator-pin-order/1";
export const OP_RESET = 1;
export const COUNTER_MAX = 0xffffffff;
export const KEY_BYTES = 32;
/** An order nobody carried within this long is replaced by the next one instead of blocking it for ever. */
export const PENDING_SECONDS = 600;
export const RESULT_NAMES = ["applied", "bad_mac", "replay", "write_failed", "disabled", "bad_order"] as const;
export type ResultName = (typeof RESULT_NAMES)[number];

export class OperatorPinError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, message: string, code: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "OperatorPinError";
  }
}

export interface OperatorPinSettings {
  /** The file with the key, or undefined when none is set. */
  keyFile?: string;
  spoolDir: string;
  counterFile: string;
}

export function operatorPinSettings(file: OperatorPinFile | undefined, dataPath: string): OperatorPinSettings {
  const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" && !value.includes("\0") ? value.trim() : undefined);
  return {
    keyFile: text(file?.keyFile),
    spoolDir: path.resolve(text(file?.spoolDir) ?? path.join(dataPath, "pin-order")),
    counterFile: path.join(dataPath, "operator-pin-counter.json"),
  };
}

/** The MAC of an order, the same bytes as `order_mac` of the SDK. */
export function orderMac(key: Buffer, op: number, counter: number): Buffer {
  if (key.length !== KEY_BYTES) throw new RangeError(`the key of the order is ${KEY_BYTES} bytes`);
  const tail = Buffer.alloc(5);
  tail.writeUInt8(op, 0);
  tail.writeUInt32LE(counter, 1);
  return createHmac("sha256", key).update(Buffer.concat([Buffer.from(ORDER_TAG, "ascii"), tail])).digest();
}

/** The key of a file of 64 hexadecimal digits (a final line break is allowed), or null for anything else: a missing file, a wrong size, other characters. */
export function readKey(file: string | undefined): Buffer | null {
  if (file === undefined) return null;
  try {
    const info = fs.statSync(file);
    if (!info.isFile() || info.size > 256) return null;
    const text = fs.readFileSync(file, "utf8").trim();
    return /^[0-9a-fA-F]{64}$/.test(text) ? Buffer.from(text, "hex") : null;
  } catch {
    return null;
  }
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 512) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, file);
}

const isCounter = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= COUNTER_MAX;

export interface PendingOrder { counter: number; orderedAt: string }
export interface LastResult { counter: number; result: ResultName; at: string }
export interface OperatorPinStatus { enabled: true; keyConfigured: boolean; pending: PendingOrder | null; last: LastResult | null }
export interface OperatorPinAccepted { ordered: true; counter: number; orderedAt: string }

export class OperatorPin {
  readonly #settings: () => OperatorPinSettings;
  readonly #now: () => number;

  constructor(options: { settings: () => OperatorPinSettings; now?: () => number }) {
    this.#settings = options.settings;
    this.#now = options.now ?? Date.now;
  }

  /** The order that waits, or null when none does or its file is not exactly what this server writes. */
  #pending(settings: OperatorPinSettings): PendingOrder | null {
    const file = path.join(settings.spoolDir, "order.json");
    const order = readJson(file);
    if (order === null || Object.keys(order).sort().join() !== "counter,mac,op" || order.op !== OP_RESET || !isCounter(order.counter)) return null;
    if (typeof order.mac !== "string" || !/^[0-9a-f]{64}$/.test(order.mac)) return null;
    try {
      return { counter: order.counter, orderedAt: new Date(fs.statSync(file).mtimeMs).toISOString() };
    } catch {
      return null;
    }
  }

  #last(settings: OperatorPinSettings): LastResult | null {
    const result = readJson(path.join(settings.spoolDir, "result.json"));
    if (result === null || !isCounter(result.counter) || typeof result.at !== "string" || result.at.length > 40) return null;
    return (RESULT_NAMES as readonly unknown[]).includes(result.result) ? { counter: result.counter, result: result.result as ResultName, at: result.at } : null;
  }

  status(): OperatorPinStatus {
    const settings = this.#settings();
    return { enabled: true, keyConfigured: readKey(settings.keyFile) !== null, pending: this.#pending(settings), last: this.#last(settings) };
  }

  /** Signs the next order and leaves it for the Jetson. Throws OperatorPinError when it cannot (no key, an order already waits, the counter is used up). */
  issue(): OperatorPinAccepted {
    const settings = this.#settings();
    const key = readKey(settings.keyFile);
    if (key === null) throw new OperatorPinError(409, "The key that signs the order is not set up on this server", "KEY_NOT_SET");
    const waiting = this.#pending(settings);
    if (waiting !== null && this.#now() - Date.parse(waiting.orderedAt) < PENDING_SECONDS * 1000) {
      throw new OperatorPinError(409, "An order waits for the display; wait for its result", "ORDER_PENDING");
    }
    const saved = readJson(settings.counterFile);
    const last = saved !== null && typeof saved.counter === "number" && Number.isInteger(saved.counter) && saved.counter >= 0 ? saved.counter : 0;
    const counter = Math.max(last, this.#last(settings)?.counter ?? 0) + 1;
    if (counter > COUNTER_MAX) throw new OperatorPinError(409, "The counter of the orders is used up", "COUNTER_USED_UP");
    writeJson(settings.counterFile, { counter }); // before the order: a counter is never given twice
    const orderFile = path.join(settings.spoolDir, "order.json");
    writeJson(orderFile, { op: OP_RESET, counter, mac: orderMac(key, OP_RESET, counter).toString("hex") });
    return { ordered: true, counter, orderedAt: new Date(fs.statSync(orderFile).mtimeMs).toISOString() };
  }
}
