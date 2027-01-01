// =============================================================================
// HYDRA-UMC-SERVER - src/routes/commandRoutes.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0 - see LICENSE
// =============================================================================
// POST /api/robot/:id/command, moved out of server.ts unchanged. The settings
// object is reassigned inside startServer(), so it is passed as a getter that
// is read at the moment of use, exactly as the inline version read the
// variable.
import express from "express";
import { requireAdmin } from "../auth";
import { genericPosition, solveJoints } from "../kinematics";
import { robotCommandsTotal } from "../metrics";
import { ambiguousRobotBody } from "../robotIds";
import { claimConflict, readControllerId, type ClaimConflict } from "../claimPolicy";
import type { JogArming, SafetyLimits } from "../safetyLimits";
import type { AuditLog } from "../auditLog";
import { JogSequence, parseSequence } from "../jogSequence";
import { excessiveJointStep, homeFor, homePositionFor, jointOutOfRange, resolveHome } from "../modelHome";
import { ifMatchAgrees, robotRevision } from "../serverPolicy";
import { unknownToolLogLine } from "../urtcTools";
import { applyTableMove, planTableMove, type TablePlan } from "../tableCommand";
import { EDIT_COMMANDS, cleanPoints, editAffectedIds, isPlaying, planRobotEdit } from "../robotEdit";
import { emitPush } from "../pushNotifications";
import { acceptedEvent, commandOperation, correlationFor, newOperationId, type CommandLifecycleEvent } from "../commandLifecycle";

type Middleware = (req: any, res: any, next: any) => unknown;

export interface CommandRouteDeps {
  authenticate: Middleware;
  getSettings: () => any;
  industrialLog: (msg: string) => void;
  isReservationActive: (reservation: any) => boolean;
  queueSettingsWrite: (payload: any) => Promise<void>;
  broadcastRobotDelta: (
    deltas: { controllerId: string; robotId: number; patch: Record<string, unknown>; cameraId?: number; cameraPatch?: Record<string, unknown> }[],
    fullPayload: any,
  ) => void;
  startServerPlayback: (robotId: number) => void;
  stopServerPlayback: (robotId: number) => void;
  /**
   * Writes the global stop to disk (called before the answer of POST /api/stop-all, so a restart can not undo it). Returns whether it was written.
   * Without it nothing is written (tests).
   */
  persistGlobalStop?: (by: string) => boolean;
  /** Removes the written global stop (the release). Returns false when it could not be removed: the release is then refused and the server stays stopped. */
  clearGlobalStop?: () => boolean;
  /** Whether motion commands must be refused right now: the option safety.latchGlobalStop (on by default) is on and the global stop is on. */
  motionLatched?: () => boolean;
  /** The clock (milliseconds), for the pause between the secondary work of repeated global stops. */
  now?: () => number;
  /** Least milliseconds between two audit records / push notifications of the global stop (the stop itself is applied on every call). Default 1000. */
  secondaryWorkGapMs?: number;
  /** The limits every client is held to (size of a jog, arming of the jog). Without it the built-in hard cap of the jog applies. */
  safety?: SafetyLimits;
  arming?: JogArming;
  /** The order of the numbered motion commands of one client (optional `seq`); one is created when none is given. */
  jogSequence?: JogSequence;
  /** The audit record (global stops are recorded). */
  audit?: AuditLog;
  /** Called after the arming of a jog was dropped (pushes the `claims` message of the WebSocket). */
  onClaimsChanged?: () => void;
  /** Whether the `enable` command may bring a disabled robot back (security option; off when absent). */
  robotEnableAllowed?: () => boolean;
  /**
   * Announces a global stop outside this server (the retained SAFE_STOP of the MQTT bridge, when the administrator allowed it).
   * Returns whether the announcement went out, or undefined when announcing is not configured (the answer then has no `announced` field).
   * It is called after the stop was applied and must never delay or break it.
   */
  announceGlobalStop?: (reason: string) => boolean | undefined;
  /** Announces that an administrator released the global stop (READY). Returns whether it went out. */
  announceGlobalStopReleased?: (reason: string) => boolean;
  /** Told when the global stop is applied (true) and when an administrator releases it (false), for the one stop state the apps show (stopState.ts). Never able to break the stop. */
  onGlobalStopChanged?: (stopped: boolean) => void;
  /** Whether the robot belongs to a node that is held (src/nodeStop.ts): only the release of the node brings it back. */
  heldByNode?: (robotId: number) => boolean;
  /** The guard of the administrator-only routes. */
  requireAdmin?: Middleware;
  /** Tells the clients that opened the WebSocket with remoteApiVersion=2 what became of a command (a CommandLifecycleEvent). */
  broadcastCommandLifecycle?: (event: CommandLifecycleEvent) => void;
}

/** The playback state a stopped robot ends in; shared by the single-robot "stop" and the global stop so they can never disagree. */
export function stoppedPlaybackState(previous: any): Record<string, unknown> {
  return { ...previous, isPlaying: false, playing: false, activeStep: -1, isPaused: false, paused: false, requestPause: false, requestStop: true, isFinished: false, finished: false };
}

/** Sets every entry of a valve/pump array to off; returns how many were on. */
function switchAllOff(outputs: unknown): number {
  if (!Array.isArray(outputs)) return 0;
  let wasOn = 0;
  for (let i = 0; i < outputs.length; i++) {
    if (outputs[i]) { wasOn++; outputs[i] = false; }
  }
  return wasOn;
}

const KNOWN_COMMANDS = new Set([
  "stop", "play", "pause", "jog", "reset", "jogStep", "reset3D", "tool",
  "valve", "pump", "speed", "trajectory", "vision", "table",
  // safe mode of one robot: `disable` stops it and refuses its motion commands, `enable` brings it back (a security option, see src/securityConfig.ts)
  "disable", "enable",
  // the edits an operator makes on one robot (src/robotEdit.ts)
  ...EDIT_COMMANDS,
]);

/** The commands a phone may send over Bluetooth: the control commands, not the edits of the robot's data (src/robotEdit.ts), which stay on the network API. */
// Bringing a robot back is never done over Bluetooth or MQTT: it stays on the signed-in network API (disabling it is open, as a stop is).
export const ROBOT_COMMANDS: ReadonlySet<string> = new Set([...KNOWN_COMMANDS].filter((command) => !EDIT_COMMANDS.has(command) && command !== "enable"));

/** The commands that still work on a disabled robot. */
const WORKS_ON_A_DISABLED_ROBOT = new Set(["stop", "disable", "enable"]);

/**
 * The value of the `command` label of hydra_robot_commands_total: the command itself when it is one of the
 * closed list above, "unknown" for anything else. The label never carries text chosen by a client, so a
 * client cannot create new Prometheus series (unbounded cardinality) by sending arbitrary command names.
 */
export function commandMetricLabel(command: unknown): string {
  return typeof command === "string" && KNOWN_COMMANDS.has(command) ? command : "unknown";
}

// Valves and pumps are fixed small arrays on a robot; an index outside this
// range would grow a sparse array that gets persisted in full.
const MAX_OUTPUT_INDEX = 7;
const validOutputIndex = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_OUTPUT_INDEX;

// Far beyond the reach of any arm (mm): a tool position a client sends outside it is not a position.
const MAX_TOOL_POSITION = 100000;

export function registerCommandRoutes(app: express.Express, deps: CommandRouteDeps): {
  runCommand: (req: any, res: any) => Promise<unknown>;
  stopAll: (user: any, ip: string | undefined) => Promise<{ success: boolean; stoppedCount: number; failedCount: number; persisted: boolean; announced?: boolean; robots: unknown[] }>;
} {
  const {
    authenticate,
    getSettings,
    industrialLog,
    isReservationActive,
    queueSettingsWrite,
    broadcastRobotDelta,
    startServerPlayback,
    stopServerPlayback,
    safety,
    arming,
    audit,
    onClaimsChanged,
    robotEnableAllowed,
  } = deps;
  const jogSequence = deps.jogSequence ?? new JogSequence();
  // The audit record of the motion commands: discrete ones (play, pause, stop, trajectory, table, speed, tool, valve, pump) are always recorded; a stream of
  // jog-like ones (jog, jogStep, joints, reset) is recorded at most once per account and robot every audit.motionIntervalSeconds (0 = not recorded).
  const MOTION_DISCRETE = new Set(["play", "pause", "stop", "trajectory", "table", "speed", "tool", "valve", "pump"]);
  const MOTION_STREAM = new Set(["jog", "jogStep", "joints", "reset"]);
  const lastStreamAudit = new Map<string, number>();

  // GLOBAL STOP: one call stops every robot, whoever reserved it, and switches every valve and pump off. A safety stop is never blocked by a reservation
  // (same rule as the single-robot "stop"), needs no confirmation and no parameters, and is open to every signed-in account: the role model only has "admin"
  // and "operator" and both drive robots, so there is no narrower set that would still let any logged-in operator stop (a future read-only role would be refused
  // by requiring one of the two). The in-memory state is changed and the playback timers are stopped before anything is awaited, so a slow disk never delays the stop.
  // It is NEVER rate limited: a stop must not answer 429 whoever else shares the address. Every call applies the stop; only the secondary work is bounded
  // (the audit record, the log line and the push at most once per secondaryWorkGapMs; one write of the settings at a time, joined by the next calls).
  const clock = deps.now ?? Date.now;
  const secondaryGap = deps.secondaryWorkGapMs ?? 1000;
  // Per account: a loop of calls of one account is bounded, a stop from another account is always recorded.
  const secondaryByAccount = new Map<string, { at: number; suppressed: number }>();
  let stopFileWritten = false;
  let stopWrite: Promise<void> | null = null;
  let stopWriteAgain = false;
  const writeSettingsCoalesced = (): Promise<void> => {
    if (stopWrite) {
      stopWriteAgain = true;
      return stopWrite;
    }
    stopWrite = (async () => {
      try {
        do {
          stopWriteAgain = false;
          await queueSettingsWrite(getSettings());
        } while (stopWriteAgain);
      } finally {
        stopWrite = null;
      }
    })();
    return stopWrite;
  };
  // The global stop itself: the STOP button of every app (the route below) and a spoken stop (assistantRoutes.ts) run exactly this.
  const stopAll = async (user: any, ip: string | undefined) => {
    const results: {
      robotId: number;
      controllerId: string;
      name: string;
      stopped: boolean;
      valvesOff: number;
      pumpsOff: number;
      reservedBy?: string;
      error?: string;
    }[] = [];
    const deltas: { controllerId: string; robotId: number; patch: Record<string, unknown> }[] = [];
    const settings = getSettings();
    for (const controller of settings?.controllers ?? []) {
      for (const robot of controller.robots ?? []) {
        arming?.disarm(robot.id);
        const result: (typeof results)[number] = { robotId: robot.id, controllerId: controller.id, name: String(robot.name ?? ""), stopped: false, valvesOff: 0, pumpsOff: 0 };
        // Informational only: it never changes what happens to the robot.
        if (isReservationActive(robot.reservation) && robot.reservation.ownerId !== user.id) result.reservedBy = String(robot.reservation.ownerUsername ?? "");
        try {
          robot.playbackState = stoppedPlaybackState(robot.playbackState);
          const patch: Record<string, unknown> = { playbackState: robot.playbackState };
          result.valvesOff = switchAllOff(robot.valves);
          result.pumpsOff = switchAllOff(robot.pumps);
          if (Array.isArray(robot.valves)) patch.valves = robot.valves;
          if (Array.isArray(robot.pumps)) patch.pumps = robot.pumps;
          stopServerPlayback(robot.id);
          result.stopped = true;
          deltas.push({ controllerId: controller.id, robotId: robot.id, patch });
        } catch (error) {
          result.error = error instanceof Error ? error.message : "stop failed";
        }
        results.push(result);
      }
    }
    const stoppedCount = results.filter((r) => r.stopped).length;
    const failedCount = results.length - stoppedCount;
    const reservedByOthers = results.filter((r) => r.reservedBy !== undefined).length;
    robotCommandsTotal.inc({ command: "stop-all" });
    onClaimsChanged?.();
    try { deps.onGlobalStopChanged?.(true); } catch { /* the stop state of the apps must never break the stop */ }
    // The stop is written to disk BEFORE the answer: a restart (a crash, an update, a power cut) brings the server back stopped, and only the release ends it.
    // A write that fails does not undo the stop (it is applied in memory); it is logged, audited and tried again on the next call.
    let statePersisted = true;
    if (!stopFileWritten) {
      try {
        statePersisted = deps.persistGlobalStop?.(String(user?.username ?? "unknown")) ?? true;
      } catch {
        statePersisted = false;
      }
      stopFileWritten = statePersisted;
      if (!statePersisted) industrialLog("GLOBAL STOP: the stop could not be written to disk; it is applied in memory, but a restart would not keep it.");
    }
    const startedAt = clock();
    const accountKey = String(user?.id ?? user?.username ?? "unknown");
    const secondary = secondaryByAccount.get(accountKey);
    const doSecondary = secondary === undefined || startedAt - secondary.at >= secondaryGap;
    if (doSecondary) {
      const repeated = secondary?.suppressed ?? 0;
      if (secondaryByAccount.size >= 256) for (const [key, entry] of secondaryByAccount) if (startedAt - entry.at >= secondaryGap) secondaryByAccount.delete(key);
      secondaryByAccount.set(accountKey, { at: startedAt, suppressed: 0 });
      industrialLog(
        `GLOBAL STOP by ${user?.username ?? "unknown"} (${user?.role ?? "unknown"}) from ${ip ?? "unknown"}: ${stoppedCount}/${results.length} robot(s) stopped, ` +
        `${results.reduce((n, r) => n + r.valvesOff, 0)} valve(s) and ${results.reduce((n, r) => n + r.pumpsOff, 0)} pump(s) switched off, ${reservedByOthers} reserved by another account` +
        (failedCount ? `, ${failedCount} FAILED` : "") + (repeated > 0 ? `; ${repeated} more call(s) since the last record` : ""),
      );
      emitPush("global-stop");
      audit?.record({
        type: "stop-all", outcome: failedCount === 0 && statePersisted ? "ok" : "failed", userId: user?.id, username: user?.username, ip: ip,
        detail: { stoppedCount, failedCount, reservedByOthers, ...(statePersisted ? {} : { statePersisted: false }), ...(repeated > 0 ? { repeatedCalls: repeated } : {}) },
      });
    } else if (secondary) {
      secondary.suppressed += 1;
    }
    // Outside announcement (optional, behind a switch): after the stop is applied in memory, never before, and never able to break it.
    let announced: boolean | undefined;
    if (deps.announceGlobalStop) {
      try {
        announced = deps.announceGlobalStop(`global stop by ${user?.username ?? "unknown"}`);
      } catch (error) {
        announced = false;
        industrialLog(`GLOBAL STOP: the announcement failed (${error instanceof Error ? error.message : "unknown error"}).`);
      }
    }
    // The clients are told before the settings are written: a slow disk holds back the answer, never the news of the stop.
    try {
      broadcastRobotDelta(deltas, getSettings());
    } catch (error) {
      industrialLog(`GLOBAL STOP: the broadcast failed (${error instanceof Error ? error.message : "unknown error"}).`);
    }
    let persisted = true;
    try {
      await writeSettingsCoalesced();
    } catch (error) {
      persisted = false;
      industrialLog(`GLOBAL STOP: the settings could not be saved (${error instanceof Error ? error.message : "unknown error"}); the stop is applied in memory and broadcast.`);
    }
    return { success: failedCount === 0, stoppedCount, failedCount, persisted, ...(announced === undefined ? {} : { announced }), robots: results };
  };
  app.post("/api/stop-all", authenticate, async (req, res) => {
    res.json(await stopAll((req as any).user, req.ip));
  });

  // RELEASE OF THE GLOBAL STOP: the retained SAFE_STOP stays on the broker until somebody says it is over. Only an administrator may say it,
  // it moves no robot (a robot is brought back by its own commands) and it is recorded in the audit record.
  app.post("/api/stop-all/release", authenticate, deps.requireAdmin ?? requireAdmin, (req: any, res: any) => {
    const user = req.user;
    // The written stop is removed first: if it can not be removed the server stays stopped (and says so), because a stop that comes back after a restart is worse than a release that must be repeated.
    let cleared = true;
    try {
      cleared = deps.clearGlobalStop?.() ?? true;
    } catch {
      cleared = false;
    }
    if (!cleared) {
      industrialLog(`GLOBAL STOP: the release by ${user?.username ?? "unknown"} was refused because the written stop could not be removed; the server stays stopped.`);
      audit?.record({ type: "stop-all-release", outcome: "failed", userId: user?.id, username: user?.username, ip: req.ip, detail: { reason: "stop-record-not-removed" } });
      return res.status(500).json({ error: "the written global stop could not be removed; the server stays stopped", code: "release-failed" });
    }
    stopFileWritten = false;
    let announced = false;
    try {
      announced = deps.announceGlobalStopReleased?.(`released by ${user?.username ?? "unknown"}`) ?? false;
    } catch (error) {
      industrialLog(`GLOBAL STOP: the release announcement failed (${error instanceof Error ? error.message : "unknown error"}).`);
    }
    try { deps.onGlobalStopChanged?.(false); } catch { /* the stop state of the apps must never break the release */ }
    industrialLog(`GLOBAL STOP released by ${user?.username ?? "unknown"} from ${req.ip ?? "unknown"}; announced: ${announced ? "yes" : "no"}.`);
    audit?.record({ type: "stop-all-release", outcome: announced ? "ok" : "failed", userId: user?.id, username: user?.username, ip: req.ip, detail: { announced } });
    res.json({ success: true, announced });
  });

  // Direct Atomic API for Industrial Control
  // The handler of POST /api/robot/:id/command, named so that the motion request of version 2.0 (src/routes/motionRoutes.ts) is carried out through it: every
  // protection of this route (claims, revision, arming, disabled robots, the latch, the limits of the jog) then applies to it unchanged.
  const commandHandler: { run?: (req: any, res: any) => Promise<unknown> } = {};
  app.post("/api/robot/:id/command", authenticate, commandHandler.run = async (req: any, res: any): Promise<unknown> => {
    const robotId = parseInt(req.params.id);
    const { command, params } = req.body;

    if (typeof command !== "string" || !KNOWN_COMMANDS.has(command)) {
      return res.status(400).json({ error: "unknown command" });
    }

    // Only an administrator or an operator moves a robot: a signed-in account with any other role is refused. A stop and a disable make things safer and are never held back.
    const role = (req as any).user ? (req as any).user.role : undefined;
    if ((req as any).user && command !== "stop" && command !== "disable" && role !== "admin" && role !== "operator") {
      return res.status(403).json({ error: "Access denied: operator or admin privileges required" });
    }

    // A global stop holds every command back (stop and disable still pass) until an administrator releases it, unless safety.latchGlobalStop was turned off.
    if (command !== "stop" && command !== "disable" && deps.motionLatched?.()) {
      audit?.record({ type: "robot-command", outcome: "refused", userId: (req as any).user?.id, username: (req as any).user?.username, ip: req.ip, robotId, detail: { command, reason: "global-stop-latched" } });
      return res.status(423).json({ error: "the global stop is on: only an administrator can release it before robots move again", code: "global-stop-latched" });
    }

    if (!getSettings().controllers) {
      return res.status(400).json({ error: "No settings loaded" });
    }

    // A stop and a disable are never refused for an id that two robots share: every robot that carries it is stopped.
    const makesSafer = command === "stop" || command === "disable";
    const ambiguous = ambiguousRobotBody(getSettings(), robotId);
    if (ambiguous && !makesSafer) return res.status(409).json(ambiguous);

    let targetRobot: any = null;
    getSettings().controllers.forEach((c: any) => {
      const r = c.robots?.find((r: any) => r.id === robotId);
      if (r) targetRobot = r;
    });

    if (!targetRobot) {
      return res.status(404).json({ error: "Robot not found" });
    }

    // P06 (this project's own documented gap): command ownership. Any
    // authenticated admin/operator could command any robot - no
    // reservation, no generation, no exclusivity of any kind. "stop" is
    // deliberately exempt: a real emergency stop must never be blockable
    // by someone else's stale/forgotten claim. Every other command is
    // rejected with 409 when a different, still-active claim exists.
    // A trajectory belongs to one robot. Unlike play/pause/stop, loading it
    // must not overwrite a combined sibling's independently selected Work.
    const affectedIds = EDIT_COMMANDS.has(command)
      ? editAffectedIds(command, targetRobot, params)
      : command === "trajectory" || command === "table" || command === "enable" || command === "disable"
        ? [robotId]
        : [robotId, ...(targetRobot.combinedWith || [])];

    // The claim check covers EVERY robot the command will touch, not only
    // the target: a combined sibling claimed by someone else must not move
    // through the group path.
    // The controller of the caller (one client of the account): header or body field.
    const presentedController = readControllerId(req.headers?.["x-controller-id"], req.body?.controllerId);
    // A stop with a controller id that is not well formed is applied as one that names no controller.
    if (presentedController === null && !makesSafer) {
      return res.status(400).json({ error: "controllerId must be 1 to 64 characters: letters, digits, . _ : -", code: "invalid-controller-id" });
    }
    const callerController = presentedController ?? undefined;

    // Enabling is the risky direction. It needs the option to be on (off by default) and an administrator; the claim check below still applies.
    if (command === "enable") {
      if (!robotEnableAllowed?.()) {
        audit?.record({ type: "robot-enable", outcome: "refused", userId: (req as any).user?.id, username: (req as any).user?.username, ip: req.ip, robotId, detail: { reason: "enable-not-allowed" } });
        return res.status(403).json({ error: "bringing a disabled robot back from a client is switched off on this server (Server Admin > Security: allow enabling robots)", code: "enable-not-allowed" });
      }
      if ((req as any).user?.role !== "admin") {
        audit?.record({ type: "robot-enable", outcome: "refused", userId: (req as any).user?.id, username: (req as any).user?.username, ip: req.ip, robotId, detail: { reason: "admin-required" } });
        return res.status(403).json({ error: "only an administrator can enable a disabled robot", code: "admin-required" });
      }
    }

    if (command === "enable" && deps.heldByNode?.(robotId)) {
      return res.status(423).json({ error: `robot ${robotId} is held with its node: release the node first`, code: "node-held", robotId });
    }

    // A disabled robot refuses everything except what makes it safer (or brings it back).
    if (!WORKS_ON_A_DISABLED_ROBOT.has(command)) {
      const disabledId = affectedIds.find((id) => {
        let found: any = null;
        getSettings().controllers.forEach((c: any) => c.robots?.forEach((r: any) => { if (r.id === id) found = r; }));
        return found?.enabled === false;
      });
      if (disabledId !== undefined) {
        return res.status(423).json({ error: `robot ${disabledId} is disabled (safe mode): enable it first`, code: "robot-disabled", robotId: disabledId });
      }
    }

    // Disabling is a safe-mode de-escalation: like a stop it is never held back by someone else's claim or a stale revision.
    if (command !== "stop" && command !== "disable") {
      let blockingClaim: any = null;
      let blockingConflict: ClaimConflict | null = null;
      getSettings().controllers.forEach((c: any) => {
        c.robots?.forEach((r: any) => {
          if (blockingClaim || !affectedIds.includes(r.id)) return;
          const conflict = claimConflict(r.reservation, (req as any).user, callerController, isReservationActive);
          if (conflict) {
            blockingClaim = r.reservation;
            blockingConflict = conflict;
          }
        });
      });
      if (blockingClaim && blockingConflict) {
        return res.status(409).json({
          error: (blockingConflict as ClaimConflict).message,
          code: (blockingConflict as ClaimConflict).reason,
          reservation: blockingClaim,
        });
      }
    }

    // A conditional command: the robot must still be as the caller read it (If-Match with the revision of GET /api/robot/:id). A stop is never conditional.
    if (command !== "stop" && command !== "disable") {
      const revision = robotRevision(targetRobot);
      const header = typeof req.headers?.["if-match"] === "string" ? req.headers["if-match"] : undefined;
      if (!ifMatchAgrees(header, revision)) {
        return res.status(412).json({
          error: "the robot changed since you read it; read it again (GET /api/robot/:id) and retry",
          code: "revision-mismatch",
          revision,
        });
      }
    }

    // A table move is one jog of the table: it needs the same arming.
    if ((command === "jog" || command === "table" || command === "joints" || command === "reset") && safety?.get().jog.armRequired && !arming?.isArmed(robotId, (req as any).user.id, callerController)) {
      return res.status(403).json({ error: "the jog is not armed for this robot: arm it first (POST /api/robot/:id/jog-arm)", code: "jog-not-armed" });
    }
    // A client that numbers its motion commands (`seq`) is protected from a jog that arrives after the stop sent later than it.
    const rawSeq = (req.body as any)?.seq;
    if (rawSeq !== undefined && command !== "stop" && (command === "jog" || command === "table" || command === "joints" || command === "reset")) {
      const seq = parseSequence(rawSeq);
      if (seq === null) {
        return res.status(400).json({ error: "seq must be an integer from 1 up", code: "invalid-sequence" });
      }
      const verdict = jogSequence.accept(robotId, (req as any).user.id, callerController, seq);
      if (!verdict.ok) {
        return res.status(409).json({ error: "an older motion command: a command with a higher seq was already received for this robot", code: "stale-sequence", lastSeq: verdict.last });
      }
    }
    if (command === "disable") {
      arming?.disarm(robotId);
      onClaimsChanged?.();
    }
    if (command === "stop") {
      // a stop is never refused for its number; a valid one only raises the mark
      const seq = parseSequence(rawSeq);
      if (seq !== null) jogSequence.noteStop(robotId, (req as any).user.id, callerController, seq);
      arming?.disarm(robotId);
      onClaimsChanged?.();
    }

    // The table move is checked as a whole before anything is changed.
    let tablePlan: Extract<TablePlan, { ok: true }> | undefined;
    if (command === "table") {
      const plan = planTableMove(targetRobot, params, safety?.jogFor(targetRobot.model) ?? { maxAmount: 1000, maxAbsolute: 1000 });
      if (!plan.ok) return res.status(400).json({ error: plan.error, code: plan.code });
      tablePlan = plan;
    }

    // A reset of the arm goes to the home pose of the model of EACH robot it reaches (combined robots may be of different models);
    // every one is checked against the range of its joints before any of them is changed, so a refusal moves nothing.
    const homeByRobot = new Map<number, unknown>();
    if (command === "reset" && params?.target !== "xytable") {
      const members: any[] = [];
      getSettings().controllers.forEach((c: any) => (c.robots ?? []).forEach((r: any) => { if (affectedIds.includes(r.id)) members.push(r); }));
      for (const member of members) {
        const verdict = resolveHome(member.model, params?.joints);
        if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error, code: verdict.code });
        homeByRobot.set(member.id, verdict.joints);
      }
    }

    // The edits of one robot are checked as a whole before anything is changed.
    let editPatch: Record<string, unknown> | undefined;
    if (EDIT_COMMANDS.has(command)) {
      const siblingIds: number[] = [];
      getSettings().controllers.forEach((c: any) => {
        if ((c.robots ?? []).some((r: any) => r.id === robotId)) (c.robots ?? []).forEach((r: any) => siblingIds.push(r.id));
      });
      const plan = planRobotEdit(command, params, { robot: targetRobot, siblingIds });
      if (!plan.ok) return res.status(plan.status).json({ error: plan.error, code: plan.code });
      // Joints are held to the range of the model and never written under a running playback.
      if (command === "joints") {
        if (isPlaying(targetRobot)) return res.status(409).json({ error: "the robot is running: stop it first", code: "robot-running" });
        const outside = jointOutOfRange(plan.patch.joints as any, homeFor(targetRobot.model).limits);
        if (outside) return res.status(422).json({ error: `${outside} is outside the range of this model`, code: "joint-out-of-range" });
      }
      editPatch = plan.patch;
    }

    // Work loading must not be a browser-only change followed by the normal
    // 500 ms full-settings debounce: a Play click could then arrive at
    // Server first and replay the previous trajectory. Validate and prepare
    // the complete point list before touching state so "trajectory" is one
    // durable, broadcast atomic command like every other robot operation.
    let validatedTrajectory: Record<string, number | string>[] | undefined;
    let validatedWorkFile: string | undefined;
    let validatedExample: string | undefined;
    if (command === "trajectory") {
      try {
        validatedTrajectory = cleanPoints(params?.points, 1);
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : "invalid trajectory" });
      }
      // tx/ty belong to an XY table, never to the arm's own Cartesian target.
      // Refuse a table path for a robot without a configured table instead of
      // silently replaying only its arm points and corrupting the example.
      const hasTableAxes = validatedTrajectory.some((point) =>
        ["tx", "ty", "trz"].some((field) => typeof point[field] === "number"),
      );
      if (hasTableAxes && (!targetRobot.hasXYTable || !targetRobot.xyTable?.pos)) {
        return res.status(400).json({ error: "trajectory table axes require a configured XY table" });
      }
      if (params?.selectedWorkFile !== undefined) {
        if (typeof params.selectedWorkFile !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/.test(params.selectedWorkFile)) {
          return res.status(400).json({ error: "selectedWorkFile must be a safe .json file name" });
        }
        validatedWorkFile = params.selectedWorkFile;
      }
      if (params?.selectedExample !== undefined) {
        if (typeof params.selectedExample !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(params.selectedExample)) {
          return res.status(400).json({ error: "selectedExample must be a safe example id" });
        }
        validatedExample = params.selectedExample;
      }
    }
    // Resolve pause once from the command target. Applying `!isPaused` to
    // each member separately lets a stale combined pair (for example A1/A2)
    // end in opposite states; every client must receive one desired group
    // state instead. Older clients that send no parameter retain toggle UX.
    const requestedPause = typeof params?.paused === "boolean"
      ? params.paused
      : !Boolean(targetRobot.playbackState?.isPaused ?? targetRobot.playbackState?.paused);

    // One entry per affected robot this command actually mutated - built
    // FROM the same validated switch/case below as it runs, never from a
    // before/after diff of the tree.
    // Feeds broadcastRobotDelta() below so a schema-2 client gets this
    // small targeted patch instead of the full tree.
    const deltas: { controllerId: string; robotId: number; patch: Record<string, unknown>; cameraId?: number; cameraPatch?: Record<string, unknown> }[] = [];

    // Real, per-robot record of a setpoint this command tried to
    // apply but couldn't because it fell outside a documented limit - see
    // the "speed" case below. Never affects `success`/affectedCount (this
    // is about a still-valid request where one field's value was
    // rejected, not about the request itself failing); a caller that
    // never reads this new field sees the exact same response shape as
    // before.
    const warnings: { robotId: number; field: string; requested: unknown; message: string }[] = [];

    getSettings().controllers.forEach((controller: any) => {
      controller.robots?.forEach((robot: any) => {
        if (affectedIds.includes(robot.id)) {
          let patch: Record<string, unknown> | null = null;
          let cameraId: number | undefined;
          let cameraPatch: Record<string, unknown> | undefined;
          switch (command) {
            case "stop":
              // isFinished/finished reset here too, not just isPlaying/
              // activeStep/isPaused - every one of the 6 clients' own LOCAL
              // optimistic "stop" mutation already does this (STUDIO's own
              // RobotDetail.tsx handleStop, Android's HydraState.kt stop(),
              // iOS/DSI's RobotView.stop()), on the assumption that a
              // manual stop always clears a stale "job finished
              // successfully" flag from a previous run - this case just
              // never actually matched that assumption itself. Harmless
              // while every client trusted only its own optimistic
              // mutation and never round-tripped this value back from here,
              // but a real bug once a client starts treating this
              // endpoint's own patch as authoritative: without this, a
              // robot that finished a job once, then gets manually stopped
              // after being replayed, could show a stale "completed
              // successfully" notification/badge again once this patch's
              // own isFinished (silently still true) lands.
              robot.playbackState = stoppedPlaybackState(robot.playbackState);
              patch = { playbackState: robot.playbackState };
              // Stops this robot's own V0 server-side playback timer (see
              // startServerPlayback's own header comment) immediately
              // rather than waiting for its next tick to notice
              // requestStop - a manual stop should feel instant.
              stopServerPlayback(robot.id);
              break;
            // Safe mode: the robot is stopped, its valves and pumps are switched off and its motion commands are refused until it is enabled again.
            case "disable": {
              robot.enabled = false;
              robot.playbackState = stoppedPlaybackState(robot.playbackState);
              patch = { enabled: false, playbackState: robot.playbackState };
              switchAllOff(robot.valves);
              switchAllOff(robot.pumps);
              if (Array.isArray(robot.valves)) patch.valves = robot.valves;
              if (Array.isArray(robot.pumps)) patch.pumps = robot.pumps;
              stopServerPlayback(robot.id);
              break;
            }
            // Brings the robot back. Nothing restarts: it stays stopped, and the jog has to be armed again.
            case "enable":
              robot.enabled = true;
              patch = { enabled: true };
              break;
            case "play":
              // See "stop" case's own comment just above - same gap, same fix.
              robot.playbackState = { ...robot.playbackState, isPlaying: true, playing: true, activeStep: 0, isPaused: false, paused: false, requestPause: false, requestStop: false, isFinished: false, finished: false };
              patch = { playbackState: robot.playbackState };
              // Starts this robot's own V0 server-side playback timer -
              // see startServerPlayback's own header comment for why this
              // exists and what it deliberately doesn't attempt yet.
              startServerPlayback(robot.id);
              break;
            case "pause":
              // A pause never marks an idle robot as running: it would stay locked until someone pressed stop.
              const running = Boolean(robot.playbackState?.isPlaying || robot.playbackState?.playing);
              robot.playbackState = { ...robot.playbackState, isPlaying: running, playing: running, isPaused: requestedPause, paused: requestedPause, requestPause: requestedPause, requestStop: false, isFinished: false, finished: false };
              patch = { playbackState: robot.playbackState };
              break;
            case "jog": {
              // Axis allowlisted against the real Position shape
              // (kinematics.ts's own {x,y,z,a,b,c}) - params.axis is
              // caller-controlled and used directly as an object key on
              // robot.pos. Investigated as a possible prototype-pollution
              // vector (found in an external review): NOT exploitable as
              // written even before this fix (JS's own `__proto__` setter
              // silently ignores a non-object assignment, and `+=` here
              // always produces a number/string, never an object) - but an
              // unvalidated axis string could still write an arbitrary new
              // property onto robot.pos (e.g. from a buggy/malformed
              // client) that then gets persisted to settings.json and
              // broadcast to every other client. Allowlisting is a cheap,
              // real correctness fix independent of the pollution
              // question, and matches the typeof-checked style every
              // other case below (valve/pump/speed) already uses.
              const ROBOT_AXES = new Set(["x", "y", "z", "a", "b", "c"]);
              const JOINT_KEYS = ["j1", "j2", "j3", "j4", "j5", "j6"];
              // Finite + bounded, not just typeof "number": a caller could send
              // NaN/Infinity - both pass `typeof === "number"` - or an
              // absurd single-command delta like 1e9). STUDIO's own largest
              // JOG_STEP_OPTIONS entry is 100 (RobotDetail.tsx), so a single
              // real jog command from any real client never needs an
              // |amount| anywhere near this cap - 1000 is 10x headroom for
              // legitimate use while still refusing to yank a real,
              // physical robot toward an extreme position from one
              // malformed/malicious atomic command.
              // The limits of this robot's model come from the server settings (src/safetyLimits.ts):
              // the size of a relative jog and the range of an absolute one. Without them, 1000.
              const jogLimits = safety?.jogFor(robot.model) ?? { maxAmount: 1000, maxAbsolute: 1000 };
              const MAX_JOG_AMOUNT = jogLimits.maxAmount;
              const jogIsAbsolute = params?.absolute === true;
              const validAmount = typeof params?.amount === "number" && Number.isFinite(params.amount)
                && Math.abs(params.amount) <= (jogIsAbsolute ? jogLimits.maxAbsolute : MAX_JOG_AMOUNT);
              // STUDIO's own XY-table position sliders (RobotDetail.tsx,
              // handleXYAxisChange) drag to an exact target position, not a
              // relative nudge like the joystick/D-pad callers of this same
              // case - `absolute: true` sets the axis to `amount` instead of
              // adding it, reusing this case's existing validation/patch/
              // broadcast plumbing instead of a bespoke command. Those
              // sliders must not call updateRobot() directly (the
              // optimistic-local + 500ms-debounced-full-tree-save path,
              // which never broadcasts to any OTHER connected client):
              // dragging the XY table from one client has to appear on
              // the others.
              const isAbsolute = params?.absolute === true;
              // Where the jog would END must be inside the range of the model as well, not only its size: a relative
              // jog from a position that is already far out would otherwise walk beyond the absolute limit one small
              // step at a time. The joints a client sends are held to the range of the joints of the model (the
              // same check as the reset), and a move of the XY table is checked as a whole like the table command.
              let jogRefusal: string | null = null;
              let solvedJoints: ReturnType<typeof solveJoints> = null;
              if (typeof params?.axis === "string" && ROBOT_AXES.has(params.axis) && validAmount) {
                const jogTarget = params.target || "robot";
                const finiteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
                if (jogTarget === "robot") {
                  const endsAt = isAbsolute ? params.amount : (finiteNumber(robot.pos?.[params.axis]) ? robot.pos[params.axis] : 0) + params.amount;
                  // A relative step back toward the range is let through: the home pose of a large arm is already outside it.
                  const comingBack = !isAbsolute && finiteNumber(robot.pos?.[params.axis]) && Math.abs(endsAt) < Math.abs(robot.pos[params.axis]);
                  if (Math.abs(endsAt) > jogLimits.maxAbsolute && !comingBack) {
                    jogRefusal = `the jog would end at ${params.axis} ${endsAt}, outside +-${jogLimits.maxAbsolute} for this model - not applied`;
                  } else if (params.joints && typeof params.joints === "object" && JOINT_KEYS.every((k) => finiteNumber(params.joints[k]))) {
                    const outside = jointOutOfRange(params.joints, homeFor(robot.model).limits);
                    // The cap of one jog holds whoever solved the joints: a client that starts from a stale pose would swing the arm.
                    const jump = excessiveJointStep(robot.joints, params.joints);
                    if (outside) jogRefusal = `the joints sent have ${outside} outside the range of this model - not applied`;
                    else if (jump) jogRefusal = `the joints sent would swing ${jump.joint} ${jump.degrees.toFixed(0)} degrees at once - not applied`;
                  } else if (homeFor(robot.model).listed) {
                    // The server only has the inverse kinematics of the generic two-link arm: its joints would pose
                    // any other model somewhere else, so a jog for one of them has to bring its own joints.
                    jogRefusal = "the server has no inverse kinematics for this model: send the joints with the jog - not applied";
                  } else {
                    const solved = solveJoints({ ...robot.pos, [params.axis]: endsAt });
                    if (!solved) {
                      jogRefusal = `the arm cannot reach ${params.axis} ${endsAt} - not applied`;
                    } else {
                      const outside = jointOutOfRange(solved, homeFor(robot.model).limits);
                      const jump = excessiveJointStep(robot.joints, solved);
                      if (outside) jogRefusal = `the jog needs ${outside} outside the range of this model - not applied`;
                      else if (jump) jogRefusal = `the jog would swing ${jump.joint} ${jump.degrees.toFixed(0)} degrees at once - not applied`;
                      else solvedJoints = solved;
                    }
                  }
                } else if (jogTarget === "xytable" && robot.hasXYTable && robot.xyTable && (params.axis === "x" || params.axis === "y")) {
                  const plan = planTableMove(robot, { x: params.axis === "x" ? params.amount : 0, y: params.axis === "y" ? params.amount : 0, mode: isAbsolute ? "absolute" : "relative" }, jogLimits);
                  if (!plan.ok) jogRefusal = `${plan.error} - not applied`;
                }
              }
              if (jogRefusal !== null) {
                warnings.push({ robotId: robot.id, field: "jog", requested: params?.axis, message: jogRefusal });
              } else if (typeof params?.axis === "string" && ROBOT_AXES.has(params.axis) && validAmount) {
                const target = params.target || "robot";
                if (target === "robot") {
                  robot.pos[params.axis] = isAbsolute ? params.amount : robot.pos[params.axis] + params.amount;
                  // An optional, client-supplied joints override -
                  // HYDRA-UMC-STUDIO's own browser UI resolves jog targets
                  // through resolveTargetJoints(), a PER-MODEL inverse-
                  // kinematics solver (Parol6/Faze4/AR3/AR4/UR3e/... each
                  // have real, different kinematic chains) - calculateJoints()
                  // right below is a single generic IK formula that doesn't
                  // know about any of that, so blindly recomputing joints
                  // server-side for a STUDIO-originated jog would silently
                  // diverge from what that same client already shows in its
                  // own 3D viewport for most models. This is the
                  // SAME trust level STUDIO's joints already had under the
                  // full-tree POST /api/settings path it used before this
                  // atomic command existed - not a new attack surface, just
                  // the same client-authoritative value taking a smaller
                  // door in. Validated as 6 finite numbers, one per real
                  // joint name, before being trusted; anything else (a
                  // client that doesn't send it, or sends something
                  // malformed) falls through
                  // to the joints the server solved above (generic arm only).
                  const j = params?.joints;
                  const hasValidJoints = j && typeof j === "object" && JOINT_KEYS.every((k) => typeof j[k] === "number" && Number.isFinite(j[k]));
                  robot.joints = hasValidJoints ? { j1: j.j1, j2: j.j2, j3: j.j3, j4: j.j4, j5: j.j5, j6: j.j6 } : solvedJoints!;
                  // A relative jog of 0 with joints is a move of the joints alone (turning the base): for the arm the
                  // server has the kinematics of, the stored position follows them, or the next step would be added
                  // to the old place and turn the arm back.
                  if (hasValidJoints && !isAbsolute && params.amount === 0 && !homeFor(robot.model).listed) {
                    Object.assign(robot.pos, genericPosition(robot.joints));
                  }
                  // Where the client's joints put the tool, for a model only the client has the kinematics of: adding
                  // the amount to the stored position would keep an old place after the base or the posture changed.
                  const at = params?.position;
                  if (hasValidJoints && homeFor(robot.model).listed && at && typeof at === "object"
                    && ["x", "y", "z"].every((k) => typeof at[k] === "number" && Number.isFinite(at[k]) && Math.abs(at[k]) <= MAX_TOOL_POSITION)) {
                    Object.assign(robot.pos, { x: at.x, y: at.y, z: at.z });
                  }
                  patch = { pos: robot.pos, joints: robot.joints };
                } else if (target === "xytable" && robot.hasXYTable && robot.xyTable) {
                  const axis = params.axis === "x" ? "x" : (params.axis === "y" ? "y" : null);
                  if (axis) {
                    robot.xyTable.pos[axis] = isAbsolute ? params.amount : robot.xyTable.pos[axis] + params.amount;
                    // STUDIO's clients also keep a second, older
                    // representation of this same position on robot.pos.tx/
                    // ty (see handleXYAxisChange/XYTableOverlay) - only the
                    // absolute (slider) callers ever touch it, matching
                    // what those client call sites already did before this
                    // fix; the joystick/D-pad's relative jog never has.
                    if (isAbsolute) {
                      robot.pos[axis === "x" ? "tx" : "ty"] = params.amount;
                    }
                    // The FULL xyTable object, not just { pos: ... } - every
                    // client's own delta-merge (STUDIO's applyRobotDelta in
                    // store.tsx, Android's RobotViewModel.onDelta, iOS/DSI's
                    // equivalents) applies a patch as a SHALLOW top-level-key
                    // replace ({ ...robot, ...patch }, or the JSONObject
                    // equivalent) - a patch of just { xyTable: { pos } }
                    // replaced the receiving client's ENTIRE xyTable object
                    // with just that pos, silently deleting tableSize/
                    // worldPos/renderScale/worldRot. STUDIO's own
                    // VirtualKinematics.tsx then dereferenced
                    // xyTable.tableSize.width with no null-guard - a real,
                    // reproducible crash-to-blank-page on every OTHER
                    // connected client the instant anyone jogged an XY
                    // table, not a hypothetical: this is the confirmed root
                    // cause of the "moved the XY table from the Android app
                    // while STUDIO was open - STUDIO went blank and the app
                    // crashed" report. Sending the complete object here
                    // means a shallow merge on the receiving end reconstructs
                    // the exact same xyTable instead of an amputated one.
                    // pos also included, but only for the absolute case -
                    // that's the only branch that touches robot.pos.tx/ty
                    // above, same reasoning as that comment.
                    patch = isAbsolute ? { xyTable: robot.xyTable, pos: robot.pos } : { xyTable: robot.xyTable };
                  }
                }
              } else {
                warnings.push({ robotId: robot.id, field: "jog", requested: params?.axis, message: `jog needs a valid axis (x y z a b c) and a finite amount within +-${jogIsAbsolute ? jogLimits.maxAbsolute : MAX_JOG_AMOUNT} for this model - not applied` });
              }
              break;
            }
            // Absolute pose reset ("HOME"/"RESET"/"HOME XY" on every
            // client) - was each client's own updateRobot()/settings-save
            // call, which never broadcasts to any OTHER connected client
            // (a second STUDIO window, or the Android app's own embedded
            // WebView copy of the same page). Real feedback from live
            // testing: a reset on one client silently never appeared on
            // another, in either direction. target === "robot" (default)
            // resets pos+joints to home; target === "xytable" resets only
            // xyTable.pos + pos.tx/ty, leaving the arm's own pose alone -
            // same target convention the "jog" case above already uses.
            case "reset": {
              const target = params?.target === "xytable" ? "xytable" : "robot";
              if (target === "robot") {
                // The joints are the home pose of THIS robot's model (src/modelHome.ts), already checked against
                // the range of its joints before anything was changed (see the check before the loop): the
                // generic formula is no longer used here.
                // pos is where the tool really is in that pose: the clients add their jog step to it.
                robot.pos = { ...homePositionFor(robot.model), tx: robot.pos?.tx, ty: robot.pos?.ty, trz: robot.pos?.trz };
                robot.joints = { ...(homeByRobot.get(robot.id) as object) };
                patch = { pos: robot.pos, joints: robot.joints };
              } else if (robot.hasXYTable && robot.xyTable) {
                robot.pos = { ...robot.pos, tx: 0, ty: 0 };
                robot.xyTable.pos = { x: 0, y: 0 };
                patch = { pos: robot.pos, xyTable: robot.xyTable };
              }
              break;
            }
            // Real, server-synced jog step (STUDIO's RobotDetail.tsx
            // jogStep, Android's own FilterChip rows) - was
            // component-local on every client, so the step shown/used on
            // one never matched another. Bounded the same way "speed"
            // below is: a real jog step never needs to be 0/negative/huge,
            // and this value feeds directly into the next jog's amount
            // calculation on whichever client sends it.
            case "jogStep":
              if (typeof params?.value === "number" && Number.isFinite(params.value) && params.value > 0 && params.value <= 1000) {
                robot.jogStep = params.value;
                patch = { jogStep: robot.jogStep };
              }
              break;
            // "RESET 3D" only ever remounts the PRESSING client's own 3D
            // camera view (no real robot motion/state involved) - bumping
            // this timestamp and broadcasting it is only a signal for
            // every other connected client's own effect to remount their
            // own local camera view the same way, matching this robot's
            // own centerCameraTrigger precedent just above it.
            case "reset3D":
              robot.reset3DTrigger = Date.now();
              patch = { reset3DTrigger: robot.reset3DTrigger };
              break;
            case "tool":
              if (params?.tool) {
                // a tool that is not one of the URTC family is applied all the same; the log says it
                const unknownTool = unknownToolLogLine(robot.id, params.tool);
                if (unknownTool) industrialLog(unknownTool);
                robot.tool = params.tool;
                patch = { tool: robot.tool };
              }
              break;
            case "valve":
              if (validOutputIndex(params?.index) && typeof params?.state === "boolean") {
                if (!robot.valves) robot.valves = [false, false];
                robot.valves[params.index] = params.state;
                patch = { valves: robot.valves };
              } else {
                warnings.push({ robotId: robot.id, field: "valve", requested: params?.index, message: "valve needs an integer index 0-7 and a boolean state - not applied" });
              }
              break;
            case "pump":
              if (validOutputIndex(params?.index) && typeof params?.state === "boolean") {
                if (!robot.pumps) robot.pumps = [false, false];
                robot.pumps[params.index] = params.state;
                patch = { pumps: robot.pumps };
              } else {
                warnings.push({ robotId: robot.id, field: "pump", requested: params?.index, message: "pump needs an integer index 0-7 and a boolean state - not applied" });
              }
              break;
            case "speed": {
              // Bounded to STUDIO's own RotaryKnob/FuturisticSlider range
              // for both fields (RobotDetail.tsx: min={10} max={500}) -
              // `typeof === "number"` alone (the only check here before
              // this fix) let a caller push NaN/Infinity/a negative value
              // straight into playbackState.speed, from where it feeds the
              // real motion-profile math on every subsequent jog/playback
              // step.
              const validSpeedField = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 10 && v <= 500;
              let touched = false;
              // A rejected setpoint must be distinguishable from
              // one that was simply never sent: the response's own
              // `success: true` does not say WHY playbackState.speed/
              // acceleration didn't change, so an out-of-range value from
              // a buggy client (or a future STUDIO range that drifts out of
              // sync with this endpoint's own 10-500) would look identical to a
              // real success. `warnings` records the real clip reason per
              // robot instead of discarding it.
              if (params?.speed !== undefined) {
                if (validSpeedField(params.speed)) {
                  if (!robot.playbackState) robot.playbackState = { isPlaying: false, activeStep: 0, speed: 100 };
                  robot.playbackState.speed = params.speed;
                  touched = true;
                } else {
                  warnings.push({
                    robotId: robot.id,
                    field: "speed",
                    requested: params.speed,
                    message: `speed ${JSON.stringify(params.speed)} is outside the allowed range (10-500) - setpoint was not applied`,
                  });
                }
              }
              if (params?.acceleration !== undefined) {
                if (validSpeedField(params.acceleration)) {
                  if (!robot.playbackState) robot.playbackState = { isPlaying: false, activeStep: 0, speed: 100 };
                  robot.playbackState.acceleration = params.acceleration;
                  touched = true;
                } else {
                  warnings.push({
                    robotId: robot.id,
                    field: "acceleration",
                    requested: params.acceleration,
                    message: `acceleration ${JSON.stringify(params.acceleration)} is outside the allowed range (10-500) - setpoint was not applied`,
                  });
                }
              }
              if (touched) patch = { playbackState: robot.playbackState };
              break;
            }
            case "table":
              if (tablePlan) patch = applyTableMove(robot, tablePlan);
              break;
            case "trajectory":
              // validatedTrajectory exists because the endpoint validates it
              // before iterating controllers. Reset the playback cursor so a
              // subsequent Play always starts this newly selected Work.
              robot.recordedPoints = validatedTrajectory;
              if (validatedWorkFile !== undefined) robot.selectedWorkFile = validatedWorkFile;
              if (validatedExample !== undefined) robot.selectedExample = validatedExample;
              robot.playbackState = {
                ...robot.playbackState,
                isPlaying: false,
                playing: false,
                isPaused: false,
                paused: false,
                requestPause: false,
                requestStop: false,
                activeStep: -1,
                isFinished: false,
                finished: false,
              };
              patch = {
                recordedPoints: robot.recordedPoints,
                ...(validatedWorkFile !== undefined ? { selectedWorkFile: robot.selectedWorkFile } : {}),
                ...(validatedExample !== undefined ? { selectedExample: robot.selectedExample } : {}),
                playbackState: robot.playbackState,
              };
              break;
            // The edits of one robot, planned and checked above: the patch is the new value of whole top-level fields.
            case "points":
            case "loop":
            case "model":
            case "role":
            case "combine":
            case "joints":
            case "xyTableConfig":
              // Only the target changes: a combination also checks the robots it joins or leaves, but does not edit them.
              if (editPatch && robot.id === robotId) {
                Object.assign(robot, editPatch);
                patch = { ...editPatch };
              }
              break;
            // Lets a remote client (the Android app's own Camera
            // screen) toggle a robot's vision system without a full
            // POST /api/settings overwrite - mirrors the same 2 fields
            // src/Dashboard.tsx's OverviewPanel already writes locally
            // (visionEnabled on the robot, connected on its paired camera entry).
            case "vision":
              if (typeof params?.enabled === "boolean") {
                robot.visionEnabled = params.enabled;
                if (robot.camera && typeof robot.camera === "object") {
                  robot.camera.connected = params.enabled;
                }
                patch = robot.camera && typeof robot.camera === "object"
                  ? { visionEnabled: robot.visionEnabled, camera: robot.camera }
                  : { visionEnabled: robot.visionEnabled };
                const cam = (controller.cameras || []).find((c: any) => c.assignedRobotId === robot.id || c.id === robot.id);
                if (cam) {
                  cam.connected = params.enabled;
                  cameraId = cam.id;
                  cameraPatch = { connected: cam.connected };
                }
              }
              break;
          }
          if (patch) deltas.push({ controllerId: controller.id, robotId: robot.id, patch, cameraId, cameraPatch });
        }
      });
    });

    industrialLog(`Command: ${command} on Robot ${robotId}`);
    if (command === "enable" || command === "disable") {
      const who = (req as any).user;
      audit?.record({ type: command === "enable" ? "robot-enable" : "robot-disable", outcome: "ok", userId: who?.id, username: who?.username, ip: req.ip, robotId, detail: { enabled: command === "enable" } });
    }

    // Counted once per REQUEST (this endpoint may fan a single command out
    // to several combined robots via affectedIds above, but that's still
    // one command received) - "unknown" for anything the switch above
    // doesn't recognize, same as an unhandled case there falls through
    // with no effect. src/metrics.ts's own hydra_robot_commands_total,
    // exposed on GET /metrics.
    robotCommandsTotal.inc({ command: commandMetricLabel(command) });

    if (audit && (MOTION_DISCRETE.has(command) || MOTION_STREAM.has(command))) {
      const who = (req as any).user;
      let record = MOTION_DISCRETE.has(command);
      if (!record) {
        const everyMs = (safety?.get().audit.motionIntervalSeconds ?? 0) * 1000;
        const key = `${robotId}:${who?.id ?? ""}`;
        const now = Date.now();
        if (everyMs > 0 && now - (lastStreamAudit.get(key) ?? 0) >= everyMs) {
          if (lastStreamAudit.size > 1000) lastStreamAudit.clear();
          lastStreamAudit.set(key, now);
          record = true;
        }
      }
      if (record) {
        const detail: Record<string, unknown> = { command };
        if (command === "trajectory" && Array.isArray(params?.points)) detail.points = params.points.length;
        if (tablePlan) { detail.x = tablePlan.x; detail.y = tablePlan.y; }
        audit.record({ type: "robot-motion", outcome: "ok", userId: who?.id, username: who?.username, controllerId: callerController, ip: req.ip, robotId, detail });
      }
    }

    if (makesSafer) {
      // The stop is already applied in memory: it is told to everybody before anything is written, and a write that fails (a full disk) does not turn it into an error.
      try {
        broadcastRobotDelta(deltas, getSettings());
      } catch (error) {
        industrialLog(`Command: the broadcast of ${command} on Robot ${robotId} failed (${error instanceof Error ? error.message : "unknown error"}).`);
      }
      try {
        await queueSettingsWrite(getSettings());
      } catch (error) {
        industrialLog(`Command: ${command} on Robot ${robotId} could not be saved (${error instanceof Error ? error.message : "unknown error"}); it is applied in memory.`);
      }
    } else {
      await queueSettingsWrite(getSettings());
      broadcastRobotDelta(deltas, getSettings());
    }
    const newRevision = robotRevision(targetRobot);
    res.setHeader("ETag", `"${newRevision}"`);
    // The server accepted and applied the command: it says so in the closed shapes of the SDK (an Operation and the first lifecycle event).
    // The later states (RUNNING, COMPLETED...) need a controller that reports them; the server never invents one.
    const operationId = newOperationId();
    const lifecycle = acceptedEvent(operationId, robotId, command);
    const operation = commandOperation(operationId, correlationFor(req.headers?.["x-correlation-id"], operationId), robotId, command);
    try {
      deps.broadcastCommandLifecycle?.(lifecycle);
    } catch {
      // announcing a state must never break a command
    }
    res.json({
      success: true,
      affectedCount: affectedIds.length,
      revision: newRevision,
      operation_id: operationId,
      operation,
      lifecycle,
      ...(tablePlan ? { applied: { robotId, x: tablePlan.x, y: tablePlan.y, ...(tablePlan.rz !== undefined ? { rz: tablePlan.rz } : {}) } } : {}),
      ...(warnings.length ? { warnings } : {}),
    });
  });
  return { runCommand: (req: any, res: any) => commandHandler.run!(req, res), stopAll };
}
