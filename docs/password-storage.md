# Glass Codex v2 — Password storage foundation

## Scope and compatibility

This change adds the native Node.js `argon2@0.45.3` dependency, the
`PasswordHasher` contract, `createArgon2idAdapter`, and the first version of
`createPasswordService`. The existing bcryptjs registration, login,
validation, dummy hash, database schema, cookies, and rate limits remain
unchanged. **Do not wire `verifyModern` directly into login.** It only verifies
the new format; it does not perform mixed-algorithm or missing-account work.

Both CI workflows use Node 22 and the auth routes already use the Node.js
runtime. The package ships prebuilt native binaries for supported systems
including Linux x64 and arm64. The locked dependency tree is compatible
with Node 22 (cross-env requires Node 20+); a native smoke test on the actual
deployment platform and a Next.js production build once the adapter is imported
by a route are required before activation. Keep the adapter server-only;
never import it into a client component or Edge route. Next.js 16.1.1 already
lists argon2 among its external server packages.

## Password semantics and encoded format

The service checks for nonempty, well-formed UTF-16 input within the existing
4096-code-unit transport bound, then normalizes it to NFC before both modern
hashing and verification. It does not trim, lowercase, or silently truncate.
This is not a new-password policy: minimum length in Unicode code points,
registration maximum length, and a breached/common password blocklist are
separate follow-up work. Raw legacy bcrypt verification must not normalize.

The stored value is `gc-nfc-v1:` followed by a PHC string such as
`$argon2id$v=19$m=19456,t=2,p=1$<salt>$<tag>` (placeholders, not a real hash).
The application prefix describes input semantics, not an Argon2 version.
The PHC contains the Argon2 variant, version, memory cost in KiB, iteration
count, lane count, Base64 salt and Base64 tag. The library creates a random
16-byte salt per hash; we use a 32-byte tag. No new database column or salt
column is necessary: the full value fits the existing varchar(255).
The default profile produces a 107-character stored value. The service rejects
an empty encoded value rather than persisting a prefix-only envelope.

The initial write profile is m=19456 KiB, t=2, p=1 (OWASP's recommended
minimum profile). This version accepts only canonical Argon2id v19 PHC
strings with m=19456..65536 KiB, t=2..4, p=1, and exactly the salt/tag lengths
above; out-of-range/malformed/unknown formats fail verification before native
work. These are deliberately bounded project limits, not general Argon2
requirements. Increase read support before any future writer emits values
outside them. Verify with the stored parameters, not the current write profile.
Unexpected native errors propagate. Fast format rejection is not a timing
defense; a future login dispatcher must compensate for missing/unsupported
hashes without treating a dummy match as authentication.

## Benchmarks

With the same Node version as deployment, run:

```sh
npm ci
npm run bench:passwords
```

The benchmark uses synthetic text, no accounts or database. It compares
bcrypt cost 10 and Argon2id m=19/32/64 MiB (t=2, p=1), plus 64 MiB/t=3/p=1.
After warmup, it measures 20 hashes and 20 successful verifies at concurrency
1 and 4, reporting nearest-rank p50/p95 wall-clock latency and operations per
second. The nominal memory column multiplies memory per operation by
concurrency; it is not measured RSS. The libuv thread pool (default 4),
CPU contention, cold starts, container caps and application overhead matter.

### Initial development measurements (2026-12-17)

Node 22.24.0, Linux x64, AMD EPYC 9V74, 9 reported available logical CPUs,
default libuv pool, 20 samples per operation and concurrency setting.

| Profile | Verify p50 (1) | Verify p95 (1) | Verify p95 (4) | Nominal working memory (4) |
| --- | ---: | ---: | ---: | ---: |
| bcryptjs cost 10 | 87.7 ms | 104.2 ms | 348.4 ms | n/a |
| Argon2id 19 MiB / t=2 | 20.6 ms | 22.3 ms | 91.7 ms | 76 MiB |
| Argon2id 32 MiB / t=2 | 58.6 ms | 76.2 ms | 74.3 ms | 128 MiB |
| Argon2id 64 MiB / t=2 | 121.6 ms | 141.4 ms | 195.7 ms | 256 MiB |
| Argon2id 64 MiB / t=3 | 188.7 ms | 234.6 ms | 241.3 ms | 256 MiB |

These are a small snapshot from one shared development environment, not
a production capacity estimate. Parallel runs were noisy; lower wall-clock
latency is not proof of weaker password storage. The benchmark uses a
single algorithm per operation, not the eventual dual-verification flow.

### Follow-up development measurements (2026-12-17)

Node 24.24.0, Linux x64, AMD EPYC 9V74, 9 reported available logical CPUs,
default libuv pool, 20 samples per operation and concurrency setting.
This repeat was run after the unit suite completed; CI still targets Node 22.

| Profile | Hash p95 (1) | Verify p50 (1) | Verify p95 (1) | Verify p95 (4) | Verify ops/sec (4) |
| --- | ---: | ---: | ---: | ---: | ---: |
| bcryptjs cost 10 | 109.9 ms | 90.0 ms | 104.5 ms | 382.7 ms | 10.7 |
| Argon2id 19 MiB / t=2 | 33.7 ms | 30.8 ms | 34.0 ms | 42.6 ms | 102.7 |
| Argon2id 32 MiB / t=2 | 106.7 ms | 65.9 ms | 107.4 ms | 111.2 ms | 44.6 |
| Argon2id 64 MiB / t=2 | 216.3 ms | 127.1 ms | 176.2 ms | 172.7 ms | 23.9 |
| Argon2id 64 MiB / t=3 | 241.6 ms | 247.2 ms | 355.8 ms | 234.3 ms | 17.5 |

Validation on this Node 24 development workspace: 102 unit tests passed,
including a real bcrypt regression for a 72-byte prefix and distinct
suffixes; TypeScript and focused ESLint checks passed. The sandbox blocks
the tsx CLI's IPC listener, so the equivalent direct Node command was used:

```sh
node --import tsx --test tests/*.test.ts
npx tsc --noEmit
npx eslint lib/password-service.ts lib/argon2id-password.ts tests/password-service.test.ts scripts/benchmark-passwords.ts
```

Do not make test pass/fail depend on timing. Repeat on target hardware with
realistic competing load, failed/missing-account and mixed-algorithm traffic,
and monitor peak process/container memory, event-loop responsiveness,
throughput and tail latency. Budget concurrent operations and keep rate limits
ahead of hashing. Tune upward only if there is safe headroom. The starting
profile is not a final production performance or security assessment.

## Next steps (before writing modern hashes)

1. Add a legacy adapter around bcrypt and dispatch by an explicitly recognized
   stored format. Keep raw legacy password semantics and never expose the
   format or verification reason to a client.
2. Establish and test comparable work across missing, invalid and both
   supported account formats (including deliberate dummy-match failure).
   Dual verification may cost much more; benchmark the resulting login flow.
3. Deploy read support before writing anything new. Add the new Unicode
   registration policy and adopt hashNew only when all instances can read it.
4. After successful verification, only consider transparent legacy migration
   for well-formed, already-NFC input occupying **less than** 72 UTF-8 bytes.
   At/above the boundary, or where normalization would change the submitted
   input, retain the old hash and provide a secure explicit password change.
   Do not rehash a failed password or downgrade a stronger modern profile.
5. Add conditional account updates (compare-and-swap against the verified
   stored hash). A concurrent change must not be overwritten; re-read and
   re-verify or fail the request. Add unit and PostgreSQL integration coverage.
6. Test deployment/rollback with both formats, preserve user/character IDs,
   and keep bcrypt verification until legacy accounts have safely migrated.

References:
- https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html
- https://github.com/ranisalt/node-argon2
- https://www.rfc-editor.org/rfc/rfc9106
