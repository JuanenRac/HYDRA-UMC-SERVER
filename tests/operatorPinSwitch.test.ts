// =============================================================================
// HYDRA-UMC-SERVER - tests/operatorPinSwitch.test.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// SPDX-License-Identifier: GPL-3.0-or-later
// =============================================================================
// The switch of the order that resets the operator PIN of the display (operatorPin.enabled of PUT /api/admin/server-config): off by default, only the exact word 1 of
// HYDRA_UMC_OPERATOR_PIN turns it on from the environment and then locks it (409), turning it on needs the confirmation, off needs nothing, the path of the key file is kept and
// never given away, and every change is logged with the account.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SecurityConfig, SecurityConfigError, resolveOperatorPin, securityEnvFrom, type SecurityFile } from "../src/securityConfig.ts";

function makeConfig(env: any = {}, initial: SecurityFile = {}) {
  let stored: SecurityFile = { ...initial };
  const logs: string[] = [];
  const config = new SecurityConfig({ env, load: () => ({ ...stored }), save: (file) => { stored = { ...file }; }, tlsActive: false, log: (m) => logs.push(m) });
  return { config, logs, stored: () => stored };
}
const status = (code: number) => (e: unknown) => e instanceof SecurityConfigError && e.status === code;

test("the order is off by default and only the exact word 1 turns it on from the environment", () => {
  const { config } = makeConfig();
  assert.equal(config.operatorPinEnabled(), false);
  assert.deepEqual(config.snapshot().operatorPin.enabled, { value: false, source: "default" });
  assert.equal(makeConfig({ operatorPin: "1" }).config.operatorPinEnabled(), true);
  assert.equal(makeConfig({ operatorPin: " 1 " }).config.operatorPinEnabled(), true);
  for (const word of ["true", "yes", "on", "0", "2", ""]) assert.equal(makeConfig({ operatorPin: word }).config.operatorPinEnabled(), false, word);
  assert.deepEqual(resolveOperatorPin("0", { operatorPin: { enabled: true } }), { value: false, source: "env" });
  assert.deepEqual(resolveOperatorPin(undefined, { operatorPin: { enabled: true } }), { value: true, source: "config" });
  assert.deepEqual(resolveOperatorPin(undefined, { operatorPin: { enabled: "yes" as unknown as boolean } }), { value: false, source: "default" });
  assert.equal(securityEnvFrom({ HYDRA_UMC_OPERATOR_PIN: "1" } as NodeJS.ProcessEnv).operatorPin, "1");
});

test("the snapshot says whether the key file is set and never where it is", () => {
  assert.deepEqual(makeConfig().config.snapshot().operatorPin.keyFile, { configured: false });
  assert.deepEqual(makeConfig({}, { operatorPin: { keyFile: "  " } }).config.snapshot().operatorPin.keyFile, { configured: false });
  const { config } = makeConfig({}, { operatorPin: { keyFile: "/secret/place/pin.key" } });
  assert.deepEqual(config.snapshot().operatorPin.keyFile, { configured: true });
  assert.ok(!JSON.stringify(config.snapshot()).includes("/secret/place"), "the path is not in the snapshot");
  assert.equal(config.operatorPinFile()?.keyFile, "/secret/place/pin.key");
});

test("turning the order on needs confirm: true and warns, turning it off needs nothing, and the key file of the file is kept", () => {
  const { config, logs, stored } = makeConfig({}, { operatorPin: { keyFile: "/pin.key" } });
  assert.throws(() => config.update({ operatorPin: { enabled: true } }, "root"), status(400));
  assert.throws(() => config.update({ operatorPin: { enabled: true, confirm: false } }, "root"), status(400));
  assert.throws(() => config.update({ operatorPin: { enabled: true, confirm: "yes" } }, "root"), status(400));
  assert.equal(config.operatorPinEnabled(), false, "a refusal changes nothing");
  assert.equal(stored().operatorPin?.enabled, undefined);
  const on = config.update({ operatorPin: { enabled: true, confirm: true } }, "root");
  assert.deepEqual(on.warnings, ["operator_pin_on"]);
  assert.deepEqual(on.snapshot.operatorPin.enabled, { value: true, source: "config" });
  assert.equal(config.operatorPinEnabled(), true);
  assert.deepEqual(stored().operatorPin, { enabled: true, keyFile: "/pin.key" });
  assert.ok(logs.some((line) => line.includes("root") && line.includes("operator PIN") && line.includes("on")), "the log names the account");
  assert.deepEqual(config.update({ operatorPin: { enabled: true } }, "root").warnings, []);
  const off = config.update({ operatorPin: { enabled: false } }, "ana");
  assert.deepEqual(off.warnings, []);
  assert.equal(config.operatorPinEnabled(), false);
  assert.deepEqual(stored().operatorPin, { enabled: false, keyFile: "/pin.key" });
  assert.ok(logs.some((line) => line.includes("ana") && line.includes("operator PIN") && line.includes("off")), "turning it off is logged too");
});

test("every value that is not a switch is refused with 400 and nothing is saved", () => {
  const { config, stored } = makeConfig();
  for (const value of ["yes", 1, 0, null, {}, []]) assert.throws(() => config.update({ operatorPin: { enabled: value, confirm: true } }, "root"), status(400), String(value));
  for (const body of [[], "on", 1, null, true]) assert.throws(() => config.update({ operatorPin: body }, "root"), status(400), JSON.stringify(body));
  assert.deepEqual(stored(), {});
});

test("the environment locks the switch with 409, whatever the change asked for", () => {
  for (const asked of [{ enabled: false }, { enabled: true, confirm: true }, { enabled: true }]) {
    for (const word of ["1", "0"]) {
      assert.throws(() => makeConfig({ operatorPin: word }).config.update({ operatorPin: asked }, "root"), (e: unknown) => e instanceof SecurityConfigError && e.status === 409 && /HYDRA_UMC_OPERATOR_PIN/.test(e.message), `${word} ${JSON.stringify(asked)}`);
    }
  }
  const { config, stored } = makeConfig({ operatorPin: "1" }, { operatorPin: { enabled: false } });
  assert.equal(config.operatorPinEnabled(), true, "the variable wins over the file");
  assert.throws(() => config.update({ operatorPin: { enabled: false } }, "root"), status(409));
  assert.deepEqual(stored(), { operatorPin: { enabled: false } }, "nothing was written");
});

test("an update that does not touch the switch leaves it and the key file alone", () => {
  const { config, stored } = makeConfig({}, { operatorPin: { enabled: true, keyFile: "/pin.key" } });
  config.update({ aiAccess: "admin" }, "root");
  assert.deepEqual(stored().operatorPin, { enabled: true, keyFile: "/pin.key" });
  config.update({ operatorPin: {} }, "root");
  assert.deepEqual(stored().operatorPin, { enabled: true, keyFile: "/pin.key" });
});
