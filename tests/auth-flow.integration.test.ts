import assert from "node:assert/strict";
import test from "node:test";
import { allowAuthRateLimiter } from "./helpers/allow-auth-rate-limiter";
import bcrypt from "bcryptjs";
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

test("register then log in with the same account using real bcrypt and opaque sessions", async () => {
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
    await bcrypt.compare(registration.password, store.accounts[0].passwordHash),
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
