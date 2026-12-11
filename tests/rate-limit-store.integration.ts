import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray, and, lte } from "drizzle-orm";
import { rateLimitsTable } from "../db/schemas/schema";
import { createDrizzleRateLimitStore } from "../lib/drizzle-rate-limit-store";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL must target disposable local PostgreSQL");
const target = new URL(url);
if (!["postgres:", "postgresql:"].includes(target.protocol) ||
    !["localhost", "127.0.0.1"].includes(target.hostname) ||
    target.pathname !== "/glass_codex_test" || target.search !== "") {
  throw new Error("Refusing rate-limit tests outside local glass_codex_test");
}

const pool = new Pool({ connectionString: url, max: 8 });
const db = drizzle({ client: pool });
const store = createDrizzleRateLimitStore(db);
const start = new Date("2026-01-01T09:00:00.000Z");
const at = (ms: number) => new Date(start.getTime() + ms);
const policy = { capacity: 5, refillIntervalMs: 180_000 };
const keys: string[] = [];
function key() {
  const value = randomBytes(32).toString("hex");
  keys.push(value);
  return value;
}
async function row(key: string) {
  const [saved] = await db.select().from(rateLimitsTable).where(eq(rateLimitsTable.key, key));
  assert.ok(saved);
  return saved;
}
test.after(async () => {
  try {
    if (keys.length) await db.delete(rateLimitsTable).where(inArray(rateLimitsTable.key, keys));
  } finally { await pool.end(); }
});

test("initial insert consumes one permit and subsequent requests exhaust the bucket", async () => {
  const k = key();
  assert.deepEqual(await store.consume(k, policy, start), { allowed: true });
  assert.equal((await row(k)).tokens, "4.00000000");
  for (let i = 0; i < 4; i++) assert.equal((await store.consume(k, policy, start)).allowed, true);
  const before = await row(k);
  assert.equal(before.tokens, "0.00000000");
  assert.deepEqual(await store.consume(k, policy, start), { allowed: false, retryAfterSeconds: 180 });
  assert.deepEqual(await row(k), before);
});

test("replenishes fractional permits and caps the balance at capacity", async () => {
  const k = key();
  await store.consume(k, policy, start);
  await store.consume(k, policy, start);
  assert.equal((await store.consume(k, policy, at(90_000))).allowed, true);
  assert.equal((await row(k)).tokens, "2.50000000");
  assert.equal((await store.consume(k, policy, at(10_000_000))).allowed, true);
  assert.equal((await row(k)).tokens, "4.00000000");
});

test("denials preserve the last successful timestamp and permit exact boundary recovery", async () => {
  const k = key();
  const p = { capacity: 1, refillIntervalMs: 180_000 };
  await store.consume(k, p, start);
  const before = await row(k);
  for (const ms of [1, 10, 90_000, 179_999]) {
    assert.equal((await store.consume(k, p, at(ms))).allowed, false);
    assert.deepEqual(await row(k), before);
  }
  assert.equal((await store.consume(k, p, at(180_000))).allowed, true);
  assert.equal((await row(k)).tokens, "0.00000000");
});

test("successful replenishment rounds down to eight places", async () => {
  const k = key();
  const p = { capacity: 3, refillIntervalMs: 3 };
  await store.consume(k, p, start);
  await store.consume(k, p, at(2));
  assert.equal((await row(k)).tokens, "1.66666666");
});

test("out-of-order timestamps never refill or move the stored clock backwards", async () => {
  const k = key();
  const p = { capacity: 2, refillIntervalMs: 1000 };
  await store.consume(k, p, at(2000));
  assert.equal((await store.consume(k, p, at(1000))).allowed, true);
  const saved = await row(k);
  assert.equal(saved.tokens, "0.00000000");
  assert.equal(saved.updatedAt.getTime(), at(2000).getTime());
  assert.equal(saved.expiresAt.getTime(), at(4000).getTime());
  assert.equal((await store.consume(k, p, at(2999))).allowed, false);
  assert.equal((await store.consume(k, p, at(3000))).allowed, true);
});

test("concurrent creation of one bucket admits exactly its capacity", async () => {
  const k = key();
  const decisions = await Promise.all(Array.from({ length: 24 }, () => store.consume(k, policy, start)));
  assert.equal(decisions.filter((d) => d.allowed).length, 5);
  assert.equal((await row(k)).tokens, "0.00000000");
});

test("concurrent requests for one remaining permit admit only one", async () => {
  const k = key();
  const p = { capacity: 2, refillIntervalMs: 1000 };
  await store.consume(k, p, start);
  const results = await Promise.all(Array.from({ length: 12 }, () => store.consume(k, p, start)));
  assert.equal(results.filter((d) => d.allowed).length, 1);
  assert.equal((await row(k)).tokens, "0.00000000");
});

test("independent buckets do not share capacity", async () => {
  const a = key(), b = key();
  const p = { capacity: 1, refillIntervalMs: 1000 };
  await store.consume(a, p, start);
  assert.equal((await store.consume(a, p, start)).allowed, false);
  assert.equal((await store.consume(b, p, start)).allowed, true);
});

test("cleanup horizon is no earlier than complete refill and reinitialization is equivalent", async () => {
  const a = key(), b = key();
  const p = { capacity: 2, refillIntervalMs: 1000 };
  for (const k of [a, b]) {
    await store.consume(k, p, start);
    await store.consume(k, p, start);
  }
  const removedEarly = await db.delete(rateLimitsTable).where(and(eq(rateLimitsTable.key, a), lte(rateLimitsTable.expiresAt, at(1999)))).returning();
  assert.equal(removedEarly.length, 0);
  const removed = await db.delete(rateLimitsTable).where(and(eq(rateLimitsTable.key, a), lte(rateLimitsTable.expiresAt, at(2000)))).returning();
  assert.equal(removed.length, 1);
  assert.equal((await store.consume(a, p, at(2000))).allowed, true);
  assert.equal((await store.consume(b, p, at(2000))).allowed, true);
  assert.equal((await row(a)).tokens, (await row(b)).tokens);
});

test("invalid input cannot create a row", async () => {
  const k = key();
  await assert.rejects(() => store.consume(k, { capacity: 0, refillIntervalMs: 1000 }, start), /policy/);
  assert.equal((await db.select().from(rateLimitsTable).where(eq(rateLimitsTable.key, k))).length, 0);
});
