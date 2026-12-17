import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { ARGON2ID_COST, createArgon2idAdapter } from "../lib/argon2id-password";
import { BCRYPT_COST, DUMMY_PASSWORD_HASH } from "../lib/password";
import { createPasswordService, DUMMY_ARGON2ID, MODERN_PASSWORD_PREFIX } from "../lib/password-service";

const adapter = createArgon2idAdapter();
const service = createPasswordService(adapter);
const password = "A long test-only passphrase  ";

test("new password hashes are independently salted, self-describing and fit the existing column", async () => {
  const first = await service.hashNew(password);
  const second = await service.hashNew(password);
  assert.match(first, /^gc-nfc-v1:\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
  assert.ok(first.length <= 255);
  assert.notEqual(first.split("$")[4], second.split("$")[4]);
  assert.notEqual(first, second);
  assert.equal(await service.verifyModern(password, first), true);
  assert.equal(await service.verifyModern(password, second), true);
});

test("wrong passwords and altered whitespace fail", async () => {
  const stored = await service.hashNew(password);
  assert.equal(await service.verifyModern("wrong", stored), false);
  assert.equal(await service.verifyModern(password.trim(), stored), false);
});

test("modern passwords use NFC without lowercasing or losing Unicode", async () => {
  const stored = await service.hashNew("Caf\u0065\u0301 🌙 long passphrase");
  assert.equal(await service.verifyModern("Café 🌙 long passphrase", stored), true);
  assert.equal(await service.verifyModern("café 🌙 long passphrase", stored), false);
});

test("Argon2id verifies the full password beyond bcrypt's 72-byte boundary", async () => {
  const prefix = "🌙".repeat(18);
  assert.equal(Buffer.byteLength(prefix, "utf8"), 72);
  const stored = await service.hashNew(prefix + "first");
  assert.equal(await service.verifyModern(prefix + "first", stored), true);
  assert.equal(await service.verifyModern(prefix + "other", stored), false);
  assert.equal(await service.verifyModern(prefix, stored), false);
});

test("legacy bcrypt cannot distinguish a 72-byte prefix from longer passwords with that prefix", async () => {
  const prefix = "🌙".repeat(18);
  const original = prefix + "first";
  const alternative = prefix + "other";
  assert.equal(prefix.length, 36);
  assert.equal(Buffer.byteLength(prefix, "utf8"), 72);

  const legacyHash = await bcrypt.hash(original, BCRYPT_COST);
  assert.equal(await bcrypt.compare(original, legacyHash), true);
  assert.equal(await bcrypt.compare(alternative, legacyHash), true);
  assert.equal(await bcrypt.compare(prefix, legacyHash), true);

  // Demonstrate the lockout that an unconditional rehash could introduce.
  // This is a test fixture, not migration logic.
  const unsafeReplacement = await service.hashNew(alternative);
  assert.equal(await service.verifyModern(alternative, unsafeReplacement), true);
  assert.equal(await service.verifyModern(original, unsafeReplacement), false);
});

test("rejects ill-formed UTF-16, empty inputs and excessive input length", async () => {
  const stored = await service.hashNew(password);
  for (const input of ["\ud800", "", "a".repeat(4097)]) {
    await assert.rejects(service.hashNew(input), /Invalid password input/);
    assert.equal(await service.verifyModern(input, stored), false);
  }
});

test("unknown version, raw PHC, bcrypt and malformed stored values cannot verify", async () => {
  const stored = await service.hashNew(password);
  for (const bad of [
    stored.replace("gc-nfc-v1:", "gc-nfc-v2:"),
    stored.slice(MODERN_PASSWORD_PREFIX.length),
    "$2b$10$HNQW30tkKP8eDmGJ8.wwNOx7OaxtszeOS3mzZzB2prC5N7KTTjsy.",
    MODERN_PASSWORD_PREFIX,
    stored.replace("$argon2id$", "$argon2i$"),
    stored.replace("$v=19$", "$v=16$"),
    stored.replace("m=19456", "m=999999999"),
    stored.replace("m=19456", "m=1024"),
    stored.replace("t=2", "t=99"),
    stored.replace("p=1", "p=2"),
    stored + "\n",
    stored.slice(0, -1),
    stored + "a".repeat(255),
  ]) {
    assert.equal(await service.verifyModern(password, bad), false);
  }
});

test("verification uses the parameters in the stored PHC, not the current write cost", async () => {
  const old = await service.hashNew(password);
  const laterService = createPasswordService(createArgon2idAdapter({
    ...ARGON2ID_COST, memoryCost: 32 * 1024,
  }));
  assert.equal(await laterService.verifyModern(password, old), true);
  const newer = await laterService.hashNew(password);
  assert.match(newer, /m=32768,t=2,p=1/);
  assert.equal(await service.verifyModern(password, newer), true);
});

test("adapter rejects invalid or excessive write costs before native work", () => {
  for (const cost of [
    { ...ARGON2ID_COST, memoryCost: 1024 },
    { ...ARGON2ID_COST, memoryCost: 65 * 1024 },
    { ...ARGON2ID_COST, timeCost: 1 },
    { ...ARGON2ID_COST, timeCost: 5 },
    { ...ARGON2ID_COST, parallelism: 2 },
    { ...ARGON2ID_COST, memoryCost: NaN },
  ]) {
    assert.throws(() => createArgon2idAdapter(cost), /Unsupported Argon2id cost/);
  }
});

test("service delegates NFC input and strips only its own format prefix", async () => {
  const calls: string[] = [];
  const injected = createPasswordService({
    async hash(input) { calls.push(input); return "encoded"; },
    async verify(input, encoded) { calls.push(input, encoded); return true; },
  });
  const stored = await injected.hashNew("e\u0301");
  assert.equal(stored, MODERN_PASSWORD_PREFIX + "encoded");
  assert.equal(await injected.verifyModern("e\u0301", stored), true);
  assert.deepEqual(calls, ["é", "é", "encoded"]);
});

test("unrecognized modern envelopes and invalid passwords never reach the adapter", async () => {
  const notCalled = createPasswordService({
    async hash() { assert.fail("hash must not be called"); },
    async verify() { assert.fail("verify must not be called"); },
  });
  assert.equal(await notCalled.verifyModern(password, "gc-nfc-v2:encoded"), false);
  assert.equal(await notCalled.verifyModern(password, MODERN_PASSWORD_PREFIX), false);
  assert.equal(await notCalled.verifyModern(password, "x".repeat(256)), false);
  for (const input of ["", "\ud800", "a".repeat(4097)]) {
    await assert.rejects(notCalled.hashNew(input), /Invalid password input/);
    assert.equal(await notCalled.verifyModern(input, MODERN_PASSWORD_PREFIX + "encoded"), false);
  }
});

test("unexpected adapter errors propagate and oversize hashes cannot be returned", async () => {
  const failure = new Error("native failure");
  const broken = createPasswordService({
    async hash() { throw failure; },
    async verify() { throw failure; },
  });
  await assert.rejects(broken.hashNew(password), (error) => error === failure);
  await assert.rejects(broken.verifyModern(password, MODERN_PASSWORD_PREFIX + "encoded"), (error) => error === failure);
  const oversize = createPasswordService({
    async hash() { return "x".repeat(255); },
    async verify() { return false; },
  });
  await assert.rejects(oversize.hashNew(password), /storage limit/);
  const empty = createPasswordService({
    async hash() { return ""; },
    async verify() { return false; },
  });
  await assert.rejects(empty.hashNew(password), /Empty encoded password hash/);
});

test("mixed login verifies modern hashes without upgrading them again", async () => {
  const stored = await service.hashNew("Café " + password);
  assert.equal(await service.verifyLogin("Cafe\u0301 " + password, stored), "verified");
  assert.equal(await service.verifyLogin(password, stored), "invalid");
});

test("legacy verification uses raw input and upgrades only unambiguous credentials", async () => {
  for (const [input, result] of [
    ["a".repeat(71), "upgrade"],
    ["🌙".repeat(18), "verified"],
    ["🌙".repeat(18) + "tail", "verified"],
    ["Cafe\u0301", "verified"],
    ["short", "upgrade"],
  ] as const) {
    const hash = await bcrypt.hash(input, BCRYPT_COST);
    assert.equal(await service.verifyLogin(input, hash), result);
    if (input !== input.normalize("NFC")) {
      assert.equal(await service.verifyLogin(input.normalize("NFC"), hash), "invalid");
    }
  }
});

test("missing, corrupt and excessive-cost rows run both dummies and cannot authenticate", async () => {
  const calls: string[] = [];
  const dummyMatch = async (_input: string, hash: string) => {
    calls.push(hash);
    return true;
  };
  const mixed = createPasswordService({ ...adapter, verify: dummyMatch }, dummyMatch);
  for (const stored of [undefined, "", "gc-nfc-v1:broken", DUMMY_PASSWORD_HASH.replace("$10$", "$31$")]) {
    assert.equal(await mixed.verifyLogin(password, stored), "invalid");
    assert.deepEqual(calls.splice(0), [DUMMY_PASSWORD_HASH, DUMMY_ARGON2ID]);
  }
});
