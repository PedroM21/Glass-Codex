# Rate limiting — implementation foundation

The rate_limits table, HMAC key factory and RateLimitStore contract exist.
The atomic PostgreSQL adapter is connected to login and registration on the refactor branch.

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
No cleanup job has been enabled yet.

## Atomic PostgreSQL adapter

The adapter uses INSERT ON CONFLICT DO UPDATE with a conditional update and
RETURNING. A new bucket starts at capacity minus one. Existing rows replenish
by elapsed milliseconds / refillIntervalMs, capped at capacity. Refill is
rounded down to eight decimal places using numeric div in scaled units.
Only successful consumption writes the balance and timestamp. Denied
requests leave state unchanged, avoiding repeated rounding loss and
preventing denial traffic from extending the cleanup horizon. Successful
updates can lose less than 10^-8 permits per calculation, conservatively.

GREATEST keeps the stored time monotonic; out-of-order requests get no
negative or extra refill. Retry-After is a coarse estimate of one full
refill interval (rounded up to seconds), not an exact next-available time,
especially with concurrent requests or clock skew. Capacity must be a
positive integer <= 99,999,999; the interval must be a positive integer
in milliseconds; capacity * interval must be <= 30 days.
Expiry is conservatively set to the last successful effective timestamp
plus the time to refill an empty bucket. Cleanup still needs a policy for
clock skew/in-flight requests and policy changes. Do not reuse a key with
a changed policy without coordinating migration/expiry. Production adapter wiring exists on the branch; hosted Neon verification remains pending.

## Authentication request flow

Origin verification now lives in createAuthHandlers so all callers run it
before any limiter operation. Login consumes its IP permit before parsing
JSON, then a username permit after validation and before account lookup or
password verification. Registration consumes an independent IP permit before parsing.
All attempts count, including successful logins and malformed bodies
(which count against IP only). A denied username request does not refund
the IP permit. No session or account is created on denial.

Policies: login IP 30 permits, one per 30s; login username 5 permits, one
per 180s; registration IP 5 permits, one per 720s. All 429 responses for
login use a coarse minimum Retry-After of 180 seconds to avoid identifying
the exhausted bucket; registration uses 720 seconds. Retry-After does not
guarantee admission. 429/503 responses are generic and no-store.
Missing secret, invalid trusted IP or limiter storage failure returns 503
before account work. Existing session verification/logout are unaffected.

## Deployment requirements

Apply migrations 0003 and 0004 to a verified staging database before
deployment, configure RATE_LIMIT_SECRET, and enable Vercel system environment
variables so VERCEL=1 is present. The resolver trusts a single valid
x-forwarded-for address only on standard Vercel-managed ingress
(https://vercel.com/docs/headers/request-headers). No arbitrary fallback
headers or comma-separated lists are accepted. Review proxy configurations
before deploying, and verify managed-header behavior on staging. Non-Vercel
production hosting needs its own trusted ingress resolver. Local
NODE_ENV=development uses one loopback bucket, ignoring headers; do not
expose development servers publicly. Do not use production data or secrets
for local tests.

Exact IPv6 addresses are normalized, not aggregated by network prefix.
Shared IPs and username exhaustion can temporarily affect legitimate users.
A distributed attack, limiter storage exhaustion and repeated denial traffic
still need edge defenses, bounded cleanup, and operational monitoring.
Browser countdown and hosted end-to-end testing remain follow-up work.

## Combined PostgreSQL authentication tests

tests/auth-security.integration.ts uses the real account, session and
rate-limit adapters against disposable local PostgreSQL, with two independent
connection pools, synthetic HMAC secrets, fixture accounts and a fixed
rate-limit clock. It exercises concurrent successful login/registration
limits, username recovery, independent bucket scopes, early IP denial,
origin/IP rejection, session verification/logout under throttling, and
fail-closed behavior with an ended limiter pool. Each test removes only
its tracked fixture accounts and bucket keys; user deletion cascades to
fixture sessions. No production credentials or hosted requests are used.
These are handler-level tests with synthetic Request objects, not a full
HTTP/browser test or evidence of actual Vercel header provenance.
