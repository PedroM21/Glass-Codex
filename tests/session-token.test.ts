import assert from "node:assert/strict";
import test from "node:test";
import {
  generateSessionToken,
  hashSessionToken,
  isSessionToken,
} from "../lib/session-token";

test("generates a 64-character lowercase hexadecimal credential", () => {
  const token = generateSessionToken();
  assert.equal(token.length, 64);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(Buffer.from(token, "hex").length, 32);
  assert.equal(isSessionToken(token), true);
});

test("generates distinct credentials across repeated calls", () => {
  const tokens = Array.from({ length: 1000 }, () => generateSessionToken());
  assert.equal(new Set(tokens).size, tokens.length);
});

test("hashes a fixed token to its known SHA-256 digest", () => {
  const token = "a".repeat(64);
  assert.equal(
    hashSessionToken(token),
    "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb",
  );
});

test("hashing the same token produces the same 64-character digest", () => {
  const token = generateSessionToken();
  const hash = hashSessionToken(token);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hashSessionToken(token), hash);
});

test("different valid tokens have different hashes for fixed test fixtures", () => {
  assert.notEqual(hashSessionToken("a".repeat(64)), hashSessionToken("b".repeat(64)));
});

test("rejects malformed, oversized, noncanonical and non-string token inputs", () => {
  const invalid = [
    undefined, null, 123, {}, [], "", "a".repeat(63), "a".repeat(65),
    "A".repeat(64), "g".repeat(64), "a".repeat(63) + "\n",
    "a".repeat(64) + "\n", "a".repeat(10000), "signed.test.jwt",
  ];
  for (const value of invalid) {
    assert.equal(isSessionToken(value), false);
    if (typeof value === "string") {
      assert.throws(() => hashSessionToken(value), /^Error: Invalid session token format$/);
    }
  }
});
