import type { RateLimitPolicy } from "./rate-limit-store";

// Keep the refill horizon bounded and the milliseconds arithmetic exact.
const MAX_REFILL_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CAPACITY = 99_999_999;

export function validateRateLimitInput(
  key: string,
  policy: RateLimitPolicy,
  now: Date,
): number {
  if (typeof key !== "string" || key.length !== 64 || /[^0-9a-f]/.test(key)) {
    throw new Error("Invalid rate-limit bucket key");
  }
  if (!Number.isSafeInteger(policy.capacity) || policy.capacity < 1 || policy.capacity > MAX_CAPACITY ||
      !Number.isSafeInteger(policy.refillIntervalMs) || policy.refillIntervalMs < 1) {
    throw new Error("Invalid rate-limit policy");
  }
  const horizon = policy.capacity * policy.refillIntervalMs;
  if (!Number.isSafeInteger(horizon) || horizon > MAX_REFILL_HORIZON_MS) {
    throw new Error("Invalid rate-limit refill horizon");
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime()) ||
      !Number.isFinite(new Date(now.getTime() + horizon).getTime())) {
    throw new Error("Invalid rate-limit timestamp");
  }
  return horizon;
}
