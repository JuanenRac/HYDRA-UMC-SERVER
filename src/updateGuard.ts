// =============================================================================
// HYDRA-UMC-SERVER - src/updateGuard.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The extra proof asked before the programs of the device are updated or put back from Studio (apply, take up and go back, in /api/admin/self-update and
// /api/admin/fleet-update): a RECENT sign-in of the same account with its password and, when asked, with its second factor. A session that was left open on a
// screen is not enough. There is no new route: the proof is a sign-in through POST /api/login (which already checks the password and the one-time code), and
// the server only remembers, in memory, when each account last signed in and whether a second-factor code was part of it. A restart forgets it, which only
// means the next update asks again.
//
// Settings, in the `maintenance` block of the server configuration (the same switch family as `maintenance.enabled`): `requireReauth` (true by default),
// `requireTotp` (true by default; the account must have the second factor turned on and have used it in the recent sign-in) and `reauthSeconds` (300 by
// default, 30 to 3600).
import type { MaintenanceFile } from "./securityConfig";

export const GUARD_DEFAULT_SECONDS = 300;
export const GUARD_MIN_SECONDS = 30;
export const GUARD_MAX_SECONDS = 3600;
/** The ledger never holds more accounts than this: the oldest sign-ins are dropped first. */
const LEDGER_LIMIT = 500;

export interface UpdateGuardSettings {
  /** Ask for a sign-in made within `seconds` before applying. */
  requireReauth: boolean;
  /** Ask that the recent sign-in included a second-factor code, so the account must have the second factor on. */
  requireTotp: boolean;
  seconds: number;
}

export function updateGuardSettings(file: MaintenanceFile | undefined): UpdateGuardSettings {
  const seconds = typeof file?.reauthSeconds === "number" && Number.isFinite(file.reauthSeconds) ? Math.floor(file.reauthSeconds) : GUARD_DEFAULT_SECONDS;
  return {
    requireReauth: file?.requireReauth !== false,
    requireTotp: file?.requireTotp !== false,
    seconds: Math.min(GUARD_MAX_SECONDS, Math.max(GUARD_MIN_SECONDS, seconds)),
  };
}

/** When each account last signed in with its password, and whether the sign-in carried a second-factor code. */
export class SignInLedger {
  readonly #seen = new Map<string, { at: number; secondFactor: boolean }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  record(accountId: string, secondFactor: boolean): void {
    this.#seen.delete(accountId);
    this.#seen.set(accountId, { at: this.#now(), secondFactor });
    while (this.#seen.size > LEDGER_LIMIT) {
      const oldest = this.#seen.keys().next().value;
      if (oldest === undefined) break;
      this.#seen.delete(oldest);
    }
  }

  /** The last sign-in of the account if it is not older than `seconds`, else null. */
  recent(accountId: string, seconds: number): { secondFactor: boolean } | null {
    const entry = this.#seen.get(accountId);
    if (!entry || this.#now() - entry.at > seconds * 1000) return null;
    return { secondFactor: entry.secondFactor };
  }

  forget(accountId: string): void {
    this.#seen.delete(accountId);
  }
}

const shared = new SignInLedger();
/** The ledger the sign-in route writes and the guard reads. */
export const signInLedger = (): SignInLedger => shared;

export type GuardCode = "REAUTH_REQUIRED" | "SECOND_FACTOR_REQUIRED" | "SECOND_FACTOR_NOT_SET_UP";
export interface GuardRefusal { status: 403; code: GuardCode; error: string }

/** What stops an update right now (null: nothing, the request may go on). */
export function guardRefusal(settings: UpdateGuardSettings, ledger: SignInLedger, accountId: string, secondFactorOn: boolean): GuardRefusal | null {
  if (!settings.requireReauth && !settings.requireTotp) return null;
  if (settings.requireTotp && !secondFactorOn) {
    return { status: 403, code: "SECOND_FACTOR_NOT_SET_UP", error: "Updating needs the second factor of the account: turn it on first (Studio, account security)" };
  }
  const seen = ledger.recent(accountId, settings.seconds);
  if (!seen) return { status: 403, code: "REAUTH_REQUIRED", error: `Sign in again with the password${settings.requireTotp ? " and a one-time code" : ""} before updating` };
  if (settings.requireTotp && !seen.secondFactor) return { status: 403, code: "SECOND_FACTOR_REQUIRED", error: "Sign in again with a one-time code before updating" };
  return null;
}

/** What stops turning on the flash with a signed update manifest right now (null: nothing). Unlike an update, the proof is always asked: a flash vouched for by a
 * manifest skips the signed-flash check of the image, so `maintenance.requireReauth` / `requireTotp` do not lower it (`reauthSeconds` still sets how recent). */
export function manifestFlashRefusal(settings: UpdateGuardSettings, ledger: SignInLedger, accountId: string, secondFactorOn: boolean): GuardRefusal | null {
  const refusal = guardRefusal({ ...settings, requireReauth: true, requireTotp: true }, ledger, accountId, secondFactorOn);
  return refusal && { ...refusal, error: "Turning on the flash with a signed update manifest needs a sign-in made just now with the password and a one-time code" };
}

type Middleware = (req: any, res: any, next: any) => unknown;

export interface UpdateGuardDeps {
  settings: () => UpdateGuardSettings;
  ledger?: () => SignInLedger;
  /** The id of the account of a request (the same one the sign-in records). */
  accountOf: (req: any) => string;
  /** Whether that account has the second factor on. */
  secondFactorOn: (accountId: string) => boolean;
  /** Called with each refusal (the audit log of the routes). */
  refused?: (req: any, refusal: GuardRefusal) => void;
}

/** The middleware that goes before applying, taking up or going back. It answers 403 with a `code` Studio turns into the question to ask. */
export function updateGuard(deps: UpdateGuardDeps): Middleware {
  return (req, res, next) => {
    const accountId = deps.accountOf(req);
    const refusal = guardRefusal(deps.settings(), (deps.ledger ?? signInLedger)(), accountId, deps.secondFactorOn(accountId));
    if (!refusal) return next();
    deps.refused?.(req, refusal);
    return res.status(refusal.status).json({ error: refusal.error, code: refusal.code });
  };
}
