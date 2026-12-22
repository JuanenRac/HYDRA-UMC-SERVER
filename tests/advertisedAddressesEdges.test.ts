// =============================================================================
// HYDRA-UMC-SERVER - Edge tests for src/advertisedAddresses.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The addresses a client can reach the server at: only external IPv4, no link-local, no duplicates, a text sort, a limit of at least one.
import test from "node:test";
import assert from "node:assert/strict";
import type os from "node:os";
import { advertisedAddresses } from "../src/advertisedAddresses";

const iface = (address: string, family: string | number = "IPv4", internal = false): os.NetworkInterfaceInfo => ({ address, family, internal } as unknown as os.NetworkInterfaceInfo);

test("advertisedAddresses: the link-local range is cut at its exact prefix", () => {
  const interfaces = { eth0: [iface("169.254.1.1"), iface("169.254.0.0"), iface("169.253.1.1"), iface("169.255.1.1"), iface("16.254.1.1")] };
  assert.deepEqual(advertisedAddresses({ port: 80, tls: false, interfaces }), ["http://16.254.1.1:80", "http://169.253.1.1:80", "http://169.255.1.1:80"]);
});

test("advertisedAddresses: the older numeric family 4 counts as IPv4 and 6 does not", () => {
  const interfaces = { eth0: [iface("10.1.1.1", 4), iface("10.1.1.2", 6), iface("fe80::1", "IPv6"), iface("10.1.1.3", "ipv4"), iface("10.1.1.4", "4")] };
  assert.deepEqual(advertisedAddresses({ port: 1, tls: true, interfaces }), ["https://10.1.1.1:1"]);
});

test("advertisedAddresses: an internal interface is left out even when its address looks external", () => {
  const interfaces = { lo: [iface("127.0.0.1", "IPv4", true)], tun0: [iface("10.9.9.9", "IPv4", true)], eth0: [iface("10.0.0.2")] };
  assert.deepEqual(advertisedAddresses({ port: 3000, tls: false, interfaces }), ["http://10.0.0.2:3000"]);
});

test("advertisedAddresses: the same address on two interfaces is listed once", () => {
  const interfaces = { eth0: [iface("10.0.0.5")], wlan0: [iface("10.0.0.5"), iface("10.0.0.6")] };
  assert.deepEqual(advertisedAddresses({ port: 3000, tls: false, interfaces }), ["http://10.0.0.5:3000", "http://10.0.0.6:3000"]);
});

test("advertisedAddresses: the sort is by text, so 10.0.0.10 comes before 10.0.0.7", () => {
  const interfaces = { eth0: [iface("10.0.0.7"), iface("10.0.0.10"), iface("10.0.0.9"), iface("9.9.9.9")] };
  assert.deepEqual(advertisedAddresses({ port: 3000, tls: false, interfaces }), ["http://10.0.0.10:3000", "http://10.0.0.7:3000", "http://10.0.0.9:3000", "http://9.9.9.9:3000"]);
});

test("advertisedAddresses: the limit is 8 by default and never below one", () => {
  const many = Array.from({ length: 12 }, (_, index) => iface(`10.0.0.${index + 1}`));
  assert.equal(advertisedAddresses({ port: 3000, tls: false, interfaces: { eth0: many } }).length, 8);
  assert.equal(advertisedAddresses({ port: 3000, tls: false, interfaces: { eth0: many }, limit: 12 }).length, 12);
  assert.equal(advertisedAddresses({ port: 3000, tls: false, interfaces: { eth0: many }, limit: 100 }).length, 12);
  for (const limit of [0, -1, -100, 0.5]) {
    assert.equal(advertisedAddresses({ port: 3000, tls: false, interfaces: { eth0: many }, limit }).length, 1, String(limit));
  }
  assert.deepEqual(advertisedAddresses({ port: 3000, tls: false, interfaces: { eth0: many }, limit: 0 }), ["http://10.0.0.10:3000"]);
});

test("advertisedAddresses: the limit is applied after the sort, not before", () => {
  const interfaces = { eth0: [iface("9.0.0.1"), iface("10.0.0.1")] };
  assert.deepEqual(advertisedAddresses({ port: 3000, tls: false, interfaces, limit: 1 }), ["http://10.0.0.1:3000"]);
});

test("advertisedAddresses: empty, missing and undefined interface lists give an empty answer", () => {
  assert.deepEqual(advertisedAddresses({ port: 3000, tls: false, interfaces: {} }), []);
  assert.deepEqual(advertisedAddresses({ port: 3000, tls: false, interfaces: { eth0: undefined, wlan0: [] } }), []);
});

test("advertisedAddresses: the port and the scheme are written as given, with no check on the port", () => {
  const interfaces = { eth0: [iface("10.0.0.1")] };
  assert.deepEqual(advertisedAddresses({ port: 443, tls: true, interfaces }), ["https://10.0.0.1:443"]);
  assert.deepEqual(advertisedAddresses({ port: 0, tls: false, interfaces }), ["http://10.0.0.1:0"]);
});
