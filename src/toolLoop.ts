// =============================================================================
// HYDRA-UMC-SERVER - src/toolLoop.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The loop between a language model and its tools, behind POST /api/assistant/tool-turn.
//
// The model is asked what to do and may answer with ONE tool call at a time or with a text. Every call it asks for goes to
// POST /tools/check of HYDRA-UMC-COGNITIVE-NODE before anything else: a call that is not accepted is not carried out. An accepted call
// is carried out only when it is one of the read-only readers below AND the configuration file lists it. Anything else (everything that
// moves hardware or changes a state) is handed back as a proposal and the turn ends: this loop has no way to execute it, so it can only
// be done by a person through the routes that already exist, with their claim, arming, confirmation and stop checks.
//
// Off unless HYDRA_UMC_TOOL_LOOP_CONFIG names a JSON file with "enabled": true. A model or a check service that does not answer, or
// answers something that is not understood, ends the turn with an error: nothing is guessed.
import fs from "node:fs";

export const CONFIG_VARIABLE = "HYDRA_UMC_TOOL_LOOP_CONFIG";
/** The only things this loop can do by itself: read. */
export const READERS = ["system_status", "list_robots"] as const;
export type Reader = (typeof READERS)[number];
export const MAX_TEXT = 500;
export const MAX_ANSWER = 600;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
const MAX_REPLY_BYTES = 32 * 1024;
const KEYS = ["enabled", "modelUrl", "modelTokenEnv", "toolServiceUrl", "maxRounds", "timeoutMs", "execute"];

export interface ToolLoopConfig {
  modelUrl: string;
  modelToken: string;
  toolServiceUrl: string;
  maxRounds: number;
  timeoutMs: number;
  execute: readonly Reader[];
}

export type ConfigState = { state: "off" } | { state: "unusable"; why: string } | { state: "on"; config: ToolLoopConfig };

function httpBase(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
    return value.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function whole(value: unknown, fallback: number, min: number, max: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

export function parseToolLoopConfig(raw: unknown, env: Record<string, string | undefined> = process.env): ConfigState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { state: "off" };
  const file = raw as Record<string, unknown>;
  if (file.enabled !== true) return { state: "off" };
  const unusable = (why: string): ConfigState => ({ state: "unusable", why });
  const unknown = Object.keys(file).filter((key) => !KEYS.includes(key));
  if (unknown.length) return unusable(`unknown key ${unknown[0]}`);
  const modelUrl = httpBase(file.modelUrl);
  if (!modelUrl) return unusable("modelUrl must be an http or https address");
  const toolServiceUrl = httpBase(file.toolServiceUrl ?? "http://127.0.0.1:8096");
  if (!toolServiceUrl) return unusable("toolServiceUrl must be an http or https address");
  let modelToken = "";
  if (file.modelTokenEnv !== undefined) {
    modelToken = typeof file.modelTokenEnv === "string" ? (env[file.modelTokenEnv] ?? "").trim() : "";
    if (!modelToken) return unusable("the variable named by modelTokenEnv is not set");
  }
  const maxRounds = whole(file.maxRounds, 4, 1, 8);
  if (maxRounds === null) return unusable("maxRounds must be a whole number from 1 to 8");
  const timeoutMs = whole(file.timeoutMs, 8000, 500, 30000);
  if (timeoutMs === null) return unusable("timeoutMs must be a whole number from 500 to 30000");
  const execute = file.execute ?? [];
  if (!Array.isArray(execute) || execute.some((name) => !READERS.includes(name as Reader))) return unusable(`execute may only list ${READERS.join(", ")}`);
  return { state: "on", config: { modelUrl, modelToken, toolServiceUrl, maxRounds, timeoutMs, execute: execute as Reader[] } };
}

/** Read on every request, so the switch applies at once. A file that cannot be read keeps the loop off. */
export function loadToolLoopConfig(env: Record<string, string | undefined> = process.env): ConfigState {
  const file = (env[CONFIG_VARIABLE] ?? "").trim();
  if (!file) return { state: "off" };
  try {
    return parseToolLoopConfig(JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")), env);
  } catch {
    return { state: "off" };
  }
}

export type CallStatus = "executed" | "needs_confirmation" | "refused";
export interface CallRecord {
  tool: string | null;
  status: CallStatus;
  reason: string;
  arguments?: Record<string, unknown>;
  result?: unknown;
}
export interface TurnResult {
  answer: string | null;
  calls: CallRecord[];
  rounds: number;
  stopped: "answer" | "needs_confirmation" | "round_limit";
}

export class ToolLoopError extends Error {}

export interface TurnDeps {
  readers: Record<Reader, () => unknown | Promise<unknown>>;
  /** The headers for the check service (its token or the identity of this server). */
  checkHeaders: () => Record<string, string>;
  audit?: (record: CallRecord) => void;
  fetcher?: typeof fetch;
}

async function askJson(fetcher: typeof fetch, url: string, headers: Record<string, string>, timeoutMs: number, body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetcher(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`status ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_REPLY_BYTES) throw new Error("reply too large");
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("reply is not an object");
  return parsed as Record<string, unknown>;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

const clean = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, "").slice(0, MAX_ANSWER);

/** One turn: the model, the check of each call, and the readers. Throws ToolLoopError when the model or the check cannot be trusted. */
export async function runToolTurn(config: ToolLoopConfig, deps: TurnDeps, text: string, locale: string): Promise<TurnResult> {
  const fetcher = deps.fetcher ?? fetch;
  const calls: CallRecord[] = [];
  const note = (record: CallRecord) => {
    calls.push(record);
    deps.audit?.(record);
  };
  const checkService = async (path: string, body?: unknown) => {
    try {
      return await askJson(fetcher, `${config.toolServiceUrl}${path}`, deps.checkHeaders(), config.timeoutMs, body);
    } catch {
      throw new ToolLoopError("the tool check service did not give an answer that can be used");
    }
  };
  const { tools } = await checkService("/tools");
  if (!Array.isArray(tools)) throw new ToolLoopError("the tool check service did not list its tools");

  for (let round = 1; round <= config.maxRounds; round++) {
    let reply: Record<string, unknown>;
    try {
      const headers: Record<string, string> = config.modelToken ? { authorization: `Bearer ${config.modelToken}` } : {};
      reply = await askJson(fetcher, config.modelUrl, headers, config.timeoutMs, { text, locale, tools, history: calls });
    } catch {
      throw new ToolLoopError("the model did not give an answer that can be used");
    }
    const keys = Object.keys(reply);
    if (keys.length === 1 && typeof reply.answer === "string") return { answer: clean(reply.answer), calls, rounds: round, stopped: "answer" };
    const call = reply.call;
    if (keys.length !== 1 || !isObject(call)) throw new ToolLoopError("the model answered neither a text nor one call");

    const checked = await checkService("/tools/check", { call });
    const asked = typeof call.tool === "string" && TOOL_NAME.test(call.tool) ? call.tool : null;
    if (checked.accepted !== true) {
      note({ tool: asked, status: "refused", reason: typeof checked.reason === "string" ? checked.reason.slice(0, 80) : "not_accepted" });
      continue;
    }
    if (asked === null || checked.tool !== asked || !isObject(checked.arguments)) throw new ToolLoopError("the tool check accepted something else than the call");
    const args = checked.arguments;
    if (!config.execute.includes(asked as Reader)) {
      note({ tool: asked, status: "needs_confirmation", reason: "not_a_read_only_tool_of_this_server", arguments: args });
      return { answer: null, calls, rounds: round, stopped: "needs_confirmation" };
    }
    if (Object.keys(args).length) {
      note({ tool: asked, status: "refused", reason: "arguments_not_supported" });
      continue;
    }
    note({ tool: asked, status: "executed", reason: "", result: await deps.readers[asked as Reader]() });
  }
  return { answer: null, calls, rounds: config.maxRounds, stopped: "round_limit" };
}
