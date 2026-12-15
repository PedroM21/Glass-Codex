# Glass Codex v2 — Database-backed cookie authentication

## Request flow

1. The browser POSTs login or registration credentials to a same-origin route.
   The route rejects missing or cross-origin Origin headers.
2. The handler enforces IP limits before parsing and, for login, a username
   limit after validation and before account lookup or bcrypt. See rate-limiting.md.
   After input validation and bcrypt authentication (or account creation),
   the handler creates a fresh random 32-byte opaque session token.
3. PostgreSQL stores only the SHA-256 digest, account ID and expiration.
   The original token is placed in an HttpOnly cookie after insertion succeeds.
   JSON contains public user identity, never the credential.
4. The browser automatically sends the cookie with eligible requests.
5. authCheck() validates the token format, hashes it, and joins sessions to users,
   requiring expiresAt > the server verification time. Character queries still
   enforce ownership separately.
6. The protected application layout and /api/auth/me use authCheck().
7. POST /api/auth/logout deletes the matching session row before clearing the
   cookie. Repeated logout succeeds; storage errors return 500 and preserve the
   cookie for retry. Requests already authenticated may still finish.

## Cookie and session policy

HttpOnly, SameSite=Lax, Path=/, and a four-hour Max-Age remain unchanged.
Production uses Secure and __Host-gc_session with no Domain attribute; local
HTTP development uses gc_session. The database expiration is authoritative.
The session lifetime is fixed, not sliding. Expired rows are rejected but
remain until cleanup. Raw credentials must never be logged or returned in JSON.

## Cross-origin protection

All state-changing routes require Origin matching the request destination;
when present Sec-Fetch-Site must be same-origin or none. Relative same-origin
fetch requests are used by the browser. Verify public-origin handling behind
proxies before deployment. HttpOnly and SameSite do not eliminate XSS or CSRF.

## Deployment and compatibility

Apply the additive 0003_add_sessions and 0004_add_rate_limits migrations before deploying this code.
Configure RATE_LIMIT_SECRET and the trusted Vercel ingress as documented in rate-limiting.md.
Back up and verify the migration against a populated staging copy first.
Existing JWT cookies are intentionally rejected, so users must sign in again.
Accounts, password hashes and character ownership remain unchanged. No JWT
signing secret is needed by the new authentication path. Do not run old and
new authentication versions concurrently if immediate revocation is required.

Registration inserts the account and session separately. If account creation
succeeds but session creation fails, registration returns 500 without a cookie;
the user can subsequently sign in with the existing account. Duplicate-account
errors are mapped only at account insertion. Signing in again issues a new
session; older sessions remain until expiration or explicit revocation.

## Tests and outstanding work

See docs/testing.md for disposable PostgreSQL setup. CI tests both real Drizzle
adapters, opaque-token creation, expiration, revocation and authentication
handlers, plus TypeScript and a production build with dummy configuration.
Actual browser/HTTP end-to-end testing and production Neon transport testing
remain necessary. Account-wide revocation exists internally but is not exposed.
Rate-limit operational hardening, expired-row cleanup, session rotation, dependency audit and
account recovery remain follow-up work.

## Login enumeration mitigation

After both rate-limit checks and account lookup, login compares the supplied
password once against either the stored account hash or a precomputed dummy
bcrypt hash. Both missing accounts and incorrect passwords return the same
401 body, no-store header and no session cookie. A missing account can never
authenticate, even if the dummy comparison matches. The dummy hash is not
a credential and uses the same cost (10) as newly registered accounts.
Regenerate the dummy hash if the registration cost changes.

This reduces the large bcrypt-skipping timing discrepancy; it does not
guarantee constant end-to-end response times. Legacy hashes may have different
costs, and database, runtime and network behavior can still differ. Rate
limits remain before password comparison, which now costs CPU even for
unknown usernames. Registration still returns 409 for duplicate accounts;
registration/recovery enumeration and password policy remain follow-up work.
Tests verify comparison calls and response/database effects, not fragile
wall-clock equality assertions.
