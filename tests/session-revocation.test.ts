import assert from "node:assert/strict";
import test from "node:test";
import { AuthenticationError } from "../lib/auth";
import { createSession, verifySession, revokeSession, revokeAllUserSessions } from "../lib/session-service";
import { createSessionLogoutHandler } from "../lib/session-logout";
import { hashSessionToken } from "../lib/session-token";
import { sessionCookieName } from "../lib/session";
import type { NewSession, SessionStore } from "../lib/session-store";

const now = new Date("2026-01-01T09:00:00.000Z");

class InMemorySessionStore implements SessionStore {
  sessions: NewSession[] = [];
  deletedHashes: string[] = [];

  async create(session: NewSession) {
    this.sessions.push(session);
  }

  async findActiveUser(tokenHash: string, at: Date) {
    const row = this.sessions.find((s) =>
      s.tokenHash === tokenHash && s.expiresAt.getTime() > at.getTime()
    );
    return row ? { id: row.userId, username: `writer-${row.userId}` } : undefined;
  }

  async revokeByTokenHash(tokenHash: string) {
    this.deletedHashes.push(tokenHash);
    this.sessions = this.sessions.filter((s) => s.tokenHash !== tokenHash);
  }

  async revokeByUserId(userId: number) {
    this.sessions = this.sessions.filter((s) => s.userId !== userId);
  }
}

function request(token?: string, origin = "https://glass-codex.test") {
  return new Request("https://glass-codex.test/api/auth/logout", {
    method: "POST",
    headers: {
      Origin: origin,
      ...(token === undefined ? {} : { Cookie: `${sessionCookieName()}=${token}` }),
    },
  });
}

test("revokes only the presented session using its digest", async () => {
  const store = new InMemorySessionStore();
  const desktop = await createSession(store, 12, now);
  const laptop = await createSession(store, 12, now);
  await revokeSession(store, desktop.token);
  assert.deepEqual(store.deletedHashes, [hashSessionToken(desktop.token)]);
  await assert.rejects(() => verifySession(store, desktop.token, now), AuthenticationError);
  assert.equal((await verifySession(store, laptop.token, now)).id, 12);
});

test("missing and malformed tokens do not trigger database deletion", async () => {
  const store = new InMemorySessionStore();
  for (const token of [undefined, null, 12, "", "legacy.jwt.token"]) {
    await revokeSession(store, token);
  }
  assert.equal(store.deletedHashes.length, 0);
});

test("repeated revocation and an unknown token are harmless", async () => {
  const store = new InMemorySessionStore();
  const session = await createSession(store, 12, now);
  await revokeSession(store, session.token);
  await revokeSession(store, session.token);
  await revokeSession(store, "a".repeat(64));
  assert.equal(store.sessions.length, 0);
});

test("revoking all user sessions leaves another account untouched", async () => {
  const store = new InMemorySessionStore();
  const first = await createSession(store, 12, now);
  const second = await createSession(store, 12, now);
  const other = await createSession(store, 25, now);
  await revokeAllUserSessions(store, 12);
  for (const token of [first.token, second.token]) {
    await assert.rejects(() => verifySession(store, token, now), AuthenticationError);
  }
  assert.equal((await verifySession(store, other.token, now)).id, 25);
});

test("rejects invalid account IDs before revoking all sessions", async () => {
  let calls = 0;
  const store = { async revokeByUserId() { calls++; } };
  for (const id of [0, -1, 1.5, NaN, Infinity, 2_147_483_648]) {
    await assert.rejects(() => revokeAllUserSessions(store, id), /Invalid session user ID/);
  }
  assert.equal(calls, 0);
});

test("logout revokes the session and clears the cookie", async () => {
  const store = new InMemorySessionStore();
  const session = await createSession(store, 12, now);
  const logout = createSessionLogoutHandler(store);
  const response = await logout(request(session.token));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  await assert.rejects(() => verifySession(store, session.token, now), AuthenticationError);
  assert.equal((await logout(request(session.token))).status, 200);
});

test("logout with no cookie or malformed cookie succeeds without deleting a row", async () => {
  const store = new InMemorySessionStore();
  const logout = createSessionLogoutHandler(store);
  for (const token of [undefined, "invalid", "%ZZ"]) {
    const response = await logout(request(token));
    assert.equal(response.status, 200);
    assert.match(response.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
  }
  assert.equal(store.deletedHashes.length, 0);
});

test("cross-origin logout does not delete sessions or clear cookies", async () => {
  const store = new InMemorySessionStore();
  const session = await createSession(store, 12, now);
  const logout = createSessionLogoutHandler(store);
  const response = await logout(request(session.token, "https://attacker.test"));
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("Set-Cookie"), null);
  assert.equal(store.deletedHashes.length, 0);
  assert.equal((await verifySession(store, session.token, now)).id, 12);
});

test("a database failure prevents successful logout and cookie clearing", async () => {
  const failure = new Error("Synthetic deletion failure");
  const store = { async revokeByTokenHash() { throw failure; } };
  const token = "a".repeat(64);
  await assert.rejects(() => revokeSession(store, token), (error) => error === failure);
  const response = await createSessionLogoutHandler(store)(request(token));
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("Set-Cookie"), null);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { success: false, message: "Internal server error" });
});

test("logout waits for database deletion before returning success", async () => {
  let finish!: () => void;
  const deletion = new Promise<void>((resolve) => { finish = resolve; });
  const store = { revokeByTokenHash: () => deletion };
  let finished = false;
  const response = createSessionLogoutHandler(store)(request("a".repeat(64))).then((value) => {
    finished = true;
    return value;
  });
  await Promise.resolve();
  assert.equal(finished, false);
  finish();
  assert.equal((await response).status, 200);
  assert.equal(finished, true);
});
