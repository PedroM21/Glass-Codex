import assert from "node:assert/strict";
import test from "node:test";
import { AuthenticationError } from "../lib/auth";
import { handleApiError } from "../lib/api-error";
import { createSession, verifySession, verifySessionRequest } from "../lib/session-service";
import { hashSessionToken } from "../lib/session-token";
import { sessionCookieName } from "../lib/session";
import type { NewSession, SessionStore } from "../lib/session-store";

const now = new Date("2026-01-01T09:00:00.000Z");
const user = { id: 12, username: "writer" };

class InMemorySessionStore implements Pick<SessionStore, "create" | "findActiveUser"> {
  sessions: NewSession[] = [];
  lookups = 0;

  async create(session: NewSession): Promise<void> {
    this.sessions.push(session);
  }

  async findActiveUser(tokenHash: string, at: Date) {
    this.lookups++;
    const session = this.sessions.find((row) =>
      row.tokenHash === tokenHash && row.expiresAt.getTime() > at.getTime()
    );
    return session?.userId === user.id ? user : undefined;
  }
}

function request(token?: string) {
  return new Request("https://glass-codex.test/api/auth/me", {
    headers: token === undefined ? {} : { Cookie: `${sessionCookieName()}=${token}` },
  });
}

test("verifies a newly created opaque session and returns only public identity", async () => {
  const store = new InMemorySessionStore();
  const created = await createSession(store, user.id, now);
  assert.deepEqual(await verifySession(store, created.token, now), user);
  assert.deepEqual(await verifySessionRequest(store, request(created.token), now), user);
  assert.equal(store.lookups, 2);
});

test("rejects missing, malformed, and old JWT credentials before storage lookup", async () => {
  const store = new InMemorySessionStore();
  for (const value of [undefined, null, 12, "", "signed.test.jwt", "a".repeat(63)]) {
    await assert.rejects(() => verifySession(store, value, now), AuthenticationError);
  }
  await assert.rejects(() => verifySessionRequest(store, request(), now), AuthenticationError);
  assert.equal(store.lookups, 0);
});

test("queries with the digest rather than the raw token and rejects a presented digest", async () => {
  const token = "a".repeat(64);
  const digest = hashSessionToken(token);
  const store: Pick<SessionStore, "findActiveUser"> = {
    async findActiveUser(tokenHash, at) {
      assert.equal(at.getTime(), now.getTime());
      return tokenHash === digest ? user : undefined;
    },
  };
  assert.deepEqual(await verifySession(store, token, now), user);
  await assert.rejects(() => verifySession(store, digest, now), AuthenticationError);
});

test("rejects unknown tokens with the same authentication error", async () => {
  const store = new InMemorySessionStore();
  await assert.rejects(() => verifySession(store, "a".repeat(64), now), AuthenticationError);
  assert.equal(store.lookups, 1);
});

test("accepts a session just before expiration but rejects at and after expiration", async () => {
  const store = new InMemorySessionStore();
  const session = await createSession(store, user.id, now);
  const end = session.expiresAt.getTime();

  assert.deepEqual(await verifySession(store, session.token, new Date(end - 1)), user);
  for (const at of [end, end + 1]) {
    await assert.rejects(
      () => verifySession(store, session.token, new Date(at)),
      AuthenticationError,
    );
  }
});

test("preserves unexpected database failures as server errors rather than 401", async () => {
  const failure = new Error("Synthetic database outage");
  const store: Pick<SessionStore, "findActiveUser"> = {
    async findActiveUser() { throw failure; },
  };
  await assert.rejects(() => verifySession(store, "a".repeat(64), now), (error) => error === failure);
  assert.equal(handleApiError(failure, "verifySession").status, 500);
  assert.equal(handleApiError(new AuthenticationError(), "verifySession").status, 401);
});

test("rejects invalid verification time before storage lookup", async () => {
  const store = new InMemorySessionStore();
  await assert.rejects(() => verifySession(store, "a".repeat(64), new Date(NaN)), /Invalid session verification time/);
  assert.equal(store.lookups, 0);
});
