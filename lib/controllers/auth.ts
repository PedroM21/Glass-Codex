import { createAuthHandlers } from "@/lib/auth-handlers";
import { createAuthRateLimiter } from "@/lib/auth-rate-limit";
import { rateLimitStore } from "@/lib/database-rate-limit-store";
import { accountStore } from "@/lib/account-store";
import { sessionStore } from "@/lib/database-session-store";
import { verifySessionRequest } from "@/lib/session-service";

export const { register, login } = createAuthHandlers(accountStore, sessionStore, createAuthRateLimiter(rateLimitStore));

// Verify the opaque credential, its expiration, and its account in one query.
export const authCheck = (req: Request) => verifySessionRequest(sessionStore, req);
