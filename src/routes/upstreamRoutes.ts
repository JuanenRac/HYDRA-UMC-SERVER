// =============================================================================
// HYDRA-UMC-SERVER - src/routes/upstreamRoutes.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0 - see LICENSE
// =============================================================================
// Authenticated relays to sibling services (DATALAKE telemetry, CONNECTOR-HUB
// adapters, the CAN-OTA spi_bridge) and the connection test, moved out of
// server.ts unchanged. The upstream settings arrive through `deps` so this
// module never reads the process environment on its own.
import { armEntriesFrom, decideReset, parseResetRequest, resetRefusalText, type ArmEntry, type RobotMotion } from "../atcReset";
import express from "express";
import { WebSocket } from "ws";
import { probeTcp } from "../ecosystemStatus";
import { upstreamHeaders } from "../upstreamAuth";
import { flashSigningQuery } from "../serverPolicy";
import { decideManifestFlash, MANIFEST_FLASH_HEADER } from "../manifestFlash";
import { readManifestKeys } from "./updateRoutes";
import type { AuditLog } from "../auditLog";
import { ChannelError, type OpsAgentChannel } from "../opsAgentChannel";

type Middleware = (req: any, res: any, next: any) => unknown;

export interface UpstreamDeps {
  authenticate: Middleware;
  requireAdmin: Middleware;
  industrialLog: (msg: string) => void;
  wsClients: Iterable<any>;
  DATALAKE_URL: string;
  DATALAKE_TIMEOUT_MS: number;
  CONNECTOR_HUB_URL: string;
  CONNECTOR_HUB_TIMEOUT_MS: number;
  /** The address of the decision gate of the connector hub (empty: the gate relay answers 503). */
  CONNECTOR_HUB_GATE_URL?: string;
  /** The address of the semantic planner (empty: the relay of its settings answers 503). */
  SEMANTIC_PLANNER_URL?: string;
  /** The address of the HIL bridge (empty: the relay of the switch that requires a pass verdict of the twin answers 503). */
  HIL_BRIDGE_URL?: string;
  ROS2_BRIDGE_URL?: string;
  /** The address of the safety zones service (empty: the read of the arm state of the tools answers 503). */
  SAFETY_ZONES_URL?: string;
  /** The address of the URTC tool changer service (empty: the reset of the arm state of a tool changer answers 503). */
  ATC_URL?: string;
  /** Whether the reset route answers (atc.resetEnabled, off by default: it then answers 404 and nothing leaves this server). */
  atcResetEnabled?: () => boolean;
  /** Whether a robot of the arm report is stopped, moving or cannot be told; absent means "cannot be told", which refuses the reset. */
  robotMotion?: (robot: string) => RobotMotion;
  requireOperator?: Middleware;
  /** The signed channel to the node watchdog (OPS-AGENT); null or absent: the proposals routes answer 503. Read on every call so a fixed file is picked up. */
  opsAgentChannel?: () => OpsAgentChannel | null;
  /** The audit record: a change of the settings of the decision gate of the hub is written to it. */
  audit?: Pick<AuditLog, "record">;
  /** Whether a firmware flash must carry its signature, its target board and its minimum bootloader (production.requireSignedFlash, off by default: a flash without them goes on as before). */
  requireSignedFlash?: () => boolean;
  /** Whether a firmware flash must carry the Ed25519 signature of its image (production.requireAsymmetricSignature, off by default: a flash without it goes on as before). */
  requireAsymmetricSignature?: () => boolean;
  /** The settings of a flash that carries a signed update manifest (`updateManifest.flashEnabled`, off by default, and `updateManifest.trustedKeysFile`); absent: off. */
  manifestFlash?: () => { enabled: boolean; keysFile?: string };
  /** For tests: the clock, in milliseconds. */
  now?: () => number;
  /** Whether any robot of the roster is playing a trajectory or paused in one; a flash is refused (409) while it is true. Absent: nothing is known, so nothing is refused. */
  anyRobotMoving?: () => boolean;
  /** The limiter of the routes that take a code or reach a service (the same budget as the other sensitive routes); absent: none. */
  sensitiveRateLimiter?: Middleware;
  /** Whether the erase and the self-test of the F-RAM of the brain are offered (safety.framErase, off by default: the routes then answer 403 and nothing leaves this server). */
  framEraseEnabled?: () => boolean;
  SPI_BRIDGE_URL: string;
  SPI_BRIDGE_VERSION_TIMEOUT_MS: number;
  SPI_BRIDGE_FLASH_TIMEOUT_MS: number;
}

/** The answer of the bridge to a version query with `capabilities.fram_erase` true only when this server offers the operation too (and false when the bridge says nothing). */
export function withFramCapability(body: unknown, serverOffers: boolean): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const answer = body as Record<string, unknown>;
  const bridge = answer.capabilities && typeof answer.capabilities === "object" ? (answer.capabilities as Record<string, unknown>) : {};
  return { ...answer, capabilities: { ...bridge, fram_erase: serverOffers && bridge.fram_erase === true } };
}

export function registerUpstreamRoutes(app: express.Express, deps: UpstreamDeps): void {
  const {
    authenticate, requireAdmin, industrialLog, wsClients, DATALAKE_URL, DATALAKE_TIMEOUT_MS, CONNECTOR_HUB_URL,
    CONNECTOR_HUB_TIMEOUT_MS, SPI_BRIDGE_URL, SPI_BRIDGE_VERSION_TIMEOUT_MS, SPI_BRIDGE_FLASH_TIMEOUT_MS,
  } = deps;
  const CONNECTOR_HUB_GATE_URL = deps.CONNECTOR_HUB_GATE_URL ?? "";
  const SEMANTIC_PLANNER_URL = deps.SEMANTIC_PLANNER_URL ?? "";
  const HIL_BRIDGE_URL = deps.HIL_BRIDGE_URL ?? "";
  const ROS2_BRIDGE_URL = deps.ROS2_BRIDGE_URL ?? "";
  const SAFETY_ZONES_URL = deps.SAFETY_ZONES_URL ?? "";
  const ATC_URL = deps.ATC_URL ?? "";
  const requireOperator: Middleware = deps.requireOperator ?? ((_req, _res, next) => (next as () => unknown)());
  const sensitiveRateLimiter: Middleware = deps.sensitiveRateLimiter ?? ((_req, _res, next) => (next as () => unknown)());

  // Real, authenticated read-only proxy to HYDRA-UMC-DATALAKE's own /query
  // and /aggregate (see DATALAKE_URL's own comment above for why this is a
  // proxy rather than STUDIO reaching Datalake's port directly). authenticate
  // only (no requireAdmin) - viewing telemetry is no more sensitive than
  // viewing a robot's live state, which every logged-in STUDIO session can
  // already do. Query params are forwarded verbatim; Datalake's own api.py
  // is the one real source of truth for what's valid (limit/bucketMs/agg/
  // etc.) - duplicating that validation here would just be a second place
  // for it to drift out of sync.
  async function proxyToDatalake(res: express.Response, path: string, query: Record<string, unknown>) {
    if (!DATALAKE_URL) {
      return res.status(503).json({ error: "HYDRA-UMC-DATALAKE is not configured on this Server", available: false });
    }
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (typeof value === "string") qs.set(key, value);
    }
    try {
      const upstream = await fetch(`${DATALAKE_URL}${path}?${qs.toString()}`, {
        // the read token of the data lake, when it asks for one (HYDRA_UMC_DATALAKE_READ_TOKEN, else HYDRA_UMC_DATALAKE_TOKEN)
        headers: upstreamHeaders("datalake"),
        signal: AbortSignal.timeout(DATALAKE_TIMEOUT_MS),
      });
      const body = await upstream.json().catch(() => null);
      if (!upstream.ok) {
        return res.status(upstream.status).json(body && typeof body === "object" ? body : { error: "HYDRA-UMC-DATALAKE rejected the request" });
      }
      res.json(body);
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      res.status(503).json({ error: timedOut ? "HYDRA-UMC-DATALAKE timed out" : "HYDRA-UMC-DATALAKE is unavailable" });
    }
  }

  // The tier plan of the data lake (GET/PUT /downsample/plan there; they exist only when the operator started the data lake with
  // --downsample-admin). Administrators only: the server presents the administration token of the data lake, which no client ever
  // sees. The body is forwarded as it is and the answer (status included) comes back as it is: the validation, the confirmation of
  // deletion and the hash check belong to the data lake. A data lake without the option answers 404, which the screen reads as "off".
  async function relayDatalakePlan(res: express.Response, method: "GET" | "PUT", body: unknown, preview: boolean) {
    if (!DATALAKE_URL) {
      return res.status(503).json({ error: "HYDRA-UMC-DATALAKE is not configured on this Server", available: false });
    }
    try {
      const upstream = await fetch(`${DATALAKE_URL}/downsample/plan${preview ? "?preview=1" : ""}`, {
        method,
        headers: { ...upstreamHeaders("datalake-admin", process.env, undefined, method === "PUT" ? "admin" : "viewer"), ...(method === "PUT" ? { "content-type": "application/json" } : {}) },
        body: method === "PUT" ? JSON.stringify(body ?? {}) : undefined,
        signal: AbortSignal.timeout(DATALAKE_TIMEOUT_MS),
      });
      const answer = await upstream.json().catch(() => null);
      return res.status(upstream.status).json(answer && typeof answer === "object" ? answer : { error: "HYDRA-UMC-DATALAKE answered without a JSON body" });
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      return res.status(503).json({ error: timedOut ? "HYDRA-UMC-DATALAKE timed out" : "HYDRA-UMC-DATALAKE is unavailable" });
    }
  }

  app.get("/api/telemetry/downsample-plan", authenticate, requireAdmin, async (req, res) => {
    await relayDatalakePlan(res, "GET", undefined, false);
  });

  app.put("/api/telemetry/downsample-plan", authenticate, requireAdmin, async (req, res) => {
    await relayDatalakePlan(res, "PUT", req.body, req.query.preview === "1");
  });

  app.get("/api/telemetry/query", authenticate, async (req, res) => {
    await proxyToDatalake(res, "/query", req.query as Record<string, unknown>);
  });

  app.get("/api/telemetry/aggregate", authenticate, async (req, res) => {
    await proxyToDatalake(res, "/aggregate", req.query as Record<string, unknown>);
  });

  // Real, authenticated read-only proxy to HYDRA-UMC-CONNECTOR-HUB's own
  // real `serve-catalog` (see CONNECTOR_HUB_URL's own comment above for
  // why this is a proxy, same shape as proxyToDatalake). A safe adapterId
  // is forwarded as a path segment, never interpolated into a query
  // string - CONNECTOR-HUB's own catalog_server.py already rejects an
  // unknown one with a real 404, which this passes straight through.
  async function proxyToConnectorHub(res: express.Response, path: string) {
    if (!CONNECTOR_HUB_URL) {
      return res.status(503).json({ error: "HYDRA-UMC-CONNECTOR-HUB is not configured on this Server", available: false });
    }
    try {
      const upstream = await fetch(`${CONNECTOR_HUB_URL}${path}`, {
        // the hub asks for an identity: this server presents its own, the catalog is a read
        headers: upstreamHeaders("connector-hub"),
        signal: AbortSignal.timeout(CONNECTOR_HUB_TIMEOUT_MS),
      });
      const body = await upstream.json().catch(() => null);
      if (!upstream.ok) {
        return res.status(upstream.status).json(body && typeof body === "object" ? body : { error: "HYDRA-UMC-CONNECTOR-HUB rejected the request" });
      }
      res.json(body);
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      res.status(503).json({ error: timedOut ? "HYDRA-UMC-CONNECTOR-HUB timed out" : "HYDRA-UMC-CONNECTOR-HUB is unavailable" });
    }
  }

  app.get("/api/adapters", authenticate, async (req, res) => {
    await proxyToConnectorHub(res, "/catalog");
  });

  app.get("/api/adapters/:adapterId", authenticate, async (req, res) => {
    // Real safe-segment check before it ever reaches a path segment of a
    // real outbound URL - same charset CONNECTOR-HUB's own schema.py
    // requires of a real adapterId (_SAFE_ADAPTER_ID_RE), checked here too
    // rather than trusting the upstream alone to reject a malformed one.
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(req.params.adapterId)) {
      return res.status(400).json({ error: "adapterId must start with an alphanumeric character and contain only letters, digits, '_' or '-'" });
    }
    await proxyToConnectorHub(res, `/catalog/${encodeURIComponent(req.params.adapterId)}`);
  });

  // The decision gate of the connector hub, with the identity of the caller. The hub only believes a token this server issued
  // (EdDSA with the public key set, or HS256 while the hub still accepts it), so the relay forwards the Authorization header of the
  // request as it came and adds nothing of its own: the hub decides, and a denial or a refusal (401, 403, 503) is passed on
  // with its own body. The role is checked here too, before anything leaves this server: a decision needs an operator or an
  // administrator, the record of decisions any signed-in account (the hub refuses a role that may not read it).
  async function relayToConnectorHubGate(req: express.Request, res: express.Response, method: "GET" | "POST", path: string) {
    return relayWithOwnToken(CONNECTOR_HUB_GATE_URL, "The decision gate of HYDRA-UMC-CONNECTOR-HUB", "HYDRA-UMC-CONNECTOR-HUB", req, res, method, path);
  }

  // The same relay for any service that verifies the token of this server itself: it carries the Authorization header of the request
  // as it came and adds nothing of its own, and what the service answers (a refusal included) is passed on with its own body.
  async function relayWithOwnToken(
    baseUrl: string, what: string, serviceName: string, req: express.Request, res: express.Response, method: "GET" | "POST", path: string,
  ) {
    if (!baseUrl) {
      return res.status(503).json({ error: `${what} is not configured on this Server`, available: false });
    }
    const authorization = req.headers.authorization;
    if (typeof authorization !== "string" || !/^Bearer\s+\S+$/i.test(authorization)) {
      return res.status(401).json({ error: "A bearer token is required" });
    }
    const body = method === "POST" ? req.body : undefined;
    if (method === "POST" && (!body || typeof body !== "object" || Array.isArray(body))) {
      return res.status(400).json({ error: "The body must be a JSON object" });
    }
    try {
      const upstream = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { authorization, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
        body: method === "POST" ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(CONNECTOR_HUB_TIMEOUT_MS),
      });
      const answer = await upstream.json().catch(() => null);
      res.status(upstream.status).json(answer && typeof answer === "object" ? answer : { error: `${serviceName} answered with something that is not JSON` });
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      res.status(503).json({ error: timedOut ? `${what} timed out` : `${what} is unavailable` });
    }
  }

  app.post("/api/connector-hub/gate/evaluate", authenticate, requireOperator, async (req, res) => {
    await relayToConnectorHubGate(req, res, "POST", "/gate/evaluate");
  });

  app.get("/api/connector-hub/gate/audit", authenticate, async (req, res) => {
    await relayToConnectorHubGate(req, res, "GET", "/gate/audit");
  });

  // The channel by which STUDIO reads and edits the one switch of the hub that opens the gate to a caller with no identity
  // (`allowLoopbackNoIdentity`, off by default). The hub keeps the switch and the last word: this server only carries the signed-in
  // administrator's own token to it, checks the shape of the request and the confirmation before anything leaves, and writes the
  // attempt and its outcome to its own audit record (the hub records the change in its own chain as well).
  app.get("/api/connector-hub/gate/settings", authenticate, async (req, res) => {
    await relayToConnectorHubGate(req, res, "GET", "/gate/settings");
  });

  app.post("/api/connector-hub/gate/settings", authenticate, requireAdmin, async (req, res) => {
    const user = (req as any).user;
    const record = (outcome: "ok" | "refused" | "failed", detail: Record<string, unknown>) =>
      deps.audit?.record({ type: "connector-hub-gate-settings", outcome, userId: user?.id, username: user?.username, ip: req.ip, detail });
    const body = req.body;
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
    if (keys.length === 0 || keys.some((key) => key !== "allowLoopbackNoIdentity" && key !== "confirm") || typeof body.allowLoopbackNoIdentity !== "boolean") {
      record("refused", { reason: "the body must be an object with allowLoopbackNoIdentity (true or false) and, to turn it on, confirm: true" });
      return res.status(400).json({ error: "The body must be an object with allowLoopbackNoIdentity (true or false) and, to turn it on, confirm: true" });
    }
    if (body.allowLoopbackNoIdentity === true && body.confirm !== true) {
      record("refused", { reason: "turning on needs a confirmation", allowLoopbackNoIdentity: true });
      return res.status(400).json({ error: "Turning on the answer to a caller with no identity needs confirm: true", code: "CONFIRMATION_REQUIRED" });
    }
    res.once("finish", () => {
      const status = res.statusCode;
      record(status === 200 ? "ok" : status >= 500 ? "failed" : "refused", { allowLoopbackNoIdentity: body.allowLoopbackNoIdentity, hubStatus: status });
    });
    await relayToConnectorHubGate(req, res, "POST", "/gate/settings");
  });

  // The channel by which STUDIO reads and edits the one switch of the semantic planner that relaxes the identity of the approval of a
  // plan (`plan_approval.require_identity`, true by default). Same shape as the settings of the hub gate above: the planner keeps the
  // switch and the last word, this server carries the signed-in administrator's own token to it, checks the shape of the request and
  // the confirmation (needed to RELAX it) before anything leaves, and writes the attempt and its outcome to its audit record.
  app.get("/api/semantic-planner/settings", authenticate, async (req, res) => {
    await relayWithOwnToken(SEMANTIC_PLANNER_URL, "The semantic planner", "HYDRA-UMC-SEMANTIC-PLANNER", req, res, "GET", "/settings");
  });

  app.post("/api/semantic-planner/settings", authenticate, requireAdmin, async (req, res) => {
    const user = (req as any).user;
    const record = (outcome: "ok" | "refused" | "failed", detail: Record<string, unknown>) =>
      deps.audit?.record({ type: "semantic-planner-settings", outcome, userId: user?.id, username: user?.username, ip: req.ip, detail });
    const body = req.body;
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
    if (keys.length === 0 || keys.some((key) => key !== "requireIdentity" && key !== "confirm") || typeof body.requireIdentity !== "boolean") {
      record("refused", { reason: "the body must be an object with requireIdentity (true or false) and, to relax it, confirm: true" });
      return res.status(400).json({ error: "The body must be an object with requireIdentity (true or false) and, to relax it, confirm: true" });
    }
    if (body.requireIdentity === false && body.confirm !== true) {
      record("refused", { reason: "relaxing needs a confirmation", requireIdentity: false });
      return res.status(400).json({ error: "Relaxing the identity of the approval needs confirm: true", code: "CONFIRMATION_REQUIRED" });
    }
    res.once("finish", () => {
      const status = res.statusCode;
      record(status === 200 ? "ok" : status >= 500 ? "failed" : "refused", { requireIdentity: body.requireIdentity, plannerStatus: status });
    });
    await relayWithOwnToken(SEMANTIC_PLANNER_URL, "The semantic planner", "HYDRA-UMC-SEMANTIC-PLANNER", req, res, "POST", "/settings");
  });

  // The proposals of the node watchdog (OPS-AGENT) that wait for a person. The watchdog keeps them and the last word; this server speaks to
  // it over its signed channel (HMAC-SHA256, nonce, window, contract version), only for an administrator. The person who decides is the
  // signed-in administrator, never a name sent by the client; approving needs a confirmation; every attempt and its outcome is audited.
  function channelOrReply(res: express.Response): OpsAgentChannel | null {
    let channel: OpsAgentChannel | null = null;
    try {
      channel = deps.opsAgentChannel ? deps.opsAgentChannel() : null;
    } catch (error) {
      const reason = error instanceof ChannelError ? error.reason : "the channel could not be set up";
      res.status(503).json({ error: `The channel to the node watchdog is not usable: ${reason}`, available: false });
      return null;
    }
    if (!channel) {
      res.status(503).json({ error: "The node watchdog (HYDRA-UMC-OPS-AGENT) is not configured on this Server", available: false });
      return null;
    }
    return channel;
  }

  function channelFailure(res: express.Response, error: unknown) {
    if (error instanceof ChannelError) {
      const status = error.code === "unreachable" ? 503 : error.code === "not-pending" || error.reason.includes("not-pending") ? 404 : error.code === "malformed" ? 400 : 502;
      return res.status(status).json({ error: "The node watchdog refused or could not answer the request", code: error.code, reason: error.reason.slice(0, 300) });
    }
    return res.status(502).json({ error: "The node watchdog could not be asked" });
  }

  app.get("/api/ops-agent/proposals", authenticate, requireAdmin, async (req, res) => {
    const channel = channelOrReply(res);
    if (!channel) return;
    try {
      res.json(await channel.proposals());
    } catch (error) {
      channelFailure(res, error);
    }
  });

  app.post("/api/ops-agent/proposals/decide", authenticate, requireAdmin, async (req, res) => {
    const user = (req as any).user;
    const record = (outcome: "ok" | "refused" | "failed", detail: Record<string, unknown>) =>
      deps.audit?.record({ type: "ops-agent-proposal-decision", outcome, userId: user?.id, username: user?.username, ip: req.ip, detail });
    const body = req.body;
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
    const id = keys.length ? body.incidentId : undefined;
    if (
      keys.some((key) => key !== "incidentId" && key !== "decision" && key !== "confirm") || typeof id !== "string" || !id || id.length > 200 ||
      (body.decision !== "approved" && body.decision !== "rejected")
    ) {
      record("refused", { reason: "the body must be an object with incidentId, decision (approved or rejected) and, to approve, confirm: true" });
      return res.status(400).json({ error: "The body must be an object with incidentId, decision (approved or rejected) and, to approve, confirm: true" });
    }
    if (body.decision === "approved" && body.confirm !== true) {
      record("refused", { reason: "approving needs a confirmation", incidentId: id, decision: "approved" });
      return res.status(400).json({ error: "Approving a proposal needs confirm: true", code: "CONFIRMATION_REQUIRED" });
    }
    const channel = channelOrReply(res);
    if (!channel) {
      record("failed", { reason: "the channel to the node watchdog is not available", incidentId: id, decision: body.decision });
      return;
    }
    try {
      const result = await channel.decide(id, body.decision, String(user?.username ?? "").replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 64) || "administrator");
      record("ok", { incidentId: id, decision: body.decision });
      res.json(result);
    } catch (error) {
      record(error instanceof ChannelError && error.code !== "unreachable" && error.code !== "malformed" && !error.code.startsWith("reply-") ? "refused" : "failed", {
        incidentId: id, decision: body.decision, code: error instanceof ChannelError ? error.code : "error",
      });
      channelFailure(res, error);
    }
  });

  // The channel by which STUDIO and SUITE read and edit the one switch of the HIL bridge that makes a real command need a pass verdict of the twin
  // for its trajectory (`require_twin_pass`, off by default). The bridge keeps the switch and the last word (it checks the signed token of this
  // server, wants an administrator, a confirmation and a twin key and robot set, and refuses to turn off a switch it was started with); this server
  // carries the signed-in administrator's own token to it, checks the shape of the request and the confirmation before anything leaves, and writes
  // the attempt and its outcome to its audit record.
  app.get("/api/hil-bridge/settings", authenticate, async (req, res) => {
    await relayWithOwnToken(HIL_BRIDGE_URL, "The HIL bridge", "HYDRA-UMC-HIL-BRIDGE", req, res, "GET", "/settings/twin-pass");
  });

  app.post("/api/hil-bridge/settings", authenticate, requireAdmin, async (req, res) => {
    const user = (req as any).user;
    const record = (outcome: "ok" | "refused" | "failed", detail: Record<string, unknown>) =>
      deps.audit?.record({ type: "hil-bridge-twin-pass", outcome, userId: user?.id, username: user?.username, ip: req.ip, detail });
    const body = req.body;
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
    if (keys.length === 0 || keys.some((key) => key !== "requireTwinPass" && key !== "confirm") || typeof body.requireTwinPass !== "boolean") {
      record("refused", { reason: "the body must be an object with requireTwinPass (true or false) and confirm: true" });
      return res.status(400).json({ error: "The body must be an object with requireTwinPass (true or false) and confirm: true" });
    }
    if (body.confirm !== true) {
      record("refused", { reason: "a change needs a confirmation", requireTwinPass: body.requireTwinPass });
      return res.status(400).json({ error: "Changing the pass verdict of the twin needs confirm: true", code: "CONFIRMATION_REQUIRED" });
    }
    res.once("finish", () => {
      const status = res.statusCode;
      record(status === 200 ? "ok" : status >= 500 ? "failed" : "refused", { requireTwinPass: body.requireTwinPass, bridgeStatus: status });
    });
    await relayWithOwnToken(HIL_BRIDGE_URL, "The HIL bridge", "HYDRA-UMC-HIL-BRIDGE", req, res, "POST", "/settings/twin-pass");
  });

  // The channel by which STUDIO and SUITE read and edit the requirement of ROS 2 security (SROS2) of the ROS 2 bridge (`security.require_sros2`, off by
  // default). The bridge keeps the value in its own configuration file, applies a change only when it restarts and has the last word (it checks the signed
  // token of this server, wants an administrator and the confirmation, and refuses unless it was started allowing the change); this server carries the
  // signed-in administrator's own token to it, checks the shape of the request and the confirmation before anything leaves, and writes the attempt and its
  // outcome to its audit record.
  app.get("/api/ros2-bridge/settings", authenticate, async (req, res) => {
    await relayWithOwnToken(ROS2_BRIDGE_URL, "The ROS 2 bridge", "HYDRA-UMC-BRIDGE-ROS2", req, res, "GET", "/settings/sros2");
  });

  app.post("/api/ros2-bridge/settings", authenticate, requireAdmin, async (req, res) => {
    const user = (req as any).user;
    const record = (outcome: "ok" | "refused" | "failed", detail: Record<string, unknown>) =>
      deps.audit?.record({ type: "ros2-bridge-sros2", outcome, userId: user?.id, username: user?.username, ip: req.ip, detail });
    const body = req.body;
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
    if (keys.length === 0 || keys.some((key) => key !== "requireSros2" && key !== "confirm") || typeof body.requireSros2 !== "boolean") {
      record("refused", { reason: "the body must be an object with requireSros2 (true or false) and confirm: true" });
      return res.status(400).json({ error: "The body must be an object with requireSros2 (true or false) and confirm: true" });
    }
    if (body.confirm !== true) {
      record("refused", { reason: "a change needs a confirmation", requireSros2: body.requireSros2 });
      return res.status(400).json({ error: "Changing the requirement of ROS 2 security needs confirm: true", code: "CONFIRMATION_REQUIRED" });
    }
    res.once("finish", () => {
      const status = res.statusCode;
      record(status === 200 ? "ok" : status >= 500 ? "failed" : "refused", { requireSros2: body.requireSros2, bridgeStatus: status });
    });
    await relayWithOwnToken(ROS2_BRIDGE_URL, "The ROS 2 bridge", "HYDRA-UMC-BRIDGE-ROS2", req, res, "POST", "/settings/sros2");
  });

  // The channel by which STUDIO and SUITE read and edit the switch of the reading of the droid emergency stop in the safety zones service (`droidEstop.enabled`, off by
  // default; the service has the route only when it was started with `droidEstop.stateFile`). The service keeps the switch and the last word (it wants an administrator, a
  // confirmation and its own credential check); this server carries the signed-in administrator's own token to it, checks the shape of the request and the confirmation before
  // anything leaves, and writes the attempt and its outcome to its audit record.
  app.get("/api/droid-estop/settings", authenticate, async (req, res) => {
    await relayWithOwnToken(SAFETY_ZONES_URL, "The safety zones service", "HYDRA-UMC-SAFETY-ZONES", req, res, "GET", "/settings/droid-estop");
  });

  app.post("/api/droid-estop/settings", authenticate, requireAdmin, async (req, res) => {
    const user = (req as any).user;
    const record = (outcome: "ok" | "refused" | "failed", detail: Record<string, unknown>) =>
      deps.audit?.record({ type: "droid-estop-switch", outcome, userId: user?.id, username: user?.username, ip: req.ip, detail });
    const body = req.body;
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
    if (keys.length === 0 || keys.some((key) => key !== "enabled" && key !== "confirm") || typeof body.enabled !== "boolean") {
      record("refused", { reason: "the body must be an object with enabled (true or false) and confirm: true" });
      return res.status(400).json({ error: "The body must be an object with enabled (true or false) and confirm: true" });
    }
    if (body.confirm !== true) {
      record("refused", { reason: "a change needs a confirmation", enabled: body.enabled });
      return res.status(400).json({ error: "Changing the reading of the droid emergency stop needs confirm: true", code: "CONFIRMATION_REQUIRED" });
    }
    res.once("finish", () => {
      const status = res.statusCode;
      record(status === 200 ? "ok" : status >= 500 ? "failed" : "refused", { enabled: body.enabled, serviceStatus: status });
    });
    await relayWithOwnToken(SAFETY_ZONES_URL, "The safety zones service", "HYDRA-UMC-SAFETY-ZONES", req, res, "POST", "/settings/droid-estop");
  });

  // The arm state of the URTC tools, as the safety zones service lists it (GET /tool-arms there; it exists only when that service was started with
  // --tool-arms). Read only: the service only records what the driving service reports, and this route carries the signed-in person's own token to it
  // and passes the answer on as it is (a stale report stays stale: the panel decides how to show it, and never as safe). A service without the option
  // answers 404, which the screen reads as "not reported".
  app.get("/api/tool-arms", authenticate, async (req, res) => {
    await relayWithOwnToken(SAFETY_ZONES_URL, "The safety zones service", "HYDRA-UMC-SAFETY-ZONES", req, res, "GET", "/tool-arms");
  });

  // The reset of the arm state of one URTC tool changer. It puts back the arm state the tool changer reports and moves nothing mechanical. An
  // administrator only; off by default (atc.resetEnabled): while it is off the route answers 404 and nothing leaves this server. The request names
  // the robot and the tool and repeats the robot id as typed (confirm). Before anything is forwarded this server reads the arm state of the tools from
  // the safety zones service with the administrator's own token and refuses (409) unless the tool is reported disarmed and fresh, no tool of that robot is
  // armed or out of date, and the robot is known to be stopped: whatever cannot be read or matched is a refusal, never a guess. Every attempt and its
  // outcome is written to the audit record.
  app.post("/api/tool-arms/reset", authenticate, requireAdmin, (req, res, next) => (deps.atcResetEnabled?.() === true ? (next as () => unknown)() : res.status(404).json({ error: "Not found" })), async (req, res) => {
    const user = (req as any).user;
    const record = (outcome: "ok" | "refused" | "failed", detail: Record<string, unknown>) =>
      deps.audit?.record({ type: "atc-reset", outcome, userId: user?.id, username: user?.username, ip: req.ip, detail });
    const parsed = parseResetRequest(req.body);
    if (!parsed.ok) {
      record("refused", { reason: parsed.error });
      return res.status(400).json({ error: parsed.error, ...(parsed.code ? { code: parsed.code } : {}) });
    }
    const request = parsed.request;
    if (!SAFETY_ZONES_URL || !ATC_URL) {
      record("failed", { ...request, reason: "an address is not configured" });
      return res.status(503).json({ error: !SAFETY_ZONES_URL ? "The safety zones service is not configured on this Server" : "The tool changer service is not configured on this Server", available: false });
    }
    const authorization = req.headers.authorization;
    if (typeof authorization !== "string" || !/^Bearer\s+\S+$/i.test(authorization)) return res.status(401).json({ error: "A bearer token is required" });
    let arms: ArmEntry[] | null = null;
    try {
      const read = await fetch(`${SAFETY_ZONES_URL}/tool-arms`, { headers: { authorization }, redirect: "error", signal: AbortSignal.timeout(CONNECTOR_HUB_TIMEOUT_MS) });
      arms = read.status === 200 ? armEntriesFrom(await read.json().catch(() => null)) : null;
    } catch {
      arms = null;
    }
    const decision = decideReset(arms, request, deps.robotMotion?.(request.robot) ?? "unknown");
    if (!decision.ok) {
      record("refused", { ...request, reason: decision.reason });
      return res.status(409).json({ error: resetRefusalText(decision.reason), reason: decision.reason });
    }
    try {
      const upstream = await fetch(`${ATC_URL}/atc/reset`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ robot: request.robot, toolId: request.toolId }),
        redirect: "error",
        signal: AbortSignal.timeout(CONNECTOR_HUB_TIMEOUT_MS),
      });
      if (upstream.status >= 200 && upstream.status < 300) {
        record("ok", { ...request });
        return res.status(200).json({ success: true, robot: request.robot, toolId: request.toolId });
      }
      const answer = await upstream.json().catch(() => null);
      record("failed", { ...request, toolChangerStatus: upstream.status });
      return res.status(502).json({ error: answer && typeof (answer as any).error === "string" ? String((answer as any).error).slice(0, 300) : "The tool changer service rejected the reset" });
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      record("failed", { ...request, reason: timedOut ? "timeout" : "unreachable" });
      return res.status(503).json({ error: timedOut ? "The tool changer service timed out" : "The tool changer service is unavailable" });
    }
  });

  // Real relay to the local spi_bridge HTTP service (HYDRA-UMC/src/
  // cm5_host/spi_bridge/) - the CM5<->STM32H745 SPI-OTA link STUDIO's
  // Flasher/Tester (canOta.ts) reads via `settings.canOta.transport ===
  // 'hardware'`. Same relay shape as /api/voice/turn above: 503 when not
  // configured, never a guessed process. authenticate only for the
  // read-only version query (no more sensitive than viewing any other
  // ecosystem/telemetry status); requireAdmin for flash - writing firmware
  // is exactly the kind of action every other bridge in this ecosystem
  // gates more tightly than a read.
  app.get("/api/hardware/canota/version", authenticate, async (req, res) => {
    if (!SPI_BRIDGE_URL) {
      return res.status(503).json({ error: "the spi_bridge service is not configured on this Server", available: false });
    }
    const tier = String(req.query.tier ?? "0");
    const slot = String(req.query.slot ?? "0");
    // relay=1 tunnels through the resolved Tier 0/1 target to reach Tier 2
    // (the URTC Tool Head) - see spi_bridge's own relay_tunnel.py.
    const relay = String(req.query.relay ?? "0");
    try {
      const upstream = await fetch(
        `${SPI_BRIDGE_URL}/version?tier=${encodeURIComponent(tier)}&slot=${encodeURIComponent(slot)}&relay=${encodeURIComponent(relay)}`,
        { headers: upstreamHeaders("spi-bridge"), signal: AbortSignal.timeout(SPI_BRIDGE_VERSION_TIMEOUT_MS) },
      );
      const body = await upstream.json().catch(() => null);
      if (!upstream.ok) {
        return res.status(upstream.status).json(body && typeof body === "object" ? body : { error: "spi_bridge rejected the request" });
      }
      res.json(withFramCapability(body, deps.framEraseEnabled?.() === true));
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      res.status(503).json({ error: timedOut ? "spi_bridge timed out" : "spi_bridge is unavailable" });
    }
  });

  // The F-RAM of the kinematic brain (the FM24CL64B of the main board; HYDRA-UMC docs/FRAM_ERASE.md): the erase and the self-test, relayed to the
  // spi_bridge of the CM5. An administrator only, and off by default (safety.framErase of Server Admin, or HYDRA_UMC_FRAM_ERASE=1): while it is
  // off both routes answer 403 and nothing leaves this server. An erase also needs the word ERASE typed (`confirm`). The bridge has its own switch
  // (--enable-fram-erase) and the firmware another (HYDRA_FRAM_ERASE), so each layer can refuse; `GET /api/hardware/canota/version` says
  // `capabilities.fram_erase` only when this server and the bridge both offer it. Every attempt and its outcome goes to the audit record.
  const FRAM_TIMEOUT_MS = 20000;
  const handleFram = async (operation: "erase" | "selftest", req: express.Request, res: express.Response) => {
    const user = (req as any).user;
    const record = (outcome: "ok" | "refused" | "failed", detail: Record<string, unknown>) =>
      deps.audit?.record({ type: `fram-${operation}`, outcome, userId: user?.id, username: user?.username, ip: req.ip, detail });
    if (deps.framEraseEnabled?.() !== true) {
      record("refused", { reason: "the F-RAM operations are switched off on this server" });
      return res.status(403).json({ error: "The F-RAM operations are switched off on this Server (Server Admin > Security)", code: "FRAM_ERASE_DISABLED" });
    }
    if (operation === "erase" && (!req.body || typeof req.body !== "object" || (req.body as any).confirm !== "ERASE")) {
      record("refused", { reason: "an erase needs the word ERASE as a confirmation" });
      return res.status(400).json({ error: "An erase needs confirm: \"ERASE\"", code: "CONFIRMATION_REQUIRED" });
    }
    if (!SPI_BRIDGE_URL) {
      record("failed", { reason: "the spi_bridge service is not configured" });
      return res.status(503).json({ error: "the spi_bridge service is not configured on this Server", available: false });
    }
    industrialLog(`[FRAM] ${operation} requested by=${user?.username ?? "unknown"}`);
    try {
      const upstream = await fetch(`${SPI_BRIDGE_URL}${operation === "erase" ? "/fram/erase?confirm=ERASE" : "/fram/selftest"}`, {
        method: "POST",
        // the bridge refuses an erase that does not carry the word in a header too, and one made while the emergency stop is not latched
        headers: { ...upstreamHeaders("spi-bridge", process.env, undefined, "admin"), ...(operation === "erase" ? { "X-Hydra-Confirm": "ERASE" } : {}) },
        redirect: "error",
        signal: AbortSignal.timeout(FRAM_TIMEOUT_MS),
      });
      const answer = await upstream.json().catch(() => null);
      const body = answer && typeof answer === "object" ? answer : { error: "spi_bridge answered without a JSON body" };
      record(upstream.ok ? ((body as any).ok === true ? "ok" : "refused") : upstream.status >= 500 ? "failed" : "refused", { bridgeStatus: upstream.status, status: (body as any).status });
      return res.status(upstream.status).json(body);
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      record("failed", { reason: timedOut ? "timeout" : "unreachable" });
      return res.status(503).json({ error: timedOut ? "spi_bridge timed out" : "spi_bridge is unavailable" });
    }
  };
  app.post("/api/hardware/fram/erase", authenticate, requireAdmin, async (req, res) => {
    await handleFram("erase", req, res);
  });
  app.post("/api/hardware/fram/selftest", authenticate, requireAdmin, async (req, res) => {
    await handleFram("selftest", req, res);
  });

  app.post(
    "/api/hardware/canota/flash",
    authenticate,
    requireAdmin,
    express.raw({ type: "application/octet-stream", limit: "64mb" }),
    async (req, res) => {
      if (!SPI_BRIDGE_URL) {
        return res.status(503).json({ error: "the spi_bridge service is not configured on this Server", available: false });
      }
      const firmware = req.body;
      if (!Buffer.isBuffer(firmware) || firmware.length === 0) {
        return res.status(400).json({ error: "request body must be a non-empty application/octet-stream firmware image" });
      }
      const qs = new URLSearchParams();
      for (const key of ["tier", "slot", "relay", "hardware_id", "version_major", "version_minor", "version_patch"]) {
        if (typeof req.query[key] === "string") qs.set(key, req.query[key] as string);
      }
      // A signed update manifest of the image (header X-Hydra-Update-Manifest, off by default: updateManifest.flashEnabled) is checked first and refuses on any doubt;
      // the target and the minimum bootloader that go on are then the signed ones.
      let flashQuery: Record<string, unknown> = req.query;
      const manifestHeader = req.headers?.[MANIFEST_FLASH_HEADER];
      if (manifestHeader !== undefined) {
        const settings = deps.manifestFlash?.() ?? { enabled: false };
        const decision = decideManifestFlash({
          header: manifestHeader, image: firmware, query: req.query, enabled: settings.enabled === true,
          keys: settings.enabled === true ? readManifestKeys(settings.keysFile) : { error: "" }, now: (deps.now ?? Date.now)(),
        });
        if (!decision.ok) {
          industrialLog(`[CANOTA] flash refused by the update manifest code=${decision.code}${decision.reason ? ` reason=${decision.reason}` : ""}`);
          return res.status(decision.status).json({ error: decision.error, code: decision.code, ...(decision.reason ? { reason: decision.reason } : {}) });
        }
        flashQuery = { ...req.query, target: decision.target, min_bootloader: decision.min_bootloader };
      }
      // The signature of the image (made on the machine that holds the private key; the CM5 holds none) and, for a downgrade, the version installed now.
      const signed = flashSigningQuery(flashQuery);
      if (!signed.ok) return res.status(400).json({ error: signed.error, code: "invalid-flash-signature" });
      // With production.requireSignedFlash on, the flashing service is never asked to take an image that does not say what it is: the signature,
      // the board it is for and the oldest bootloader that may take it all have to be there (the service checks nothing it is not given).
      if (deps.requireSignedFlash?.() === true) {
        const missing = ["signature", "target", "min_bootloader"].filter((field) => signed.params[field] === undefined);
        if (missing.length > 0) {
          return res.status(400).json({ error: `a firmware flash needs ${missing.join(", ")} (production.requireSignedFlash is on)`, code: "flash-signature-required", missing });
        }
      }
      // With production.requireAsymmetricSignature on, an image that is not covered by an Ed25519 signature is never handed to the flashing service: a flash
      // that only the old shared-key check could vouch for is a downgrade and is refused here, before anything is sent.
      if (deps.requireAsymmetricSignature?.() === true && signed.params.signature === undefined) {
        return res.status(400).json({ error: "a firmware flash needs the Ed25519 signature of its image (production.requireAsymmetricSignature is on)", code: "flash-asymmetric-required" });
      }
      // A controller board is not rewritten under a robot that is playing a trajectory.
      if (deps.anyRobotMoving?.() === true) {
        return res.status(409).json({ error: "a robot is playing or paused in a trajectory: stop every robot before a firmware flash", code: "flash-robots-moving" });
      }
      for (const [key, value] of Object.entries(signed.params)) qs.set(key, value);
      const username = (req as any).user?.username ?? "unknown";
      industrialLog(`[CANOTA] flash requested by=${username} tier=${qs.get("tier")} slot=${qs.get("slot")} bytes=${firmware.length}`);

      let upstream: Response;
      try {
        upstream = await fetch(`${SPI_BRIDGE_URL}/flash?${qs.toString()}`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream", ...upstreamHeaders("spi-bridge", process.env, undefined, "admin") },
          body: firmware,
          signal: AbortSignal.timeout(SPI_BRIDGE_FLASH_TIMEOUT_MS),
        });
      } catch (error) {
        const timedOut = error instanceof DOMException && error.name === "TimeoutError";
        return res.status(503).json({ error: timedOut ? "spi_bridge timed out" : "spi_bridge is unavailable" });
      }
      if (!upstream.ok || !upstream.body) {
        return res.status(502).json({ error: "spi_bridge rejected the flash request" });
      }

      // spi_bridge streams real newline-delimited JSON progress - each
      // line is sent to every connected admin WS client as it arrives
      // (`type: "canota_progress"`, same envelope shape as every other WS
      // message this server sends) so Flasher.tsx can show real, live
      // progress instead of polling. This HTTP response only reports
      // whether the cycle finished - the real progress goes out over WS.
      let finalPhase = "unknown";
      let buffered = "";
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffered += decoder.decode(value, { stream: true });
          let newlineIndex: number;
          while ((newlineIndex = buffered.indexOf("\n")) >= 0) {
            const line = buffered.slice(0, newlineIndex);
            buffered = buffered.slice(newlineIndex + 1);
            if (!line.trim()) continue;
            const progress = JSON.parse(line);
            finalPhase = progress.phase ?? finalPhase;
            const msg = JSON.stringify({ type: "canota_progress", payload: progress });
            // Only admin connections get the flash progress: the flash
            // itself is admin-only and the progress is not for the rest.
            // A role change closes the socket (session generation check),
            // so the role recorded at connect time is the live one.
            for (const client of wsClients) {
              if (client.readyState === WebSocket.OPEN && client.meta?.role === "admin") client.send(msg);
            }
          }
        }
      } catch (error) {
        industrialLog(`[CANOTA] flash stream error by=${username}: ${error}`);
        return res.status(502).json({ error: "spi_bridge progress stream failed" });
      }
      industrialLog(`[CANOTA] flash finished by=${username} phase=${finalPhase}`);
      res.json({ success: finalPhase === "done", finalPhase });
    },
  );

  // Real "Test Connection" for STUDIO's Config > Integrations panel
  // (OpenPnP/CNC/Laser/ROS2/Printer3D bridges) - the "real, working
  // integrations (not just text)" need: saving an ip/port to
  // settings.json alone verifies nothing either way. This is
  // deliberately a bare TCP reachability probe (probeTcp, the same real
  // primitive getEcosystemStatus() uses above) rather than anything
  // bridge-specific - a generic "is anything listening at host:port"
  // check works uniformly across all 5+ bridges without this server
  // needing to know any of their individual real HTTP APIs, and stays
  // correct as those APIs evolve independently. Requires a real session
  // (authenticate) since, unlike the ecosystem scan above, this takes
  // client-supplied host/port - an unauthenticated version would let
  // anyone use this server as a blind network-reachability oracle
  // against arbitrary hosts.
  // Administrators only and under the limiter of the sensitive routes: it opens a connection to whatever address it is given (the loopback and the
  // services of the family included), so it is not a tool of every account and not an unlimited one.
  app.post("/api/integrations/test-connection", sensitiveRateLimiter, authenticate, requireAdmin, async (req, res) => {
    const { host, port } = req.body || {};
    // A conservative hostname/IPv4 allowlist pattern (letters/digits/dots/
    // hyphens only, max 253 chars per RFC 1035) - not full RFC validation,
    // just enough to refuse anything that isn't plausibly a host (no
    // whitespace, no URL scheme/path, no shell-metacharacter-looking
    // input) before it ever reaches net.createConnection.
    const validHost = typeof host === "string" && host.length > 0 && host.length <= 253 && /^[A-Za-z0-9.-]+$/.test(host);
    const validPort = typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535;
    if (!validHost || !validPort) {
      res.status(400).json({ error: "host must be a valid hostname/IP string and port an integer 1-65535" });
      return;
    }
    const reachable = await probeTcp(port, host);
    res.json({ reachable });
  });
}
