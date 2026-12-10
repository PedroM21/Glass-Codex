import { handleApiError } from "./api-error";
import { rejectCrossOriginMutation } from "./csrf";
import { clearSessionCookie, getSessionToken } from "./session";
import { revokeSession } from "./session-service";
import type { SessionStore } from "./session-store";

// Kept separate from the legacy JWT route until authentication is switched over.
export function createSessionLogoutHandler(
  store: Pick<SessionStore, "revokeByTokenHash">,
) {
  return async function logout(req: Request): Promise<Response> {
    const blocked = rejectCrossOriginMutation(req);
    if (blocked) return blocked;

    try {
      await revokeSession(store, getSessionToken(req));

      return clearSessionCookie(
        Response.json(
          { success: true, message: "Signed out" },
          { headers: { "Cache-Control": "no-store" } },
        ),
      );
    } catch (error) {
      // Do not claim successful logout or clear the only credential available
      // for retrying revocation when storage has failed.
      const response = handleApiError(error, "logout");
      response.headers.set("Cache-Control", "no-store");
      return response;
    }
  };
}
