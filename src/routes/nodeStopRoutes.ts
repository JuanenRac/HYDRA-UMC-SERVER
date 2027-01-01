// =============================================================================
// HYDRA-UMC-SERVER - src/routes/nodeStopRoutes.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// GET  /api/robots/:node/state    what the server can say of the robots of a node (src/nodeStop.ts)
// POST /api/robots/:node/hold     stops and disables them, for any signed-in account: a stop is never held back
// POST /api/robots/:node/release  ends the hold, for an administrator
import express from "express";
import { robotsOfNode, type NodeHolds, type NodeStopConfig } from "../nodeStop";
import { stoppedPlaybackState } from "./commandRoutes";

type Middleware = (req: any, res: any, next: any) => unknown;

export interface NodeStopRouteDeps {
  authenticate: Middleware;
  requireAdmin: Middleware;
  config: () => NodeStopConfig | undefined;
  holds: NodeHolds;
  getSettings: () => any;
  /** The emergency stop as the brain reads it: "latched", "ready" or "unknown". */
  physicalStop: () => string;
  stopServerPlayback: (robotId: number) => void;
  queueSettingsWrite: (payload: any) => unknown;
  broadcastRobotDelta: (deltas: { controllerId: string; robotId: number; patch: Record<string, unknown> }[], settings: any) => void;
  industrialLog: (message: string) => void;
  audit?: { record: (event: any) => unknown };
}

export function registerNodeStopRoutes(app: express.Express, deps: NodeStopRouteDeps): void {
  const { authenticate, requireAdmin, config, holds, getSettings } = deps;
  const unknownNode = (res: any) => res.status(404).json({ error: "this node is not in nodeStop.robots of the server configuration", code: "unknown-node" });
  const view = (node: string) => ({ node, state: holds.state(config(), node, getSettings(), deps.physicalStop()) });

  function eachRobot(ids: number[], change: (robot: any) => Record<string, unknown> | null) {
    const deltas: { controllerId: string; robotId: number; patch: Record<string, unknown> }[] = [];
    for (const controller of getSettings()?.controllers ?? []) {
      for (const robot of controller.robots ?? []) {
        if (!ids.includes(robot.id)) continue;
        const patch = change(robot);
        if (patch) deltas.push({ controllerId: controller.id, robotId: robot.id, patch });
      }
    }
    deps.broadcastRobotDelta(deltas, getSettings());
  }

  async function saveSettings() {
    try {
      await deps.queueSettingsWrite(getSettings());
    } catch (error) {
      deps.industrialLog(`[NODE-STOP] the settings could not be saved (${error instanceof Error ? error.message : "unknown error"}); the hold is applied in memory.`);
    }
  }

  app.get("/api/robots/:node/state", authenticate, (req: any, res: any) => {
    if (!robotsOfNode(config(), req.params.node)) return unknownNode(res);
    res.json(view(req.params.node));
  });

  app.post("/api/robots/:node/hold", authenticate, async (req: any, res: any) => {
    const node = req.params.node;
    const ids = robotsOfNode(config(), node);
    if (!ids) return unknownNode(res);
    const disabled: number[] = [];
    eachRobot(ids, (robot) => {
      if (robot.enabled !== false) disabled.push(robot.id);
      deps.stopServerPlayback(robot.id);
      robot.enabled = false;
      robot.playbackState = stoppedPlaybackState(robot.playbackState);
      for (const outputs of [robot.valves, robot.pumps]) if (Array.isArray(outputs)) outputs.fill(false);
      return { enabled: false, playbackState: robot.playbackState, ...(robot.valves ? { valves: robot.valves } : {}), ...(robot.pumps ? { pumps: robot.pumps } : {}) };
    });
    const written = holds.add(node, String(req.user?.username ?? "unknown"), ids, disabled);
    await saveSettings();
    deps.industrialLog(`[NODE-STOP] node ${node} held by ${req.user?.username ?? "unknown"} (robots ${ids.join(", ")}).`);
    deps.audit?.record({ type: "node-hold", outcome: written ? "ok" : "failed", userId: req.user?.id, username: req.user?.username, ip: req.ip, detail: { node, robots: ids.join(",") } });
    res.json(view(node));
  });

  app.post("/api/robots/:node/release", authenticate, requireAdmin, async (req: any, res: any) => {
    const node = req.params.node;
    if (!robotsOfNode(config(), node) && !holds.get(node)) return unknownNode(res);
    const back = holds.remove(node);
    if (back === false) return res.status(500).json({ error: "the release could not be written; the node stays held", code: "release-failed" });
    eachRobot(back, (robot) => {
      robot.enabled = true;
      return { enabled: true };
    });
    await saveSettings();
    deps.industrialLog(`[NODE-STOP] node ${node} released by ${req.user?.username ?? "unknown"}.`);
    deps.audit?.record({ type: "node-release", outcome: "ok", userId: req.user?.id, username: req.user?.username, ip: req.ip, detail: { node } });
    res.json({ node, released: true });
  });
}
