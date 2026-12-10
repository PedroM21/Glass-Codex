import { generateSessionToken, hashSessionToken } from "./session-token";
import { SESSION_MAX_AGE_SECONDS } from "./session";
import type { SessionStore } from "./session-store";

export type CreatedSession = {
  token: string;
  expiresAt: Date;
};

// Call only after authenticating an account. The raw token is returned to
// server-side callers for cookie issuance, never sent to the storage layer.
export async function createSession(
  store: SessionStore,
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
