import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray } from "drizzle-orm";
import { rateLimitsTable, sessionsTable, usersTable } from "../db/schemas/schema";
import { createAuthHandlers } from "../lib/auth-handlers";
import { createAuthRateLimiter } from "../lib/auth-rate-limit";
import { createDrizzleAccountStore } from "../lib/drizzle-account-store";
import { createDrizzleSessionStore } from "../lib/drizzle-session-store";
import { createDrizzleRateLimitStore } from "../lib/drizzle-rate-limit-store";
import { createRateLimitKeyFactory } from "../lib/rate-limit-key";
import { getTrustedClientIp } from "../lib/client-ip";
import { verifySessionRequest } from "../lib/session-service";
import { createSessionLogoutHandler } from "../lib/session-logout";
import { AuthenticationError } from "../lib/auth";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL must target disposable local PostgreSQL");
const target = new URL(url);
if (!["postgres:", "postgresql:"].includes(target.protocol) ||
    !["localhost", "127.0.0.1"].includes(target.hostname) ||
    target.pathname !== "/glass_codex_test" || target.search !== "") {
  throw new Error("Refusing authentication security tests outside local glass_codex_test");
}

// Independent pools model two application instances sharing one database.
const poolA = new Pool({ connectionString: url, max: 4 });
const poolB = new Pool({ connectionString: url, max: 4 });
const dbA = drizzle({ client: poolA });
const dbB = drizzle({ client: poolB });
test.after(async () => { await Promise.all([poolA.end(), poolB.end()]); });

const origin = "https://glass-codex.test";
const ip = "192.0.2.10";
const start = Date.parse("2026-01-01T09:00:00.000Z");
const password = "a strong test passphrase";

function post(path: "login" | "register", input: object | string, address = ip, requestOrigin = origin) {
  return new Request(`${origin}/api/auth/${path}`, {
    method: "POST",
    headers: {
      Origin: requestOrigin,
      "Content-Type": "application/json",
      "x-forwarded-for": address,
    },
    body: typeof input === "string" ? input : JSON.stringify(input),
  });
}

function authenticatedRequest(cookie: string) {
  return new Request(`${origin}/api/auth/me`, { headers: { Cookie: cookie } });
}

function cookieFrom(response: Response) {
  const header = response.headers.get("Set-Cookie");
  assert.ok(header);
  assert.match(header, /HttpOnly/);
  return header.split(";")[0];
}

async function assertLimited(response: Response, retryAfter: string) {
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), retryAfter);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Set-Cookie"), null);
  assert.deepEqual(await response.json(), {
    success: false, message: "Too many requests. Please try again later.",
  });
}

async function withFixture(run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const f = fixture();
  try {
    await run(f);
  } finally {
    await f.cleanup();
  }
}

function fixture() {
  // Unique secret per test isolates buckets even when using the same test IP.
  // Both handlers in this fixture use the same secret.
  const secret = randomBytes(32).toString("hex");
  const derived = createRateLimitKeyFactory(secret);
  const bucketKeys = new Set<string>();
  const usernames = new Set<string>();
  let time = start;

  function track(key: string) {
    bucketKeys.add(key);
    return key;
  }
  const keys = {
    loginIp: (value: string) => track(derived.loginIp(value)),
    loginUsername: (value: string) => track(derived.loginUsername(value)),
    registrationIp: (value: string) => track(derived.registrationIp(value)),
  };

  function handlers(db: typeof dbA) {
    return createAuthHandlers(
      createDrizzleAccountStore(db),
      createDrizzleSessionStore(db),
      createAuthRateLimiter(createDrizzleRateLimitStore(db), {
        createKeys: () => keys,
        getIp: (req) => getTrustedClientIp(req, { NODE_ENV: "production", VERCEL: "1" }),
        now: () => new Date(time),
      }),
    );
  }

  const accountStore = createDrizzleAccountStore(dbA);
  const sessionStore = createDrizzleSessionStore(dbA);

  function input() {
    const username = `security_${randomUUID()}`;
    usernames.add(username);
    return { username, email: `${username}@example.test`, password };
  }

  async function seedAccount() {
    const credentials = input();
    const user = await accountStore.create({
      username: credentials.username,
      email: credentials.email,
      passwordHash: await bcrypt.hash(credentials.password, 10),
    });
    return { credentials, user };
  }

  async function bucket(key: string) {
    const [saved] = await dbA.select().from(rateLimitsTable).where(eq(rateLimitsTable.key, key));
    return saved;
  }

  async function sessions(userId: number) {
    return dbA.select().from(sessionsTable).where(eq(sessionsTable.userId, userId));
  }

  async function cleanup() {
    try {
      // Deleting fixture users also cascades to their fixture sessions.
      if (usernames.size) await dbA.delete(usersTable).where(inArray(usersTable.username, [...usernames]));
    } finally {
      if (bucketKeys.size) await dbA.delete(rateLimitsTable).where(inArray(rateLimitsTable.key, [...bucketKeys]));
    }
  }

  return {
    a: handlers(dbA), b: handlers(dbB), keys, input, seedAccount, bucket,
    sessions, sessionStore, accountStore, cleanup,
    advance: (ms: number) => { time += ms; },
  };
}

test("concurrent correct logins across independent pools issue only five usable sessions", async () => {
  await withFixture(async (f) => {
    const { credentials, user } = await f.seedAccount();
    const responses = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      (i % 2 === 0 ? f.a : f.b).login(post("login", credentials)),
    ));
    const allowed = responses.filter(r => r.status === 200);
    const denied = responses.filter(r => r.status === 429);
    assert.equal(allowed.length, 5);
    assert.equal(denied.length, 7);
    const cookies = allowed.map(cookieFrom);
    assert.equal(new Set(cookies).size, 5);
    for (const cookie of cookies) {
      assert.deepEqual(await verifySessionRequest(f.sessionStore, authenticatedRequest(cookie)), user);
    }
    for (const response of denied) await assertLimited(response, "180");
    assert.equal((await f.sessions(user.id)).length, 5);
    assert.equal((await f.bucket(f.keys.loginUsername(credentials.username))).tokens, "0.00000000");
    assert.equal((await f.bucket(f.keys.loginIp(ip))).tokens, "18.00000000");
  });
});

test("concurrent registration permits five accounts and creates nothing for denied inputs", async () => {
  await withFixture(async (f) => {
    const inputs = Array.from({ length: 8 }, () => f.input());
    const responses = await Promise.all(inputs.map((input, i) =>
      (i % 2 === 0 ? f.a : f.b).register(post("register", input)),
    ));
    assert.equal(responses.filter(r => r.status === 201).length, 5);
    assert.equal(responses.filter(r => r.status === 429).length, 3);
    const rows = await dbA.select().from(usersTable).where(inArray(usersTable.username, inputs.map(i => i.username)));
    assert.equal(rows.length, 5);
    for (const [i, response] of responses.entries()) {
      const user = rows.find(r => r.username === inputs[i].username);
      if (response.status === 429) {
        await assertLimited(response, "720");
        assert.equal(user, undefined);
      } else {
        assert.ok(user);
        assert.equal((await f.sessions(user.id)).length, 1);
        assert.deepEqual(await verifySessionRequest(f.sessionStore, authenticatedRequest(cookieFrom(response))),
          { id: user.id, username: user.username });
      }
    }
    assert.equal((await f.bucket(f.keys.registrationIp(ip))).tokens, "0.00000000");
    assert.equal(await f.bucket(f.keys.loginIp(ip)), undefined);
  });
});

test("username quota recovers at the exact refill boundary, with no IP refund on denial", async () => {
  await withFixture(async (f) => {
    const { credentials, user } = await f.seedAccount();
    for (let i = 0; i < 5; i++) {
      assert.equal((await f.a.login(post("login", { ...credentials, password: "wrong" }))).status, 401);
    }
    const k = f.keys.loginUsername(credentials.username);
    const empty = await f.bucket(k);
    assert.equal(empty.tokens, "0.00000000");
    await assertLimited(await f.b.login(post("login", credentials)), "180");
    assert.deepEqual(await f.bucket(k), empty);
    assert.equal((await f.bucket(f.keys.loginIp(ip))).tokens, "24.00000000");

    f.advance(179_999);
    await assertLimited(await f.a.login(post("login", credentials)), "180");
    assert.deepEqual(await f.bucket(k), empty);
    assert.equal((await f.sessions(user.id)).length, 0);

    f.advance(1);
    const response = await f.b.login(post("login", credentials));
    assert.equal(response.status, 200);
    assert.deepEqual(await verifySessionRequest(f.sessionStore, authenticatedRequest(cookieFrom(response))), user);
    assert.equal((await f.sessions(user.id)).length, 1);
    assert.equal((await f.bucket(k)).tokens, "0.00000000");
  });
});

test("username limit is shared across IPs and independent of another username", async () => {
  await withFixture(async (f) => {
    const first = f.input();
    const { credentials: other, user } = await f.seedAccount();
    for (let i = 1; i <= 5; i++) {
      assert.equal((await f.a.login(post("login", first, `192.0.2.${i}`))).status, 401);
    }
    await assertLimited(await f.b.login(post("login", first, "192.0.2.6")), "180");
    const response = await f.b.login(post("login", other, "192.0.2.6"));
    assert.equal(response.status, 200);
    assert.deepEqual(await verifySessionRequest(f.sessionStore, authenticatedRequest(cookieFrom(response))), user);
    assert.equal((await f.bucket(f.keys.loginUsername(first.username))).tokens, "0.00000000");
    assert.equal((await f.bucket(f.keys.loginIp("192.0.2.6"))).tokens, "28.00000000");
  });
});

test("IP exhaustion rejects before body parsing while registration remains independent", async () => {
  await withFixture(async (f) => {
    for (let i = 0; i < 30; i++) {
      assert.equal((await f.a.login(post("login", "{invalid"))).status, 400);
    }
    const input = f.input();
    const blocked = post("login", input);
    await assertLimited(await f.b.login(blocked), "180");
    assert.equal(blocked.bodyUsed, false);
    assert.equal(await f.bucket(f.keys.loginUsername(input.username)), undefined);
    assert.equal((await f.bucket(f.keys.loginIp(ip))).tokens, "0.00000000");
    const registered = await f.b.register(post("register", input));
    assert.equal(registered.status, 201);
    assert.equal((await f.bucket(f.keys.registrationIp(ip))).tokens, "4.00000000");
    assert.ok(await f.accountStore.findByUsername(input.username));
  });
});

test("cross-origin and invalid trusted IP requests leave no bucket or account", async () => {
  await withFixture(async (f) => {
    const input = f.input();
    for (const path of ["login", "register"] as const) {
      assert.equal((await f.a[path](post(path, input, ip, "https://other.test"))).status, 403);
      const invalid = await f.b[path](post(path, input, "invalid"));
      assert.equal(invalid.status, 503);
      assert.equal(invalid.headers.get("Set-Cookie"), null);
      assert.equal(invalid.headers.get("Cache-Control"), "no-store");
    }
    for (const k of [f.keys.loginIp(ip), f.keys.loginUsername(input.username), f.keys.registrationIp(ip)]) {
      assert.equal(await f.bucket(k), undefined);
    }
    assert.equal(await f.accountStore.findByUsername(input.username), undefined);
  });
});

test("existing authenticated session and logout still work when login is throttled", async () => {
  await withFixture(async (f) => {
    const { credentials, user } = await f.seedAccount();
    const loggedIn = await f.a.login(post("login", credentials));
    assert.equal(loggedIn.status, 200);
    const cookie = cookieFrom(loggedIn);
    for (let i = 0; i < 4; i++) {
      assert.equal((await f.b.login(post("login", { ...credentials, password: "wrong" }))).status, 401);
    }
    await assertLimited(await f.b.login(post("login", credentials)), "180");
    const key = f.keys.loginUsername(credentials.username);
    const before = await f.bucket(key);
    assert.deepEqual(await verifySessionRequest(f.sessionStore, authenticatedRequest(cookie)), user);
    const logout = await createSessionLogoutHandler(f.sessionStore)(new Request(`${origin}/api/auth/logout`, {
      method: "POST", headers: { Origin: origin, Cookie: cookie },
    }));
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
    await assert.rejects(() => verifySessionRequest(f.sessionStore, authenticatedRequest(cookie)), AuthenticationError);
    assert.equal((await f.sessions(user.id)).length, 0);
    assert.deepEqual(await f.bucket(key), before);
  });
});

test("a closed limiter connection fails closed without affecting the independent account database", async () => {
  await withFixture(async (f) => {
    const { credentials, user } = await f.seedAccount();
    const newInput = f.input();
    const closedPool = new Pool({ connectionString: url, max: 1 });
    const closedDb = drizzle({ client: closedPool });
    await closedPool.end();

    const handlers = createAuthHandlers(f.accountStore, f.sessionStore,
      createAuthRateLimiter(createDrizzleRateLimitStore(closedDb), {
        createKeys: () => f.keys,
        getIp: () => ip,
        now: () => new Date(start),
      }));
    for (const response of [
      await handlers.login(post("login", credentials)),
      await handlers.register(post("register", newInput)),
    ]) {
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(response.headers.get("Set-Cookie"), null);
      assert.deepEqual(await response.json(), {
        success: false,
        message: "Authentication temporarily unavailable. Please try again later.",
      });
    }
    assert.equal((await f.sessions(user.id)).length, 0);
    assert.equal(await f.accountStore.findByUsername(newInput.username), undefined);
    assert.equal(await f.bucket(f.keys.loginIp(ip)), undefined);
    assert.equal(await f.bucket(f.keys.registrationIp(ip)), undefined);
    assert.equal((await f.a.login(post("login", credentials))).status, 200);
  });
});

test("missing account and incorrect password have the same public failure and issue no sessions", async () => {
  await withFixture(async (f) => {
    const { credentials, user } = await f.seedAccount();
    const missing = f.input();
    const wrong = await f.a.login(post("login", { ...credentials, password: "wrong" }));
    const absent = await f.b.login(post("login", { ...missing, password: "wrong" }));
    for (const response of [wrong, absent]) {
      assert.equal(response.status, 401);
      assert.equal(response.headers.get("Set-Cookie"), null);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.deepEqual(await response.json(), { success: false, message: "Invalid username or password" });
    }
    assert.equal((await f.sessions(user.id)).length, 0);
    assert.equal(await f.accountStore.findByUsername(missing.username), undefined);
    assert.equal((await f.bucket(f.keys.loginUsername(credentials.username))).tokens, "4.00000000");
    assert.equal((await f.bucket(f.keys.loginUsername(missing.username))).tokens, "4.00000000");
    assert.equal((await f.bucket(f.keys.loginIp(ip))).tokens, "28.00000000");
  });
});
