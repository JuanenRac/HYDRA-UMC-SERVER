// =============================================================================
// HYDRA-UMC-SERVER - src/updateBundle.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// Receiving an update bundle uploaded from Studio (/api/admin/update-bundle). This server only stores the bytes in its own data folder, within a size limit and
// with room left on the disk, and never opens them: the root helper of the device (HYDRA-UMC-OS tools/bundle_helper.py) takes the file, checks its signature
// and every hash, and installs it only when asked a second time. So nothing the server could be tricked into changes what the helper accepts.
//
// Settings, `bundleUpload` in the server configuration (file only): `enabled` (false by default: the routes answer 404), `maxMb` (512, 1 to 2048) and
// `minFreeMb` (1024: what must stay free on the disk after the file and the copy the helper makes of it).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { FLEET_UPLOAD_NAME } from "./fleetUpdate";

export interface BundleUploadFile {
  enabled?: unknown;
  maxMb?: unknown;
  minFreeMb?: unknown;
}

export interface BundleUploadSettings { enabled: boolean; maxBytes: number; minFreeBytes: number }

const MB = 1024 * 1024;

export function bundleUploadSettings(file: BundleUploadFile | undefined): BundleUploadSettings {
  const whole = (value: unknown, fallback: number, low: number, high: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(high, Math.max(low, Math.floor(value))) : fallback;
  return { enabled: file?.enabled === true, maxBytes: whole(file?.maxMb, 512, 1, 2048) * MB, minFreeBytes: whole(file?.minFreeMb, 1024, 100, 100_000) * MB };
}

export class BundleUploadError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "BundleUploadError";
  }
}

/** The free bytes of the disk of a folder, or null when the system does not tell. */
export function freeBytes(folder: string): number | null {
  try {
    const stats = fs.statfsSync(folder);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

export interface ReceiveOptions {
  /** The folder of the progress file of the fleet update, shared with the helper. */
  folder: string;
  settings: BundleUploadSettings;
  /** The length the client announced, when it did. */
  announced?: number;
  free?: (folder: string) => number | null;
}

const tooLarge = (max: number) => new BundleUploadError(413, "bundle_too_large", `The package is larger than the ${Math.floor(max / MB)} MB this server accepts`);
const noRoom = () => new BundleUploadError(507, "bundle_low_disk", "There is not enough free disk for the package");

/**
 * Writes the body of the request to {@link FLEET_UPLOAD_NAME} in the shared folder, whole or not at all. The file is written under a new name that did not exist
 * (so a link left there is never followed) and renamed when it is complete. Returns the number of bytes.
 */
export async function receiveBundle(body: Readable, options: ReceiveOptions): Promise<number> {
  const { folder, settings } = options;
  fs.mkdirSync(folder, { recursive: true, mode: 0o770 });
  const announced = options.announced;
  if (announced !== undefined && announced > settings.maxBytes) throw tooLarge(settings.maxBytes);
  const free = (options.free ?? freeBytes)(folder);
  // twice the file: this copy and the one the helper keeps while it opens it
  const room = free === null ? null : free - settings.minFreeBytes;
  if (room !== null && room < 2 * (announced ?? 0)) throw noRoom();
  const target = path.join(folder, FLEET_UPLOAD_NAME);
  const partial = `${target}.${crypto.randomBytes(8).toString("hex")}.part`;
  const handle = await fs.promises.open(partial, "wx", 0o640);
  let size = 0;
  try {
    try {
      // the stream is not destroyed when the loop is left early: the answer must still reach the client
      for await (const chunk of body.iterator({ destroyOnReturn: false })) {
        const piece = chunk as Buffer;
        size += piece.length;
        if (size > settings.maxBytes) throw tooLarge(settings.maxBytes);
        if (room !== null && 2 * size > room) throw noRoom();
        await handle.write(piece);
      }
    } finally {
      await handle.close();
    }
    if (size === 0) throw new BundleUploadError(400, "bundle_missing", "The request carries no file");
    if (announced !== undefined && size !== announced) throw new BundleUploadError(400, "bundle_missing", "The upload was cut short");
    fs.rmSync(target, { force: true });
    fs.renameSync(partial, target);
    return size;
  } finally {
    fs.rmSync(partial, { force: true });
  }
}

/** Takes away a file the helper did not take (it is not there, or it is switched off), so that it cannot be looked at later by surprise. */
export function discardBundle(folder: string): void {
  fs.rmSync(path.join(folder, FLEET_UPLOAD_NAME), { force: true });
}
