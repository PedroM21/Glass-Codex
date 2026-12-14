import { db } from "@/db/index";
import { createDrizzleRateLimitStore } from "./drizzle-rate-limit-store";

export const rateLimitStore = createDrizzleRateLimitStore(db);
