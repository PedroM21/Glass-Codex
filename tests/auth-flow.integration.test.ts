import assert from "node:assert/strict";
import test from "node:test";
import { allowAuthRateLimiter } from "./helpers/allow-auth-rate-limiter";
import bcrypt from "bcryptjs";
import { passwordService } from "../lib/password-service";
import {
  createAuthHandlers,
  type AccountStore,
  type NewAccount,
  type StoredAccount,
} from "../lib/auth-handlers";
import { verifySession, verifySessionRequest } from "../lib/session-service";
import { createSessionLogoutHandler } from "../lib/session-logout";
import { AuthenticationError } from "../lib/auth";
import { hashSessionToken } from "../lib/session-token";
import type { NewSession, SessionStore } from "../lib/session-store";
import { getSessionToken } from "../lib/session";


// A test double: it behaves like a tiny account database but uses no network.
class InMemoryAccountStore implements AccountStore {
  accounts: Array<StoredAccount & { email: string }> = [];
  nextId = 1;

  async findByUsername(username: string): Promise<StoredAccount | undefined> {
    return this.accounts.find((account) => account.username === username);
  }

  async replacePasswordHash(id: number, expected: string, replacement: string) {
    const row = this.accounts.find(a => a.id === id && a.passwordHash === expected);
    if (!row) return false;
    row.passwordHash = replacement;
    return true;
  }

  async create(input: NewAccount): Promise<{ id: number; username: string }> {
    if (
      this.accounts.some(
        (account) =>
          account.username === input.username || account.email === input.email,
      )
    ) {
      throw Object.assign(new Error("Duplicate account"), { code: "23505" });
    }

    const account = { ...input, id: this.nextId++ };
    this.accounts.push(account);
    return { id: account.id, username: account.username };
  }
}

class InMemorySessionStore implements SessionStore {
  rows: NewSession[] = [];
  constructor(private accounts: InMemoryAccountStore) {}

  async create(session: NewSession) {
    this.rows.push(session);
  }

  async findActiveUser(tokenHash: string, now: Date) {
    const row = this.rows.find((r) => r.tokenHash === tokenHash && r.expiresAt > now);
    const user = this.accounts.accounts.find((a) => a.id === row?.userId);
    return user ? { id: user.id, username: user.username } : undefined;
  }

  async revokeByTokenHash(tokenHash: string) {
    this.rows = this.rows.filter((r) => r.tokenHash !== tokenHash);
  }

  async revokeByUserId(userId: number) {
    this.rows = this.rows.filter((r) => r.userId !== userId);
  }
}

function jsonRequest(path: string, body: unknown): Request {
  return new Request(`https://glass-codex.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://glass-codex.test" },
    body: JSON.stringify(body),
  });
}

const registration = {
  username: "writer",
  email: "writer@example.com",
  password: "a long test passphrase",
};

test("register then log in with the same account using real Argon2id and opaque sessions", async () => {
  const store = new InMemoryAccountStore();
  const sessions = new InMemorySessionStore(store);
  const { register, login } = createAuthHandlers(store, sessions, allowAuthRateLimiter);

  const created = await register(jsonRequest("/api/auth/register", registration));
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("Cache-Control"), "no-store");

  const registeredBody = await created.json();
  assert.deepEqual(registeredBody.data.user, { id: 1, username: "writer" });
  assert.equal(registeredBody.data.user.passwordHash, undefined);
  assert.equal(registeredBody.data.token, undefined);
  const registerCookie = created.headers.get("Set-Cookie");
  assert.match(registerCookie ?? "", /HttpOnly/);
  assert.match(registerCookie ?? "", /SameSite=Lax/);
  const registeredToken = getSessionToken(
    new Request("https://glass-codex.test/", {
      headers: { Cookie: registerCookie!.split(";")[0] },
    }),
  );
  assert.ok(registeredToken);
  assert.deepEqual(await verifySession(sessions, registeredToken), {
    id: 1,
    username: "writer",
  });

  assert.equal(store.accounts.length, 1);
  assert.notEqual(store.accounts[0].passwordHash, registration.password);
  assert.equal(
    await passwordService.verifyModern(registration.password, store.accounts[0].passwordHash),
    true,
  );

  const signedIn = await login(
    jsonRequest("/api/auth/login", {
      username: registration.username,
      password: registration.password,
    }),
  );
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.headers.get("Cache-Control"), "no-store");

  const loginBody = await signedIn.json();
  assert.deepEqual(loginBody.data.user, { id: 1, username: "writer" });
  assert.equal(loginBody.data.token, undefined);
  const loginCookie = signedIn.headers.get("Set-Cookie");
  assert.match(loginCookie ?? "", /HttpOnly/);
  const signedInToken = getSessionToken(
    new Request("https://glass-codex.test/", {
      headers: { Cookie: loginCookie!.split(";")[0] },
    }),
  );
  assert.ok(signedInToken);
  assert.notEqual(signedInToken, registeredToken);
  assert.equal(sessions.rows.length, 2);
  assert.ok(sessions.rows.some((r) => r.tokenHash === hashSessionToken(signedInToken)));
  assert.deepEqual(await verifySession(sessions, signedInToken), {
    id: 1,
    username: "writer",
  });
});

test("wrong password and unknown username return the same 401 response", async () => {
  const store = new InMemoryAccountStore();
  const sessions = new InMemorySessionStore(store);
  const { register, login } = createAuthHandlers(store, sessions, allowAuthRateLimiter);
  await register(jsonRequest("/api/auth/register", registration));

  const incorrect = await login(
    jsonRequest("/api/auth/login", { username: "writer", password: "wrong" }),
  );
  const unknown = await login(
    jsonRequest("/api/auth/login", { username: "nobody", password: "wrong" }),
  );

  assert.equal(incorrect.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(await incorrect.json(), await unknown.json());
  assert.equal(incorrect.headers.get("Set-Cookie"), null);
  assert.equal(unknown.headers.get("Set-Cookie"), null);
  assert.equal(sessions.rows.length, 1);
});

test("invalid registration is rejected before reaching the account store", async () => {
  const store = new InMemoryAccountStore();
  const sessions = new InMemorySessionStore(store);
  const { register } = createAuthHandlers(store, sessions, allowAuthRateLimiter);

  const response = await register(
    jsonRequest("/api/auth/register", {
      ...registration,
      email: "not-an-email",
    }),
  );

  assert.equal(response.status, 400);
  assert.equal(store.accounts.length, 0);
});

test("duplicate username returns 409 without inserting another account", async () => {
  const store = new InMemoryAccountStore();
  const sessions = new InMemorySessionStore(store);
  const { register } = createAuthHandlers(store, sessions, allowAuthRateLimiter);

  await register(jsonRequest("/api/auth/register", registration));
  const response = await register(
    jsonRequest("/api/auth/register", {
      ...registration,
      email: "different@example.com",
    }),
  );

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    success: false,
    message: "Account already exists",
  });
  assert.equal(store.accounts.length, 1);
});

test("duplicate email also returns 409", async () => {
  const store = new InMemoryAccountStore();
  const sessions = new InMemorySessionStore(store);
  const { register } = createAuthHandlers(store, sessions, allowAuthRateLimiter);

  await register(jsonRequest("/api/auth/register", registration));
  const response = await register(
    jsonRequest("/api/auth/register", {
      ...registration,
      username: "anotherWriter",
    }),
  );

  assert.equal(response.status, 409);
  assert.equal(store.accounts.length, 1);
});

test("malformed JSON returns 400 rather than 500", async () => {
  const store = new InMemoryAccountStore();
  const sessions = new InMemorySessionStore(store);
  const { login } = createAuthHandlers(store, sessions, allowAuthRateLimiter);
  const request = new Request("https://glass-codex.test/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://glass-codex.test" },
    body: "{invalid",
  });

  const response = await login(request);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    success: false,
    message: "Malformed JSON body",
  });
});

test("unexpected account-store failure returns a generic 500", async () => {
  const store: AccountStore = {
    async replacePasswordHash() { assert.fail("Unexpected upgrade"); },
    async findByUsername() {
      throw new Error("Synthetic database outage");
    },
    async create() {
      throw new Error("Synthetic database outage");
    },
  };
  const { login } = createAuthHandlers(store, { async create() { assert.fail("Unexpected session creation"); } }, allowAuthRateLimiter);

  const response = await login(
    jsonRequest("/api/auth/login", {
      username: "writer",
      password: registration.password,
    }),
  );

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    success: false,
    message: "Internal server error",
  });
});

test("complete lifecycle: login cookie verifies, logout revokes, and copied cookie fails", async () => {
  const accounts = new InMemoryAccountStore();
  const sessions = new InMemorySessionStore(accounts);
  const { register, login } = createAuthHandlers(accounts, sessions, allowAuthRateLimiter);
  await register(jsonRequest("/api/auth/register", registration));
  const response = await login(jsonRequest("/api/auth/login", registration));
  assert.equal(response.status, 200);
  const cookie = response.headers.get("Set-Cookie")!.split(";")[0];
  const authenticated = new Request("https://glass-codex.test/api/auth/me", { headers: { Cookie: cookie } });
  assert.deepEqual(await verifySessionRequest(sessions, authenticated), { id: 1, username: "writer" });
  const logout = await createSessionLogoutHandler(sessions)(
    new Request("https://glass-codex.test/api/auth/logout", {
      method: "POST",
      headers: { Cookie: cookie, Origin: "https://glass-codex.test" },
    }),
  );
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
  await assert.rejects(() => verifySessionRequest(sessions, authenticated), AuthenticationError);
  assert.equal(sessions.rows.length, 1);
});

test("session insertion failure during registration returns 500, not duplicate-account 409", async () => {
  const accounts = new InMemoryAccountStore();
  const { register } = createAuthHandlers(accounts, {
    async create() { throw Object.assign(new Error("session digest conflict"), { code: "23505" }); },
  }, allowAuthRateLimiter);
  const response = await register(jsonRequest("/api/auth/register", registration));
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("Set-Cookie"), null);
  assert.equal(accounts.accounts.length, 1);
  const sessions = new InMemorySessionStore(accounts);
  const { login } = createAuthHandlers(accounts, sessions, allowAuthRateLimiter);
  assert.equal((await login(jsonRequest("/api/auth/login", registration))).status, 200);
});

test("session insertion failure during login returns 500 without issuing cookie", async () => {
  const accounts = new InMemoryAccountStore();
  const sessions = new InMemorySessionStore(accounts);
  await createAuthHandlers(accounts, sessions, allowAuthRateLimiter).register(jsonRequest("/api/auth/register", registration));
  const { login } = createAuthHandlers(accounts, {
    async create() { throw new Error("synthetic session storage failure"); },
  }, allowAuthRateLimiter);
  const response = await login(jsonRequest("/api/auth/login", registration));
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("Set-Cookie"), null);
});

test("a successful legacy login migrates once and preserves the account and sessions", async () => {
  const store = new InMemoryAccountStore();
  const sessions = new InMemorySessionStore(store);
  const { login } = createAuthHandlers(store, sessions, allowAuthRateLimiter);
  const input = { ...registration, password: "old secret" };
  const passwordHash = await bcrypt.hash(input.password, 10);
  const user = await store.create({ username: input.username, email: input.email, passwordHash });
  const attempt = (password: string) => login(jsonRequest("/api/auth/login", { ...input, password }));
  assert.equal((await attempt("wrong")).status, 401);
  assert.equal(store.accounts[0].passwordHash, passwordHash);
  assert.equal((await attempt(input.password)).status, 200);
  const migrated = store.accounts[0].passwordHash;
  assert.ok(await passwordService.verifyModern(input.password, migrated));
  assert.equal((await attempt(input.password)).status, 200);
  assert.equal(store.accounts[0].passwordHash, migrated);
  assert.deepEqual(sessions.rows.map(row => row.userId), [user.id, user.id]);
});

test("ambiguous legacy passwords retain their original hash", async () => {
  for (const password of ["🌙".repeat(18), "🌙".repeat(18) + "suffix", "Cafe\u0301"]) {
    const store = new InMemoryAccountStore();
    const { login } = createAuthHandlers(store, new InMemorySessionStore(store), allowAuthRateLimiter);
    const passwordHash = await bcrypt.hash(password, 10);
    await store.create({ username: registration.username, email: registration.email, passwordHash });
    const response = await login(jsonRequest("/api/auth/login", { ...registration, password }));
    assert.equal(response.status, 200);
    assert.equal(store.accounts[0].passwordHash, passwordHash);
  }
});

test("a lost migration race rechecks the current credential before session creation", async () => {
  for (const outcome of ["migrated", "changed", "deleted", "error"]) {
    const store = new InMemoryAccountStore();
    const sessions = new InMemorySessionStore(store);
    const { login } = createAuthHandlers(store, sessions, allowAuthRateLimiter);
    const passwordHash = await bcrypt.hash(registration.password, 10);
    await store.create({ username: registration.username, email: registration.email, passwordHash });
    store.replacePasswordHash = async (_id, _expected, replacement) => {
      if (outcome === "error") throw new Error("synthetic database failure");
      if (outcome === "deleted") store.accounts.pop();
      else store.accounts[0].passwordHash = outcome === "migrated"
        ? replacement : await passwordService.hashNew("different password");
      return false;
    };
    const response = await login(jsonRequest("/api/auth/login", registration));
    assert.equal(response.status, outcome === "migrated" ? 200 : outcome === "error" ? 500 : 401);
    assert.equal(response.headers.has("Set-Cookie"), outcome === "migrated");
    assert.equal(sessions.rows.length, outcome === "migrated" ? 1 : 0);
  }
});

test("registration and login agree on NFC and use the entire long password", async () => {
  const store = new InMemoryAccountStore();
  const sessions = new InMemorySessionStore(store);
  const { register, login } = createAuthHandlers(store, sessions, allowAuthRateLimiter);
  const prefix = "🌙".repeat(18);
  const input = { ...registration, password: prefix + "Cafe\u0301" };
  assert.equal((await register(jsonRequest("/api/auth/register", input))).status, 201);
  const attempt = (password: string) => login(jsonRequest("/api/auth/login", { ...input, password }));
  assert.equal((await attempt(prefix + "different")).status, 401);
  assert.equal((await attempt(prefix + "Café")).status, 200);
  assert.equal(sessions.rows.length, 2);
});
