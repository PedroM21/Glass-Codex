export type RateLimitPolicy = Readonly<{
  // Positive integer, within the supported numeric column range.
  capacity: number;
  // Positive integer milliseconds needed to replenish one permit.
  refillIntervalMs: number;
}>;

export type RateLimitDecision =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

// The caller supplies a derived bucket key and a trusted server timestamp.
// Implementations must validate policy/inputs, atomically replenish and
// consume one permit, and never move the bucket clock backwards.
// Denials return a positive whole-second retry estimate; operational errors
// reject the Promise. Do not implement this as separate read/write calls.
// Use a stable policy for each key; policy changes need an explicit strategy.
export type RateLimitStore = {
  consume(
    key: string,
    policy: RateLimitPolicy,
    now: Date,
  ): Promise<RateLimitDecision>;
};
