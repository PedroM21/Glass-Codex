import { createHash, randomBytes } from "node:crypto";

const SESSION_TOKEN_BYTES = 32;

// Generate a new opaque credential for each session. Never log or persist it.
export function generateSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString("hex");
}

// Only accept the canonical representation generated above.
export function isSessionToken(value: unknown): value is string {
  return typeof value === "string" &&
    value.length === SESSION_TOKEN_BYTES * 2 &&
    /^[0-9a-f]+$/.test(value);
}

// Store this digest, not the original credential, in the sessions table.
// Hash the UTF-8 token string consistently during creation and verification.
export function hashSessionToken(token: string): string {
  if (!isSessionToken(token)) {
    throw new Error("Invalid session token format");
  }

  return createHash("sha256").update(token, "utf8").digest("hex");
}
