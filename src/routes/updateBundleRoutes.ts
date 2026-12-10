// =============================================================================
// HYDRA-UMC-SERVER - src/routes/updateBundleRoutes.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// /api/admin/update-bundle: updating the device from one signed file uploaded in Studio, with no GitHub (src/updateBundle.ts). Off until the configuration says
// `bundleUpload.enabled` and `maintenance.enabled`: the routes then answer 404. Everything is for an administrator and is written to the audit log.
//
//   GET  /api/admin/update-bundle          the last look or installation of an uploaded file
//   POST /api/admin/update-bundle/upload   the file (application/octet-stream): the helper checks it and answers what it would change; nothing is installed
//   POST /api/admin/update-bundle/install  installs it: the identifier of that look, the proof of a recent sign-in, the one-time code of the helper and, when it
//                                          goes back to an older version, the password again
import express from "express";
import type { AuditEvent } from "../auditLog";
import { apiRateLimiter, sensitiveRateLimiter } from "../auth";
import { FleetUpdate, FleetUpdateError, type FleetReport } from "../fleetUpdate";
import { BundleUploadError, discardBundle, receiveBundle, type BundleUploadSettings } from "../updateBundle";

type Middleware = (req: any, res: any, next: any) => unknown;

export interface UpdateBundleRouteDeps {
  authenticate: Middleware;
  requireAdmin: Middleware;
  /** Whether applying updates is on (maintenance.enabled). */
  applyEnabled: () => boolean;
  settings: () => BundleUploadSettings;
  /** The folder shared with the helper (the one of the progress file). */
  folder: () => string;
  fleet: FleetUpdate;
  /** Whether this is the password of the account of the request. */
  checkPassword: (user: any, password: string) => Promise<boolean>;
  /** The proof of a recent sign-in asked before installing (src/updateGuard.ts); none when absent. */
  guard?: Middleware;
  audit?: { record: (event: AuditEvent) => unknown };
  free?: (folder: string) => number | null;
  limiter?: Middleware;
}

export function registerUpdateBundleRoutes(app: express.Express, deps: UpdateBundleRouteDeps): void {
  const { authenticate, requireAdmin, fleet, audit } = deps;
  const guard: Middleware = deps.guard ?? ((_req, _res, next) => next());
  const attempts: Middleware = deps.limiter ?? (sensitiveRateLimiter as unknown as Middleware);
  const gate: Middleware = (_req, res, next) => (deps.applyEnabled() && deps.settings().enabled ? next() : res.status(404).json({ error: "Not found" }));
  let receiving = false;
  const record = (req: any, outcome: AuditEvent["outcome"], detail: Record<string, unknown>) =>
    audit?.record({ type: "update-bundle", outcome, userId: req.user?.id, username: req.user?.username, ip: req.ip, detail });
  const answer = (report: FleetReport | null) => ({ maxBytes: deps.settings().maxBytes, busy: receiving || fleet.busy, report: report?.source === "bundle" ? report : null });
  const summary = (report: FleetReport) => ({ bundle: report.bundle?.name, downgrade: report.bundle?.downgrade, programs: report.services.filter((row) => row.action === "update").map((row) => `${row.name} ${row.installed ?? "-"} -> ${row.latest}`) });

  app.get("/api/admin/update-bundle", apiRateLimiter, authenticate, requireAdmin, gate, (req: any, res) => {
    res.json(answer(fleet.read()));
  });

  app.post("/api/admin/update-bundle/upload", apiRateLimiter, authenticate, requireAdmin, gate, async (req: any, res) => {
    const refuse = (status: number, code: string, error: string, report?: FleetReport) => {
      record(req, status >= 500 ? "failed" : "refused", { action: "upload", reason: code });
      // what is left of the body is read away, so that the answer reaches a client that is still sending
      req.resume();
      return res.status(status).json({ error, code, ...(report ? { report } : {}) });
    };
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/octet-stream")) return refuse(415, "bundle_bad_format", "Send the file as application/octet-stream");
    if (receiving || fleet.busy) return refuse(409, "busy", "Another look or update is going on");
    receiving = true;
    const folder = deps.folder();
    try {
      const length = Number(req.headers["content-length"]);
      const size = await receiveBundle(req, { folder, settings: deps.settings(), announced: Number.isFinite(length) && length >= 0 ? length : undefined, free: deps.free });
      const report = await fleet.bundlePlan();
      if (report.error) return refuse(422, report.error, "The device refused the package", report);
      record(req, "ok", { action: "upload", bytes: size, ...summary(report) });
      return res.json({ maxBytes: deps.settings().maxBytes, busy: false, report });
    } catch (error) {
      if (error instanceof BundleUploadError) return refuse(error.status, error.code, error.message);
      if (error instanceof FleetUpdateError) return refuse(error.status, error.status === 409 ? "busy" : "helper_failed", error.message);
      return refuse(502, "helper_failed", "The package could not be received");
    } finally {
      receiving = false;
      discardBundle(folder);
    }
  });

  app.post("/api/admin/update-bundle/install", apiRateLimiter, attempts, authenticate, requireAdmin, gate, guard, async (req: any, res) => {
    const body: Record<string, unknown> = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    if (body.confirm !== true) return res.status(400).json({ error: "install needs confirm: true" });
    const report = fleet.read();
    if (receiving || !report || report.source !== "bundle") return res.status(409).json({ error: "Upload a package first: there is nothing to install" });
    // the identifier of what the person saw: another upload in the meantime changes it
    if (body.planId !== report.planId) return res.status(409).json({ error: "The package on screen changed: look at it again" });
    const downgrade = report.bundle?.downgrade === true;
    const detail = { action: "install", ...summary(report) };
    if (downgrade) {
      // an older version asks for the password once more, whatever the switches of the sign-in say
      const given = body.password;
      if (typeof given !== "string" || !given || given.length > 1024) {
        record(req, "refused", { ...detail, reason: "password_required" });
        return res.status(403).json({ error: "Installing an older version needs the password of the administrator again", code: "PASSWORD_REQUIRED" });
      }
      if (!(await deps.checkPassword(req.user, given).catch(() => false))) {
        record(req, "refused", { ...detail, reason: "password_wrong" });
        return res.status(403).json({ error: "The password is not right", code: "PASSWORD_WRONG" });
      }
    }
    try {
      const started = await fleet.bundleInstall({ planId: body.planId, code: body.code }, downgrade);
      record(req, "ok", detail);
      return res.json({ maxBytes: deps.settings().maxBytes, busy: true, report: started });
    } catch (error) {
      const known = error instanceof FleetUpdateError;
      record(req, known ? "refused" : "failed", { ...detail, reason: known ? error.message : "start failed" });
      return res.status(known ? error.status : 502).json({ error: known ? error.message : "The installation could not be started" });
    }
  });
}
