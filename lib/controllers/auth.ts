import { createAuthHandlers } from "@/lib/auth-handlers";
import { accountStore } from "@/lib/account-store";
import { sessionStore } from "@/lib/database-session-store";
import { verifySessionRequest } from "@/lib/session-service";

export const { register, login } = createAuthHandlers(accountStore, sessionStore);

// Verify the opaque credential, its expiration, and its account in one query.
export const authCheck = (req: Request) => verifySessionRequest(sessionStore, req);
