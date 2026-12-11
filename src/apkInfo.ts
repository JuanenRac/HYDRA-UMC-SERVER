// =============================================================================
// HYDRA-UMC-SERVER - src/apkInfo.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// What the server reads of an Android APK: its package, version and whether it is the app of a watch (from the binary AndroidManifest.xml inside the zip), and
// the SHA-256 of the signing certificates named in its signature block (scheme v2 or v3). The signature itself is NOT verified here: Android verifies it when it
// installs, and the app also asks for the certificate of the installed app. The file is treated as hostile: every length is checked and what is read is bounded.
import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

export interface ApkInfo {
  packageName: string;
  versionName: string;
  versionCode: number;
  /** The manifest requires the feature android.hardware.type.watch. */
  watch: boolean;
  /** SHA-256 (hex) of the first certificate of every signer of the v2 and v3 signature blocks, without repeats. */
  signerSha256: string[];
}

export class ApkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApkError";
  }
}

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;
const MAX_SIGNING_BLOCK_BYTES = 16 * 1024 * 1024;
const SIGNING_MAGIC = "APK Sig Block 42";
const SCHEME_IDS = [0x7109871a, 0xf05368c0];

function readAt(fd: number, offset: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  if (offset < 0 || fs.readSync(fd, buffer, 0, length, offset) !== length) throw new ApkError("The file is cut short");
  return buffer;
}

interface Zip { directoryOffset: number; directory: Buffer; entries: number }

function openZip(fd: number, size: number): Zip {
  if (size < 22) throw new ApkError("The file is not an APK");
  const tail = readAt(fd, Math.max(0, size - 65557), Math.min(size, 65557));
  for (let at = tail.length - 22; at >= 0; at--) {
    if (tail.readUInt32LE(at) !== 0x06054b50) continue;
    const entries = tail.readUInt16LE(at + 10);
    const length = tail.readUInt32LE(at + 12);
    const offset = tail.readUInt32LE(at + 16);
    if (length > MAX_DIRECTORY_BYTES || offset + length > size) break;
    return { directoryOffset: offset, directory: readAt(fd, offset, length), entries };
  }
  throw new ApkError("The file is not an APK");
}

/** The bytes of one entry of the zip, found in its directory. */
function entry(fd: number, zip: Zip, wanted: string): Buffer {
  const { directory } = zip;
  let at = 0;
  let found: Buffer | null = null;
  for (let i = 0; i < zip.entries && at + 46 <= directory.length; i++) {
    if (directory.readUInt32LE(at) !== 0x02014b50) throw new ApkError("The list of files of the APK is damaged");
    const method = directory.readUInt16LE(at + 10);
    const packed = directory.readUInt32LE(at + 20);
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    const local = directory.readUInt32LE(at + 42);
    const name = directory.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (name !== wanted) continue;
    // two entries with the same name: different readers would see different manifests
    if (found) throw new ApkError(`${wanted} is there twice`);
    if (packed > MAX_MANIFEST_BYTES) throw new ApkError(`${wanted} is too large`);
    const header = readAt(fd, local, 30);
    if (header.readUInt32LE(0) !== 0x04034b50) throw new ApkError("The list of files of the APK is damaged");
    const data = readAt(fd, local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28), packed);
    if (method === 0) found = data;
    else if (method === 8) {
      try {
        found = zlib.inflateRawSync(data, { maxOutputLength: MAX_MANIFEST_BYTES });
      } catch {
        throw new ApkError(`${wanted} cannot be unpacked`);
      }
    } else throw new ApkError(`${wanted} cannot be unpacked`);
  }
  if (!found) throw new ApkError(`The file has no ${wanted}`);
  return found;
}

// ---- the binary XML of the manifest ---------------------------------------------------------------------------------------------------------------------------
const ATTRIBUTE_NAME = 0x01010003;
const ATTRIBUTE_VERSION_CODE = 0x0101021b;
const ATTRIBUTE_VERSION_NAME = 0x0101021c;
const ATTRIBUTE_REQUIRED = 0x0101028e;

function stringPool(chunk: Buffer): string[] {
  const count = chunk.readUInt32LE(8);
  const utf8 = (chunk.readUInt32LE(16) & 0x100) !== 0;
  const start = chunk.readUInt32LE(20);
  const header = chunk.readUInt16LE(2);
  if (count > 100_000) throw new ApkError("The manifest holds too many texts");
  const strings: string[] = [];
  for (let i = 0; i < count; i++) {
    let at = start + chunk.readUInt32LE(header + 4 * i);
    if (utf8) {
      // two lengths (characters, then bytes), each of one or two bytes
      at += chunk.readUInt8(at) & 0x80 ? 2 : 1;
      let length = chunk.readUInt8(at++);
      if (length & 0x80) length = ((length & 0x7f) << 8) | chunk.readUInt8(at++);
      strings.push(chunk.toString("utf8", at, at + length));
    } else {
      let length = chunk.readUInt16LE(at);
      at += 2;
      if (length & 0x8000) {
        length = ((length & 0x7fff) * 0x10000) + chunk.readUInt16LE(at);
        at += 2;
      }
      strings.push(chunk.toString("utf16le", at, at + 2 * length));
    }
  }
  return strings;
}

export function parseManifest(xml: Buffer): Omit<ApkInfo, "signerSha256"> {
  try {
    if (xml.readUInt16LE(0) !== 0x0003) throw new ApkError("The manifest is not the binary one of a built app");
    let strings: string[] = [];
    let ids: number[] = [];
    let packageName = "";
    let versionName = "";
    let versionCode = 0;
    let watch = false;
    let depth = 0;
    for (let at = xml.readUInt16LE(2); at + 8 <= xml.length; ) {
      const type = xml.readUInt16LE(at);
      const size = xml.readUInt32LE(at + 4);
      if (size < 8 || at + size > xml.length) throw new ApkError("The manifest is damaged");
      const chunk = xml.subarray(at, at + size);
      at += size;
      if (type === 0x0001) strings = stringPool(chunk);
      else if (type === 0x0180) ids = Array.from({ length: (size - 8) / 4 }, (_, i) => chunk.readUInt32LE(8 + 4 * i));
      else if (type === 0x0103) depth--;
      else if (type === 0x0102) {
        depth++;
        const header = chunk.readUInt16LE(2);
        const element = strings[chunk.readUInt32LE(header + 4)];
        const start = header + chunk.readUInt16LE(header + 8);
        const stride = chunk.readUInt16LE(header + 10);
        const count = chunk.readUInt16LE(header + 12);
        const attributes = Array.from({ length: count }, (_, i) => {
          const base = start + i * stride;
          const nameIndex = chunk.readUInt32LE(base + 4);
          const raw = chunk.readInt32LE(base + 8);
          const dataType = chunk.readUInt8(base + 15);
          const data = chunk.readUInt32LE(base + 16);
          return { id: ids[nameIndex] ?? 0, name: strings[nameIndex] ?? "", text: raw >= 0 ? strings[raw] : dataType === 0x03 ? strings[data] : undefined, dataType, data };
        });
        const byId = (id: number) => attributes.find((a) => a.id === id);
        if (element === "manifest" && depth === 1) {
          packageName = attributes.find((a) => a.id === 0 && a.name === "package")?.text ?? "";
          const code = byId(ATTRIBUTE_VERSION_CODE);
          versionCode = code && code.dataType >= 0x10 && code.dataType <= 0x1f ? code.data : 0;
          versionName = byId(ATTRIBUTE_VERSION_NAME)?.text ?? "";
        } else if (element === "uses-feature" && depth === 2 && byId(ATTRIBUTE_NAME)?.text === "android.hardware.type.watch") {
          const required = byId(ATTRIBUTE_REQUIRED);
          watch = !required || required.data !== 0;
        }
      }
    }
    if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageName) || packageName.length > 200) throw new ApkError("The manifest names no package");
    if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > 2_100_000_000) throw new ApkError("The manifest has no versionCode");
    if (!/^[0-9A-Za-z._+-]{1,40}$/.test(versionName)) throw new ApkError("The manifest has no usable versionName");
    return { packageName, versionName, versionCode, watch };
  } catch (error) {
    if (error instanceof ApkError) throw error;
    throw new ApkError("The manifest is damaged");
  }
}

// ---- the signature block ----------------------------------------------------------------------------------------------------------------------------------------
/** The items of a sequence in which each one is preceded by its length (32 bits). */
function prefixed(data: Buffer): Buffer[] {
  const items: Buffer[] = [];
  for (let at = 0; at < data.length; ) {
    if (at + 4 > data.length) throw new ApkError("The signature block is damaged");
    const length = data.readUInt32LE(at);
    if (at + 4 + length > data.length) throw new ApkError("The signature block is damaged");
    items.push(data.subarray(at + 4, at + 4 + length));
    at += 4 + length;
  }
  return items;
}

function signers(fd: number, zip: Zip): string[] {
  const end = zip.directoryOffset;
  const unsigned = () => new ApkError("The APK has no signature of the v2 or v3 scheme");
  if (end < 32) throw unsigned();
  const footer = readAt(fd, end - 24, 24);
  if (footer.toString("latin1", 8) !== SIGNING_MAGIC) throw unsigned();
  const size = Number(footer.readBigUInt64LE(0));
  if (!Number.isSafeInteger(size) || size < 24 || size > MAX_SIGNING_BLOCK_BYTES || size + 8 > end) throw new ApkError("The signature block is damaged");
  const pairs = readAt(fd, end - size, size - 24);
  const found = new Set<string>();
  for (let at = 0; at + 12 <= pairs.length; ) {
    const length = Number(pairs.readBigUInt64LE(at));
    if (!Number.isSafeInteger(length) || length < 4 || at + 8 + length > pairs.length) throw new ApkError("The signature block is damaged");
    const id = pairs.readUInt32LE(at + 8);
    if (SCHEME_IDS.includes(id)) {
      const value = pairs.subarray(at + 12, at + 8 + length);
      for (const signer of prefixed(prefixed(value)[0] ?? Buffer.alloc(0))) {
        // signer: [signed data] ... ; signed data: [digests] [certificates] ...
        const signed = signer.subarray(4, 4 + signer.readUInt32LE(0));
        const afterDigests = 4 + signed.readUInt32LE(0);
        const certificates = signed.subarray(afterDigests + 4, afterDigests + 4 + signed.readUInt32LE(afterDigests));
        const first = prefixed(certificates)[0];
        if (first?.length) found.add(crypto.createHash("sha256").update(first).digest("hex"));
      }
    }
    at += 8 + length;
  }
  if (!found.size) throw unsigned();
  return [...found].sort();
}

/** Reads one APK. Throws {@link ApkError} for anything that is not a signed app. */
export function readApk(file: string): ApkInfo {
  const fd = fs.openSync(file, "r");
  try {
    const zip = openZip(fd, fs.fstatSync(fd).size);
    const manifest = parseManifest(entry(fd, zip, "AndroidManifest.xml"));
    return { ...manifest, signerSha256: signers(fd, zip) };
  } catch (error) {
    if (error instanceof ApkError) throw error;
    throw new ApkError("The file is not a signed APK");
  } finally {
    fs.closeSync(fd);
  }
}
