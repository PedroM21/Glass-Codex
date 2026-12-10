import { AuthenticationError } from "./auth";
import { generateSessionToken, hashSessionToken, isSessionToken } from "./session-token";
import { getSessionToken, SESSION_MAX_AGE_SECONDS } from "./session";
import type { SessionStore, SessionUser } from "./session-store";

export type CreatedSession = {
  token: string;
  expiresAt: Date;
};

// Call only after authenticating an account. The raw token is returned to
// server-side callers for cookie issuance, never sent to the storage layer.
export async function createSession(
  store: Pick<SessionStore, "create">,
  userId: number,
  now: Date = new Date(),
): Promise<CreatedSession> {
  if (!Number.isInteger(userId) || userId <= 0 || userId > 2_147_483_647) {
    throw new Error("Invalid session user ID");
  }

  const expiresAt = new Date(now.getTime() + SESSION_MAX_AGE_SECONDS * 1000);
  if (!Number.isFinite(expiresAt.getTime())) {
    throw new Error("Invalid session expiration");
  }

  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);

  // Do not issue a credential until its database record has been saved.
  await store.create({ userId, tokenHash, expiresAt });

  return { token, expiresAt };
}

// Verify a presented opaque token without trusting the browser's expiration.
export async function verifySession(
  store: Pick<SessionStore, "findActiveUser">,
  token: unknown,
  now: Date = new Date(),
): Promise<SessionUser> {
  if (!isSessionToken(token)) {
    throw new AuthenticationError();
  }

  if (!Number.isFinite(now.getTime())) {
    throw new Error("Invalid session verification time");
  }

  const user = await store.findActiveUser(hashSessionToken(token), now);

  if (!user) {
    throw new AuthenticationError();
  }

  return user;
}

// Cookie extraction stays separate from database verification.
export async function verifySessionRequest(
  store: Pick<SessionStore, "findActiveUser">,
  req: Request,
  now: Date = new Date(),
): Promise<SessionUser> {
  return verifySession(store, getSessionToken(req), now);
}

// Idempotent: an absent, malformed, expired or already deleted credential
// does not require an active session to sign out. Storage failures propagate.
export async function revokeSession(
  store: Pick<SessionStore, "revokeByTokenHash">,
  token: unknown,
): Promise<void> {
  if (!isSessionToken(token)) return;

  await store.revokeByTokenHash(hashSessionToken(token));
}

// Internal operation only. The caller must derive userId from an authenticated
// and authorized account, never directly from a client-supplied ID.
export async function revokeAllUserSessions(
  store: Pick<SessionStore, "revokeByUserId">,
  userId: number,
): Promise<void> {
  if (!Number.isInteger(userId) || userId <= 0 || userId > 2_147_483_647) {
    throw new Error("Invalid session user ID");
  }

  await store.revokeByUserId(userId);
}
