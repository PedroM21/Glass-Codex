import assert from "node:assert/strict";
import test from "node:test";
import { validateRateLimitInput } from "../lib/rate-limit-policy";
const key = "a".repeat(64);
const now = new Date("2026-01-01T09:00:00Z");
const policy = { capacity: 5, refillIntervalMs: 180_000 };

test("validates policy and calculates the maximum refill horizon", () => {
  assert.equal(validateRateLimitInput(key, policy, now), 900_000);
});

test("rejects malformed keys before storage", () => {
  for (const value of ["", "g".repeat(64), "a".repeat(63) + "\n", "A".repeat(64)]) {
    assert.throws(() => validateRateLimitInput(value, policy, now), /bucket key/);
  }
});

test("rejects invalid capacity, interval and excessive refill horizon", () => {
  for (const p of [
    { capacity: 0, refillIntervalMs: 1000 },
    { capacity: 1.5, refillIntervalMs: 1000 },
    { capacity: 100_000_000, refillIntervalMs: 1 },
    { capacity: 1, refillIntervalMs: 0 },
    { capacity: 1, refillIntervalMs: 0.5 },
    { capacity: 1, refillIntervalMs: Infinity },
    { capacity: 1, refillIntervalMs: NaN },
    { capacity: 5, refillIntervalMs: 864_000_000 },
  ]) {
    assert.throws(() => validateRateLimitInput(key, p, now), /rate-limit (policy|refill horizon)/);
  }
});

test("rejects invalid dates and dates whose expiration overflows", () => {
  for (const date of [new Date(NaN), new Date(8_640_000_000_000_000)]) {
    assert.throws(() => validateRateLimitInput(key, policy, date), /timestamp/);
  }
});
