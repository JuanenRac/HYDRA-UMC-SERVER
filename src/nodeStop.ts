// =============================================================================
// HYDRA-UMC-SERVER - src/nodeStop.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The stop of ONE node and its state, for a watchdog that has to know that a cell no longer moves before it gives its work to another one.
//
//   nodeStop in data/server-config.json: { "robots": { "<node>": [<robot id>, ...] }, "confirm": "physical" | "server" }
//
// A node that is not in the table has no route (404): nothing is ever assumed about it. A hold stops the robots of the node, switches their
// valves and pumps off and disables them until an administrator releases the node; it is written to data/node-holds.json so a restart keeps it.
// The state is "held" only when every robot of the node exists, is disabled and is not playing, the hold is on disk and, with confirm "physical"
// (the default), the emergency stop is read as latched. confirm "server" accepts what this server itself commands, which is not a reading of the motors.
import fs from "node:fs";
import path from "node:path";

export const NODE_HOLDS_FILE = "node-holds.json";
const NODE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface NodeStopConfig {
  robots?: Record<string, unknown>;
  confirm?: unknown;
}

export interface NodeHold {
  since: string;
  by: string;
  /** The robots this hold disabled (they were enabled before it): the only ones its release brings back. */
  disabled: number[];
  robots: number[];
}

export type NodeState = "running" | "stopping" | "held" | "unknown";

/** The robot ids of a node as the configuration names them, or null when the node is not in the table or its entry is not a list of ids. */
export function robotsOfNode(config: NodeStopConfig | undefined, node: string): number[] | null {
  if (!NODE_NAME.test(node) || !config?.robots || !Object.prototype.hasOwnProperty.call(config.robots, node)) return null;
  const ids = (config.robots as Record<string, unknown>)[node];
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => Number.isInteger(id))) return null;
  return [...new Set(ids as number[])];
}

export class NodeHolds {
  private holds: Record<string, NodeHold> = {};
  /** False while the file is there and cannot be understood, or while the last write failed: no state is then reported as held. */
  private reliable = true;

  constructor(private readonly dataDir: string, private readonly log: (message: string) => void = () => undefined, private readonly now: () => number = Date.now) {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf-8"));
      if (!parsed || typeof parsed.holds !== "object" || parsed.holds === null) throw new Error("no holds");
      this.holds = parsed.holds;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.reliable = false;
        this.log(`[NODE-STOP] ${NODE_HOLDS_FILE} cannot be read: no node is reported as held until a hold is written again.`);
      }
    }
  }

  private get file(): string {
    return path.join(this.dataDir, NODE_HOLDS_FILE);
  }

  private save(): boolean {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const handle = fs.openSync(temporary, "w", 0o600);
      try {
        fs.writeFileSync(handle, `${JSON.stringify({ schema: 1, holds: this.holds }, null, 2)}\n`, "utf-8");
        fs.fsyncSync(handle);
      } finally {
        fs.closeSync(handle);
      }
      fs.renameSync(temporary, this.file);
      this.reliable = true;
    } catch {
      this.reliable = false;
      this.log(`[NODE-STOP] the holds could not be written to disk; a restart would not keep them.`);
    }
    return this.reliable;
  }

  get(node: string): NodeHold | undefined {
    return Object.prototype.hasOwnProperty.call(this.holds, node) ? this.holds[node] : undefined;
  }

  holdsRobot(robotId: number): boolean {
    return Object.values(this.holds).some((hold) => hold.robots?.includes(robotId));
  }

  add(node: string, by: string, robots: number[], disabled: number[]): boolean {
    const before = this.get(node);
    this.holds[node] = {
      since: before?.since ?? new Date(this.now()).toISOString(),
      by,
      robots,
      disabled: [...new Set([...(before?.disabled ?? []), ...disabled])],
    };
    return this.save();
  }

  /** Removes the hold and answers the robots it may bring back (none of them held by another node). False when it could not be written: the hold stays. */
  remove(node: string): number[] | false {
    const hold = this.get(node);
    if (!hold) return [];
    delete this.holds[node];
    if (!this.save()) {
      this.holds[node] = hold;
      return false;
    }
    return hold.disabled.filter((id) => !this.holdsRobot(id));
  }

  state(config: NodeStopConfig | undefined, node: string, settings: any, physical: string): NodeState {
    const ids = robotsOfNode(config, node);
    if (!ids) return "unknown";
    const found: any[] = [];
    for (const controller of settings?.controllers ?? []) for (const robot of controller.robots ?? []) if (ids.includes(robot.id)) found.push(robot);
    if (ids.some((id) => !found.some((robot) => robot.id === id))) return "unknown";
    const hold = this.get(node);
    const moving = found.some((robot) => robot.enabled !== false || robot.playbackState?.isPlaying || robot.playbackState?.playing);
    if (!hold || moving || ids.some((id) => !hold.robots.includes(id))) return "running";
    if (!this.reliable) return "unknown";
    return config?.confirm === "server" || physical === "latched" ? "held" : "stopping";
  }
}

/** The fields of a robot that say where it is and what it is driving: a stop holds them against a whole-tree write. */
const MOTION_FIELDS = ["pos", "joints", "valves", "pumps", "playbackState"] as const;

/**
 * Puts the motion state the server holds back into a settings tree that is about to replace it, for every robot `held` says is stopped. Returns the
 * ids whose tree was changed. The payload is changed in place.
 */
export function holdMotionState(current: any, payload: any, held: (robot: any) => "motion" | "node" | null): number[] {
  const known = new Map<number, any>();
  for (const controller of current?.controllers ?? []) for (const robot of controller.robots ?? []) known.set(robot.id, robot);
  const changed: number[] = [];
  for (const controller of payload?.controllers ?? []) {
    for (const robot of controller.robots ?? []) {
      const before = known.get(robot.id);
      const why = before ? held(before) : null;
      if (!why) continue;
      let touched = false;
      const keep = (target: any, source: any, field: string) => {
        if (JSON.stringify(target[field]) === JSON.stringify(source[field])) return;
        if (source[field] === undefined) delete target[field];
        else target[field] = structuredClone(source[field]);
        touched = true;
      };
      for (const field of MOTION_FIELDS) keep(robot, before, field);
      // a node hold is ended by its own release, never by a tree that says enabled
      if (why === "node") keep(robot, before, "enabled");
      if (before.xyTable?.pos && robot.xyTable) keep(robot.xyTable, before.xyTable, "pos");
      if (touched) changed.push(robot.id);
    }
  }
  return changed;
}
