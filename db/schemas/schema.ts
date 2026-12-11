import {
  integer,
  pgTable,
  varchar,
  text,
  jsonb,
  timestamp,
  index,
  numeric,
  check,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import type { JSONContent } from "@tiptap/react";

export const usersTable = pgTable("users", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  username: varchar({ length: 255 }).notNull().unique(),
  passwordHash: varchar({ length: 255 }).notNull(),
  email: varchar({ length: 255 }).notNull().unique(),
  createdAt: timestamp().notNull().defaultNow(),
});

// One account may have several independently revocable sessions.
export const sessionsTable = pgTable(
  "sessions",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    tokenHash: varchar({ length: 64 }).notNull().unique(),
    userId: integer()
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    index("sessions_user_id_idx").on(table.userId),
    index("sessions_expires_at_idx").on(table.expiresAt),
  ],
);

// Shared rate-limit buckets, including unauthenticated request identities.
export const rateLimitsTable = pgTable(
  "rate_limits",
  {
    key: varchar({ length: 64 }).primaryKey(),
    tokens: numeric({ precision: 16, scale: 8 }).notNull(),
    updatedAt: timestamp({ withTimezone: true }).notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    index("rate_limits_expires_at_idx").on(table.expiresAt),
    check("rate_limits_key_format", sql`char_length(${table.key}) = 64 AND ${table.key} ~ '^[0-9a-f]+
export const charactersTable = pgTable("characters", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),

  name: varchar({ length: 255 }).notNull(),
  role: varchar({ length: 255 }).notNull(),
  age: varchar({ length: 255 }),
  species: varchar({ length: 255 }),

  coreWant: varchar({ length: 255 }),
  coreNeed: varchar({ length: 255 }),
  traits: jsonb().$type<string[]>().notNull().default([]),
  flaws: jsonb().$type<string[]>().notNull().default([]),

  backstory: jsonb().$type<JSONContent>().notNull().default({}),
  personalityNotes: jsonb().$type<JSONContent>().notNull().default({}),
  arcNotes: jsonb().$type<JSONContent>().notNull().default({}),
  relationshipNotes: jsonb().$type<JSONContent>().notNull().default({}),
  extraNotes: jsonb().$type<JSONContent>().notNull().default({}),

  createdAt: timestamp().notNull().defaultNow(),
  userId: integer()
    .notNull()
    .references(() => usersTable.id, { onDelete: "cascade" }),
});

// Character can have multiple artworks
export const artworksTable = pgTable("artworks", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  imageURL: text().notNull(),
  createdAt: timestamp().notNull().defaultNow(),
  characterId: integer()
    .notNull()
    .references(() => charactersTable.id, { onDelete: "cascade" }),
});

// Character can have multiple music themes
export const musicThemesTable = pgTable("music_themes", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  trackURL: text().notNull(),
  title: varchar({ length: 255 }).notNull(),
  createdAt: timestamp().notNull().defaultNow(),
  characterId: integer()
    .notNull()
    .references(() => charactersTable.id, { onDelete: "cascade" }),
});

// Defines relations and how TS sees them
export const usersRelations = relations(usersTable, ({ many }) => ({
  characters: many(charactersTable), // User has many characters
  sessions: many(sessionsTable),
}));

export const charactersRelations = relations(
  charactersTable,
  ({ one, many }) => ({
    user: one(usersTable, {
      fields: [charactersTable.userId],
      references: [usersTable.id],
    }), // Character belongs to User
    artworks: many(artworksTable), // Character has many artworks
    musicThemes: many(musicThemesTable), // Character has many music themes
  }),
);

export const sessionsRelations = relations(sessionsTable, ({ one }) => ({
  user: one(usersTable, {
    fields: [sessionsTable.userId],
    references: [usersTable.id],
  }),
}));
`),
    check("rate_limits_tokens_range", sql`${table.tokens} >= 0 AND ${table.tokens} <= 99999999.99999999`),
    check("rate_limits_time_order", sql`isfinite(${table.updatedAt}) AND isfinite(${table.expiresAt}) AND ${table.expiresAt} >= ${table.updatedAt}`),
  ],
);

// User can have multiple characters
export const charactersTable = pgTable("characters", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),

  name: varchar({ length: 255 }).notNull(),
  role: varchar({ length: 255 }).notNull(),
  age: varchar({ length: 255 }),
  species: varchar({ length: 255 }),

  coreWant: varchar({ length: 255 }),
  coreNeed: varchar({ length: 255 }),
  traits: jsonb().$type<string[]>().notNull().default([]),
  flaws: jsonb().$type<string[]>().notNull().default([]),

  backstory: jsonb().$type<JSONContent>().notNull().default({}),
  personalityNotes: jsonb().$type<JSONContent>().notNull().default({}),
  arcNotes: jsonb().$type<JSONContent>().notNull().default({}),
  relationshipNotes: jsonb().$type<JSONContent>().notNull().default({}),
  extraNotes: jsonb().$type<JSONContent>().notNull().default({}),

  createdAt: timestamp().notNull().defaultNow(),
  userId: integer()
    .notNull()
    .references(() => usersTable.id, { onDelete: "cascade" }),
});

// Character can have multiple artworks
export const artworksTable = pgTable("artworks", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  imageURL: text().notNull(),
  createdAt: timestamp().notNull().defaultNow(),
  characterId: integer()
    .notNull()
    .references(() => charactersTable.id, { onDelete: "cascade" }),
});

// Character can have multiple music themes
export const musicThemesTable = pgTable("music_themes", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  trackURL: text().notNull(),
  title: varchar({ length: 255 }).notNull(),
  createdAt: timestamp().notNull().defaultNow(),
  characterId: integer()
    .notNull()
    .references(() => charactersTable.id, { onDelete: "cascade" }),
});

// Defines relations and how TS sees them
export const usersRelations = relations(usersTable, ({ many }) => ({
  characters: many(charactersTable), // User has many characters
  sessions: many(sessionsTable),
}));

export const charactersRelations = relations(
  charactersTable,
  ({ one, many }) => ({
    user: one(usersTable, {
      fields: [charactersTable.userId],
      references: [usersTable.id],
    }), // Character belongs to User
    artworks: many(artworksTable), // Character has many artworks
    musicThemes: many(musicThemesTable), // Character has many music themes
  }),
);

export const sessionsRelations = relations(sessionsTable, ({ one }) => ({
  user: one(usersTable, {
    fields: [sessionsTable.userId],
    references: [usersTable.id],
  }),
}));
