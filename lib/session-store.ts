// The storage boundary accepts only a token digest, never the raw credential.
export type NewSession = {
  userId: number;
  tokenHash: string;
  expiresAt: Date;
};

export type SessionStore = {
  create(session: NewSession): Promise<void>;
};
