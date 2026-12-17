import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { createAuthHandlers, type AccountStore } from "../lib/auth-handlers";
import { BCRYPT_COST, DUMMY_PASSWORD_HASH, type ComparePassword } from "../lib/password";
import type { AuthRateLimiter } from "../lib/auth-rate-limit";
import { allowAuthRateLimiter } from "./helpers/allow-auth-rate-limiter";

import { createPasswordService, DUMMY_ARGON2ID } from "../lib/password-service";
import { createArgon2idAdapter } from "../lib/argon2id-password";

const password = "a long test passphrase";
const realHash = bcrypt.hashSync(password, BCRYPT_COST);
const account = { id: 12, username: "writer", passwordHash: realHash };
function request(username: string, suppliedPassword = password, origin = "https://glass-codex.test") {
  return new Request("https://glass-codex.test/api/auth/login", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: suppliedPassword }),
  });
}

function fixture(limiter: AuthRateLimiter = allowAuthRateLimiter, compare: ComparePassword = bcrypt.compare) {
  const calls: { password: string; hash: string }[] = [];
  const userIds: number[] = [];
  let lookups = 0;
  const store: AccountStore = {
    async findByUsername(username) {
      lookups++;
      return username === account.username ? account : undefined;
    },
    async replacePasswordHash() { return true; },
    async create() { throw new Error("Unexpected account creation"); },
  };
  const modernCalls: string[] = [];
  const adapter = createArgon2idAdapter();
  const passwords = createPasswordService({
    ...adapter,
    async verify(input, hash) {
      modernCalls.push(hash);
      return adapter.verify(input, hash);
    },
  }, async (password, hash) => {
    calls.push({ password, hash });
    return compare(password, hash);
  });
  const { login } = createAuthHandlers(store, {
    async create(session) { userIds.push(session.userId); },
  }, limiter, passwords);
  return { login, calls, modernCalls, userIds, lookups: () => lookups };
}

test("dummy hash is a bcrypt hash with the same cost as legacy account hashes", async () => {
  assert.match(DUMMY_PASSWORD_HASH, /^\$2[aby]\$10\$[./A-Za-z0-9]{53}$/);
  assert.equal(bcrypt.getRounds(DUMMY_PASSWORD_HASH), BCRYPT_COST);
  assert.equal(bcrypt.getRounds(realHash), BCRYPT_COST);
  assert.equal(await bcrypt.compare(password, DUMMY_PASSWORD_HASH), false);
});

test("wrong password and missing account each invoke real bcrypt exactly once and return identical failures", async () => {
  const f = fixture();
  const wrong = await f.login(request("writer", "wrong"));
  const missing = await f.login(request("missing", "wrong"));
  assert.deepEqual(f.calls, [
    { password: "wrong", hash: realHash },
    { password: "wrong", hash: DUMMY_PASSWORD_HASH },
  ]);
  assert.deepEqual(f.modernCalls, [DUMMY_ARGON2ID, DUMMY_ARGON2ID]);
  assert.equal(f.lookups(), 2);
  for (const response of [wrong, missing]) {
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("Set-Cookie"), null);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), { success: false, message: "Invalid username or password" });
  }
  assert.deepEqual(f.userIds, []);
});

test("correct password uses the real hash and creates a session for the existing account", async () => {
  const f = fixture();
  const response = await f.login(request("writer"));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Set-Cookie") ?? "", /HttpOnly/);
  assert.deepEqual(f.calls, [{ password, hash: realHash }]);
  assert.deepEqual(f.userIds, [12]);
});

test("even a successful dummy comparison cannot authenticate a missing account", async () => {
  const f = fixture(allowAuthRateLimiter, async () => true);
  const response = await f.login(request("missing"));
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("Set-Cookie"), null);
  assert.deepEqual(f.calls, [{ password, hash: DUMMY_PASSWORD_HASH }]);
  assert.deepEqual(f.userIds, []);
});

test("origin, input and rate-limit rejections still skip lookup and bcrypt", async () => {
  const blocked = () => Promise.resolve(new Response(null, { status: 429 }));
  const fixtures = [
    { f: fixture(), req: request("writer", password, "https://other.test"), status: 403 },
    { f: fixture(), req: request(""), status: 400 },
    { f: fixture({ ...allowAuthRateLimiter, loginIp: blocked }), req: request("writer"), status: 429 },
    { f: fixture({ ...allowAuthRateLimiter, loginUsername: blocked }), req: request("writer"), status: 429 },
  ];
  for (const { f, req, status } of fixtures) {
    assert.equal((await f.login(req)).status, status);
    assert.equal(f.lookups(), 0);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.modernCalls, []);
    assert.deepEqual(f.userIds, []);
  }
});

test("unexpected password comparison failure returns generic 500 without issuing a session", async () => {
  const f = fixture(allowAuthRateLimiter, async () => { throw new Error("private comparison failure"); });
  for (const username of ["writer", "missing"]) {
    const response = await f.login(request(username));
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("Set-Cookie"), null);
    assert.deepEqual(await response.json(), { success: false, message: "Internal server error" });
  }
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.userIds, []);
});
