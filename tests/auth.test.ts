import assert from "node:assert/strict";
import test from "node:test";
import { AuthenticationError } from "../lib/auth";
import { handleApiError } from "../lib/api-error";
import { verifySessionRequest } from "../lib/session-service";
import { generateSessionToken, hashSessionToken } from "../lib/session-token";
import { sessionCookieName } from "../lib/session";

function request(headers: Record<string, string> = {}) {
  return new Request("https://glass-codex.test/api/character/view", { headers });
}

test("authenticates an opaque cookie without JWT_SECRET", async () => {
  const secret = process.env.JWT_SECRET;
  delete process.env.JWT_SECRET;
  try {
    const token = generateSessionToken();
    const user = { id: 12, username: "writer" };
    const store = {
      async findActiveUser(hash: string) {
        return hash === hashSessionToken(token) ? user : undefined;
      },
    };
    assert.deepEqual(await verifySessionRequest(store, request({ Cookie: `${sessionCookieName()}=${token}` })), user);
  } finally {
    if (secret !== undefined) process.env.JWT_SECRET = secret;
  }
});

test("rejects absent, malformed, duplicate, legacy JWT and bearer-only credentials", async () => {
  const token = generateSessionToken();
  const name = sessionCookieName();
  const store = { async findActiveUser(): Promise<undefined> { assert.fail("Unexpected database lookup"); } };
  for (const headers of [
    {},
    { Authorization: `Bearer ${token}` },
    { Cookie: `${name}=%ZZ` },
    { Cookie: `${name}=invalid` },
    { Cookie: `${name}=eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MTJ9.invalid-signature` },
    { Cookie: `${name}=${token}; ${name}=${token}` },
  ]) {
    await assert.rejects(() => verifySessionRequest(store, request(headers as Record<string, string>)), AuthenticationError);
  }
});

test("returns HTTP 401 without advertising bearer authentication", async () => {
  const response = handleApiError(new AuthenticationError(), "getCharacters");
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("WWW-Authenticate"), null);
  assert.deepEqual(await response.json(), { success: false, message: "Authentication required" });
});

test("returns HTTP 500 without leaking internal error details", async () => {
  const response = handleApiError(new Error("database password should not leak"), "getCharacters");
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { success: false, message: "Internal server error" });
});
