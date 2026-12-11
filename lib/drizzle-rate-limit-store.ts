import { sql } from "drizzle-orm";
import type { TablesRelationalConfig } from "drizzle-orm/relations";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { rateLimitsTable } from "@/db/schemas/schema";
import { validateRateLimitInput } from "./rate-limit-policy";
import type { RateLimitStore } from "./rate-limit-store";

export function createDrizzleRateLimitStore<
  TQueryResult extends PgQueryResultHKT,
  TFullSchema extends Record<string, unknown>,
  TSchema extends TablesRelationalConfig,
>(database: PgDatabase<TQueryResult, TFullSchema, TSchema>): RateLimitStore {
  return {
    async consume(key, policy, now) {
      const horizonMs = validateRateLimitInput(key, policy, now);
      const capacity = policy.capacity;
      const refillIntervalMs = policy.refillIntervalMs;
      const requestedAt = new Date(now.getTime());

      // EXCLUDED is the proposed insert, not the existing bucket.
      const requestedTime = sql`excluded."updatedAt"`;
      const effectiveTime = sql`greatest(${rateLimitsTable.updatedAt}, ${requestedTime})`;
      // extract(epoch) is numeric in PostgreSQL 16. Use integer division
      // in units of 10^-8 permits to round replenishment down, never up.
      const refill = sql`case
        when ${requestedTime} > ${rateLimitsTable.updatedAt} then
          div(extract(epoch from (${requestedTime} - ${rateLimitsTable.updatedAt}))
            * 1000 * 100000000, ${refillIntervalMs}::numeric) * 0.00000001
        else 0::numeric
      end`;
      const available = sql`least(${capacity}::numeric, ${rateLimitsTable.tokens} + (${refill}))`;

      // The primary key serializes competing upserts on the same bucket.
      // No separate read, and no balance or clock updates on denial.
      const rows = await database
        .insert(rateLimitsTable)
        .values({
          key,
          tokens: String(capacity - 1),
          updatedAt: requestedAt,
          expiresAt: new Date(requestedAt.getTime() + horizonMs),
        })
        .onConflictDoUpdate({
          target: rateLimitsTable.key,
          set: {
            tokens: sql`${available} - 1`,
            updatedAt: effectiveTime,
            expiresAt: sql`${effectiveTime} + ${horizonMs}::bigint * interval '1 millisecond'`,
          },
          setWhere: sql`${available} >= 1`,
        })
        .returning({ key: rateLimitsTable.key });

      // RETURNING is empty when the conflict update's WHERE is false.
      // A full refill interval is a coarse estimate, not a reservation.
      return rows.length === 1
        ? { allowed: true }
        : { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(refillIntervalMs / 1000)) };
    },
  };
}
