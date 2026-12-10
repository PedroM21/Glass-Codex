import { db } from "@/db/index";
import { createDrizzleSessionStore } from "./drizzle-session-store";

// Production uses the same session queries as the PostgreSQL integration tests.
export const sessionStore = createDrizzleSessionStore(db);
