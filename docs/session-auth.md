# Glass Codex v2 — Database-backed cookie authentication

## Request flow

1. The browser POSTs login or registration credentials to a same-origin route.
   The route rejects missing or cross-origin Origin headers.
2. The handler enforces IP limits before parsing and, for login, a username
   limit after validation and before account lookup or password hashing. See rate-limiting.md.
   After input validation and password authentication (or account creation),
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
The schema migrations preserve accounts and character ownership. See password-storage.md for login-time upgrades. No JWT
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

After rate limiting and account lookup, login performs one bcrypt and one
Argon2id check, substituting dummy hashes where needed. Missing accounts
and wrong passwords receive the same 401 response, no-store header and no
cookie. Tests check calls and outcomes, not exact response times. See
[password storage](password-storage.md) for upgrade and rollback behavior.
Registration still returns 409 for duplicate accounts.
