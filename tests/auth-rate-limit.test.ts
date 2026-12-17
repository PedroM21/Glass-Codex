import assert from "node:assert/strict";
import test from "node:test";
import { createAuthHandlers, type AccountStore } from "../lib/auth-handlers";
import { createAuthRateLimiter } from "../lib/auth-rate-limit";
import { createRateLimitKeyFactory } from "../lib/rate-limit-key";
import { getTrustedClientIp } from "../lib/client-ip";
import type { RateLimitStore, RateLimitPolicy } from "../lib/rate-limit-store";

const secret = "01".repeat(32);
const keys = createRateLimitKeyFactory(secret);
const now = new Date("2026-01-01T09:00:00Z");
const body = { username: "writer", password: "test passphrase long enough", email: "writer@example.test" };
const ip = "192.0.2.10";
function request(path: "login" | "register", data = JSON.stringify(body), origin = "https://glass-codex.test", address = ip) {
  return new Request(`https://glass-codex.test/api/auth/${path}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "x-forwarded-for": address },
    body: data,
  });
}

function fixture(options: { deny?: string; fail?: boolean; missingSecret?: boolean } = {}) {
  const calls: { key: string; policy: RateLimitPolicy; now: Date }[] = [];
  const counts = new Map<string, number>();
  let lookups = 0, accounts = 0, sessions = 0;
  // A fixed-clock test double; real PostgreSQL replenishment/concurrency
  // is tested in rate-limit-store.integration.ts.
  const store: RateLimitStore = {
    async consume(key, policy, at) {
      calls.push({ key, policy, now: at });
      if (options.fail) throw new Error("private database error");
      const count = counts.get(key) ?? 0;
      if (options.deny === key || count >= policy.capacity) {
        return { allowed: false, retryAfterSeconds: Math.ceil(policy.refillIntervalMs / 1000) };
      }
      counts.set(key, count + 1);
      return { allowed: true };
    },
  };
  const accountStore: AccountStore = {
    async replacePasswordHash() { assert.fail("Unexpected upgrade"); },
    async findByUsername() { lookups++; return undefined; },
    async create(account) { accounts++; return { id: 12, username: account.username }; },
  };
  const limiter = createAuthRateLimiter(store, {
    getIp: (req) => getTrustedClientIp(req, { NODE_ENV: "production", VERCEL: "1" }),
    createKeys: () => createRateLimitKeyFactory(options.missingSecret ? "" : secret),
    now: () => now,
  });
  const handlers = createAuthHandlers(accountStore, { async create() { sessions++; } }, limiter);
  return { ...handlers, calls, counts, work: () => ({ lookups, accounts, sessions }) };
}
const noWork = { lookups: 0, accounts: 0, sessions: 0 };

test("cross-origin authentication does not consume permits or reach account storage", async () => {
  const f = fixture();
  for (const path of ["login", "register"] as const) {
    assert.equal((await f[path](request(path, undefined, "https://other.test"))).status, 403);
  }
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.work(), noWork);
});

test("IP rejection precedes JSON parsing and uses generic 429 with retry hint", async () => {
  const f = fixture({ deny: keys.loginIp(ip) });
  const req = request("login", "{invalid");
  const res = await f.login(req);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), "180");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("Set-Cookie"), null);
  assert.equal(req.bodyUsed, false);
  assert.deepEqual(f.calls.map(c => c.key), [keys.loginIp(ip)]);
  assert.deepEqual(f.work(), noWork);
});

test("malformed login body consumes only IP permit", async () => {
  const f = fixture();
  assert.equal((await f.login(request("login", "{invalid"))).status, 400);
  assert.deepEqual(f.calls.map(c => c.key), [keys.loginIp(ip)]);
  assert.deepEqual(f.work(), noWork);
});

test("username denial happens after IP and before account lookup", async () => {
  const f = fixture({ deny: keys.loginUsername("writer") });
  const res = await f.login(request("login", JSON.stringify({ ...body, username: "  writer  " })));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), "180");
  assert.deepEqual(await res.json(), { success: false, message: "Too many requests. Please try again later." });
  assert.deepEqual(f.calls.map(c => c.key), [keys.loginIp(ip), keys.loginUsername("writer")]);
  assert.equal(f.counts.get(keys.loginIp(ip)), 1);
  assert.deepEqual(f.work(), noWork);
});

test("valid inputs use both exact login policies before returning ordinary 401", async () => {
  const f = fixture();
  assert.equal((await f.login(request("login"))).status, 401);
  assert.deepEqual(f.calls, [
    { key: keys.loginIp(ip), policy: { capacity: 30, refillIntervalMs: 30_000 }, now },
    { key: keys.loginUsername("writer"), policy: { capacity: 5, refillIntervalMs: 180_000 }, now },
  ]);
  assert.deepEqual(f.work(), { lookups: 1, accounts: 0, sessions: 0 });
});

test("username quota is shared across independent IP buckets", async () => {
  const f = fixture();
  for (let i = 1; i <= 5; i++) {
    assert.equal((await f.login(request("login", undefined, undefined, `192.0.2.${i}`))).status, 401);
  }
  assert.equal((await f.login(request("login", undefined, undefined, "192.0.2.6"))).status, 429);
  assert.equal(f.work().lookups, 5);
});

test("registration denial prevents parsing, account creation and session creation", async () => {
  const f = fixture({ deny: keys.registrationIp(ip) });
  const req = request("register", "{invalid");
  const res = await f.register(req);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), "720");
  assert.equal(res.headers.get("Set-Cookie"), null);
  assert.equal(req.bodyUsed, false);
  assert.deepEqual(f.work(), noWork);
});

test("registration uses separate IP scope and allowed request creates account and session", async () => {
  const f = fixture({ deny: keys.loginIp(ip) });
  assert.equal((await f.login(request("login"))).status, 429);
  const res = await f.register(request("register"));
  assert.equal(res.status, 201);
  assert.match(res.headers.get("Set-Cookie") ?? "", /HttpOnly/);
  assert.deepEqual(f.calls[1], { key: keys.registrationIp(ip), policy: { capacity: 5, refillIntervalMs: 720_000 }, now });
  assert.deepEqual(f.work(), { lookups: 0, accounts: 1, sessions: 1 });
});

test("limiter failure and missing secret fail closed with generic 503", async () => {
  for (const options of [{ fail: true }, { missingSecret: true }]) {
    const f = fixture(options);
    for (const path of ["login", "register"] as const) {
      const res = await f[path](request(path));
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("Cache-Control"), "no-store");
      assert.equal(res.headers.get("Set-Cookie"), null);
      assert.deepEqual(await res.json(), { success: false, message: "Authentication temporarily unavailable. Please try again later." });
    }
    assert.deepEqual(f.work(), noWork);
  }
});

test("invalid trusted IP fails closed before accessing the rate-limit store", async () => {
  const f = fixture();
  assert.equal((await f.login(request("login", undefined, undefined, "invalid"))).status, 503);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.work(), noWork);
});
