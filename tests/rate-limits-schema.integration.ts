import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq, inArray, lte } from "drizzle-orm";
import { rateLimitsTable } from "../db/schemas/schema";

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
  throw new Error("Refusing rate-limit schema tests outside local glass_codex_test");
}

const pool = new Pool({ connectionString, max: 2 });
const db = drizzle({ client: pool });
const updatedAt = new Date("2026-01-01T09:00:00.000Z");
const expiresAt = new Date("2026-01-01T09:15:00.000Z");
const keys = new Set<string>();
function fixture(overrides: Partial<typeof rateLimitsTable.$inferInsert> = {}) {
  const row = {
    key: randomBytes(32).toString("hex"),
    tokens: "2.75000000",
    updatedAt,
    expiresAt,
    ...overrides,
  };
  // Track only keys generated for this suite (never arbitrary invalid fixtures).
  if (!overrides.key) keys.add(row.key);
  return row;
}
test.after(async () => {
  try {
    if (keys.size) await db.delete(rateLimitsTable).where(inArray(rateLimitsTable.key, [...keys]));
  } finally {
    await pool.end();
  }
});
function hasSqlState(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === code) return true;
  return "cause" in error && typeof error.cause === "object" &&
    error.cause !== null && "code" in error.cause && error.cause.code === code;
}

test("rate-limit bucket preserves fractional numeric balance and UTC instants", async () => {
  const row = fixture();
  const [saved] = await db.insert(rateLimitsTable).values(row).returning();
  assert.equal(saved.key, row.key);
  assert.equal(saved.tokens, "2.75000000");
  assert.equal(typeof saved.tokens, "string");
  assert.equal(saved.updatedAt.toISOString(), updatedAt.toISOString());
  assert.equal(saved.expiresAt.toISOString(), expiresAt.toISOString());
});

test("numeric precision and scale round extra decimal places and reject overflow", async () => {
  const [saved] = await db.insert(rateLimitsTable).values(fixture({ tokens: "0.123456789" })).returning();
  assert.equal(saved.tokens, "0.12345679");
  await assert.rejects(
    () => db.insert(rateLimitsTable).values(fixture({ tokens: "100000000.00000000" })),
    (error) => hasSqlState(error, "22003"),
  );
});

test("primary key prevents duplicate buckets", async () => {
  const row = fixture();
  await db.insert(rateLimitsTable).values(row);
  await assert.rejects(
    () => db.insert(rateLimitsTable).values(row),
    (error) => hasSqlState(error, "23505"),
  );
});

test("database rejects negative and NaN balances", async () => {
  for (const tokens of ["-0.00000001", "NaN"]) {
    await assert.rejects(
      () => db.insert(rateLimitsTable).values(fixture({ tokens })),
      (error) => hasSqlState(error, "23514"),
    );
  }
});

test("database rejects malformed bucket keys", async () => {
  for (const key of ["too-short", "A".repeat(64), "g".repeat(64)]) {
    await assert.rejects(
      () => db.insert(rateLimitsTable).values(fixture({ key })),
      (error) => hasSqlState(error, "23514"),
    );
  }
});

test("database rejects reversed or infinite timestamps", async () => {
  await assert.rejects(
    () => db.insert(rateLimitsTable).values(fixture({ expiresAt: new Date(updatedAt.getTime() - 1) })),
    (error) => hasSqlState(error, "23514"),
  );
  const row = fixture();
  await assert.rejects(
    () => pool.query('INSERT INTO rate_limits ("key", "tokens", "updatedAt", "expiresAt") VALUES ($1, $2, $3, $4)', [row.key, row.tokens, updatedAt, "infinity"]),
    (error) => hasSqlState(error, "23514"),
  );
});

test("expiration cleanup predicate selects only eligible fixture buckets including exact boundary", async () => {
  const expired = fixture({ expiresAt: new Date(expiresAt.getTime() - 1) });
  const boundary = fixture();
  const active = fixture({ expiresAt: new Date(expiresAt.getTime() + 1) });
  await db.insert(rateLimitsTable).values([expired, boundary, active]);
  const rows = await db.select({ key: rateLimitsTable.key }).from(rateLimitsTable).where(
    and(inArray(rateLimitsTable.key, [expired.key, boundary.key, active.key]), lte(rateLimitsTable.expiresAt, expiresAt)),
  );
  assert.deepEqual(new Set(rows.map((row) => row.key)), new Set([expired.key, boundary.key]));
});

test("migration creates the cleanup index and primary-key index", async () => {
  const result = await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'rate_limits'");
  const names = result.rows.map((row: { indexname: string }) => row.indexname);
  assert.ok(names.includes("rate_limits_expires_at_idx"));
  assert.ok(names.includes("rate_limits_pkey"));
});
