// Shared error type for missing, invalid, expired or revoked credentials.
export class AuthenticationError extends Error {
  constructor() {
    super("Authentication required");
    this.name = "AuthenticationError";
  }
}
