import { sessionStore } from "@/lib/database-session-store";
import { createSessionLogoutHandler } from "@/lib/session-logout";

export const runtime = "nodejs";

export const POST = createSessionLogoutHandler(sessionStore);
