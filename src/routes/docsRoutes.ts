// =============================================================================
// HYDRA-UMC-SERVER - src/routes/docsRoutes.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The search of the documentation of the installation (HYDRA-UMC-DOCS-QA), relayed for the Studio and the other clients:
//
//   GET /api/docs/search?q=...&top_k=...   any signed-in account: the sections of the documentation that match the question, with their citation
//
// A read only: it changes nothing and never moves a machine. The service is reached with the identity of this server (the signed token of the person when the account is an
// administrator or an operator, the token of the server itself otherwise) or with the bearer token of its own, and a client never sees either. Without HYDRA_UMC_DOCS_QA_URL
// the route answers 503. The answer is rebuilt into the closed shape of the contract (src/docsSearch.ts) and is never cached by the browser.
import express from "express";
import { apiRateLimiter } from "../auth";
import { realSettings, remoteAccessAllowed } from "../serverPolicy";
import { DOCS_QA_TIMEOUT_MS, DOCS_QA_TOKEN, DOCS_QA_URL } from "../upstreamConfig";
import { identityHeader, personHeader } from "../serviceIdentity";
import { parseDocsQuery, shapeDocsAnswer } from "../docsSearch";

type Middleware = (req: any, res: any, next: any) => unknown;

export interface DocsRouteDeps {
  authenticate: Middleware;
  getSettings: () => any;
  /** Where the service listens, its own token and how long to wait; the environment when absent (HYDRA_UMC_DOCS_QA_URL, ..._TOKEN, ..._TIMEOUT_MS). */
  upstream?: { url: string; token: string; timeoutMs: number };
  /** The rate limit of the route; the one of the other reads when absent. */
  limiter?: Middleware;
}

export function registerDocsRoutes(app: express.Express, deps: DocsRouteDeps): void {
  const { authenticate, getSettings } = deps;
  const upstream = deps.upstream ?? { url: DOCS_QA_URL, token: DOCS_QA_TOKEN, timeoutMs: DOCS_QA_TIMEOUT_MS };
  const limiter: Middleware = deps.limiter ?? (apiRateLimiter as unknown as Middleware);

  app.get("/api/docs/search", limiter, authenticate, async (req, res) => {
    // the same per-client gate as the voice relay: a client the administrator closed (Configuration, Remote Access) gets the answer of a route that is not there
    if (!remoteAccessAllowed(realSettings(getSettings()), req.headers["x-hydra-client"] as string | undefined)) {
      return res.status(404).end();
    }
    const asked = parseDocsQuery(req.query);
    if ("error" in asked) return res.status(400).json({ error: asked.error });
    if (!upstream.url) return res.status(503).json({ error: "HYDRA-UMC-DOCS-QA is not configured on this Server" });

    const person = personHeader((req as any).user);
    const credential = upstream.token ? { authorization: `Bearer ${upstream.token}` } : person.authorization ? person : identityHeader("viewer");
    try {
      const url = `${upstream.url}/query?${new URLSearchParams({ q: asked.q, top_k: String(asked.topK), extractive: "1" }).toString()}`;
      const answer = await fetch(url, { method: "GET", headers: { accept: "application/json", ...credential }, signal: AbortSignal.timeout(upstream.timeoutMs) });
      const body = await answer.json().catch(() => null);
      if (!answer.ok) {
        console.warn(`[DOCS] service rejected the question status=${answer.status}`);
        return res.status(502).json({ error: "HYDRA-UMC-DOCS-QA rejected the question" });
      }
      const shaped = shapeDocsAnswer(body, asked);
      if (!shaped) {
        console.error("[DOCS] service contract failure");
        return res.status(502).json({ error: "HYDRA-UMC-DOCS-QA returned an invalid answer" });
      }
      // the question can name a machine or a person: only the number of sections reaches the log
      console.log(`[DOCS] answerable=${shaped.answerable} sections=${shaped.results.length}`);
      res.set("Cache-Control", "no-store");
      res.json(shaped);
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      console.error(`[DOCS] service unavailable reason=${timedOut ? "timeout" : "connection"}`);
      res.status(503).json({ error: timedOut ? "HYDRA-UMC-DOCS-QA timed out" : "HYDRA-UMC-DOCS-QA is unavailable" });
    }
  });
}
