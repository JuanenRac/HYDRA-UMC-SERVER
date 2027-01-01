// =============================================================================
// HYDRA-UMC-SERVER - src/requestBody.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0 - see LICENSE
// =============================================================================
// How the body of a request is read: the size it may have, what a body that cannot be read answers, and what a settings tree has to look like.
import express from "express";
import type { Options } from "express-rate-limit";

/** The routes whose body is legitimately a large document (the settings tree, a work file, a model). */
export const LARGE_BODY_ROUTES: ReadonlySet<string> = new Set(["/api/settings", "/api/upload-work", "/api/models/submit"]);

type Middleware = (req: any, res: any, next: any) => unknown;

/** The budget of the routes of {@link LARGE_BODY_ROUTES}: the numbers of the API budget of the server (`apiMax` per `apiWindowMs`), or the defaults when nothing is given. */
export interface BodyRateBudget { enabled: boolean; apiMax: number; apiWindowMs: number }

const DEFAULT_BUDGET: BodyRateBudget = { enabled: true, apiMax: 600, apiWindowMs: 60_000 };
const BUDGET_WINDOW_MS = 60_000;

const isLarge = (req: { path: string; method: string }): boolean =>
  LARGE_BODY_ROUTES.has(req.path) && req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";

/**
 * The options of the rate limit of the routes of {@link LARGE_BODY_ROUTES}, to install BEFORE the body parser as `app.use(rateLimit(bodyRateLimitOptions(budget)))`:
 * a limit per address (the API budget of the server, counted per minute, off with the other limits) so that a loop of failed or oversized uploads is stopped before
 * the checks and the parsing are paid again. Any other route is not counted.
 */
export function bodyRateLimitOptions(budget: () => BodyRateBudget = () => DEFAULT_BUDGET): Partial<Options> {
  return {
    windowMs: BUDGET_WINDOW_MS,
    limit: () => {
      const b = budget();
      return Math.max(1, Math.round((b.apiMax * BUDGET_WINDOW_MS) / Math.max(1, b.apiWindowMs)));
    },
    standardHeaders: true,
    legacyHeaders: false,
    validate: { creationStack: false },
    skip: (req) => !isLarge(req) || !budget().enabled,
    handler: (_req, res) => { res.status(429).json({ error: "Too many requests from this address - please wait before trying again.", retryAfterMs: BUDGET_WINDOW_MS }); },
  };
}

/**
 * The JSON body parser of the server. Every route takes a small body; a route of {@link LARGE_BODY_ROUTES} takes a large one only from a signed-in caller:
 * `authenticate` answers first, so the server never holds a large document of somebody it is going to refuse anyway. Install the rate limit of
 * {@link bodyRateLimitOptions} before it.
 */
export function makeBodyParser(authenticate: Middleware, limits: { small?: string; large?: string } = {}): express.RequestHandler {
  const large = express.json({ limit: limits.large ?? "50mb" });
  const small = express.json({ limit: limits.small ?? "1mb" });
  return (req, res, next) => {
    if (!isLarge(req)) return small(req, res, next);
    authenticate(req, res, (error?: unknown) => (error ? next(error) : large(req, res, next)));
  };
}

/** A body the parser could not read (malformed JSON, too large) answers a short JSON error, never a page with the stack of the server. */
export const bodyErrorHandler: express.ErrorRequestHandler = (error, _req, res, next) => {
  const status = Number(error?.status ?? error?.statusCode);
  if (typeof error?.type !== "string" || !(status >= 400 && status < 500) || res.headersSent) return next(error);
  res.status(status).json({ error: status === 413 ? "request body too large" : "invalid request body" });
};

/**
 * Why a document cannot replace the settings tree, or null when it can. A write replaces the whole tree, so a request without a JSON body
 * (a missing Content-Type), an empty object, a list or a bare value would erase every controller and robot.
 */
export function settingsPayloadProblem(payload: unknown, current?: unknown): string | null {
  const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!plain(payload) || Object.keys(payload).length === 0) return "the body must be the settings tree, a JSON object sent as application/json";
  const controllers = payload.controllers;
  // A tree without the list would erase every robot that is stored; emptying it is said with an empty list.
  const stored = plain(current) && Array.isArray(current.controllers) ? current.controllers.length : 0;
  if (controllers === undefined ? stored > 0 : !(Array.isArray(controllers) && controllers.every(plain))) return "controllers must be a list of objects";
  return null;
}
