import assert from "node:assert/strict";
import test from "node:test";
import { createSession } from "../lib/session-service";
import { hashSessionToken, isSessionToken } from "../lib/session-token";
import type { NewSession, SessionStore } from "../lib/session-store";

type SessionWriter = Pick<SessionStore, "create">;

class InMemorySessionStore implements SessionWriter {
  readonly sessions: NewSession[] = [];

  async create(session: NewSession): Promise<void> {
    this.sessions.push(session);
  }
}

const now = new Date("2026-01-01T09:00:00.000Z");

test("creates a session, stores only its hash and returns its raw token", async () => {
  const store = new InMemorySessionStore();
  const result = await createSession(store, 12, now);

  assert.equal(isSessionToken(result.token), true);
  assert.equal(store.sessions.length, 1);
  assert.deepEqual(store.sessions[0], {
    userId: 12,
    tokenHash: hashSessionToken(result.token),
    expiresAt: result.expiresAt,
  });
  assert.notEqual(store.sessions[0].tokenHash, result.token);
  assert.equal("token" in store.sessions[0], false);
});

test("sets a fixed four-hour expiration without mutating the supplied clock", async () => {
  const store = new InMemorySessionStore();
  const clock = new Date(now);
  const result = await createSession(store, 12, clock);

  assert.equal(result.expiresAt.toISOString(), "2026-01-01T13:00:00.000Z");
  assert.equal(store.sessions[0].expiresAt.getTime(), result.expiresAt.getTime());
  assert.equal(clock.getTime(), now.getTime());
});

test("creates independent credentials for two sessions of the same account", async () => {
  const store = new InMemorySessionStore();
  const first = await createSession(store, 12, now);
  const second = await createSession(store, 12, now);

  assert.notEqual(first.token, second.token);
  assert.equal(store.sessions.length, 2);
  assert.notEqual(store.sessions[0].tokenHash, store.sessions[1].tokenHash);
  assert.ok(store.sessions.every((row) => row.userId === 12));
});

test("waits for storage to finish before returning a session credential", async () => {
  let finish!: () => void;
  const pendingInsert = new Promise<void>((resolve) => { finish = resolve; });
  const store: SessionWriter = { create: () => pendingInsert };
  let completed = false;
  const result = createSession(store, 12, now).then((session) => {
    completed = true;
    return session;
  });

  await Promise.resolve();
  assert.equal(completed, false);
  finish();
  assert.equal(isSessionToken((await result).token), true);
  assert.equal(completed, true);
});

test("propagates a storage failure without returning a credential", async () => {
  const failure = new Error("Synthetic database outage");
  const store: SessionWriter = {
    async create() { throw failure; },
  };
  await assert.rejects(() => createSession(store, 12, now), (error) => error === failure);
});

test("rejects invalid user IDs and invalid expiration before storage", async () => {
  const store = new InMemorySessionStore();
  for (const id of [0, -1, 1.5, NaN, Infinity, 2_147_483_648]) {
    await assert.rejects(() => createSession(store, id, now), /Invalid session user ID/);
  }
  await assert.rejects(
    () => createSession(store, 12, new Date(NaN)),
    /Invalid session expiration/,
  );
  assert.equal(store.sessions.length, 0);
});
