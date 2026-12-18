// =============================================================================
// HYDRA-UMC-SERVER - A firmware flash vouched for by a signed UpdateManifest
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// POST /api/hardware/canota/flash with the header X-Hydra-Update-Manifest: off by default (updateManifest.flashEnabled); when on, a manifest that is not
// signed by a trusted key, was changed after signing, names another image, lacks its target or minimum bootloader, or disagrees with the query is refused
// before anything is sent, and the signed target and minimum bootloader are the ones the flashing service gets. A bootloader that is too old is the
// service's refusal and ends as a failed flash. Keys are made here for the test; the spi_bridge is a stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerUpstreamRoutes } from "../src/routes/upstreamRoutes.ts";
import { canonicalManifestMessage, keyIdOf } from "../src/manifestSigning.ts";
import { decideManifestFlash } from "../src/manifestFlash.ts";

type Handler = (req: any, res: any, next?: any) => Promise<unknown> | unknown;

const IMAGE = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
const NOW = Date.parse("2030-01-01T00:00:00Z");
const BOOTLOADER = [1, 2, 0];
const dir = mkdtempSync(path.join(os.tmpdir(), "manifest-flash-"));

function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  return { raw, privateKey, keyId: keyIdOf(raw) };
}
const TRUSTED = newKey();
const STRANGER = newKey();
const keysFile = path.join(dir, "keys.json");
writeFileSync(keysFile, JSON.stringify({ schema: 1, keys: [{ key_id: TRUSTED.keyId, public: TRUSTED.raw.toString("hex"), state: "current", not_before: null, not_after: null }] }));

function signed(fields: Record<string, unknown> = {}, key = TRUSTED): Record<string, unknown> {
  const body: Record<string, unknown> = {
    schema_version: "1.0", project: "board-firmware", version: "1.0.0", artifact_url: "https://example.invalid/image.bin",
    sha256: createHash("sha256").update(IMAGE).digest("hex"), signature_alg: "ed25519", key_id: key.keyId, min_bootloader: "1.2.0", target: "main-board", ...fields,
  };
  delete body.signature;
  body.signature = sign(null, canonicalManifestMessage(body), key.privateKey).toString("hex");
  return body;
}
const header = (manifest: unknown) => Buffer.from(JSON.stringify(manifest), "utf8").toString("base64");

async function setup(opts: { enabled?: boolean; keys?: string | undefined; moving?: boolean } = {}) {
  const { enabled = true, moving = false } = opts;
  // `keys: undefined` means no list is configured, so it is not the same as leaving the option out
  const keys = "keys" in opts ? opts.keys : keysFile;
  const routes: Record<string, Handler[]> = {};
  const app: any = { get() {}, post(p: string, ...h: Handler[]) { routes[`POST ${p}`] = h; }, put() {}, delete() {}, patch() {} };
  const seen: { url?: string }[] = [];
  const bridge = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ url: req.url });
      const wanted = new URL(req.url!, "http://x").searchParams.get("min_bootloader");
      const need = wanted === null ? BOOTLOADER : wanted.split(".").map(Number);
      const firstDifference = need.findIndex((n, i) => n !== BOOTLOADER[i]);
      const tooOld = firstDifference >= 0 && need[firstDifference] > BOOTLOADER[firstDifference];
      if (tooOld) { res.writeHead(409, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "bootloader too old" })); }
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(JSON.stringify({ phase: "done", percent: 100 }) + "\n");
    });
  });
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  registerUpstreamRoutes(app, {
    authenticate: ((req: any, _r: any, next: any) => { req.user = { id: "u1", username: "root", role: "admin" }; return next(); }) as any,
    requireAdmin: ((_req: any, _res: any, next: any) => next()) as any,
    industrialLog: () => {}, wsClients: [],
    DATALAKE_URL: "", DATALAKE_TIMEOUT_MS: 1000, CONNECTOR_HUB_URL: "", CONNECTOR_HUB_TIMEOUT_MS: 2000,
    SPI_BRIDGE_URL: `http://127.0.0.1:${(bridge.address() as any).port}`, SPI_BRIDGE_VERSION_TIMEOUT_MS: 1000, SPI_BRIDGE_FLASH_TIMEOUT_MS: 1000,
    anyRobotMoving: () => moving, manifestFlash: () => ({ enabled, keysFile: keys }), now: () => NOW,
  } as any);
  const call = async (manifestHeader: unknown, query: Record<string, string> = { tier: "1", slot: "0" }) => {
    const res: any = new EventEmitter();
    res.statusCode = 200;
    const done = new Promise<void>((resolve) => { res.once("finish", resolve); });
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.json = (payload: unknown) => { res.body = payload; queueMicrotask(() => res.emit("finish")); return res; };
    const req = { query, body: IMAGE, _body: true, headers: manifestHeader === undefined ? {} : { "x-hydra-update-manifest": manifestHeader } };
    const chain = routes["POST /api/hardware/canota/flash"];
    const run = async (i: number): Promise<unknown> => (i >= chain.length ? undefined : chain[i](req, res, () => run(i + 1)));
    await run(0);
    await done;
    return res;
  };
  return { call, seen, stop: () => new Promise<void>((resolve) => bridge.close(() => resolve())) };
}

async function refused(opts: Parameters<typeof setup>[0], manifestHeader: unknown, status: number, code: string, query?: Record<string, string>, reason?: string) {
  const t = await setup(opts);
  try {
    const res = await t.call(manifestHeader, query);
    assert.equal(res.statusCode, status, JSON.stringify(res.body));
    assert.equal(res.body.code, code);
    if (reason !== undefined) assert.equal(res.body.reason, reason);
    assert.equal(t.seen.length, 0, "nothing left this server");
  } finally {
    await t.stop();
  }
}

test("a valid signed manifest passes its target and minimum bootloader on to the flashing service", async () => {
  const t = await setup();
  try {
    const res = await t.call(header(signed()));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(t.seen.length, 1);
    assert.match(t.seen[0].url!, /[?&]target=main-board(&|$)/);
    assert.match(t.seen[0].url!, /[?&]min_bootloader=1\.2\.0(&|$)/);
    // a query that says the same is fine
    assert.equal((await t.call(header(signed()), { tier: "1", slot: "0", target: "main-board", min_bootloader: "1.2.0" })).statusCode, 200);
  } finally {
    await t.stop();
  }
});

test("without the header the route is as before, and the switch off refuses a flash that carries a manifest", async () => {
  const t = await setup({ enabled: false });
  try {
    const plain = await t.call(undefined);
    assert.equal(plain.statusCode, 200);
    assert.equal(t.seen.length, 1);
    assert.doesNotMatch(t.seen[0].url!, /target=/);
  } finally {
    await t.stop();
  }
  await refused({ enabled: false }, header(signed()), 403, "manifest-flash-disabled");
});

test("a manifest signed by a key that is not trusted is refused", async () => {
  await refused({}, header(signed({}, STRANGER)), 403, "manifest-rejected", undefined, "unknown_key");
});

test("a manifest changed after it was signed is refused", async () => {
  for (const change of [{ target: "other-board" }, { min_bootloader: "0.0.1" }, { sha256: "0".repeat(64) }, { version: "9.9.9" }]) {
    const manifest = { ...signed(), ...change };
    await refused({}, header(manifest), 403, "manifest-rejected", undefined, "bad_signature");
  }
});

test("an unsigned manifest is refused, whatever the signature switch of the server says", async () => {
  const { signature, signature_alg, key_id, ...legacy } = signed();
  void signature; void signature_alg; void key_id;
  await refused({}, header(legacy), 403, "manifest-rejected", undefined, "downgrade_refused");
});

test("a signed manifest that does not name its target or its minimum bootloader is refused", async () => {
  for (const missing of ["target", "min_bootloader"]) {
    const body: Record<string, unknown> = { ...signed() };
    delete body[missing];
    delete body.signature;
    body.signature = sign(null, canonicalManifestMessage(body), TRUSTED.privateKey).toString("hex");
    await refused({}, header(body), 403, "manifest-incomplete");
  }
  await refused({}, header(signed({ target: "Bad Target" })), 403, "manifest-incomplete");
});

test("a target that is not the one asked for is refused, and so is a minimum bootloader that differs", async () => {
  await refused({}, header(signed()), 400, "manifest-target-mismatch", { tier: "1", slot: "0", target: "other-board" });
  await refused({}, header(signed()), 400, "manifest-bootloader-mismatch", { tier: "1", slot: "0", min_bootloader: "0.0.1" });
});

test("an image that is not the one of the signed manifest is refused", async () => {
  await refused({}, header(signed({ sha256: "f".repeat(64) })), 403, "manifest-image-mismatch");
});

test("a bootloader older than the signed minimum ends as a failed flash", async () => {
  const t = await setup();
  try {
    const res = await t.call(header(signed({ min_bootloader: "2.0.0" })));
    assert.equal(res.statusCode, 502);
    assert.notEqual(res.body.success, true);
    assert.match(t.seen[0].url!, /min_bootloader=2\.0\.0/);
  } finally {
    await t.stop();
  }
});

test("a header that cannot be read is refused: not base64, not JSON, not an object, repeated, too long", async () => {
  for (const bad of ["not base64!", Buffer.from("{oops").toString("base64"), Buffer.from("[1]").toString("base64"), Buffer.from("null").toString("base64"), ["a", "b"], "", "A".repeat(20000)]) {
    await refused({}, bad, 400, "manifest-malformed");
  }
});

test("no usable list of trusted keys refuses with 503", async () => {
  await refused({ keys: undefined }, header(signed()), 503, "manifest-keys-unavailable");
  const damaged = path.join(dir, "damaged.json");
  writeFileSync(damaged, "{");
  await refused({ keys: damaged }, header(signed()), 503, "manifest-keys-unavailable");
  await refused({ keys: path.join(dir, "missing.json") }, header(signed()), 503, "manifest-keys-unavailable");
});

test("a valid manifest does not lift the other guards: a robot that is playing still stops the flash", async () => {
  await refused({ moving: true }, header(signed()), 409, "flash-robots-moving");
});

test("decideManifestFlash is closed when the switch is off even with a list of keys", () => {
  const keys = { keys: [] };
  const decision = decideManifestFlash({ header: header(signed()), image: IMAGE, query: {}, enabled: false, keys, now: NOW });
  assert.equal(decision.ok, false);
});
