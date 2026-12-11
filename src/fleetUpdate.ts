// =============================================================================
// HYDRA-UMC-SERVER - src/fleetUpdate.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// Updating every program installed on the device from Studio (GET /api/admin/fleet-update and its POSTs). The work is done by tools/fleet_update.py of
// HYDRA-UMC-OS: it looks at the device, orders the programs by their dependencies, keeps a copy of each, installs the newest release with the installer of the
// program, checks it and puts the earlier program back when it does not hold, one program at a time and stopping at the first failure. This module only
//  * asks it for the plan (`plan`, a look: nothing changes),
//  * starts it DETACHED for the programs that were asked (`run --yes --only ...`) or for one that was cut (`resume`), with its output in a file, because the
//    last program is this server and restarting it kills whatever it started,
//  * and reads the progress file the tool writes (`hydra-fleet-update/1`), telling a run that stopped writing (heartbeat older than a minute) from one that goes on.
// A name is checked against the plan before it reaches the command, the command has no shell, one run goes at a time, and nothing here restarts the machine.
//
// Two ways to reach the tool. The first (default) starts it as a child of this server, which only works where the account of the server can run it, see its checkout and call
// sudo (not the case of the isolated unit of systemd/hydra-umc-server.service: NoNewPrivileges, no capabilities, hidden /home). The second, `fleetUpdate.helper: true` (off by
// default), starts nothing: this server writes ONE small request file in its own data folder and a path unit of the device (HYDRA-UMC-OS provisioning/install_fleet_helper.sh)
// runs the tool under the account that owns the checkout and the rule of sudo, then writes an answer file beside the progress file. The server needs no privilege for it.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launcherWith, type Launcher } from "./selfUpdate";

export const FLEET_SCHEMA = "hydra-fleet-update/1";
export const FLEET_STALE_SECONDS = 60;
export const FLEET_PLAN_MAX_AGE_SECONDS = 30 * 60;
/** How long after the start of the tool its file may still be the one from before: past this, a tool that left no trace did not start. */
export const FLEET_START_GRACE_SECONDS = 20;
/** Helper way: a request file that nobody picked up for this long was not seen by the helper, so it is removed and does not block the next look. */
export const FLEET_REQUEST_STALE_SECONDS = 120;
/** Helper way: how long a look may take, and how often its answer file is read. */
export const FLEET_HELPER_PLAN_TIMEOUT_MS = 5 * 60_000;
export const FLEET_HELPER_POLL_MS = 500;
export const FLEET_REQUEST_SCHEMA = 1;
const NAME = /^[a-z][a-z0-9-]{0,40}$/;
/** The name under which an uploaded bundle is left for the helper, beside the progress file (tools/bundle_helper.py of HYDRA-UMC-OS). */
export const FLEET_UPLOAD_NAME = "upload.hydrabundle";
const OUTPUT_LIMIT = 64 * 1024;

export class FleetUpdateError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "FleetUpdateError";
  }
}

export interface FleetFile {
  tool?: unknown;
  python?: unknown;
  stateFile?: unknown;
  helper?: unknown;
  /** Seconds that must pass between two starts of an update (0, the default, asks for no wait). */
  minApplySeconds?: unknown;
}

export interface FleetSettings {
  tool: string; python: string; stateFile: string;
  /** Off by default. On: the work is done by the helper unit of the device, asked through `requestFile`; `tool` and `python` are then not used by this server. */
  helper: boolean; requestFile: string; answerFile: string;
  /** Off (0) by default. Above 0: an update, a take-up or a way back is refused with 409 while less than this many seconds have passed since the last one was started. */
  minApplySeconds: number;
}

export function fleetSettings(file: FleetFile | undefined, dataPath: string, home: string = os.homedir()): FleetSettings {
  const text = (value: unknown, fallback: string) => (typeof value === "string" && value.trim() && !value.includes("\0") ? value.trim() : fallback);
  const stateFile = path.resolve(dataPath, text(file?.stateFile, path.join("fleet-update", "state.json")));
  return {
    tool: text(file?.tool, path.join(home, "hydra-umc", "HYDRA-UMC-OS", "tools", "fleet_update.py")),
    python: text(file?.python, "python3"),
    stateFile,
    helper: file?.helper === true,
    requestFile: path.join(path.dirname(stateFile), "request.json"),
    answerFile: `${stateFile}.done`,
    minApplySeconds: typeof file?.minApplySeconds === "number" && Number.isFinite(file.minApplySeconds) ? Math.min(3600, Math.max(0, Math.floor(file.minApplySeconds))) : 0,
  };
}

export type RowAction = "update" | "current" | "skip" | "review";
export type RowState = "waiting" | "running" | "done" | "failed" | "rolled_back" | "interrupted" | "skipped" | "blocked";
export type FleetState = "planned" | "running" | "done" | "failed" | "blocked" | "interrupted";

export interface FleetRow {
  name: string; kind: "repo" | "svc" | "frontend" | "app"; repo: string; installed: string | null; latest: string | null; action: RowAction; reason: string; state: RowState;
  step: string; substep: string; substeps: number; detail: string; error: string; order: number; elapsedS: number; freeMb: number | null; needMb: number | null; unitRestored: boolean | null;
  /** Root helper only: the version kept to go back to. */
  previous?: string;
  /** Uploaded bundle only: whether this program goes to an older version, and the lines of its CHANGELOG. */
  downgrade?: boolean;
  changes?: string[];
  log: Array<{ at: string; text: string }>;
}

export interface FleetReport {
  schema: string; id: string; mode: "plan" | "run"; state: FleetState; startedAt: string; updatedAt: string; error: string; stoppedAt: string; requireSignedTags: boolean;
  disk: { rootFreeMb: number | null; workspaceFreeMb: number | null }; services: FleetRow[];
  /** Root helper of the device (signed packages, nothing compiled) only: its name, the identifier of this look and whether applying needs a one-time code. */
  helper?: "root"; planId?: string; totpRequired?: boolean;
  /** Present when the report is about an uploaded bundle and not about the releases of GitHub. */
  source?: "bundle";
  bundle?: { name: string; downgrade: boolean; rolledBack: boolean | null; detail: string };
}

/** What the second step brings to the root helper; the other ways to the tool ignore it. */
export interface FleetConfirmation { planId?: unknown; code?: unknown }
const PLAN_ID = /^[0-9a-f]{32}$/;
const ONE_TIME_CODE = /^[0-9]{6}$/;

const text = (value: unknown, max = 300): string => (typeof value === "string" ? value.slice(0, max) : "");
const whole = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null);
const ACTIONS: readonly string[] = ["update", "current", "skip", "review"];
const ROW_STATES: readonly string[] = ["waiting", "running", "done", "failed", "rolled_back", "interrupted", "skipped", "blocked"];
const FLEET_STATES: readonly string[] = ["planned", "running", "done", "failed", "blocked", "interrupted"];

/** The file of the tool, cut down to the fields Studio shows (anything else in it is not forwarded), or null when it is not one. */
export function parseFleetReport(raw: unknown): FleetReport | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  if (body.schema !== FLEET_SCHEMA || !Array.isArray(body.services) || !FLEET_STATES.includes(String(body.state))) return null;
  const rows: FleetRow[] = [];
  for (const item of body.services) {
    const r = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    if (typeof r.name !== "string" || !NAME.test(r.name) || !ACTIONS.includes(String(r.action)) || !ROW_STATES.includes(String(r.state))) continue;
    rows.push({
      name: r.name, kind: r.kind === "repo" || r.kind === "frontend" || r.kind === "app" ? r.kind : "svc", repo: text(r.repo, 80), installed: typeof r.installed === "string" ? r.installed.slice(0, 40) : null,
      latest: typeof r.latest === "string" ? r.latest.slice(0, 40) : null, action: r.action as RowAction, reason: text(r.reason, 60), state: r.state as RowState, step: text(r.step, 30),
      substep: text(r.substep, 40), substeps: whole(r.substeps) ?? 0, detail: text(r.detail, 200), error: text(r.error, 40), order: whole(r.order) ?? rows.length, elapsedS: whole(r.elapsedS) ?? 0,
      freeMb: whole(r.freeMb), needMb: whole(r.needMb), unitRestored: typeof r.unitRestored === "boolean" ? r.unitRestored : null,
      log: Array.isArray(r.log) ? r.log.slice(-30).map((l) => ({ at: text((l as Record<string, unknown>)?.at, 30), text: text((l as Record<string, unknown>)?.text, 300) })) : [],
      ...(typeof r.previous === "string" ? { previous: r.previous.slice(0, 40) } : {}),
      ...(body.source === "bundle" ? { downgrade: r.downgrade === true, changes: Array.isArray(r.changes) ? r.changes.slice(0, 40).map((c) => text(c, 300)) : [] } : {}),
    });
  }
  const disk = (typeof body.disk === "object" && body.disk !== null ? body.disk : {}) as Record<string, unknown>;
  const bundle = (typeof body.bundle === "object" && body.bundle !== null ? body.bundle : {}) as Record<string, unknown>;
  return {
    ...(body.source === "bundle" ? { source: "bundle" as const, bundle: { name: text(bundle.name, 61), downgrade: bundle.downgrade === true, rolledBack: typeof bundle.rolledBack === "boolean" ? bundle.rolledBack : null, detail: text(bundle.detail, 200) } } : {}),
    schema: FLEET_SCHEMA, id: text(body.id, 40), mode: body.mode === "run" ? "run" : "plan", state: body.state as FleetState, startedAt: text(body.startedAt, 30), updatedAt: text(body.updatedAt, 30),
    error: text(body.error, 60), stoppedAt: text(body.stoppedAt, 60), requireSignedTags: body.requireSignedTags === true,
    disk: { rootFreeMb: whole(disk.rootFreeMb), workspaceFreeMb: whole(disk.workspaceFreeMb) }, services: rows,
    ...(body.helper === "root" ? { helper: "root" as const, planId: PLAN_ID.test(String(body.planId)) ? String(body.planId) : "", totpRequired: body.totpRequired !== false } : {}),
  };
}

/** A run that says "running" but whose heartbeat stopped is a run that was cut: the program in its steps is `interrupted`, whatever the file still says. */
export function withInterruption(report: FleetReport, heartbeatAgeSeconds: number | null): FleetReport {
  if (report.state !== "running" || (heartbeatAgeSeconds !== null && heartbeatAgeSeconds < FLEET_STALE_SECONDS)) return report;
  return {
    ...report, state: "interrupted", error: "interrupted",
    services: report.services.map((row) => (row.state === "running" ? { ...row, state: "interrupted" as const, error: "interrupted", detail: `cut at the step ${row.step || "?"}` } : row)),
  };
}

export type ToolRunner = (file: string, args: string[], timeoutMs: number) => Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>;

export const defaultToolRunner: ToolRunner = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * OUTPUT_LIMIT, shell: false, windowsHide: true }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
      resolve({ exitCode: code, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), timedOut: Boolean(error && (error as { killed?: boolean }).killed) });
    });
  });

export interface FleetDeps {
  settings: () => FleetSettings;
  runnerPrefix: () => string[];
  dataPath: string;
  runTool?: ToolRunner;
  launch?: (prefix: string[], job: string) => Launcher;
  now?: () => number;
  newId?: () => string;
  /** Helper way only: waits between two reads of the answer file (replaced in tests). */
  sleep?: (ms: number) => Promise<void>;
}

export class FleetUpdate {
  private readonly deps: FleetDeps;
  private planning = false;
  private launchedAt = 0;
  private lastApplyAt: number | null = null;
  private lastLaunch: { at: number; outFile: string; seen: string } | null = null;

  constructor(deps: FleetDeps) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private heartbeatFile(): string {
    return `${this.deps.settings().stateFile}.hb`;
  }

  /** The progress file, or null when no plan was ever made. */
  read(): FleetReport | null {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(this.deps.settings().stateFile, "utf8")); } catch { return null; }
    const report = parseFleetReport(raw);
    if (!report) return null;
    let age: number | null = null;
    try { age = (this.now() - fs.statSync(this.heartbeatFile()).mtimeMs) / 1000; } catch { age = null; }
    return this.withoutStart(withInterruption(report, age));
  }

  /**
   * A tool that was started here but left no trace (no program, no file of the earlier plan rewritten, no beat of its own) did not start: the file would
   * keep saying "planned" for ever. It is told as interrupted, with the last line the process printed, so that Studio does not wait for a run that is not there.
   */
  private withoutStart(report: FleetReport): FleetReport {
    const launch = this.lastLaunch;
    if (!launch || report.state === "running" || this.now() - launch.at < FLEET_START_GRACE_SECONDS * 1000) return report;
    if (this.trace() !== launch.seen) return report;
    let last = "";
    try { last = fs.readFileSync(launch.outFile, "utf8").trim().split(/\r?\n/).slice(-1)[0] ?? ""; } catch { /* nothing written */ }
    return { ...report, state: "interrupted", error: "interrupted", stoppedAt: (last || "the tool did not start").slice(0, 60) };
  }

  /** What the two files of the tool looked like (modification time and size): it changes as soon as the tool writes anything. */
  private trace(): string {
    const stamp = (file: string): string => { try { const s = fs.statSync(file); return `${s.mtimeMs}:${s.size}`; } catch { return "-"; } };
    return `${stamp(this.deps.settings().stateFile)}|${stamp(this.heartbeatFile())}`;
  }

  get busy(): boolean {
    return this.planning || this.now() - this.launchedAt < 15_000 || this.requestPending() || this.read()?.state === "running";
  }

  /** Helper way: a request is waiting for the helper to take it. One that nobody took for too long is removed (the helper is not there) so that it cannot run later by surprise. */
  private requestPending(): boolean {
    const settings = this.deps.settings();
    if (!settings.helper) return false;
    let age: number;
    try { age = (this.now() - fs.statSync(settings.requestFile).mtimeMs) / 1000; } catch { return false; }
    if (age <= FLEET_REQUEST_STALE_SECONDS) return true;
    fs.rmSync(settings.requestFile, { force: true });
    return false;
  }

  /** Helper way: writes the request in one step (a file that is complete or not there) for the helper unit to find. The helper takes the file away as soon as it starts. */
  private writeRequest(settings: FleetSettings, id: string, command: "plan" | "run" | "resume" | "rollback" | "bundle-plan" | "bundle-install", names: string[], confirmation: { planId?: string; code?: string; downgrade?: boolean } = {}): void {
    fs.mkdirSync(path.dirname(settings.requestFile), { recursive: true, mode: 0o770 });
    fs.rmSync(settings.answerFile, { force: true });
    const body = JSON.stringify({ v: FLEET_REQUEST_SCHEMA, id, command, names, ...confirmation });
    const partial = `${settings.requestFile}.${id}.tmp`;
    fs.writeFileSync(partial, body, { mode: 0o660 });
    fs.renameSync(partial, settings.requestFile);
  }

  private newId(): string {
    return (this.deps.newId ?? (() => `${this.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`))();
  }

  /** Helper way: the exit status the helper gave to the request `id`, or null while its answer is not there. */
  private answer(settings: FleetSettings, id: string): number | null {
    try {
      const raw = JSON.parse(fs.readFileSync(settings.answerFile, "utf8")) as { id?: unknown; exit?: unknown };
      return raw.id === id && typeof raw.exit === "number" ? raw.exit : null;
    } catch { return null; }
  }

  /** Helper way: waits for the answer of the helper to the look it was asked. Returns its exit status. */
  private async waitForAnswer(settings: FleetSettings, id: string): Promise<number> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let exit: number | null = null;
    for (let polls = 0; exit === null && polls < FLEET_HELPER_PLAN_TIMEOUT_MS / FLEET_HELPER_POLL_MS; polls++) {
      exit = this.answer(settings, id);
      if (exit === null) await sleep(FLEET_HELPER_POLL_MS);
    }
    if (exit === null) {
      fs.rmSync(settings.requestFile, { force: true });
      throw new FleetUpdateError(502, "The helper of the device did not answer");
    }
    return exit;
  }

  /**
   * Asks the helper to look at the bundle left as {@link FLEET_UPLOAD_NAME}: it checks the signature and every hash and says what would change. Nothing is installed.
   * A bundle the helper refused comes back as a report with no program and the reason in `error`.
   */
  async bundlePlan(): Promise<FleetReport> {
    if (this.busy) throw new FleetUpdateError(409, "Another look or update is going on");
    const settings = this.deps.settings();
    if (!settings.helper) throw new FleetUpdateError(409, "An uploaded package needs the root helper of the device");
    this.planning = true;
    try {
      const id = this.newId();
      this.writeRequest(settings, id, "bundle-plan", []);
      const exit = await this.waitForAnswer(settings, id);
      const looked = this.read();
      // 0: the bundle holds; 3: the helper refused it and says why in the report
      if ((exit !== 0 && exit !== 3) || looked?.source !== "bundle") throw new FleetUpdateError(502, "The helper of the device could not look at the package");
      return looked;
    } finally {
      this.planning = false;
    }
  }

  /** Installs the bundle that was looked at. `downgrade` says the person confirmed going back to an older version. */
  async bundleInstall(confirmation: FleetConfirmation, downgrade: boolean): Promise<FleetReport> {
    const report = this.read();
    if (!report || report.source !== "bundle" || report.mode !== "plan" || !report.planId) throw new FleetUpdateError(409, "Upload a package first: there is nothing to install");
    if (this.busy) throw new FleetUpdateError(409, "Another look or update is going on");
    if (!this.deps.settings().helper) throw new FleetUpdateError(409, "An uploaded package needs the root helper of the device");
    this.spaced();
    if ((this.now() - Date.parse(report.updatedAt)) / 1000 > FLEET_PLAN_MAX_AGE_SECONDS) throw new FleetUpdateError(409, "The look at the package is old: upload it again");
    if (!report.services.some((row) => row.action === "update")) throw new FleetUpdateError(409, "There is nothing to update");
    return this.launch(["bundle-install"], { ...this.confirmed(report, confirmation), ...(downgrade ? { downgrade: true } : {}) });
  }

  /** The identifier of an uploaded bundle never starts the update from GitHub. */
  private fromReleases(report: FleetReport): void {
    if (report.source === "bundle" && report.mode === "plan") throw new FleetUpdateError(409, "The look on screen is of an uploaded package: look again first");
  }

  /** Looks at the device and at the newest releases; nothing is changed. */
  async plan(): Promise<FleetReport> {
    if (this.busy) throw new FleetUpdateError(409, "Another look or update is going on");
    const settings = this.deps.settings();
    this.planning = true;
    try {
      fs.mkdirSync(path.dirname(settings.stateFile), { recursive: true, mode: settings.helper ? 0o770 : 0o700 });
      if (settings.helper) {
        const id = this.newId();
        this.writeRequest(settings, id, "plan", []);
        const exit = await this.waitForAnswer(settings, id);
        if (exit !== 0) throw new FleetUpdateError(502, "The look failed");
        const looked = this.read();
        if (!looked) throw new FleetUpdateError(502, "The tool did not leave a plan");
        return looked;
      }
      const done = await (this.deps.runTool ?? defaultToolRunner)(settings.python, [settings.tool, "plan", "--state", settings.stateFile], 5 * 60_000);
      if (done.exitCode !== 0 || done.timedOut) throw new FleetUpdateError(502, done.timedOut ? "The look took too long" : (done.stderr.trim().split("\n").slice(-1)[0] || "The look failed").slice(0, 200));
    } finally {
      this.planning = false;
    }
    const report = this.read();
    if (!report) throw new FleetUpdateError(502, "The tool did not leave a plan");
    return report;
  }

  /** Starts the update of the programs asked for (all the ones the plan marks to update when none is named). The tool runs detached and keeps its progress in the file. */
  async apply(names: unknown, confirmation: FleetConfirmation = {}): Promise<FleetReport> {
    const report = this.read();
    if (!report) throw new FleetUpdateError(409, "Look first: there is no plan");
    if (this.busy) throw new FleetUpdateError(409, "Another look or update is going on");
    this.fromReleases(report);
    this.spaced();
    if (report.state === "planned" && (this.now() - Date.parse(report.updatedAt)) / 1000 > FLEET_PLAN_MAX_AGE_SECONDS) throw new FleetUpdateError(409, "The plan is old: look again first");
    const wanted = this.validNames(names, report, (row) => row.action === "update");
    if (wanted.length === 0) throw new FleetUpdateError(409, "There is nothing to update");
    return this.launch(["run", "--yes", "--only", wanted.join(",")], this.confirmed(report, confirmation));
  }

  /** Takes up a program whose step was cut, from its first step. */
  async resume(name: unknown, confirmation: FleetConfirmation = {}): Promise<FleetReport> {
    const report = this.read();
    if (!report) throw new FleetUpdateError(409, "Look first: there is no plan");
    if (this.busy) throw new FleetUpdateError(409, "Another look or update is going on");
    this.fromReleases(report);
    this.spaced();
    const wanted = this.validNames([name], report, (row) => row.state === "interrupted" || row.state === "failed" || row.state === "rolled_back" || row.state === "blocked");
    if (wanted.length !== 1) throw new FleetUpdateError(409, "That program has nothing to take up");
    return this.launch(["resume", "--yes", "--only", wanted[0]], this.confirmed(report, confirmation));
  }

  /** Goes back to the version kept for one program. Only the root helper does it. */
  async rollback(name: unknown, confirmation: FleetConfirmation = {}): Promise<FleetReport> {
    const report = this.read();
    if (!report) throw new FleetUpdateError(409, "Look first: there is no plan");
    if (this.busy) throw new FleetUpdateError(409, "Another look or update is going on");
    if (report.helper !== "root" || !this.deps.settings().helper) throw new FleetUpdateError(409, "Going back needs the root helper of the device");
    this.spaced();
    const wanted = this.validNames([name], report, (row) => row.previous !== undefined);
    return this.launch(["rollback", "--yes", "--only", wanted[0]], this.confirmed(report, confirmation));
  }

  /** The second step of the root helper: the identifier of the look the user saw and the one-time code. The helper checks both; it trusts nothing from here. */
  private confirmed(report: FleetReport, given: FleetConfirmation): { planId?: string; code?: string } {
    if (report.helper !== "root") return {};
    if (given.code !== undefined && !(typeof given.code === "string" && ONE_TIME_CODE.test(given.code))) throw new FleetUpdateError(400, "code must be six digits");
    if (given.planId !== undefined && !(typeof given.planId === "string" && PLAN_ID.test(given.planId))) throw new FleetUpdateError(400, "planId is not one of a look");
    if (report.totpRequired && given.code === undefined) throw new FleetUpdateError(400, "A one-time code is needed");
    const planId = (given.planId as string | undefined) ?? report.planId;
    return { ...(planId ? { planId } : {}), ...(given.code !== undefined ? { code: given.code as string } : {}) };
  }

  private validNames(names: unknown, report: FleetReport, fits: (row: FleetRow) => boolean): string[] {
    if (names === undefined || names === null) return report.services.filter(fits).map((row) => row.name);
    if (!Array.isArray(names) || names.length === 0 || names.length > 60 || !names.every((n) => typeof n === "string" && NAME.test(n))) throw new FleetUpdateError(400, "services must be a list of names of programs");
    const known = new Map(report.services.map((row) => [row.name, row]));
    const chosen = [...new Set(names as string[])];
    for (const n of chosen) {
      const row = known.get(n);
      if (!row) throw new FleetUpdateError(400, `${n} is not in the plan`);
      if (!fits(row)) throw new FleetUpdateError(409, `${n} has nothing to take up`);
    }
    return chosen;
  }

  /** The wait between two starts (`fleetUpdate.minApplySeconds`, off by default): a second start too soon is refused before anything is written. */
  private spaced(): void {
    const wait = this.deps.settings().minApplySeconds;
    if (wait > 0 && this.lastApplyAt !== null && this.now() - this.lastApplyAt < wait * 1000) {
      throw new FleetUpdateError(409, `Another update was started a moment ago: wait ${Math.ceil(wait - (this.now() - this.lastApplyAt) / 1000)} seconds`);
    }
  }

  /** Starts the tool; a start that fails does not use up the wait. */
  private async launch(args: string[], confirmation: { planId?: string; code?: string; downgrade?: boolean } = {}): Promise<FleetReport> {
    const before = this.lastApplyAt;
    this.lastApplyAt = this.now();
    try { return await this.startTool(args, confirmation); } catch (error) { this.lastApplyAt = before; throw error; }
  }

  private async startTool(args: string[], confirmation: { planId?: string; code?: string; downgrade?: boolean } = {}): Promise<FleetReport> {
    const settings = this.deps.settings();
    const id = this.newId();
    const folder = path.dirname(settings.stateFile);
    if (settings.helper) {
      fs.mkdirSync(folder, { recursive: true, mode: 0o770 });
      // A fresh heartbeat (group-writable: the helper runs under another account) so that the file is not read as cut before the tool writes its own.
      fs.writeFileSync(this.heartbeatFile(), String(this.now() / 1000), { mode: 0o660 });
      this.launchedAt = this.now();
      this.lastLaunch = { at: this.launchedAt, outFile: settings.answerFile, seen: this.trace() };
      const names = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : [];
      this.writeRequest(settings, id, args[0] as "run" | "resume" | "rollback" | "bundle-install", names, confirmation);
      const asked = this.read();
      if (!asked) throw new FleetUpdateError(502, "The tool did not leave a file");
      return { ...asked, state: "running" };
    }
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const outFile = path.join(folder, `run-${id}.out`);
    fs.writeFileSync(outFile, "", { mode: 0o600 });
    // A fresh heartbeat so that the file is not read as cut in the second before the tool writes its own.
    fs.writeFileSync(this.heartbeatFile(), String(this.now() / 1000), { mode: 0o600 });
    this.launchedAt = this.now();
    this.lastLaunch = { at: this.launchedAt, outFile, seen: this.trace() };
    await (this.deps.launch ?? launcherWith)(this.deps.runnerPrefix(), id)({ file: settings.python, args: [settings.tool, args[0], "--state", settings.stateFile, ...args.slice(1)], outFile });
    const report = this.read();
    if (!report) throw new FleetUpdateError(502, "The tool did not leave a file");
    return { ...report, state: "running" };
  }
}
