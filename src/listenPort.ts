// =============================================================================
// HYDRA-UMC SERVER - src/listenPort.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
//
// The listen port of this service. Three services of the same machine used to
// read the one variable PORT, so a shared EnvironmentFile (or an `export
// PORT=3000`) silently moved one of them onto another service's port. Each
// service has a variable of its own, which wins; PORT is only a last resort
// and says so on the console.
// =============================================================================

import { plainWhole } from "./plainNumber.js";

export type ListenPortSource = "specific" | "PORT" | "config" | "default";

export interface ResolvedListenPort {
  port: number;
  source: ListenPortSource;
  warning?: string;
}

export const SERVER_PORT_VARIABLE = "HYDRA_UMC_SERVER_PORT";

function parseListenPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = plainWhole(raw);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : undefined;
}

export const DEV_BIND_VARIABLE = "HYDRA_UMC_DEV_BIND";

export interface ResolvedListenAddress {
  address: "0.0.0.0" | "127.0.0.1";
  notice?: string;
}

// Outside production the server may run with the development secret of the source, so it answers only this machine
// unless the operator asks for every interface. In production the address is what it always was.
export function resolveListenAddress(env: Record<string, string | undefined>, nodeEnv: string): ResolvedListenAddress {
  if (nodeEnv === "production") return { address: "0.0.0.0" };
  const asked = (env[DEV_BIND_VARIABLE] ?? "").trim().toLowerCase();
  if (asked === "all") return { address: "0.0.0.0", notice: `${DEV_BIND_VARIABLE}=all: a development server (NODE_ENV is not production) is reachable from the network.` };
  const unknown = asked !== "" && asked !== "loopback" ? ` (${DEV_BIND_VARIABLE} takes loopback or all)` : "";
  return { address: "127.0.0.1", notice: `NODE_ENV is not production: listening on 127.0.0.1 only${unknown}. Set ${DEV_BIND_VARIABLE}=all to accept other machines.` };
}

export const REQUIRE_TLS_VARIABLE = "HYDRA_UMC_REQUIRE_TLS";

/** What there is to say about serving plain HTTP to other machines in production: nothing, a warning, or (with HYDRA_UMC_REQUIRE_TLS=1) a reason not to start. */
export function plainHttpProblem(env: Record<string, string | undefined>, nodeEnv: string, tlsEnabled: boolean): { warning?: string; refuse?: string } {
  if (tlsEnabled || resolveListenAddress(env, nodeEnv).address === "127.0.0.1") return {};
  if ((env[REQUIRE_TLS_VARIABLE] ?? "").trim() === "1") return { refuse: `${REQUIRE_TLS_VARIABLE}=1 and TLS is off: this server does not serve passwords and tokens in clear text to the network. Turn TLS on, or unset ${REQUIRE_TLS_VARIABLE}.` };
  if (nodeEnv !== "production") return {};
  return { warning: `[SECURITY WARNING] TLS is off: passwords and session tokens cross the network in clear text. Turn TLS on in Server Admin (set ${REQUIRE_TLS_VARIABLE}=1 to refuse to start without it), and never expose this port to the Internet.` };
}

export function resolveListenPort(
  env: Record<string, string | undefined>,
  configPort: number | undefined,
  fallback = 3000,
): ResolvedListenPort {
  const specific = parseListenPort(env[SERVER_PORT_VARIABLE]);
  if (specific !== undefined) return { port: specific, source: "specific" };
  const shared = parseListenPort(env.PORT);
  if (shared !== undefined) {
    return {
      port: shared,
      source: "PORT",
      warning: `${SERVER_PORT_VARIABLE} is not set: using the shared PORT=${shared}. Set ${SERVER_PORT_VARIABLE} so another service of this machine cannot move this one.`,
    };
  }
  if (Number.isInteger(configPort) && (configPort as number) > 0) return { port: configPort as number, source: "config" };
  return { port: fallback, source: "default" };
}
