// =============================================================================
// HYDRA-UMC-SERVER - A firmware flash that is vouched for by a signed UpdateManifest
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// `POST /api/hardware/canota/flash` may carry the UpdateManifest of the image in the header `X-Hydra-Update-Manifest` (the manifest as JSON, base64 encoded).
// This module decides whether that manifest lets the flash go on, and says which `target` and `min_bootloader` go to the flashing service. It is closed
// on every doubt: the switch is off, the header cannot be read, no usable list of trusted keys, a signature that is missing or does not pass
// (src/manifestSigning.ts, always with the asymmetric signature required, whatever production.requireAsymmetricSignature says), a manifest that does not name
// its target and its minimum bootloader, an image whose SHA-256 is not the one of the manifest, or a target or minimum bootloader that the caller also
// asked for and that differ from the signed ones. Only the manifest says what the image is for; the flashing service then refuses a board that is not the
// target and a bootloader that is older than the minimum before it sends a byte.
import { createHash } from "node:crypto";
import { verifyManifest, type TrustedManifestKey } from "./manifestSigning";

export const MANIFEST_FLASH_HEADER = "x-hydra-update-manifest";
/** A manifest is a few hundred bytes; anything larger than this is not one. */
export const MANIFEST_HEADER_MAX = 16384;

export type ManifestFlashCode =
  | "manifest-flash-disabled" | "manifest-malformed" | "manifest-keys-unavailable" | "manifest-rejected" | "manifest-incomplete"
  | "manifest-image-mismatch" | "manifest-target-mismatch" | "manifest-bootloader-mismatch";

export type ManifestFlashDecision =
  | { ok: true; target: string; min_bootloader: string }
  | { ok: false; status: number; code: ManifestFlashCode; error: string; reason?: string };

export interface ManifestFlashInput {
  /** The raw value of the header (a repeated header arrives as an array and is refused). */
  header: unknown;
  image: Buffer;
  /** The query of the request: a `target` or `min_bootloader` in it must agree with the manifest. */
  query: Record<string, unknown>;
  enabled: boolean;
  keys: { keys: TrustedManifestKey[] } | { error: string };
  now: number;
}

const TARGET = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(\.\d{1,5})?$/;
const HEX64 = /^[A-Fa-f0-9]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const refuse = (status: number, code: ManifestFlashCode, error: string, reason?: string): ManifestFlashDecision => ({ ok: false, status, code, error, ...(reason === undefined ? {} : { reason }) });

export function decideManifestFlash(input: ManifestFlashInput): ManifestFlashDecision {
  if (!input.enabled) return refuse(403, "manifest-flash-disabled", "a flash that carries an update manifest is not offered (updateManifest.flashEnabled is off)");
  const header = input.header;
  if (typeof header !== "string" || header.length === 0 || header.length > MANIFEST_HEADER_MAX || header.length % 4 !== 0 || !BASE64.test(header)) {
    return refuse(400, "manifest-malformed", "the update manifest header must be one base64 text of a JSON object");
  }
  let manifest: unknown;
  try { manifest = JSON.parse(Buffer.from(header, "base64").toString("utf8")); } catch { return refuse(400, "manifest-malformed", "the update manifest is not valid JSON"); }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return refuse(400, "manifest-malformed", "the update manifest must be a JSON object");
  if ("error" in input.keys) return refuse(503, "manifest-keys-unavailable", input.keys.error);
  const verdict = verifyManifest(manifest, input.keys.keys, input.now, true);
  if (!verdict.accepted) return refuse(403, "manifest-rejected", "the update manifest does not pass the signature rule", verdict.code);
  const body = manifest as Record<string, unknown>;
  const { target, min_bootloader: minBootloader, sha256 } = body;
  if (typeof target !== "string" || !TARGET.test(target) || typeof minBootloader !== "string" || !VERSION.test(minBootloader)) {
    return refuse(403, "manifest-incomplete", "the signed manifest must name the target board and the minimum bootloader");
  }
  if (typeof sha256 !== "string" || !HEX64.test(sha256) || createHash("sha256").update(input.image).digest("hex") !== sha256.toLowerCase()) {
    return refuse(403, "manifest-image-mismatch", "the image is not the one the signed manifest describes");
  }
  if (input.query.target !== undefined && input.query.target !== target) return refuse(400, "manifest-target-mismatch", "target differs from the one of the signed manifest");
  if (input.query.min_bootloader !== undefined && input.query.min_bootloader !== minBootloader) return refuse(400, "manifest-bootloader-mismatch", "min_bootloader differs from the one of the signed manifest");
  return { ok: true, target, min_bootloader: minBootloader };
}
