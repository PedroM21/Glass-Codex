import { and, eq, gt } from "drizzle-orm";
import type { TablesRelationalConfig } from "drizzle-orm/relations";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { sessionsTable, usersTable } from "@/db/schemas/schema";
import type { SessionStore } from "./session-store";

// Share the same session queries between Neon HTTP and local PostgreSQL tests.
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

    async findActiveUser(tokenHash, now) {
      const [user] = await database
        .select({ id: usersTable.id, username: usersTable.username })
        .from(sessionsTable)
        .innerJoin(usersTable, eq(sessionsTable.userId, usersTable.id))
        .where(
          and(
            eq(sessionsTable.tokenHash, tokenHash),
            gt(sessionsTable.expiresAt, now),
          ),
        )
        .limit(1);

      return user;
    },

    async revokeByTokenHash(tokenHash) {
      await database.delete(sessionsTable)
        .where(eq(sessionsTable.tokenHash, tokenHash));
    },

    async revokeByUserId(userId) {
      await database.delete(sessionsTable)
        .where(eq(sessionsTable.userId, userId));
    },
  };
}
