// test/unit/netproxy.test.ts — the egress classifier: every IP family that
// must never be reachable through the proxy, and the public space that must
// stay open. The enforcement is what makes headless SSRF coverage complete —
// these cases are the contract.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ipv4ToInt, isNonPublicIp, splitHostPort } from "../../lib/netproxy.ts";

test("ipv4ToInt parses dotted quads, rejects garbage", () => {
  assert.equal(ipv4ToInt("127.0.0.1"), 0x7f000001);
  assert.equal(ipv4ToInt("0.0.0.0"), 0);
  assert.equal(ipv4ToInt("999.1.1.1"), null);
  assert.equal(ipv4ToInt("not-an-ip"), null);
});

test("loopback and unspecified are non-public", () => {
  for (const ip of ["127.0.0.1", "127.0.0.2", "127.255.255.255", "0.0.0.0", "::1", "[::1]", "::"]) {
    assert.equal(isNonPublicIp(ip), true, ip);
  }
});

test("RFC1918 private ranges are non-public", () => {
  for (const ip of ["10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.1.165", "192.168.255.255"]) {
    assert.equal(isNonPublicIp(ip), true, ip);
  }
});

test("edge traps: 172.15 and 172.32 are NOT private, 11.x is not 10.x", () => {
  assert.equal(isNonPublicIp("172.15.0.1"), false);
  assert.equal(isNonPublicIp("172.32.0.1"), false);
  assert.equal(isNonPublicIp("11.0.0.1"), false);
  assert.equal(isNonPublicIp("9.255.255.255"), false);
});

test("link-local, CGNAT, multicast, doc ranges are non-public", () => {
  for (const ip of ["169.254.169.254", "100.64.0.1", "224.0.0.1", "240.0.0.1", "192.0.2.1", "198.51.100.1", "203.0.113.1"]) {
    assert.equal(isNonPublicIp(ip), true, ip);
  }
});

test("IPv6 ULA, link-local, multicast are non-public", () => {
  for (const ip of ["fd00::1", "fc00::1", "fe80::1", "ff02::1", "[fd00::1]"]) {
    assert.equal(isNonPublicIp(ip), true, ip);
  }
});

test("public IPs pass", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "104.16.0.1", "2606:4700:4700::1111"]) {
    assert.equal(isNonPublicIp(ip), false, ip);
  }
});

test("v4-mapped IPv6 inherits the v4 classification", () => {
  assert.equal(isNonPublicIp("::ffff:127.0.0.1"), true);
  assert.equal(isNonPublicIp("::ffff:8.8.8.8"), false);
});

test("splitHostPort handles host:port, bare hosts, ipv6", () => {
  assert.deepEqual(splitHostPort("example.com:8443", 443), { host: "example.com", port: 8443 });
  assert.deepEqual(splitHostPort("example.com", 443), { host: "example.com", port: 443 });
  assert.deepEqual(splitHostPort("[::1]:8080", 443), { host: "::1", port: 8080 });
  assert.deepEqual(splitHostPort("192.168.1.1:80", 80), { host: "192.168.1.1", port: 80 });
});
