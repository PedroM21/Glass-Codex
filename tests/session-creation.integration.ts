import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { sessionsTable, usersTable } from "../db/schemas/schema";
import { createDrizzleSessionStore } from "../lib/drizzle-session-store";
import { createSession, verifySession, verifySessionRequest, revokeSession, revokeAllUserSessions } from "../lib/session-service";
import { AuthenticationError } from "../lib/auth";
import { createSessionLogoutHandler } from "../lib/session-logout";
import { sessionCookieName } from "../lib/session";
import { hashSessionToken } from "../lib/session-token";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error("TEST_DATABASE_URL must target disposable local PostgreSQL");
}
const target = new URL(connectionString);
if (
  !["postgres:", "postgresql:"].includes(target.protocol) ||
  !["localhost", "127.0.0.1"].includes(target.hostname) ||
  target.pathname !== "/glass_codex_test" ||
  target.search !== ""
) {
  throw new Error("Refusing to run session creation tests outside local glass_codex_test");
}

const pool = new Pool({ connectionString, max: 2 });
const db = drizzle({ client: pool });
const store = createDrizzleSessionStore(db);
test.after(async () => { await pool.end(); });

async function withUser(run: (userId: number) => Promise<void>) {
  const suffix = randomUUID();
  const [user] = await db.insert(usersTable).values({
    username: `session-create-${suffix}`,
    email: `${suffix}@example.test`,
    passwordHash: "unused-test-fixture",
  }).returning({ id: usersTable.id });
  try {
    await run(user.id);
  } finally {
    await db.delete(usersTable).where(eq(usersTable.id, user.id));
  }
}

test("session creation stores a digest, owner, and expiration in real PostgreSQL", async () => {
  await withUser(async (userId) => {
    const now = new Date();
    const result = await createSession(store, userId, now);
    const rows = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, userId));

    assert.equal(rows.length, 1);
    assert.equal(rows[0].tokenHash, hashSessionToken(result.token));
    assert.notEqual(rows[0].tokenHash, result.token);
    assert.equal(rows[0].userId, userId);
    assert.equal(rows[0].expiresAt.getTime(), now.getTime() + 14_400_000);
    assert.equal(rows[0].expiresAt.getTime(), result.expiresAt.getTime());
    assert.ok(rows[0].createdAt instanceof Date);
  });
});

test("the real adapter inserts separate sessions for the same account", async () => {
  await withUser(async (userId) => {
    const [desktop, laptop] = await Promise.all([
      createSession(store, userId),
      createSession(store, userId),
    ]);
    const rows = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, userId));
    assert.equal(rows.length, 2);
    assert.deepEqual(
      new Set(rows.map((row) => row.tokenHash)),
      new Set([hashSessionToken(desktop.token), hashSessionToken(laptop.token)]),
    );
  });
});

test("session creation rejects a nonexistent account through the foreign key", async () => {
  await withUser(async (userId) => {
    await db.delete(usersTable).where(eq(usersTable.id, userId));
    await assert.rejects(() => createSession(store, userId), (error: unknown) => {
      if (typeof error !== "object" || error === null) return false;
      if ("code" in error && error.code === "23503") return true;
      return "cause" in error && typeof error.cause === "object" &&
        error.cause !== null && "code" in error.cause && error.cause.code === "23503";
    });
  });
});

test("the joined lookup returns the owning user's current public identity", async () => {
  await withUser(async (firstId) => {
    await withUser(async (secondId) => {
      const now = new Date();
      const first = await createSession(store, firstId, now);
      const second = await createSession(store, secondId, now);
      const newUsername = `renamed-${randomUUID()}`;
      await db.update(usersTable).set({ username: newUsername }).where(eq(usersTable.id, firstId));

      const req = new Request("https://glass-codex.test/api/auth/me", {
        headers: { Cookie: `${sessionCookieName()}=${first.token}` },
      });
      assert.deepEqual(await verifySessionRequest(store, req, now), {
        id: firstId,
        username: newUsername,
      });
      assert.equal((await verifySession(store, second.token, now)).id, secondId);
    });
  });
});

test("the SQL expiration predicate rejects sessions at the exact expiry boundary", async () => {
  await withUser(async (userId) => {
    const session = await createSession(store, userId, new Date());
    const end = session.expiresAt.getTime();
    assert.equal((await verifySession(store, session.token, new Date(end - 1))).id, userId);
    for (const at of [end, end + 1]) {
      await assert.rejects(
        () => verifySession(store, session.token, new Date(at)),
        AuthenticationError,
      );
    }
  });
});

test("a stored token digest cannot be used as a session credential", async () => {
  await withUser(async (userId) => {
    const now = new Date();
    const session = await createSession(store, userId, now);
    await assert.rejects(
      () => verifySession(store, hashSessionToken(session.token), now),
      AuthenticationError,
    );
  });
});

test("deleting a session row makes that credential unusable without affecting another session", async () => {
  await withUser(async (userId) => {
    const now = new Date();
    const desktop = await createSession(store, userId, now);
    const laptop = await createSession(store, userId, now);
    await db.delete(sessionsTable).where(eq(sessionsTable.tokenHash, hashSessionToken(desktop.token)));
    await assert.rejects(() => verifySession(store, desktop.token, now), AuthenticationError);
    assert.equal((await verifySession(store, laptop.token, now)).id, userId);
  });
});

test("server-side logout removes the credential in PostgreSQL and expires the cookie", async () => {
  await withUser(async (userId) => {
    const now = new Date();
    const desktop = await createSession(store, userId, now);
    const laptop = await createSession(store, userId, now);
    const logout = createSessionLogoutHandler(store);
    const req = new Request("https://glass-codex.test/api/auth/logout", {
      method: "POST",
      headers: {
        Origin: "https://glass-codex.test",
        Cookie: `${sessionCookieName()}=${desktop.token}`,
      },
    });
    const response = await logout(req);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
    await assert.rejects(() => verifySession(store, desktop.token, now), AuthenticationError);
    assert.equal((await verifySession(store, laptop.token, now)).id, userId);
    assert.equal((await logout(req)).status, 200);
    const rows = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, userId));
    assert.deepEqual(rows.map((row) => row.tokenHash), [hashSessionToken(laptop.token)]);
  });
});

test("account-wide revocation deletes only the specified user's sessions", async () => {
  await withUser(async (firstId) => {
    await withUser(async (secondId) => {
      const now = new Date();
      const first = await createSession(store, firstId, now);
      const second = await createSession(store, firstId, now);
      const other = await createSession(store, secondId, now);
      await revokeAllUserSessions(store, firstId);
      await revokeAllUserSessions(store, firstId);
      for (const token of [first.token, second.token]) {
        await assert.rejects(() => verifySession(store, token, now), AuthenticationError);
      }
      assert.equal((await verifySession(store, other.token, now)).id, secondId);
      assert.equal((await db.select().from(usersTable).where(eq(usersTable.id, firstId))).length, 1);
    });
  });
});

test("revocation removes an expired session without affecting other rows", async () => {
  await withUser(async (userId) => {
    const now = new Date();
    const expired = await createSession(store, userId, new Date(now.getTime() - 18_000_000));
    const active = await createSession(store, userId, now);
    await assert.rejects(() => verifySession(store, expired.token, now), AuthenticationError);
    await revokeSession(store, expired.token);
    const rows = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, userId));
    assert.deepEqual(rows.map((row) => row.tokenHash), [hashSessionToken(active.token)]);
  });
});
