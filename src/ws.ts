// =============================================================================
// HYDRA-UMC-SERVER - src/ws.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0 - see LICENSE
// =============================================================================
// The live connection hub (settings and robot delta broadcasts) and the WebSocket endpoint
// with its heartbeat, moved out of server.ts unchanged.
import http from "http";
import { WebSocketServer, WebSocket } from "ws";
import { RobotIdDuplicatedError, ROBOT_ID_DUPLICATED, duplicatedRobotBody } from "./robotIds";
import { settingsPayloadProblem } from "./requestBody";
import { realSettings, WS_TOKEN_SUBPROTOCOL, wsTokenFromSubprotocol, redactSettingsSecrets } from "./serverPolicy";
import { findUser, effectiveTokenVersion, effectiveId } from "./users";
import { authFailuresTotal, setWsClientsSource } from "./metrics";

import { deviceSessionEnded, messageSize, WS_MAX_ADMIN_BYTES, WS_MAX_MESSAGE_BYTES } from "./wsLimits";
import { JWT_SECRET } from "./auth";
import { verifyAccessToken } from "./jwtKeys";
import { setupDiscovery } from "./runtime";
import { TWIN_RELAY_PATH, handleTwinRelay, type SessionCheck } from "./twinRelay";
import { READ_ONLY_REFUSAL, readOnlyEnabled } from "./readOnlyMode";

export function createWsHub(deps: {
  setSettings: (payload: any) => void;
  /** Told of every robot delta right after it is broadcast (the telemetry producer records its numbers). A failure here never reaches the command. */
  onRobotDelta?: (deltas: { controllerId: string; robotId: number; patch: Record<string, unknown> }[]) => void;
  /** Told after any change of the state that was broadcast (the Bluetooth service publishes it to the phones). A failure here never reaches the write. */
  onStateChanged?: () => void;
}) {
  const { setSettings, onRobotDelta, onStateChanged } = deps;
  // Every open WebSocket client (the browser UI itself, plus any remote
  // clients - HYDRA-UMC SUITE, the mobile control apps) - broadcastSettings()
  // pushes to all of them on every write, whichever path (REST POST or a
  // WS "settings" message, see the WebSocketServer setup below) produced
  // it. This is what makes "modify a running job from SUITE" actually
  // show up live in an already-open browser tab instead of only on that
  // tab's own next 500ms debounced re-fetch (which never happens today -
  // the browser client only fetches /api/settings once, on mount).
  const wsClients = new Set<WebSocket>();
  // src/metrics.ts's own hydra_ws_clients_connected gauge reads this lazily
  // on every /metrics scrape via this getter - wsClients only exists inside
  // startServer(), so this is registered here rather than at module load
  // (compare setSystemMetricsSource(getSystemMetrics) above, which doesn't
  // need to wait for anything).
  setWsClientsSource(() => wsClients.size);
  // Only an administrator's connection receives the credentials of the IP cameras.
  const clientMaySeeSecrets = (client: WebSocket): boolean => (client as any).meta?.role === "admin";

  function broadcastSettings(payload: any, deltaOnly: boolean = false, originator?: WebSocket) {
    setSettings(payload);
    const type = deltaOnly ? "delta" : "settings";
    // schema: 1 = today's actual behavior ("delta" is still a full-tree
    // payload, just like "settings"). Purely additive: every client today
    // already ignores unknown fields on this message, so shipping this
    // alone changes nothing for anyone - it only gives a future
    // server/client pair a version to negotiate against before "delta"
    // ever means a real partial patch.
    const msg = JSON.stringify({ type, payload, schema: 1 });
    // an operator's connection gets the tree without the credentials of the IP cameras
    const safeMsg = JSON.stringify({ type, payload: redactSettingsSecrets(payload), schema: 1 });
    for (const client of wsClients) {
      if (client !== originator && client.readyState === WebSocket.OPEN) {
        client.send(clientMaySeeSecrets(client) ? msg : safeMsg);
      }
    }
    const newServerName = realSettings(payload)?.serverName;
    if (newServerName) setupDiscovery(newServerName);
    try {
      onStateChanged?.();
    } catch {
      // publishing to the phones must never break a write
    }
  }

  /**
   * Real targeted delta broadcast for a write that already went through
   * POST /api/robot/:id/command's own validated switch/case (see that
   * route's own comment on `deltas` below - a delta is only ever built
   * FROM a validated write, never from a generic before/after diff of
   * the tree). `deltas` is one entry per
   * affected robot (self + combinedWith) for this single command.
   *
   * Per connection: a client that declared schema 2 on its /ws query
   * string (see the `?remoteApiVersion=` handling above) gets the real
   * small `patch` payload, one message per affected robot. Every other
   * client (schema 1 - every client deployed before this change, since
   * none of them send that query param yet) gets exactly what it got
   * before this function existed: the full tree under `type: "delta"`,
   * `schema: 1`. Both branches run in the same loop so the two client
   * populations never see a different final state, only a different wire
   * size to get there.
   */
  function broadcastRobotDelta(
    deltas: { controllerId: string; robotId: number; patch: Record<string, unknown>; cameraId?: number; cameraPatch?: Record<string, unknown> }[],
    fullPayload: any
  ) {
    setSettings(fullPayload);
    const fullMsg = JSON.stringify({ type: "delta", schema: 1, payload: fullPayload });
    const safeFullMsg = JSON.stringify({ type: "delta", schema: 1, payload: redactSettingsSecrets(fullPayload) });
    for (const client of wsClients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if ((client as any).schema >= 2) {
        for (const d of deltas) {
          const msg: Record<string, unknown> = { type: "delta", schema: 2, controllerId: d.controllerId, robotId: d.robotId, patch: d.patch };
          if (d.cameraId !== undefined) {
            msg.cameraId = d.cameraId;
            msg.cameraPatch = d.cameraPatch;
          }
          client.send(JSON.stringify(msg));
        }
      } else {
        client.send(clientMaySeeSecrets(client) ? fullMsg : safeFullMsg);
      }
    }
    try {
      onRobotDelta?.(deltas);
    } catch {
      // recording telemetry must never break a command
    }
    try {
      onStateChanged?.();
    } catch {
      // publishing to the phones must never break a command
    }
  }

  /**
   * Tells every client that declared schema 2 who controls which robot (the same list as GET /api/claims) after a claim, a release or
   * an arming changed, so a client need not poll. A schema 1 client never gets it: it never asked for new message types.
   */
  function broadcastClaims(claims: unknown[]) {
    const msg = JSON.stringify({ type: "claims", schema: 2, claims });
    for (const client of wsClients) {
      if (client.readyState === WebSocket.OPEN && (client as any).schema >= 2) client.send(msg);
    }
    try {
      onStateChanged?.();
    } catch {
      // publishing to the phones must never break a claim
    }
  }

  /** Tells the clients that declared schema 2 what became of a command (the closed CommandLifecycleEvent of the SDK). */
  function broadcastCommandLifecycle(event: unknown) {
    const msg = JSON.stringify({ type: "command-lifecycle", schema: 2, event });
    for (const client of wsClients) {
      if (client.readyState === WebSocket.OPEN && (client as any).schema >= 2) client.send(msg);
    }
  }

  /** Tells the clients that declared schema 2 the one stop state (the physical stop together with the global stop, stopState.ts). */
  function broadcastStopState(state: unknown) {
    const msg = JSON.stringify({ type: "stop-state", schema: 2, state });
    for (const client of wsClients) {
      if (client.readyState === WebSocket.OPEN && (client as any).schema >= 2) client.send(msg);
    }
  }

  return { wsClients, broadcastSettings, broadcastRobotDelta, broadcastClaims, broadcastCommandLifecycle, broadcastStopState };
}

export type WsHub = ReturnType<typeof createWsHub>;

/** The same session check as the opening of `/ws`: a valid signature, and an account that still exists with the same generation and id. */
export function verifyWsSession(token: string): Promise<SessionCheck> {
  return new Promise((resolve) => {
    verifyAccessToken(token, JWT_SECRET, (err: any, decoded: any) => {
      if (err) return resolve({ ok: false, reason: "Invalid token" });
      const stillValid = (): boolean => {
        const user = findUser(decoded?.username || "");
        return !!user && effectiveTokenVersion(user) === decoded?.tokenVersion && effectiveId(user) === decoded?.id;
      };
      if (!stillValid()) return resolve({ ok: false, reason: "this session is no longer valid, please log in again" });
      resolve({ ok: true, recheck: stillValid });
    });
  });
}

/** Attaches /ws to the shared listener: token check, the first settings push, the admin-only settings message and the heartbeat. */
export function attachWebSocketServer(
  httpServer: http.Server,
  deps: {
    wsClients: Set<WebSocket>;
    getSettings: () => any;
    applySettingsUpdate: (payload: any, originatorWs?: WebSocket) => Promise<unknown>;
    WS_QUERY_TOKEN_ALLOWED: boolean | (() => boolean);
    /** Whether a message is limited in size (1 MiB, 16 MiB for an administrator); default yes (websocket.limitPayload of Server Admin). */
    WS_LIMIT_PAYLOAD?: () => boolean;
    /** Whether a socket is closed at its next heartbeat after its token expired; default yes (websocket.closeOnExpiry of Server Admin). */
    WS_CLOSE_ON_EXPIRY?: () => boolean;
    /** Whether the device token that a connection signed in with is still active; a connection of a revoked token is closed at its next heartbeat. Optional: without it no device is checked. */
    deviceTokenActive?: (deviceId: string) => boolean;
    /** Whether a connection from this address may overwrite the settings (false: the trusted networks keep that for the house and the VPN). Optional: without it every administrator may. */
    adminWriteAllowed?: (address: string | undefined) => boolean;
    /** Whether the server is in read-only mode (settings are not written from a connection then). Optional: without it the environment variable decides. */
    readOnlyOn?: () => boolean;
    /** The ws:// address of the push route of the twin, or a function that reads it. Empty or absent: `/api/twin/ws` answers that the twin is not configured. */
    twinWsUrl?: string | (() => string);
    /** The one stop state for a connection that declared schema 2: it is sent right after the first settings push, so the app does not wait for a change. */
    getStopState?: () => unknown;
  },
) {
  const { wsClients, getSettings, applySettingsUpdate } = deps;
  const queryTokenAllowed = (): boolean => (typeof deps.WS_QUERY_TOKEN_ALLOWED === "function" ? deps.WS_QUERY_TOKEN_ALLOWED() : deps.WS_QUERY_TOKEN_ALLOWED);
  // A client may send its token as a subprotocol (`Sec-WebSocket-Protocol: hydra.bearer, <token>`), which keeps it out of the address that proxies and logs record; the server
  // answers with the `hydra.bearer` subprotocol only. `/ws?token=` is refused unless the installation opts back in with HYDRA_UMC_WS_QUERY_TOKEN=allow.
  // Two paths share this listener (`/ws` and the relay of the twin), so the path is checked here and not with the `path` option, which would refuse the second.
  const wss = new WebSocketServer({
    server: httpServer,
    // no message is ever larger than this, whoever sends it (the library default is 100 MiB); the smaller limit of an account that is not an administrator is checked per message
    maxPayload: WS_MAX_ADMIN_BYTES,
    verifyClient: (info: { req: http.IncomingMessage }, done: (ok: boolean, code?: number, message?: string) => void) => {
      const pathname = (info.req.url || "").split("?")[0];
      if (pathname === "/ws" || pathname === TWIN_RELAY_PATH) done(true);
      else done(false, 400, "Bad Request");
    },
    handleProtocols: protocols => (protocols.has(WS_TOKEN_SUBPROTOCOL) ? WS_TOKEN_SUBPROTOCOL : false),
  });

  wss.on("connection", (ws, req) => {
    // Before anything may refuse the connection: a frame that breaks the protocol makes `ws` emit "error", and an
    // error nobody listens for ends the whole process. The socket is closed by the library by itself.
    ws.on("error", () => wsClients.delete(ws));
    if ((req.url || "").split("?")[0] === TWIN_RELAY_PATH) {
      handleTwinRelay(ws, req, { twinWsUrl: typeof deps.twinWsUrl === "function" ? deps.twinWsUrl() : deps.twinWsUrl ?? "", verifySession: verifyWsSession });
      return;
    }
    // The token: the subprotocol; the query string (?token=...) only when the installation opted back in for the clients that have not moved yet
    const url = new URL(req.url || "", "http://localhost");
    const subprotocolToken = wsTokenFromSubprotocol(req.headers["sec-websocket-protocol"]);
    if (!subprotocolToken && url.searchParams.has("token") && !queryTokenAllowed()) {
      authFailuresTotal.inc({ reason: "ws_query_token_refused" });
      ws.send(JSON.stringify({ error: "Access denied: a token in the address is not accepted, send it as the hydra.bearer subprotocol" }));
      setTimeout(() => ws.close(1008, "Access denied: token in the address"), 100);
      return;
    }
    const token = subprotocolToken ?? (queryTokenAllowed() ? url.searchParams.get("token") : null);

    if (!token) {
      authFailuresTotal.inc({ reason: "ws_no_token" });
      ws.send(JSON.stringify({ error: "Access denied: No token provided" }));
      setTimeout(() => ws.close(1008, "Access denied: No token provided"), 100);
      return;
    }

    // Same explicit HS256 pin as authenticate()'s own jwt.verify() above -
    // see that call site's own comment for why.
    verifyAccessToken(token, JWT_SECRET, (err: any, decoded: any) => {
      if (err) {
        authFailuresTotal.inc({ reason: "ws_token_invalid" });
        ws.send(JSON.stringify({ error: "Access denied: Invalid token" }));
        setTimeout(() => ws.close(1008, "Access denied: Invalid token"), 100);
        return;
      }

      // Same real re-check authenticate() runs for HTTP,
      // applied at WS connect time too - a signature-valid token whose
      // account was deleted, or whose tokenVersion has since moved on
      // (password/role changed), must not even open the connection.
      // (ws as any).tokenVersion is cached below so the heartbeat
      // interval can re-check this SAME connection periodically too,
      // without re-verifying the JWT signature on every tick.
      // Same real identity check authenticate() runs for HTTP -
      // see its own comment for why tokenVersion alone is not enough.
      const currentUser = findUser(decoded?.username || "");
      if (!currentUser || effectiveTokenVersion(currentUser) !== decoded?.tokenVersion || effectiveId(currentUser) !== decoded?.id) {
        authFailuresTotal.inc({ reason: "ws_session_revoked" });
        ws.send(JSON.stringify({ error: "Access denied: this session is no longer valid, please log in again" }));
        setTimeout(() => ws.close(1008, "Access denied: session revoked"), 100);
        return;
      }
      decoded.role = currentUser.role; // never trust the token's own stale role claim below

      wsClients.add(ws);
      // Schema this CLIENT declared it understands, via the same
      // ?remoteApiVersion= query param name GET /api/hydra-info reports
      // back (see REMOTE_API_VERSION's own comment above) - defaults to 1
      // (today's full-tree-under-"delta" behavior) for any connection that
      // doesn't send it, which is every client deployed before this change.
      // Read once at connect time, not re-checked per message - a client
      // that wants to change what it declares reconnects, same as any
      // other capability negotiated at handshake time.
      const declaredSchema = parseInt(url.searchParams.get("remoteApiVersion") || "1", 10);
      (ws as any).schema = declaredSchema >= 2 ? 2 : 1;
      // Per-connection metadata for the admin UI's "connected devices" list
      // (GET /api/admin/clients below) - nothing here is used for any
      // access-control decision (that's still decoded.role, checked at the
      // point each action happens, same as before this existed), purely
      // informational display data.
      (ws as any).meta = {
        username: decoded?.username || null,
        role: decoded?.role || null,
        remoteAddress: req.socket.remoteAddress || null,
        connectedAt: new Date().toISOString(),
        remoteApiVersion: (ws as any).schema,
      };
      // This connection's own claimed session generation,
      // re-checked against the account's CURRENT one on every heartbeat
      // tick below - a password/role change or account deletion that
      // happens WHILE this socket is open must still close it, not wait
      // for the client to reconnect on its own.
      (ws as any).authTokenVersion = decoded?.tokenVersion;
      (ws as any).authExpiresAt = typeof decoded?.exp === "number" ? decoded.exp : undefined; // seconds since the epoch
      // This connection's own claimed real identity, re-checked
      // against the account's CURRENT one on every heartbeat tick below,
      // same reasoning as authTokenVersion above.
      (ws as any).authUserId = decoded?.id;
      // The device token this sign-in came from (device sign-ins only), checked again at every heartbeat: revoking the token ends the connection.
      (ws as any).authDeviceId = typeof decoded?.deviceId === "string" ? decoded.deviceId : undefined;
      // Heartbeat state for this connection - see the
      // setInterval below for why this exists.
      (ws as any).isAlive = true;
      ws.on("pong", () => { (ws as any).isAlive = true; });
      // New connection immediately gets the current state, same shape as a
      // broadcast - a client (e.g. HYDRA-UMC SUITE, freshly connected to one
      // controller in a swarm) doesn't have to also do a separate REST GET
      // /api/settings just to get its first real payload.
      ws.send(JSON.stringify({ type: "settings", payload: decoded?.role === "admin" ? getSettings() : redactSettingsSecrets(getSettings()) }));
      if ((ws as any).schema >= 2 && deps.getStopState) {
        try { ws.send(JSON.stringify({ type: "stop-state", schema: 2, state: deps.getStopState() })); } catch { /* the first push is not worth a connection */ }
      }

      ws.on("message", async (raw) => {
        try {
          // before the text is parsed: an account that is not an administrator may not make this server parse a large message
          if ((deps.WS_LIMIT_PAYLOAD ? deps.WS_LIMIT_PAYLOAD() : true) && messageSize(raw) > WS_MAX_MESSAGE_BYTES && (ws as any).meta?.role !== "admin") {
            ws.close(1009, "Message too big");
            return;
          }
          const msg = JSON.parse(raw.toString());
          if (msg && msg.type === "settings" && msg.payload) {
            // This WS path is a second route to the exact
            // same full-tree overwrite the REST POST /api/settings performs,
            // and jwt.verify() above only checks
            // signature validity - not role - so without this check an
            // "operator" token could just open a WebSocket and send this
            // message to do the one thing requireAdmin exists to stop it
            // from doing over REST. Same admin-only rule, enforced here too.
            // A live lookup, not the connection's own
            // possibly-stale `decoded.role` from connect time - a
            // demotion takes effect on this very next message, not only
            // once the next heartbeat tick happens to close the socket.
            const liveUser = findUser(decoded?.username || "");
            if (!liveUser || liveUser.role !== "admin") {
              ws.send(JSON.stringify({ error: "Access denied: admin privileges required" }));
              return;
            }
            // Read-only mode (off by default) refuses this write as it refuses the REST one.
            if (deps.readOnlyOn ? deps.readOnlyOn() : readOnlyEnabled()) {
              ws.send(JSON.stringify(READ_ONLY_REFUSAL));
              return;
            }
            // The trusted networks (off by default) refuse to be administered from outside the house and the VPN: the same rule as the REST route.
            if (deps.adminWriteAllowed && !deps.adminWriteAllowed(req.socket?.remoteAddress)) {
              ws.send(JSON.stringify({ error: "this is only possible from the house or over the VPN", code: "remote-policy", needs: "vpn" }));
              return;
            }
            // The same shape as the REST write asks: a message that is not a settings tree would erase it.
            const problem = settingsPayloadProblem(msg.payload, getSettings());
            if (problem) {
              ws.send(JSON.stringify({ error: problem }));
              return;
            }
            await applySettingsUpdate(msg.payload, ws); // Skip originator to avoid echo
          }
        } catch (e) {
          if (e instanceof RobotIdDuplicatedError) {
            ws.send(JSON.stringify({ error: duplicatedRobotBody(e.conflicts).error, code: ROBOT_ID_DUPLICATED, conflicts: e.conflicts }));
            return;
          }
          console.error("Malformed WebSocket message", e);
        }
      });

      ws.on("close", () => wsClients.delete(ws));
      ws.on("error", () => wsClients.delete(ws));
    });
  });

  // Application-level heartbeat: TCP alone doesn't notice a
  // client that vanished without a clean close (laptop went to sleep, Wi-Fi
  // dropped, phone app was killed) - that socket looks OPEN to `ws` and
  // stays in wsClients indefinitely, silently eating a slot in every
  // broadcastSettings() loop, until the OS's own TCP keepalive eventually
  // times out (minutes, and disabled/very long by default on most stacks).
  // Every open connection gets ping()'d on this interval; the `pong`
  // handler above marks it alive again. A connection that was already
  // marked not-alive when its next ping would fire never answered the
  // previous one in time, so it's a half-open socket - terminate() it
  // (skips the graceful close handshake, which a half-open socket can't
  // complete anyway) rather than waiting on TCP. unref() so this timer
  // alone never keeps the process running past a real shutdown signal.
  const HEARTBEAT_INTERVAL_MS = 30000;
  const heartbeatTimer = setInterval(() => {
    for (const ws of wsClients) {
      if ((ws as any).isAlive === false) {
        ws.terminate();
        wsClients.delete(ws);
        continue;
      }
      // The same real re-check as WS connect time, run again
      // on every heartbeat tick - a password/role change or account
      // deletion that happens WHILE this socket is already open closes
      // it here instead of leaving an already-revoked session connected
      // indefinitely until the client happens to reconnect on its own.
      const expiresAt = (ws as any).authExpiresAt;
      if (typeof expiresAt === "number" && (deps.WS_CLOSE_ON_EXPIRY ? deps.WS_CLOSE_ON_EXPIRY() : true) && Date.now() / 1000 > expiresAt) {
        authFailuresTotal.inc({ reason: "ws_token_expired" });
        ws.close(1008, "Access denied: token expired");
        wsClients.delete(ws);
        continue;
      }
      if (deviceSessionEnded((ws as any).authDeviceId, deps.deviceTokenActive)) {
        authFailuresTotal.inc({ reason: "ws_device_token_ended" });
        ws.close(1008, "Access denied: device token ended");
        wsClients.delete(ws);
        continue;
      }
      const username = (ws as any).meta?.username;
      if (username) {
        const currentUser = findUser(username);
        // Same real identity check as WS connect time above.
        if (!currentUser || effectiveTokenVersion(currentUser) !== (ws as any).authTokenVersion || effectiveId(currentUser) !== (ws as any).authUserId) {
          authFailuresTotal.inc({ reason: "ws_session_revoked" });
          ws.close(1008, "Access denied: session revoked");
          wsClients.delete(ws);
          continue;
        }
      }
      (ws as any).isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();
  return wss;
}
