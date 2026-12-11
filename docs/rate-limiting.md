# Rate limiting — implementation foundation

The rate_limits table, HMAC key factory and RateLimitStore contract exist.
No routes currently use the limiter. The atomic PostgreSQL adapter is next.

## Key derivation

Generate a separate 32-byte random server secret locally:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

When activating rate limiting, configure RATE_LIMIT_SECRET with that value
in the server environment. Keep it out of Git, logs, client bundles and
NEXT_PUBLIC_ variables. All instances of one deployment must use the same
secret. Use different secrets for separate environments. Do not generate a
new key per request or process. Missing/malformed configuration throws.
Changing the secret changes all bucket identifiers and effectively resets
limits; old rows remain until cleanup. Coordinate rotation and policy changes.

HMAC-SHA-256 uses a versioned JSON tuple containing the scope and normalized
identifier. Separate scopes exist for login IP, login username and registration
IP. Usernames follow existing trim-only, case-sensitive login semantics.
Addresses are validated, IPv6 canonicalized, and IPv4-mapped IPv6 normalized.
This does not establish a trustworthy client IP; the route integration must
use trusted infrastructure and define missing-IP behavior, shared-network
limits and potential IPv6 prefix aggregation. HMAC pseudonymizes identifiers,
not anonymizes them. Do not log identifiers or secret material.

## Storage contract

consume(key, policy, now) atomically consumes one permit if available and
returns an allowed/denied decision. Policies specify capacity and milliseconds
per replenished permit. Use one stable policy per key. Denied results contain
a positive integer retry estimate in seconds. Storage failures reject instead
of being reported as ordinary rate-limit denials.

The implementation must handle concurrent requests, clock regression,
decimal rounding (including repeated denied requests), and cleanup without
prematurely restoring capacity. No read-then-write implementation is safe.
No adapter, HTTP enforcement or cleanup job has been enabled yet.
