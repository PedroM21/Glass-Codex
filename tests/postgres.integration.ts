import assert from "node:assert/strict";
import test from "node:test";
import { allowAuthRateLimiter } from "./helpers/allow-auth-rate-limiter";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { passwordService } from "../lib/password-service";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { usersTable, sessionsTable } from "../db/schemas/schema";
import { createAuthHandlers } from "../lib/auth-handlers";
import { createDrizzleAccountStore } from "../lib/drizzle-account-store";
import { createDrizzleSessionStore } from "../lib/drizzle-session-store";
import { verifySession, verifySessionRequest } from "../lib/session-service";
import { createSessionLogoutHandler } from "../lib/session-logout";
import { AuthenticationError } from "../lib/auth";
import { hashSessionToken } from "../lib/session-token";
import { getSessionToken } from "../lib/session";

// Only an explicitly configured, local, disposable PostgreSQL database is allowed.
// Tests must not import the production db/index.ts connection.
const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error("TEST_DATABASE_URL must target a disposable local PostgreSQL database");
}
const target = new URL(connectionString);
if (
  !["postgres:", "postgresql:"].includes(target.protocol) ||
  !["localhost", "127.0.0.1"].includes(target.hostname) ||
  target.pathname !== "/glass_codex_test" || target.search !== ""
) {
  throw new Error("Refusing to run database integration tests outside local glass_codex_test");
}

const pool = new Pool({ connectionString, max: 2 });
const testDb = drizzle({ client: pool });
const accountStore = createDrizzleAccountStore(testDb);
const sessionStore = createDrizzleSessionStore(testDb);
const { register, login } = createAuthHandlers(accountStore, sessionStore, allowAuthRateLimiter);

test.after(async () => {
  await pool.end();
});

function post(path: "register" | "login", data: object): Request {
  return new Request(`https://glass-codex.test/api/auth/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://glass-codex.test" },
    body: JSON.stringify(data),
  });
}

function uniqueRegistration() {
  const suffix = randomUUID().slice(0, 12);
  return {
    username: `dbtest_${suffix}`,
    email: `dbtest_${suffix}@example.com`,
    password: "a strong test passphrase",
  };
}

test("existing Drizzle migrations created users with unique constraints", async () => {
  const result = await pool.query(
    `SELECT constraint_name FROM information_schema.table_constraints
     WHERE table_schema = 'public' AND table_name = 'users'
       AND constraint_type = 'UNIQUE'`,
  );
  const names = new Set(result.rows.map((row: { constraint_name: string }) => row.constraint_name));
  assert.equal(names.has("users_username_unique"), true);
  assert.equal(names.has("users_email_unique"), true);
});

test("register and log in using real PostgreSQL, Drizzle, Argon2id and database sessions", async () => {
  const input = uniqueRegistration();
  const registered = await register(post("register", input));
  assert.equal(registered.status, 201);
  const registeredBody = await registered.json();
  const userId: number = registeredBody.data.user.id;
  assert.equal(typeof userId, "number");

  const [stored] = await testDb.select().from(usersTable)
    .where(eq(usersTable.id, userId));
  assert.equal(stored.username, input.username);
  assert.equal(stored.email, input.email);
  assert.notEqual(stored.passwordHash, input.password);
  assert.equal(await passwordService.verifyModern(input.password, stored.passwordHash), true);

  const loggedIn = await login(post("login", {
    username: input.username,
    password: input.password,
  }));
  assert.equal(loggedIn.status, 200);
  const body = await loggedIn.json();
  assert.equal(body.data.token, undefined);
  const cookie = loggedIn.headers.get("Set-Cookie");
  assert.match(cookie ?? "", /HttpOnly/);
  const token = getSessionToken(
    new Request("https://glass-codex.test/", {
      headers: { Cookie: cookie!.split(";")[0] },
    }),
  );
  assert.ok(token);
  assert.deepEqual(await verifySession(sessionStore, token), {
    id: userId,
    username: input.username,
  });
  assert.equal(body.data.user.passwordHash, undefined);
  const rows = await testDb.select().from(sessionsTable).where(eq(sessionsTable.userId, userId));
  assert.equal(rows.length, 2);
  assert.ok(rows.some((row) => row.tokenHash === hashSessionToken(token)));
  assert.ok(rows.every((row) => row.tokenHash !== token));
});

test("PostgreSQL rejects duplicate username and email, returning HTTP 409", async () => {
  const input = uniqueRegistration();
  const original = await register(post("register", input));
  assert.equal(original.status, 201);

  const duplicateName = await register(post("register", {
    ...input,
    email: `other_${randomUUID().slice(0, 12)}@example.com`,
  }));
  const duplicateEmail = await register(post("register", {
    ...input,
    username: `other_${randomUUID().slice(0, 12)}`,
  }));
  for (const response of [duplicateName, duplicateEmail]) {
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      success: false,
      message: "Account already exists",
    });
  }
});

test("Drizzle account adapter returns undefined for missing users", async () => {
  const result = await accountStore.findByUsername(
    `missing_${randomUUID().slice(0, 12)}`,
  );
  assert.equal(result, undefined);
});

test("existing account signs in and copied cookie cannot authenticate after logout", async () => {
  const input = uniqueRegistration();
  const passwordHash = await bcrypt.hash(input.password, 10);
  const user = await accountStore.create({ username: input.username, email: input.email, passwordHash });
  try {
    const first = await login(post("login", input));
    const second = await login(post("login", input));
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const cookie1 = first.headers.get("Set-Cookie")!.split(";")[0];
    const cookie2 = second.headers.get("Set-Cookie")!.split(";")[0];
    assert.notEqual(cookie1, cookie2);
    const req = (cookie: string) => new Request("https://glass-codex.test/api/auth/me", { headers: { Cookie: cookie } });
    assert.deepEqual(await verifySessionRequest(sessionStore, req(cookie1)), user);
    const logout = await createSessionLogoutHandler(sessionStore)(new Request("https://glass-codex.test/api/auth/logout", {
      method: "POST", headers: { Cookie: cookie1, Origin: "https://glass-codex.test" },
    }));
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
    await assert.rejects(() => verifySessionRequest(sessionStore, req(cookie1)), AuthenticationError);
    assert.deepEqual(await verifySessionRequest(sessionStore, req(cookie2)), user);
  } finally {
    await testDb.delete(usersTable).where(eq(usersTable.id, user.id));
  }
});

test("legacy login upgrades only the verified PostgreSQL row and rejects stale writes", async (t) => {
  const input = uniqueRegistration();
  const original = await bcrypt.hash(input.password, 10);
  const user = await accountStore.create({
    username: input.username, email: input.email, passwordHash: original,
  });
  t.after(async () => { await testDb.delete(usersTable).where(eq(usersTable.id, user.id)); });
  assert.equal((await login(post("login", { ...input, password: "wrong" }))).status, 401);
  assert.equal((await accountStore.findByUsername(input.username))?.passwordHash, original);
  assert.equal((await login(post("login", input))).status, 200);
  const updated = await accountStore.findByUsername(input.username);
  assert.ok(updated);
  assert.equal(updated.id, user.id);
  assert.ok(await passwordService.verifyModern(input.password, updated.passwordHash));
  assert.equal(await accountStore.replacePasswordHash(user.id, original, "stale"), false);
  assert.equal((await login(post("login", input))).status, 200);
  assert.deepEqual(await accountStore.findByUsername(input.username), updated);
});
