// =============================================================================
// HYDRA-UMC-SERVER - src/routes/operatorPinRoutes.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// /api/admin/operator-pin: the state of the order that resets the operator PIN of the display (GET) and the order itself (POST /reset). An administrator only; off by default
// (operatorPin.enabled): while it is off both routes answer 404 and nothing is signed. The reset needs, in this order: the proof of a recent sign-in with the password and a
// one-time code (src/updateGuard.ts, always strict here), `confirm: true` and a one-time code of the app typed now (a recovery code is not accepted). Every try is audited.
import express from "express";
import type { AuditEvent } from "../auditLog";
import { apiRateLimiter } from "../auth";
import { OperatorPin, OperatorPinError } from "../operatorPin";

type Middleware = (req: any, res: any, next: any) => unknown;

export interface OperatorPinRouteDeps {
  authenticate: Middleware;
  requireAdmin: Middleware;
  enabled: () => boolean;
  pin: OperatorPin;
  /** The recent sign-in proof (src/updateGuard.ts), strict: the password and a one-time code. */
  guard: Middleware;
  /** The id of the account of a request (the one the second factor is kept under). */
  accountOf: (req: any) => string;
  /** The second factor: whether a code is right now, and how many seconds a wrong run makes the account wait. */
  totp: { verify: (accountId: string, code: unknown) => boolean; waitFor: (accountId: string) => number };
  audit?: { record: (event: AuditEvent) => unknown };
}

export function registerOperatorPinRoutes(app: express.Express, deps: OperatorPinRouteDeps): void {
  const { authenticate, requireAdmin, pin, guard, audit } = deps;
  const gate: Middleware = (_req, res, next) => (deps.enabled() ? next() : res.status(404).json({ error: "Not found" }));
  const record = (req: any, outcome: AuditEvent["outcome"], detail: Record<string, unknown>) =>
    audit?.record({ type: "operator-pin-reset", outcome, userId: req.user?.id, username: req.user?.username, ip: req.ip, detail });

  app.get("/api/admin/operator-pin", apiRateLimiter, authenticate, requireAdmin, gate, (req: any, res) => {
    void req;
    return res.json(pin.status());
  });

  app.post("/api/admin/operator-pin/reset", apiRateLimiter, authenticate, requireAdmin, gate, guard, (req: any, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
    if (body.confirm !== true) return res.status(400).json({ error: "Resetting the operator PIN needs confirm: true" });
    if (typeof body.code !== "string" || !/^[0-9]{6}$/.test(body.code.trim())) return res.status(400).json({ error: "A six-digit one-time code is needed" });
    const account = deps.accountOf(req);
    const wait = deps.totp.waitFor(account);
    if (wait > 0) {
      record(req, "refused", { reason: "totp_wait" });
      return res.status(429).set("Retry-After", String(wait)).json({ error: "Too many wrong codes - please wait before trying again." });
    }
    if (!deps.totp.verify(account, body.code.trim())) {
      record(req, "refused", { reason: "totp_invalid" });
      return res.status(403).json({ error: "The one-time code is not right", code: "TOTP_INVALID" });
    }
    try {
      const accepted = pin.issue();
      record(req, "ok", { counter: accepted.counter });
      return res.status(202).json(accepted);
    } catch (error) {
      if (error instanceof OperatorPinError) {
        record(req, "refused", { reason: error.code });
        return res.status(error.status).json({ error: error.message, code: error.code });
      }
      throw error;
    }
  });
}
