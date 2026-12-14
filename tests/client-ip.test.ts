import assert from "node:assert/strict";
import test from "node:test";
import { getTrustedClientIp } from "../lib/client-ip";

const hosted = { NODE_ENV: "production", VERCEL: "1" };
const request = (headers: Record<string, string> = {}) =>
  new Request("https://glass-codex.test/api/auth/login", { headers });

test("uses the managed Vercel address and ignores alternative headers", () => {
  assert.equal(getTrustedClientIp(request({
    "x-forwarded-for": "192.0.2.10", "x-real-ip": "192.0.2.11",
  }), hosted), "192.0.2.10");
  assert.equal(getTrustedClientIp(request({ "x-forwarded-for": "2001:db8::1" }), hosted), "2001:db8::1");
});

test("rejects absent, malformed, multiple, and scoped addresses on hosted ingress", () => {
  for (const ip of ["", "unknown", "192.0.2.10, 192.0.2.11", "192.0.2.10:80", "fe80::1%eth0"]) {
    assert.throws(() => getTrustedClientIp(request({ "x-forwarded-for": ip }), hosted), /missing or invalid/);
  }
  assert.throws(() => getTrustedClientIp(request({ "x-real-ip": "192.0.2.10" }), hosted), /missing or invalid/);
});

test("does not trust forwarding headers in unconfigured production", () => {
  assert.throws(() => getTrustedClientIp(request({ "x-forwarded-for": "192.0.2.10" }), {
    NODE_ENV: "production",
  }), /not configured/);
});

test("development ignores supplied headers and shares a loopback identity", () => {
  assert.equal(getTrustedClientIp(request({ "x-forwarded-for": "192.0.2.10" }), {
    NODE_ENV: "development",
  }), "127.0.0.1");
});
