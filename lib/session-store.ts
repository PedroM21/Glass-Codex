// The storage boundary accepts only a token digest, never the raw credential.
export type NewSession = {
  userId: number;
  tokenHash: string;
  expiresAt: Date;
};

// Only the public identity is needed by authenticated controllers.
export type SessionUser = {
  id: number;
  username: string;
};

export type SessionStore = {
  create(session: NewSession): Promise<void>;
  findActiveUser(tokenHash: string, now: Date): Promise<SessionUser | undefined>;
  revokeByTokenHash(tokenHash: string): Promise<void>;
  revokeByUserId(userId: number): Promise<void>;
};
