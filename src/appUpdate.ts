// =============================================================================
// HYDRA-UMC-SERVER - src/appUpdate.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The Android apps this server hands to the phones (/api/app-updates), with no GitHub. An APK arrives two ways: an administrator uploads it in Studio (kept in the
// data folder of the server), or it travels inside a signed update bundle and the root helper of the device (HYDRA-UMC-OS) leaves it in a folder of root that the
// server only reads. For each app the one with the higher versionCode is offered.
//
// The phone app and the watch app have the same package; the manifest of the watch one requires the watch feature. The server reads that from the file, never from
// what the caller says. What it refuses: another package, an APK without a signature block, a signing certificate that is not allowed (`signerSha256`), and, on an
// upload, a certificate that differs from the one of the app already held or a versionCode that is not higher. Nothing of this replaces the checks of the app
// (same certificate as the installed one, higher versionCode, SHA-256) or the one of Android when it installs.
//
// Settings, `appUpdates` in the server configuration (file only): `enabled` (false by default: the routes answer 404), `maxMb` (200, 1 to 1024), `minFreeMb`
// (500: what must stay free on the disk), `signerSha256` (the SHA-256 of the accepted signing certificates; not written: only the one of the HYDRA-UMC releases;
// an empty list: any signed APK, and a later one must keep the certificate) and `bundleDir` (where the root helper leaves the apps of a bundle, /var/lib/hydra-umc-apps).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { ApkError, readApk } from "./apkInfo";
import { freeBytes } from "./updateBundle";

export const APP_IDS = ["phone", "watch"] as const;
export type AppId = (typeof APP_IDS)[number];
export const APP_PACKAGE = "com.hydraumc.control";
export const APP_BUNDLE_DIR = "/var/lib/hydra-umc-apps";
/** The signing certificate of the published phone and watch apps: public, it is inside every APK. */
export const RELEASE_APP_SIGNER_SHA256 = "f9672bb1b16041f80e7d67b60042e25581442450735797e5f9a14420682bd589";
const MB = 1024 * 1024;

export const isAppId = (value: unknown): value is AppId => APP_IDS.includes(value as AppId);

export interface AppUpdatesFile {
  enabled?: unknown;
  maxMb?: unknown;
  minFreeMb?: unknown;
  signerSha256?: unknown;
  bundleDir?: unknown;
}

export interface AppUpdateSettings {
  enabled: boolean;
  maxBytes: number;
  minFreeBytes: number;
  /** Whether only some certificates are accepted: an APK signed with any other is refused. */
  signerPinned: boolean;
  signers: string[];
  bundleDir: string;
}

export function appUpdateSettings(file: AppUpdatesFile | undefined): AppUpdateSettings {
  const whole = (value: unknown, fallback: number, low: number, high: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(high, Math.max(low, Math.floor(value))) : fallback;
  const listed = file?.signerSha256 === undefined ? [RELEASE_APP_SIGNER_SHA256] : file.signerSha256;
  // a list that is there but cannot be read accepts nothing, rather than everything
  const signerPinned = !(Array.isArray(listed) && listed.length === 0);
  const signers = (Array.isArray(listed) ? listed : [listed]).map((v) => (typeof v === "string" ? v.replace(/[:\s]/g, "").toLowerCase() : "")).filter((v) => /^[0-9a-f]{64}$/.test(v));
  return {
    enabled: file?.enabled === true,
    maxBytes: whole(file?.maxMb, 200, 1, 1024) * MB,
    minFreeBytes: whole(file?.minFreeMb, 500, 50, 100_000) * MB,
    signerPinned,
    signers,
    bundleDir: typeof file?.bundleDir === "string" && file.bundleDir ? file.bundleDir : APP_BUNDLE_DIR,
  };
}

export interface AppPackage {
  app: AppId;
  packageName: string;
  versionName: string;
  versionCode: number;
  size: number;
  sha256: string;
  signerSha256: string[];
  source: "upload" | "bundle";
  addedAt: string;
}

export class AppUpdateError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "AppUpdateError";
  }
}

function sha256Of(file: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(MB);
    for (let read = fs.readSync(fd, buffer); read > 0; read = fs.readSync(fd, buffer)) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export interface AppUpdatesDeps {
  settings: () => AppUpdateSettings;
  /** The folder of the uploaded apps, in the data folder of the server. */
  folder: () => string;
  free?: (folder: string) => number | null;
}

export class AppUpdates {
  private readonly deps: AppUpdatesDeps;
  /** What was read of a file, as long as it has the same size and time. */
  private readonly seen = new Map<string, { key: string; found: AppPackage | null }>();
  private receiving = false;

  constructor(deps: AppUpdatesDeps) {
    this.deps = deps;
  }

  settings(): AppUpdateSettings {
    return this.deps.settings();
  }

  /** The file as an offer for `app`, or null when it is not there or is not an APK this server may offer. */
  private describe(file: string, app: AppId, source: AppPackage["source"]): AppPackage | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return null;
    }
    const settings = this.deps.settings();
    if (!stat.isFile() || stat.size > settings.maxBytes) return null;
    const key = `${stat.size}:${stat.mtimeMs}`;
    let kept = this.seen.get(file);
    if (!kept || kept.key !== key) {
      let found: AppPackage | null = null;
      try {
        const info = readApk(file);
        if (info.packageName === APP_PACKAGE && info.watch === (app === "watch")) {
          found = { app, packageName: info.packageName, versionName: info.versionName, versionCode: info.versionCode, size: stat.size, sha256: sha256Of(file), signerSha256: info.signerSha256, source, addedAt: stat.mtime.toISOString() };
        }
      } catch {
        found = null;
      }
      kept = { key, found };
      this.seen.set(file, kept);
    }
    // the list of accepted certificates is read each time: taking one out of it stops the offer at once
    if (!kept.found || (settings.signerPinned && !kept.found.signerSha256.every((s) => settings.signers.includes(s)))) return null;
    return kept.found;
  }

  private uploaded(app: AppId): string {
    return path.join(this.deps.folder(), `${app}.apk`);
  }

  /** The offer of one app: of the uploaded file and the one of a bundle, the higher versionCode. */
  offer(app: AppId): { file: string; package: AppPackage } | null {
    const candidates = [
      { file: this.uploaded(app), source: "upload" as const },
      { file: path.join(this.deps.settings().bundleDir, `${app}.apk`), source: "bundle" as const },
    ];
    let best: { file: string; package: AppPackage } | null = null;
    for (const candidate of candidates) {
      const found = this.describe(candidate.file, app, candidate.source);
      if (found && (!best || found.versionCode > best.package.versionCode)) best = { file: candidate.file, package: found };
    }
    return best;
  }

  list(): AppPackage[] {
    return APP_IDS.flatMap((app) => this.offer(app)?.package ?? []);
  }

  /**
   * Keeps the APK in the body of a request, whole or not at all, after reading it. Returns what it is. The file is written under a new name that did not exist and
   * renamed only when every check passed.
   */
  async receive(body: Readable, announced?: number): Promise<AppPackage> {
    if (this.receiving) throw new AppUpdateError(409, "busy", "Another upload is going on");
    this.receiving = true;
    const settings = this.deps.settings();
    const folder = this.deps.folder();
    const partial = path.join(folder, `upload.${crypto.randomBytes(8).toString("hex")}.part`);
    const tooLarge = () => new AppUpdateError(413, "app_too_large", `The APK is larger than the ${Math.floor(settings.maxBytes / MB)} MB this server accepts`);
    const noRoom = () => new AppUpdateError(507, "app_low_disk", "There is not enough free disk for the APK");
    try {
      fs.mkdirSync(folder, { recursive: true, mode: 0o750 });
      if (announced !== undefined && announced > settings.maxBytes) throw tooLarge();
      const free = (this.deps.free ?? freeBytes)(folder);
      const room = free === null ? null : free - settings.minFreeBytes;
      if (room !== null && room < (announced ?? 0)) throw noRoom();
      const handle = await fs.promises.open(partial, "wx", 0o640);
      let size = 0;
      try {
        // the stream is not destroyed when the loop is left early: the answer must still reach the client
        for await (const chunk of body.iterator({ destroyOnReturn: false })) {
          const piece = chunk as Buffer;
          size += piece.length;
          if (size > settings.maxBytes) throw tooLarge();
          if (room !== null && size > room) throw noRoom();
          await handle.write(piece);
        }
      } finally {
        await handle.close();
      }
      if (size === 0) throw new AppUpdateError(400, "app_missing", "The request carries no file");
      if (announced !== undefined && size !== announced) throw new AppUpdateError(400, "app_missing", "The upload was cut short");
      let info;
      try {
        info = readApk(partial);
      } catch (error) {
        throw new AppUpdateError(422, "app_bad_file", error instanceof ApkError ? error.message : "The file is not a signed APK");
      }
      if (info.packageName !== APP_PACKAGE) throw new AppUpdateError(422, "app_other_package", `The APK is ${info.packageName}, not the HYDRA-UMC app`);
      if (settings.signerPinned && !info.signerSha256.every((s) => settings.signers.includes(s))) throw new AppUpdateError(422, "app_signer_not_allowed", "The APK is signed with a certificate this server does not accept");
      const app: AppId = info.watch ? "watch" : "phone";
      const held = this.offer(app)?.package;
      if (held) {
        // Android would refuse it on every phone that has the app
        if (held.signerSha256.join() !== info.signerSha256.join()) throw new AppUpdateError(422, "app_signer_changed", "The APK is not signed with the certificate of the app this server already holds");
        if (info.versionCode <= held.versionCode) throw new AppUpdateError(409, "app_not_newer", `The server already holds version ${held.versionName} (code ${held.versionCode}), which is not older`);
      }
      const target = this.uploaded(app);
      fs.rmSync(target, { force: true });
      fs.renameSync(partial, target);
      const kept = this.describe(target, app, "upload");
      if (!kept) throw new AppUpdateError(422, "app_bad_file", "The file could not be read back");
      return kept;
    } finally {
      fs.rmSync(partial, { force: true });
      this.receiving = false;
    }
  }

  /** Takes away the uploaded APK of one app. False when there is none (one that came in a bundle stays: it is a file of root). */
  remove(app: AppId): boolean {
    const file = this.uploaded(app);
    if (!fs.existsSync(file)) return false;
    fs.rmSync(file, { force: true });
    this.seen.delete(file);
    return true;
  }
}
