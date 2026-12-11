// =============================================================================
// HYDRA-UMC-SERVER - src/routes/appUpdateRoutes.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The update of the Android apps from this server (src/appUpdate.ts). Off until the configuration says `appUpdates.enabled`: the routes then answer 404. Managing
// the files also needs `maintenance.enabled`, an administrator and the proof of a recent sign-in, and every change is written to the audit log.
//
//   GET    /api/app-updates               any signed-in account: the apps held
//   GET    /api/app-updates/:app/apk      any signed-in account: the APK of "phone" or "watch"
//   GET    /api/admin/app-updates         the apps held and the limits of an upload
//   POST   /api/admin/app-updates/upload  an APK (application/octet-stream)
//   DELETE /api/admin/app-updates/:app    takes the uploaded APK away
import fs from "node:fs";
import { pipeline } from "node:stream";
import express from "express";
import type { AuditEvent } from "../auditLog";
import { apiRateLimiter, sensitiveRateLimiter } from "../auth";
import { AppUpdateError, isAppId, type AppUpdates } from "../appUpdate";

type Middleware = (req: any, res: any, next: any) => unknown;

export interface AppUpdateRouteDeps {
  authenticate: Middleware;
  requireAdmin: Middleware;
  /** Whether changing what the device holds is on (maintenance.enabled). */
  applyEnabled: () => boolean;
  apps: AppUpdates;
  /** The proof of a recent sign-in asked before changing the files (src/updateGuard.ts); none when absent. */
  guard?: Middleware;
  audit?: { record: (event: AuditEvent) => unknown };
  limiter?: Middleware;
}

export function registerAppUpdateRoutes(app: express.Express, deps: AppUpdateRouteDeps): void {
  const { authenticate, requireAdmin, apps, audit } = deps;
  const guard: Middleware = deps.guard ?? ((_req, _res, next) => next());
  const attempts: Middleware = deps.limiter ?? (sensitiveRateLimiter as unknown as Middleware);
  const gate: Middleware = (_req, res, next) => (apps.settings().enabled ? next() : res.status(404).json({ error: "Not found" }));
  const manage: Middleware = (_req, res, next) => (apps.settings().enabled && deps.applyEnabled() ? next() : res.status(404).json({ error: "Not found" }));
  // an upload that is refused before it is read is read away, so that the answer reaches a client that is still sending
  const drain: Middleware = (req, res, next) => { res.once("finish", () => req.resume()); next(); };
  const record = (req: any, outcome: AuditEvent["outcome"], detail: Record<string, unknown>) =>
    audit?.record({ type: "app-update", outcome, userId: req.user?.id, username: req.user?.username, ip: req.ip, detail });
  const status = () => ({ maxBytes: apps.settings().maxBytes, signerPinned: apps.settings().signerPinned, apps: apps.list() });

  app.get("/api/app-updates", apiRateLimiter, authenticate, gate, (req: any, res) => {
    res.json({ apps: apps.list() });
  });

  app.get("/api/app-updates/:app/apk", apiRateLimiter, authenticate, gate, (req: any, res) => {
    const offer = isAppId(req.params.app) ? apps.offer(req.params.app) : null;
    if (!offer) return res.status(404).json({ error: "Not found" });
    let fd: number;
    try {
      fd = fs.openSync(offer.file, "r");
    } catch {
      return res.status(404).json({ error: "Not found" });
    }
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(fs.fstatSync(fd).size));
    res.setHeader("Content-Disposition", `attachment; filename="hydra-umc-${offer.package.app}-${offer.package.versionName}.apk"`);
    res.setHeader("Cache-Control", "no-store");
    // a client that leaves in the middle closes the file; the headers are already sent, so there is nothing else to answer
    pipeline(fs.createReadStream(offer.file, { fd }), res, () => {});
  });

  app.get("/api/admin/app-updates", apiRateLimiter, authenticate, requireAdmin, manage, (req: any, res) => {
    res.json(status());
  });

  app.post("/api/admin/app-updates/upload", apiRateLimiter, attempts, drain, authenticate, requireAdmin, manage, guard, async (req: any, res) => {
    const refuse = (code: number, reason: string, error: string) => {
      record(req, code >= 500 ? "failed" : "refused", { action: "upload", reason });
      return res.status(code).json({ error, code: reason });
    };
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/octet-stream")) return refuse(415, "app_bad_file", "Send the file as application/octet-stream");
    try {
      const length = Number(req.headers["content-length"]);
      const kept = await apps.receive(req, Number.isFinite(length) && length >= 0 ? length : undefined);
      record(req, "ok", { action: "upload", app: kept.app, version: kept.versionName, versionCode: kept.versionCode, sha256: kept.sha256 });
      return res.json(status());
    } catch (error) {
      if (error instanceof AppUpdateError) return refuse(error.status, error.code, error.message);
      return refuse(500, "app_failed", "The APK could not be received");
    }
  });

  app.delete("/api/admin/app-updates/:app", apiRateLimiter, attempts, authenticate, requireAdmin, manage, guard, (req: any, res) => {
    const name = req.params.app;
    if (!isAppId(name)) return res.status(404).json({ error: "Not found" });
    if (!apps.remove(name)) return res.status(409).json({ error: "There is no uploaded APK of that app to take away" });
    record(req, "ok", { action: "remove", app: name });
    return res.json(status());
  });
}
