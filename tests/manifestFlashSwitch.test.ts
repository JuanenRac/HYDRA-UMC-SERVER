// =============================================================================
// HYDRA-UMC-SERVER - tests/manifestFlashSwitch.test.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// SPDX-License-Identifier: GPL-3.0-or-later
// =============================================================================
// The switch of the flash with a signed update manifest (updateManifest.flashEnabled of PUT /api/admin/server-config): off by default, only the exact word 1 of
// HYDRA_UMC_MANIFEST_FLASH turns it on from the environment and then locks it (409), turning it on needs the confirmation, off needs nothing, the list of trusted
// keys is kept and never given away, and every change is logged with the account.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SecurityConfig, SecurityConfigError, resolveManifestFlash, securityEnvFrom, type SecurityFile } from "../src/securityConfig.ts";

function makeConfig(env: any = {}, initial: SecurityFile = {}) {
  let stored: SecurityFile = { ...initial };
  const logs: string[] = [];
  const config = new SecurityConfig({ env, load: () => ({ ...stored }), save: (file) => { stored = { ...file }; }, tlsActive: false, log: (m) => logs.push(m) });
  return { config, logs, stored: () => stored };
}
const status = (code: number) => (e: unknown) => e instanceof SecurityConfigError && e.status === code;

test("the flash with a manifest is off by default and only the exact word 1 turns it on from the environment", () => {
  const { config } = makeConfig();
  assert.equal(config.manifestFlashEnabled(), false);
  assert.deepEqual(config.snapshot().updateManifest.flashEnabled, { value: false, source: "default" });
  assert.equal(makeConfig({ manifestFlash: "1" }).config.manifestFlashEnabled(), true);
  assert.equal(makeConfig({ manifestFlash: " 1 " }).config.manifestFlashEnabled(), true);
  for (const word of ["true", "yes", "on", "0", "2", ""]) assert.equal(makeConfig({ manifestFlash: word }).config.manifestFlashEnabled(), false, word);
  assert.deepEqual(resolveManifestFlash("0", { updateManifest: { flashEnabled: true } }), { value: false, source: "env" });
  assert.deepEqual(resolveManifestFlash(undefined, { updateManifest: { flashEnabled: true } }), { value: true, source: "config" });
  assert.deepEqual(resolveManifestFlash(undefined, { updateManifest: { flashEnabled: "yes" as unknown as boolean } }), { value: false, source: "default" });
  assert.equal(securityEnvFrom({ HYDRA_UMC_MANIFEST_FLASH: "1" } as NodeJS.ProcessEnv).manifestFlash, "1");
});

test("the snapshot says whether a list of trusted keys is set and never where it is", () => {
  assert.deepEqual(makeConfig().config.snapshot().updateManifest.trustedKeysFile, { configured: false });
  assert.deepEqual(makeConfig({}, { updateManifest: { trustedKeysFile: "  " } }).config.snapshot().updateManifest.trustedKeysFile, { configured: false });
  const { config } = makeConfig({}, { updateManifest: { trustedKeysFile: "/secret/place/keys.json" } });
  assert.deepEqual(config.snapshot().updateManifest.trustedKeysFile, { configured: true });
  assert.ok(!JSON.stringify(config.snapshot()).includes("/secret/place"), "the path is not in the snapshot");
  assert.equal(config.manifestTrustedKeysFile(), "/secret/place/keys.json");
});

test("turning the flash with a manifest on needs confirm: true and warns, turning it off needs nothing, and the key list of the file is kept", () => {
  const { config, logs, stored } = makeConfig({}, { updateManifest: { trustedKeysFile: "/keys.json" } });
  assert.throws(() => config.update({ updateManifest: { flashEnabled: true } }, "root"), status(400));
  assert.throws(() => config.update({ updateManifest: { flashEnabled: true, confirm: false } }, "root"), status(400));
  assert.throws(() => config.update({ updateManifest: { flashEnabled: true, confirm: "yes" } }, "root"), status(400));
  assert.equal(config.manifestFlashEnabled(), false, "a refusal changes nothing");
  assert.equal(stored().updateManifest?.flashEnabled, undefined);
  const on = config.update({ updateManifest: { flashEnabled: true, confirm: true } }, "root");
  assert.deepEqual(on.warnings, ["manifest_flash_on"]);
  assert.deepEqual(on.snapshot.updateManifest.flashEnabled, { value: true, source: "config" });
  assert.equal(config.manifestFlashEnabled(), true);
  assert.deepEqual(stored().updateManifest, { flashEnabled: true, trustedKeysFile: "/keys.json" });
  assert.ok(logs.some((line) => line.includes("root") && line.includes("signed update manifest") && line.includes("on")), "the log names the account");
  // already on: asking for on again warns of nothing and does not ask again
  assert.deepEqual(config.update({ updateManifest: { flashEnabled: true } }, "root").warnings, []);
  const off = config.update({ updateManifest: { flashEnabled: false } }, "ana");
  assert.deepEqual(off.warnings, []);
  assert.equal(config.manifestFlashEnabled(), false);
  assert.deepEqual(stored().updateManifest, { flashEnabled: false, trustedKeysFile: "/keys.json" });
  assert.ok(logs.some((line) => line.includes("ana") && line.includes("signed update manifest") && line.includes("off")), "turning it off is logged too");
});

test("every value that is not a switch is refused with 400 and nothing is saved", () => {
  const { config, stored } = makeConfig();
  for (const value of ["yes", 1, 0, null, {}, []]) assert.throws(() => config.update({ updateManifest: { flashEnabled: value, confirm: true } }, "root"), status(400), String(value));
  for (const body of [[], "on", 1, null, true]) assert.throws(() => config.update({ updateManifest: body }, "root"), status(400), JSON.stringify(body));
  assert.deepEqual(stored(), {});
});

test("the environment locks the switch with 409, whatever the change asked for", () => {
  for (const asked of [{ flashEnabled: false }, { flashEnabled: true, confirm: true }, { flashEnabled: true }]) {
    for (const word of ["1", "0"]) {
      assert.throws(() => makeConfig({ manifestFlash: word }).config.update({ updateManifest: asked }, "root"), (e: unknown) => e instanceof SecurityConfigError && e.status === 409 && /HYDRA_UMC_MANIFEST_FLASH/.test(e.message), `${word} ${JSON.stringify(asked)}`);
    }
  }
  const { config, stored } = makeConfig({ manifestFlash: "1" }, { updateManifest: { flashEnabled: false } });
  assert.equal(config.manifestFlashEnabled(), true, "the variable wins over the file");
  assert.throws(() => config.update({ updateManifest: { flashEnabled: false } }, "root"), status(409));
  assert.deepEqual(stored(), { updateManifest: { flashEnabled: false } }, "nothing was written");
});

test("an update that does not touch the switch leaves it and the key list alone", () => {
  const { config, stored } = makeConfig({}, { updateManifest: { flashEnabled: true, trustedKeysFile: "/keys.json" } });
  config.update({ aiAccess: "admin" }, "root");
  assert.deepEqual(stored().updateManifest, { flashEnabled: true, trustedKeysFile: "/keys.json" });
  config.update({ updateManifest: {} }, "root");
  assert.deepEqual(stored().updateManifest, { flashEnabled: true, trustedKeysFile: "/keys.json" });
});
