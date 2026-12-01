// =============================================================================
// HYDRA-UMC-SERVER - src/requestBody.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0 - see LICENSE
// =============================================================================
// How the body of a request is read: the size it may have, what a body that cannot be read answers, and what a settings tree has to look like.
import express from "express";

/** The routes whose body is legitimately a large document (the settings tree, a work file, a model). */
export const LARGE_BODY_ROUTES: ReadonlySet<string> = new Set(["/api/settings", "/api/upload-work", "/api/models/submit"]);

type Middleware = (req: any, res: any, next: any) => unknown;

/**
 * The JSON body parser of the server. Every route takes a small body; a route of {@link LARGE_BODY_ROUTES} takes a large one only from a
 * signed-in caller: `authenticate` answers first, so the server never holds a large document of somebody it is going to refuse anyway.
 */
export function makeBodyParser(authenticate: Middleware, limits: { small?: string; large?: string } = {}): express.RequestHandler {
  const large = express.json({ limit: limits.large ?? "50mb" });
  const small = express.json({ limit: limits.small ?? "1mb" });
  return (req, res, next) => {
    if (!LARGE_BODY_ROUTES.has(req.path) || req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return small(req, res, next);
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
export function settingsPayloadProblem(payload: unknown): string | null {
  const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!plain(payload) || Object.keys(payload).length === 0) return "the body must be the settings tree, a JSON object sent as application/json";
  const controllers = payload.controllers;
  if (controllers !== undefined && !(Array.isArray(controllers) && controllers.every(plain))) return "controllers must be a list of objects";
  return null;
}
