// =============================================================================
// HYDRA-UMC-SERVER - src/routes/motionRoutes.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The motion request of version 2.0 (the MotionRequest contract of the SDK), OFF by default:
//   GET  /api/motion/capability   says whether the server takes version 2.0 requests (motion_v2, false while the motion section of the safety file is off)
//   POST /api/robot/:id/motion    validates the request whole, clips it to the presets of the safety file (it can only tighten), answers with what it applied
//                                 and carries it out through the version 1 command route, so the claim of the robot, the revision (If-Match), the arming of the
//                                 jog, a disabled robot, the latch of the global stop, the order of the numbered commands and the limits of the jog apply unchanged.
// While the switch is off the second route answers 404 with the code motion-v2-disabled and version 1 works exactly as before. The emergency stop (stop, stop-all)
// never goes through here. Evidence: simulator: nothing here has moved a real robot.
import express from "express";
import { randomUUID } from "node:crypto";
import type { AuditLog } from "../auditLog";
import { ambiguousRobotBody } from "../robotIds";
import { homeFor, jointOutOfRange } from "../modelHome";
import { robotRevision } from "../serverPolicy";
import type { SafetyLimits } from "../safetyLimits";
import { MotionRefusedError, MotionRequestError, RecentRequestIds, effectiveMotion, profileFor, v1CommandFor } from "../motionV2";

type Middleware = (req: any, res: any, next: any) => unknown;

export interface MotionRouteDeps {
  authenticate: Middleware;
  getSettings: () => any;
  safety: Pick<SafetyLimits, "get">;
  /** The version 1 command route: it reads req.body ({command, params, seq}) and answers. */
  runCommand: (req: any, res: any) => Promise<unknown>;
  /** Whether motion commands must be refused right now (the global stop is latched). */
  motionLatched?: () => boolean;
  audit?: Pick<AuditLog, "record">;
  /** The clock (milliseconds). */
  now?: () => number;
}

export function registerMotionRoutes(app: express.Express, deps: MotionRouteDeps): { requestIds: RecentRequestIds } {
  const { authenticate, getSettings, safety, runCommand, audit } = deps;
  const clock = deps.now ?? Date.now;
  const requestIds = new RecentRequestIds();

  app.get("/api/motion/capability", authenticate, (req: any, res: any) => {
    const motion = safety.get().motion;
    if (motion.enabled !== true) return res.json({ motion_v2: false });
    return res.json({ motion_v2: true, allowed_types: motion.allowedTypes, max_preset: motion.maxPreset });
  });

  app.post("/api/robot/:id/motion", authenticate, async (req: any, res: any) => {
    const motion = safety.get().motion;
    if (motion.enabled !== true) {
      return res.status(404).json({ error: "motion requests of version 2.0 are off on this server", code: "motion-v2-disabled" });
    }
    const receivedAt = clock();
    const robotId = parseInt(req.params.id, 10);
    const who = req.user;
    const refuse = (status: number, error: string, code: string, extra: Record<string, unknown> = {}) => {
      if (motion.audit) {
        audit?.record({ type: "robot-motion-v2", outcome: "refused", userId: who?.id, username: who?.username, ip: req.ip, robotId, detail: { code, ...extra } });
      }
      return res.status(status).json({ error, code });
    };

    if (deps.motionLatched?.()) {
      return refuse(423, "the global stop is on: only an administrator can release it before robots move again", "global-stop-latched");
    }
    const settings = getSettings();
    if (!settings.controllers) return res.status(400).json({ error: "No settings loaded" });
    const ambiguous = ambiguousRobotBody(settings, robotId);
    if (ambiguous) return res.status(409).json(ambiguous);
    let robot: any = null;
    settings.controllers.forEach((controller: any) => {
      const found = controller.robots?.find((item: any) => item.id === robotId);
      if (found) robot = found;
    });
    if (!robot) return res.status(404).json({ error: "Robot not found" });

    // The whole request is checked and clipped before anything is touched. A value that is not understood refuses all of it.
    let result;
    try {
      result = effectiveMotion(req.body, profileFor(motion, robot.model));
    } catch (error) {
      if (error instanceof MotionRequestError) return refuse(400, error.message, error.code);
      if (error instanceof MotionRefusedError) return refuse(400, error.message, error.code);
      throw error;
    }
    const { effective, clipped } = result;
    const requestId: string = typeof effective.request_id === "string" ? effective.request_id : `mv-${randomUUID().slice(0, 8)}`;
    effective.request_id = requestId;

    if (effective.motion_type === "joint") {
      const bad = jointOutOfRange((effective.target as any).joints, homeFor(robot.model).limits);
      if (bad) return refuse(400, `joint ${bad} is outside the range of the model of this robot: the robot was not moved`, "joint-out-of-range", { joint: bad });
    }

    // A repeat of a request id (a late replay, a double click) is harmless: it is refused, not carried out twice.
    const key = `${robotId}:${who?.id ?? ""}:${requestId}`;
    const supplied = typeof req.body?.request_id === "string";
    if (supplied && !requestIds.remember(key, receivedAt)) {
      return refuse(409, "a request with this request_id was already received for this robot", "duplicate-request", { request_id: requestId });
    }
    const forget = (): void => {
      if (supplied) requestIds.forget(key);
    };

    if (effective.dry_run === true) {
      forget();
      if (motion.audit) {
        audit?.record({ type: "robot-motion-v2", outcome: "ok", userId: who?.id, username: who?.username, ip: req.ip, robotId, detail: { dry_run: true, request_id: requestId, effective, clipped } });
      }
      return res.json({ success: true, dry_run: true, affectedCount: 0, revision: robotRevision(robot), request_id: requestId, effective, clipped });
    }

    // A request is only good for valid_for_ms from the moment this server received it (the clock of the server, never one of the client).
    if (clock() - receivedAt > (effective.valid_for_ms as number)) {
      forget();
      return refuse(400, "the request expired before it could be carried out", "request-expired", { request_id: requestId });
    }

    const command = v1CommandFor(effective);
    req.body = { command: command.command, params: command.params, ...(effective.seq !== undefined ? { seq: effective.seq } : {}) };
    let status = 200;
    const originalStatus = res.status.bind(res);
    res.status = (code: number) => {
      status = code;
      return originalStatus(code);
    };
    const originalJson = res.json.bind(res);
    res.json = (body: any) => {
      if (status === 200 && body && body.success === true) {
        if (motion.audit) {
          audit?.record({ type: "robot-motion-v2", outcome: "ok", userId: who?.id, username: who?.username, ip: req.ip, robotId, detail: { request_id: requestId, command: command.command, effective, clipped } });
        }
        return originalJson({ ...body, request_id: requestId, effective, clipped });
      }
      forget();
      return originalJson(body);
    };
    return runCommand(req, res);
  });

  return { requestIds };
}
