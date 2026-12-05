// =============================================================================
// HYDRA-UMC-SERVER - src/routes/toolTurnRoutes.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// POST /api/assistant/tool-turn: one turn of a language model with its checked tools (src/toolLoop.ts). For an operator or an administrator;
// off by default (HYDRA_UMC_TOOL_LOOP_CONFIG): while it is off a signed-in client gets 404.
import type express from "express";
import { loadToolLoopConfig, runToolTurn, ToolLoopError, MAX_TEXT, type ConfigState, type TurnDeps } from "../toolLoop";
import { upstreamHeaders } from "../upstreamAuth";

type Middleware = (req: any, res: any, next: any) => unknown;

export interface ToolTurnRouteDeps {
  authenticate: Middleware;
  requireOperator: Middleware;
  readers: TurnDeps["readers"];
  audit?: { record(entry: { type: string; outcome: "ok" | "refused"; userId?: unknown; username?: string; ip?: string; detail?: Record<string, unknown> }): void };
  rateLimiter?: Middleware;
  config?: () => ConfigState;
  fetcher?: typeof fetch;
}

export function registerToolTurnRoutes(app: express.Express, deps: ToolTurnRouteDeps): void {
  const { authenticate, requireOperator } = deps;
  const config = deps.config ?? (() => loadToolLoopConfig());
  const gate: Middleware = (_req, res, next) => {
    if (config().state === "off") {
      res.status(404).end();
      return;
    }
    next();
  };
  const limiter: Middleware = deps.rateLimiter ?? ((_req, _res, next) => (next as () => unknown)());
  app.post("/api/assistant/tool-turn", limiter, authenticate, gate, requireOperator, async (req: any, res: any) => {
    const body = req.body as { text?: unknown; locale?: unknown } | undefined;
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    const locale = body?.locale === undefined ? "en" : body.locale;
    if (!text || text.length > MAX_TEXT || typeof locale !== "string" || locale.length < 2 || locale.length > 35) {
      return res.status(400).json({ error: `text must contain 1-${MAX_TEXT} characters and locale 2-35`, code: "invalid-tool-turn" });
    }
    const current = config();
    if (current.state !== "on") return res.status(503).json({ error: "the configuration of the tool loop cannot be used", code: "tool-loop-unusable" });
    try {
      const result = await runToolTurn(current.config, {
        readers: deps.readers,
        checkHeaders: () => upstreamHeaders("cognitive-node", process.env, undefined, "operator"),
        fetcher: deps.fetcher,
        audit: (call) => {
          try {
            deps.audit?.record({ type: "assistant-tool-call", outcome: call.status === "executed" ? "ok" : "refused", userId: req.user?.id, username: req.user?.username, ip: req.ip, detail: { tool: call.tool, status: call.status, reason: call.reason } });
          } catch { /* an audit that cannot be written does not change what was decided */ }
        },
      }, text, locale);
      res.setHeader("Cache-Control", "no-store");
      res.json(result);
    } catch (error) {
      if (!(error instanceof ToolLoopError)) console.error("[TOOL-LOOP] the turn failed", error);
      return res.status(502).json({ error: error instanceof ToolLoopError ? error.message : "the turn could not be completed", code: "tool-loop-upstream" });
    }
  });
}
