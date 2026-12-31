// =============================================================================
// HYDRA-UMC-SERVER - src/routes/assistantRoutes.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0 - see LICENSE
// =============================================================================
// The voice turn relay and the watch status payload, moved out of server.ts unchanged.
import express from "express";
import { realSettings, remoteAccessAllowed } from "../serverPolicy";
import { getSystemMetrics } from "../systemMetrics";
import { industrialLog } from "../runtime";
import { VOICE_UI_URL, VOICE_UI_TOKEN, VOICE_UI_TIMEOUT_MS, validateVoiceTurnPayload, isAssistantReplyForRequest } from "../upstreamConfig";
import type { SecurityConfig } from "../securityConfig";
import { identityHeader } from "../serviceIdentity";
import { voiceLanguageOf, voiceStatusText, nodeStateText, stopOutcomeText, type NodeState, type RobotNews } from "../voiceText";
import { judgeConfirmationResult, subjectOf, validateConfirmRequest } from "../voiceConfirm";
import type { VoiceEvent } from "../voiceChain";

type Middleware = (req: any, res: any, next: any) => unknown;

export function registerAssistantRoutes(app: express.Express, deps: { authenticate: Middleware; getSettings: () => any; security: SecurityConfig; onVoiceEvent?: (event: VoiceEvent) => void; nodeState?: (node: string) => NodeState; robotNews?: (robotId: number) => RobotNews | undefined; stopAll: (user: any, ip: string | undefined) => Promise<{ stoppedCount: number; failedCount: number; persisted: boolean }> }): void {
  const { authenticate, getSettings, security, onVoiceEvent, nodeState, robotNews, stopAll } = deps;
  // A spoken stop is carried out here, by the same global stop as the STOP button, and "stopped" is only said when every robot confirmed it.
  async function carryOutSpokenStop(req: any, locale: unknown) {
    let stoppedCount = 0;
    let failedCount = 0;
    let persisted = false;
    let ran = false;
    try {
      ({ stoppedCount, failedCount, persisted } = await stopAll(req.user, req.ip));
      ran = true;
    } catch (error) {
      industrialLog(`[VOICE] the spoken stop failed (${error instanceof Error ? error.message : "unknown error"}).`);
    }
    const confirmed = ran && failedCount === 0 && stoppedCount > 0;
    return {
      text: stopOutcomeText(confirmed, locale),
      messageCode: confirmed ? "stop_confirmed" : "stop_unconfirmed",
      textLanguage: voiceLanguageOf(locale),
      stop: { executedBy: "server", confirmed, stoppedCount, failedCount, persisted },
    };
  }
  // Real spoken "status" text for the voice assistant's own status intent -
  // see this function's one real call site (POST /api/voice/turn) for why
  // this exists at all. Reuses the exact same real sources
  // GET /api/hydra-info (controller/robot counts) and
  // GET /api/watch/system-status (CPU/memory/uptime) already read from -
  // never a second, competing computation of either. `robotIdEntity`, when
  // present ("status of robot N"), is answered honestly from this Server's
  // own real registered-robot list and, for a registered one, from when the
  // server last had news of it (the signal of life it keeps per robot): it
  // never claims the machine is online, only what this server has heard.
  async function buildVoiceStatusText(entities: unknown, locale: unknown): Promise<string> {
    const s = getSettings();
    const controllers = Array.isArray(s?.controllers) ? s.controllers : [];
    const controllerCount = controllers.length;
    const robotCount = controllers.reduce(
      (n: number, c: any) => n + (Array.isArray(c.robots) ? c.robots.length : 0),
      0,
    );
    const metrics = await getSystemMetrics();
    const facts = {
      controllerCount,
      robotCount,
      cpuLoad: metrics.cpu_load,
      memoryUsage: metrics.memory_usage,
      uptime: metrics.uptime,
    };

    const robotIdRaw = entities && typeof entities === "object" ? (entities as Record<string, unknown>).robot_id : undefined;
    if (typeof robotIdRaw !== "string") return voiceStatusText(facts, locale);
    const robotId = parseInt(robotIdRaw, 10);
    let found = false;
    for (const c of controllers) {
      if (Array.isArray(c.robots) && c.robots.some((r: any) => r.id === robotId)) {
        found = true;
        break;
      }
    }
    return voiceStatusText({ ...facts, robotId, robotRegistered: found, ...(found && robotNews ? { robotNews: robotNews(robotId) } : {}) }, locale);
  }

  // Authenticated relay for a recognised voice turn. The
  // phone/watch presents its ordinary Server JWT; the Server alone holds the
  // local Voice UI token. This is intentionally REST rather than a robot
  // command route: it never translates an intent into movement, and the only order it carries out is the global stop.
  app.post("/api/voice/turn", authenticate, async (req, res) => {
    // Real per-client gate (Config > Remote Access, remoteAccessAllowed()'s
    // own header comment above) - the paired phone sends
    // X-Hydra-Client: watch only for this relayed-on-the-Watch's-behalf
    // call, never for its own ordinary Android traffic, so disabling Watch
    // access here cannot also lock that same phone out of its own session.
    if (!remoteAccessAllowed(realSettings(getSettings()), req.headers["x-hydra-client"] as string | undefined)) {
      return res.status(404).end();
    }
    const validationError = validateVoiceTurnPayload(req.body);
    if (validationError) return res.status(400).json({ error: validationError });
    if (!VOICE_UI_URL) {
      return res.status(503).json({ error: "HYDRA-UMC-VOICE-UI is not configured on this Server" });
    }

    const requestId = req.body.requestId as string;
    // The confirmation that comes out of this turn is for the signed-in user who asked: the subject is the session's, never the
    // client's (a `subject` in the body of the request is replaced).
    const subject = subjectOf((req as any).user);
    // The voice options (transcript in the reply, minimum recognizer confidence) are the administrator's, saved in the server
    // configuration: an `options` in the body of the request is replaced, never believed.
    const { subject: _clientSubject, ...clientBody } = req.body;
    delete clientBody.options;
    const forwarded = { ...clientBody, ...(subject ? { subject } : {}), options: security.voiceOptions() };
    try {
      const upstream = await fetch(`${VOICE_UI_URL}/v1/voice/turn`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(VOICE_UI_TOKEN ? { authorization: `Bearer ${VOICE_UI_TOKEN}` } : identityHeader("operator")),
        },
        body: JSON.stringify(forwarded),
        signal: AbortSignal.timeout(VOICE_UI_TIMEOUT_MS),
      });
      const reply = await upstream.json().catch(() => null);
      if (!upstream.ok) {
        console.warn(`[VOICE] gateway rejected requestId=${requestId} status=${upstream.status}`);
        return res.status(502).json({ error: "HYDRA-UMC-VOICE-UI rejected the voice turn" });
      }
      if (!isAssistantReplyForRequest(reply, requestId)) {
        console.error(`[VOICE] gateway contract failure requestId=${requestId}`);
        return res.status(502).json({ error: "HYDRA-UMC-VOICE-UI returned an invalid assistant reply" });
      }
      // From outside under the `view` policy of the trusted networks, only a spoken stop goes on: nothing else is answered.
      const refuseUnlessStop = (req as any).refuseUnlessStop as (() => unknown) | undefined;
      if (refuseUnlessStop && (reply.intent as any)?.name !== "stop") return refuseUnlessStop();
      // Real gap found live: HYDRA-UMC-VOICE-UI's own gateway.py is a
      // deliberately pure/stateless intent classifier (its own docstring:
      // "an authenticated Server ... integration can replace the response
      // policy without changing the wire shape") - a real "status" turn
      // came back as a canned "Live telemetry will be supplied by the
      // authenticated HYDRA-UMC gateway" placeholder, never actual data,
      // because nothing ever supplied it. This Server already has the
      // real data (the same getSystemMetrics()/getSettings().controllers
      // GET /api/watch/system-status and GET /api/hydra-info themselves
      // read from) and already owns this relay step - the natural, real
      // place to fill that promise in, without VOICE-UI ever needing
      // outbound network access of its own.
      if (reply.intent && (reply.intent as any).name === "status") {
        reply.text = await buildVoiceStatusText((reply.intent as any).entities, req.body.locale);
        // the text is now written here, in the language of the client
        reply.messageCode = "status_report";
        reply.textLanguage = voiceLanguageOf(req.body.locale);
      }
      // A question about how a node or a motor is doing is read-only, and the server holds the verdicts of the anomaly detector: it writes the
      // sentence, in the language of the client, from the latest verdict of that node (a server that does not read the verdicts says so).
      if (reply.intent && (reply.intent as any).name === "query_node") {
        const node = String((reply.intent as any).entities?.node ?? "");
        const state: NodeState = nodeState ? nodeState(node) : "off";
        reply.text = nodeStateText(node, state, req.body.locale);
        reply.messageCode = "node_state";
        reply.messageParams = { node, state };
        reply.textLanguage = voiceLanguageOf(req.body.locale);
      }
      // A stop the Voice UI answers at once is carried out now; one that waits for a confirmation, on the confirmation.
      if (reply.priority === "safety-stop" && (reply.intent as any)?.name === "stop" && reply.requiresConfirmation === false) {
        Object.assign(reply, await carryOutSpokenStop(req, req.body.locale));
      }
      // Do not log the transcript or reply text: both can contain operator
      // information. The correlation ID and safety fields are sufficient for
      // operational diagnosis.
      industrialLog(`[VOICE] requestId=${requestId} level=${reply.level} confirmation=${reply.requiresConfirmation}`);
      // the signed record of the voice commands (off unless HYDRA_UMC_VOICE_CHAIN is "1"): ids and codes only, never the text
      onVoiceEvent?.({ event: "turn", requestId, intent: (reply.intent as any)?.name, level: String(reply.level ?? ""), requiresConfirmation: reply.requiresConfirmation === true, subject: subject ?? undefined });
      res.set("Cache-Control", "no-store").json(reply);
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      console.error(`[VOICE] gateway unavailable requestId=${requestId} reason=${timedOut ? "timeout" : "connection"}`);
      res.status(503).json({ error: timedOut ? "HYDRA-UMC-VOICE-UI timed out" : "HYDRA-UMC-VOICE-UI is unavailable" });
    }
  });

  // The confirmation of a spoken request that needed one. Same session, same per-client gate as the turn. The Voice UI is asked to
  // confirm the token for the signed-in user, and a confirmed answer is believed only when it names that user and, with the shared
  // key configured, its signature verifies (see voiceConfirm.ts). Non-actuating like the turn: it reports whether the request is
  // confirmed and whether the answer was verified. The one thing it carries out is a confirmed stop.
  app.post("/api/voice/confirm", authenticate, async (req, res) => {
    if (!remoteAccessAllowed(realSettings(getSettings()), req.headers["x-hydra-client"] as string | undefined)) {
      return res.status(404).end();
    }
    const invalid = validateConfirmRequest(req.body);
    if (invalid) return res.status(400).json({ error: invalid });
    if (!VOICE_UI_URL) {
      return res.status(503).json({ error: "HYDRA-UMC-VOICE-UI is not configured on this Server" });
    }
    const subject = subjectOf((req as any).user);
    if (!subject) {
      return res.status(403).json({ error: "this session has no subject a voice confirmation can be bound to" });
    }
    try {
      const upstream = await fetch(`${VOICE_UI_URL}/v1/voice/confirm`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(VOICE_UI_TOKEN ? { authorization: `Bearer ${VOICE_UI_TOKEN}` } : identityHeader("operator")),
        },
        body: JSON.stringify({ confirmationToken: req.body.confirmationToken, subject }),
        signal: AbortSignal.timeout(VOICE_UI_TIMEOUT_MS),
      });
      const result = await upstream.json().catch(() => null);
      if (!upstream.ok) {
        console.warn(`[VOICE] gateway rejected a confirmation status=${upstream.status}`);
        return res.status(502).json({ error: "HYDRA-UMC-VOICE-UI rejected the confirmation" });
      }
      const verdict = judgeConfirmationResult(result, subject);
      if (!verdict.ok) {
        console.error(`[VOICE] confirmation refused: ${verdict.error}`);
        return res.status(verdict.status).json({ error: verdict.error });
      }
      const refuseUnlessStop = (req as any).refuseUnlessStop as (() => unknown) | undefined;
      if (refuseUnlessStop && verdict.result.status === "confirmed" && (verdict.result.intent as { name?: unknown }).name !== "stop") return refuseUnlessStop();
      // who confirmed what, by request id: neither the token nor the transcript is logged
      industrialLog(`[VOICE] confirmation user=${subject} requestId=${String(verdict.result.requestId ?? "-")} status=${String(verdict.result.status)} verified=${verdict.verified}`);
      onVoiceEvent?.({ event: "confirm", requestId: String(verdict.result.requestId ?? ""), status: String(verdict.result.status ?? ""), subject });
      const stopped = verdict.result.status === "confirmed" && (verdict.result.intent as { name?: unknown }).name === "stop"
        ? await carryOutSpokenStop(req, req.body.locale)
        : {};
      res.set("Cache-Control", "no-store").json({ ...verdict.result, verified: verdict.verified, ...stopped });
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      console.error(`[VOICE] gateway unavailable for a confirmation reason=${timedOut ? "timeout" : "connection"}`);
      res.status(503).json({ error: timedOut ? "HYDRA-UMC-VOICE-UI timed out" : "HYDRA-UMC-VOICE-UI is unavailable" });
    }
  });

  // Small, authenticated status payload shared by phone/watch surfaces. It
  // exposes health only, never full settings, usernames or machine paths.
  app.get("/api/watch/system-status", authenticate, async (req, res) => {
    // Same real per-client gate as POST /api/voice/turn above - see that
    // route's own comment.
    if (!remoteAccessAllowed(realSettings(getSettings()), req.headers["x-hydra-client"] as string | undefined)) {
      return res.status(404).end();
    }
    const metrics = await getSystemMetrics();
    const level = metrics.temp_is_real && (metrics.temp ?? 0) >= 80
      ? "CRITICAL"
      : metrics.temp_is_real && (metrics.temp ?? 0) >= 70
        ? "WARNING"
        : "NOMINAL";
    res.set("Cache-Control", "no-store").json({
      type: "system_status",
      headline: level === "NOMINAL" ? "HYDRA-UMC Server online" : "HYDRA-UMC Server temperature warning",
      detail: `CPU load ${metrics.cpu_load} · memory ${metrics.memory_usage}% · uptime ${metrics.uptime}s`,
      level,
      speak: level !== "NOMINAL",
    });
  });
}
