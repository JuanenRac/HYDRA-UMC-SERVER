// =============================================================================
// HYDRA-UMC-SERVER - src/upstreamConfig.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0 - see LICENSE
// =============================================================================
// The upstream service addresses and timeouts (voice assistant, data lake, SPI bridge,
// connector hub) and the voice turn validators, moved out of server.ts unchanged.
// Optional local cognitive boundary. Server is the only component that knows
// how to reach Voice UI; watches and phones keep using their authenticated
// Server session and never receive the Voice UI token. Leaving the URL unset
// keeps the endpoint unavailable rather than silently falling back to an
// unauthenticated or guessed process.
export const VOICE_UI_URL = (process.env.HYDRA_UMC_VOICE_UI_URL || "").replace(/\/$/, "");
export const VOICE_UI_TOKEN = process.env.HYDRA_UMC_VOICE_UI_TOKEN || "";
export const VOICE_UI_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.HYDRA_UMC_VOICE_UI_TIMEOUT_MS) || 4000, 250),
  10000,
);

// Same reasoning and same shape as VOICE_UI_URL above, for STUDIO's
// Ecosystem > Telemetry panel: Server is the only component that knows how
// to reach Datalake, so STUDIO stays a thin frontend of Server instead of a
// second client that has to know Datalake's own host/port. Datalake's own
// HTTP API (GET /query, GET /aggregate - see HYDRA-UMC-DATALAKE/src/
// hydra_umc_datalake/api.py) takes no auth of its own today (same
// same-host-only assumption as every other real service probe in this
// file), so there is no upstream token to hold here, unlike Voice UI.
export const DATALAKE_URL = (process.env.HYDRA_UMC_DATALAKE_URL || "").replace(/\/$/, "");
export const DATALAKE_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.HYDRA_UMC_DATALAKE_TIMEOUT_MS) || 4000, 250),
  10000,
);

// Same reasoning and same shape as VOICE_UI_URL/DATALAKE_URL above, for
// STUDIO's Flasher/Tester (canOta.ts's own `transport === 'hardware'`
// switch): Server is the only component that talks to the real local
// spi_bridge HTTP service (HYDRA-UMC/src/cm5_host/spi_bridge/, itself the
// only thing on the CM5 that owns the real SPI1 device + HYDRA_DATA_READY
// GPIO line). Leaving this unset keeps every /api/hardware/canota/* route
// answering 503 rather than silently pretending hardware is connected -
// same "no guessed process" reasoning as VOICE_UI_URL.
export const SPI_BRIDGE_URL = (process.env.HYDRA_UMC_SPI_BRIDGE_URL || "").replace(/\/$/, "");
export const SPI_BRIDGE_VERSION_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.HYDRA_UMC_SPI_BRIDGE_TIMEOUT_MS) || 4000, 250),
  10000,
);

// Same reasoning and same shape as VOICE_UI_URL/DATALAKE_URL/SPI_BRIDGE_URL
// above, for HYDRA-UMC-CONNECTOR-HUB's own real `serve-catalog` (Python,
// GET-only - see that project's own catalog_server.py). This is Server's
// first real client of the adapter catalog (the project itself ships a
// CLI and fixtures, see its own README): Server proxies /catalog(/:id) so Studio/Suite/Updater can read
// what an external-machine adapter can do without each of them needing to
// know CONNECTOR-HUB's own host/port. No auth token of its own to hold
// here (same as Datalake) - the catalog is read-only manifest metadata,
// never a real credential (authenticationRef is a reference, never the
// secret itself - see that project's own docs/ADAPTER_MANIFEST.md).
export const CONNECTOR_HUB_URL = (process.env.HYDRA_UMC_CONNECTOR_HUB_URL || "").replace(/\/$/, "");
// The decision gate of the same hub (`serve-gate`, a different port from the catalog): a relay that carries the signed-in person's
// own token to it, so the hub decides who is asking. Off until the address is set; the hub's own switches (the keys it verifies with,
// the caller with no identity) stay in the hub's own configuration file.
export const CONNECTOR_HUB_GATE_URL = (process.env.HYDRA_UMC_CONNECTOR_HUB_GATE_URL || "").replace(/\/$/, "");
// The semantic planner (`serve`): STUDIO reads and edits through this server the one switch that relaxes the identity of the approval of a
// plan. A relay that carries the signed-in person's own token to it. Off until the address is set.
export const SEMANTIC_PLANNER_URL = (process.env.HYDRA_UMC_SEMANTIC_PLANNER_URL || "").replace(/\/$/, "");
// The HIL bridge (`serve`): STUDIO and SUITE read and edit through this server the switch that makes a real command need a pass verdict of the twin.
// A relay that carries the signed-in person's own token to it. Off until the address is set.
export const HIL_BRIDGE_URL = (process.env.HYDRA_UMC_HIL_BRIDGE_URL || "").replace(/\/$/, "");
// The ROS 2 bridge (its settings route, opened with --settings-port): STUDIO and SUITE read and edit through this server the requirement of ROS 2 security.
// A relay that carries the signed-in person's own token to it. Off until the address is set.
export const ROS2_BRIDGE_URL = (process.env.HYDRA_UMC_ROS2_BRIDGE_URL || "").replace(/\/$/, "");
// The safety zones service (its HTTP API, e.g. http://127.0.0.1:PORT, started with --tool-arms): the panels read through this server the arm state of the URTC tools.
// A relay that carries the signed-in person's own token to it. Off (503) until the address is set.
export const SAFETY_ZONES_URL = (process.env.HYDRA_UMC_SAFETY_ZONES_URL || "").replace(/\/$/, "");
// The URTC tool changer service (its HTTP API, e.g. http://127.0.0.1:PORT): the reset of the arm state of a tool changer (POST /api/tool-arms/reset) is forwarded to its
// POST /atc/reset with the signed-in administrator's own token. Off (503) until the address is set, and the route itself stays off until its switch (atc.resetEnabled) is on.
export const ATC_URL = (process.env.HYDRA_UMC_ATC_URL || "").replace(/\/$/, "");
// The push route of the twin (its own WebSocket listener, e.g. ws://127.0.0.1:8112/twin/ws): `/api/twin/ws` of this server opens it with the signed-in person's own token
// (a browser cannot send the header the twin asks for) and passes on what the twin pushes. Off (the route says the twin is not configured) until the address is set.
export const TWIN_WS_URL = (process.env.HYDRA_UMC_TWIN_WS_URL || "").trim();
export const CONNECTOR_HUB_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.HYDRA_UMC_CONNECTOR_HUB_TIMEOUT_MS) || 4000, 250),
  10000,
);
// A real flash cycle (page-by-page transfer + verify) genuinely takes
// longer than a version query - bounded separately and far more generously,
// but still bounded: an unresponsive board must eventually surface as a
// real, reported failure, never hang this request forever.
export const SPI_BRIDGE_FLASH_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.HYDRA_UMC_SPI_BRIDGE_FLASH_TIMEOUT_MS) || 120000, 5000),
  600000,
);

// The search of the documentation (HYDRA-UMC-DOCS-QA, src/routes/docsRoutes.ts). Same reasoning as VOICE_UI_URL: no URL, no route (503). The service takes the identity of
// this server (a signed token) when the identity is on, or the bearer token of its own given here; the browser never sees either.
export const DOCS_QA_URL = (process.env.HYDRA_UMC_DOCS_QA_URL || "").replace(/\/$/, "");
export const DOCS_QA_TOKEN = process.env.HYDRA_UMC_DOCS_QA_TOKEN || "";
export const DOCS_QA_TIMEOUT_MS = Math.min(
  Math.max(Number(process.env.HYDRA_UMC_DOCS_QA_TIMEOUT_MS) || 4000, 250),
  10000,
);

export const VOICE_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function validateVoiceTurnPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "voice turn must be a JSON object";
  }
  const candidate = payload as Record<string, unknown>;
  if (candidate.type !== "voice_turn") return "type must be voice_turn";
  if (typeof candidate.requestId !== "string" || !VOICE_REQUEST_ID.test(candidate.requestId)) {
    return "requestId must contain 1-64 letters, digits, _ or -";
  }
  if (typeof candidate.transcript !== "string" || !candidate.transcript.trim() || candidate.transcript.length > 500) {
    return "transcript must contain 1-500 characters";
  }
  if (typeof candidate.locale !== "string" || candidate.locale.length < 2 || candidate.locale.length > 35) {
    return "locale must contain 2-35 characters";
  }
  return null;
}

export function isAssistantReplyForRequest(payload: unknown, requestId: string): payload is Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const candidate = payload as Record<string, unknown>;
  return candidate.type === "assistant_reply" &&
    candidate.requestId === requestId &&
    typeof candidate.text === "string" && candidate.text.length > 0 && candidate.text.length <= 600 &&
    typeof candidate.level === "string" &&
    typeof candidate.speak === "boolean" &&
    typeof candidate.requiresConfirmation === "boolean";
}
