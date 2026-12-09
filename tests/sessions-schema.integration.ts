import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, and, gt } from "drizzle-orm";
import { sessionsTable, usersTable } from "../db/schemas/schema";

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
  throw new Error("Refusing to run session tests outside local glass_codex_test");
}

const pool = new Pool({ connectionString, max: 2 });
const db = drizzle({ client: pool });

test.after(async () => { await pool.end(); });

// These fixture hashes are random 64-character hex values, not live credentials.
function fixtureHash() {
  return randomBytes(32).toString("hex");
}

async function withUser(run: (userId: number) => Promise<void>) {
  const suffix = randomUUID();
  const [user] = await db.insert(usersTable).values({
    username: `session-test-${suffix}`,
    email: `${suffix}@example.test`,
    passwordHash: "unused-test-fixture",
  }).returning({ id: usersTable.id });
  try {
    await run(user.id);
  } finally {
    await db.delete(usersTable).where(eq(usersTable.id, user.id));
  }
}

async function insertSession(userId: number, tokenHash = fixtureHash(), expiresAt = new Date(Date.now() + 3_600_000)) {
  const [session] = await db.insert(sessionsTable)
    .values({ userId, tokenHash, expiresAt }).returning();
  return session;
}

function hasSqlState(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === code) return true;
  return "cause" in error && typeof error.cause === "object" &&
    error.cause !== null && "code" in error.cause && error.cause.code === code;
}

test("one account may have multiple sessions and deleting one preserves the other and the account", async () => {
  await withUser(async (userId) => {
    const desktop = await insertSession(userId);
    const laptop = await insertSession(userId);
    assert.notEqual(desktop.id, laptop.id);
    assert.equal(desktop.userId, userId);
    assert.ok(desktop.createdAt instanceof Date);
    assert.ok(desktop.expiresAt instanceof Date);

    await db.delete(sessionsTable).where(eq(sessionsTable.id, desktop.id));
    const remaining = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, userId));
    assert.deepEqual(remaining.map((row) => row.id), [laptop.id]);
    const users = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.id, userId));
    assert.equal(users.length, 1);
  });
});

test("PostgreSQL enforces globally unique session token hashes", async () => {
  await withUser(async (firstId) => {
    await withUser(async (secondId) => {
      const hash = fixtureHash();
      await insertSession(firstId, hash);
      await assert.rejects(() => insertSession(secondId, hash), (error) => hasSqlState(error, "23505"));
    });
  });
});

test("a session cannot reference a deleted or nonexistent account", async () => {
  await withUser(async (userId) => {
    await db.delete(usersTable).where(eq(usersTable.id, userId));
    await assert.rejects(() => insertSession(userId), (error) => hasSqlState(error, "23503"));
  });
});

test("deleting an account cascades to all of its sessions", async () => {
  await withUser(async (userId) => {
    await insertSession(userId);
    await insertSession(userId);
    await db.delete(usersTable).where(eq(usersTable.id, userId));
    const remaining = await db.select().from(sessionsTable).where(eq(sessionsTable.userId, userId));
    assert.equal(remaining.length, 0);
  });
});

test("an expiration predicate distinguishes expired and active rows", async () => {
  await withUser(async (userId) => {
    const now = new Date();
    await insertSession(userId, fixtureHash(), new Date(now.getTime() - 1000));
    const active = await insertSession(userId, fixtureHash(), new Date(now.getTime() + 3_600_000));
    const rows = await db.select().from(sessionsTable)
      .where(and(eq(sessionsTable.userId, userId), gt(sessionsTable.expiresAt, now)));
    assert.deepEqual(rows.map((row) => row.id), [active.id]);
  });
});

test("the migration creates indexes for user lookup and expiration cleanup", async () => {
  const result = await pool.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'sessions'",
  );
  const names = result.rows.map((row: { indexname: string }) => row.indexname);
  assert.ok(names.includes("sessions_user_id_idx"));
  assert.ok(names.includes("sessions_expires_at_idx"));
  assert.ok(names.includes("sessions_tokenHash_unique"));
});
