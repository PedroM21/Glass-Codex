import assert from "node:assert/strict";
import test from "node:test";
import { createRateLimitKeyFactory } from "../lib/rate-limit-key";

// Synthetic, deterministic fixtures only. Never use these keys in deployment.
const secret = "01".repeat(32);
const keys = createRateLimitKeyFactory(secret);

test("matches an independently calculated HMAC-SHA-256 test vector", () => {
  assert.equal(keys.loginUsername("writer"), "f38287fe176f093725d7bd8c9407260467713701944ec834c916ea70bea787e0");
});

test("keys are deterministic and match the database's lowercase hex format", () => {
  for (const key of [keys.loginIp("192.0.2.10"), keys.loginUsername("writer"), keys.registrationIp("192.0.2.10")]) {
    assert.match(key, /^[0-9a-f]{64}$/);
  }
  assert.equal(keys.loginIp("192.0.2.10"), createRateLimitKeyFactory(secret).loginIp("192.0.2.10"));
});

test("separates operations, identity kinds and distinct identities", () => {
  const values = [
    keys.loginIp("192.0.2.10"),
    keys.registrationIp("192.0.2.10"),
    keys.loginUsername("192.0.2.10"),
    keys.loginIp("192.0.2.11"),
  ];
  assert.equal(new Set(values).size, values.length);
});

test("changing the secret changes bucket keys", () => {
  assert.notEqual(keys.loginUsername("writer"), createRateLimitKeyFactory("02".repeat(32)).loginUsername("writer"));
});

test("username normalization matches account lookup without changing case", () => {
  assert.equal(keys.loginUsername("  writer  "), keys.loginUsername("writer"));
  assert.notEqual(keys.loginUsername("Writer"), keys.loginUsername("writer"));
  for (const value of ["", "  ", "x".repeat(256)]) {
    assert.throws(() => keys.loginUsername(value), /Invalid rate-limit username/);
  }
});

test("equivalent IPv6 spellings and IPv4-mapped IPv6 share keys", () => {
  assert.equal(keys.loginIp("2001:0DB8:0:0:0:0:0:1"), keys.loginIp("2001:db8::1"));
  assert.equal(keys.loginIp("::ffff:192.0.2.10"), keys.loginIp("192.0.2.10"));
  assert.equal(keys.loginIp("::ffff:c000:20a"), keys.loginIp("192.0.2.10"));
});

test("rejects invalid IP addresses instead of using an untrusted fallback", () => {
  for (const value of ["", "unknown", "192.0.2.1, 192.0.2.2", "192.0.2.1:80", "fe80::1%eth0", "999.0.0.1"]) {
    assert.throws(() => keys.loginIp(value), /Invalid rate-limit IP address/);
  }
});

test("requires a valid configured secret without a default or random fallback", () => {
  for (const value of ["", "01".repeat(31), "01".repeat(33), "g".repeat(64), "a".repeat(63) + "\n"]) {
    assert.throws(() => createRateLimitKeyFactory(value), /RATE_LIMIT_SECRET/);
  }
  const previous = process.env.RATE_LIMIT_SECRET;
  try {
    delete process.env.RATE_LIMIT_SECRET;
    assert.throws(() => createRateLimitKeyFactory(), /RATE_LIMIT_SECRET/);
    process.env.RATE_LIMIT_SECRET = secret;
    assert.equal(createRateLimitKeyFactory().loginUsername("writer"), keys.loginUsername("writer"));
  } finally {
    if (previous === undefined) delete process.env.RATE_LIMIT_SECRET;
    else process.env.RATE_LIMIT_SECRET = previous;
  }
});
