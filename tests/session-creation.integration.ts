import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { sessionsTable, usersTable } from "../db/schemas/schema";
import { createDrizzleSessionStore } from "../lib/drizzle-session-store";
import { createSession } from "../lib/session-service";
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
