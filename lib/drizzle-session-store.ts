import type { TablesRelationalConfig } from "drizzle-orm/relations";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { sessionsTable } from "@/db/schemas/schema";
import type { SessionStore } from "./session-store";

// Share the same insert query between Neon HTTP and local PostgreSQL tests.
export function createDrizzleSessionStore<
  TQueryResult extends PgQueryResultHKT,
  TFullSchema extends Record<string, unknown>,
  TSchema extends TablesRelationalConfig,
>(database: PgDatabase<TQueryResult, TFullSchema, TSchema>): SessionStore {
  return {
    async create({ userId, tokenHash, expiresAt }) {
      await database.insert(sessionsTable).values({
        userId,
        tokenHash,
        expiresAt,
      });
    },
  };
}
