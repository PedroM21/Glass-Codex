import { argon2id, hash, verify, type HashOptions } from "argon2";
import type { PasswordHasher } from "./password-service";

export type Argon2idCost = Readonly<{
  memoryCost: number; // KiB, not bytes.
  timeCost: number;
  parallelism: number;
}>;

// Start at the OWASP minimum; tune using the deployment benchmark.
export const ARGON2ID_COST: Argon2idCost = Object.freeze({
  memoryCost: 19 * 1024,
  timeCost: 2,
  parallelism: 1,
});

// Bound native work even when a stored PHC string is malformed or corrupted.
// This first version only supports our v19, p=1, 16-byte salt, 32-byte tag format.
function isSupportedCost(cost: Argon2idCost): boolean {
  return Number.isSafeInteger(cost.memoryCost) &&
    cost.memoryCost >= 19 * 1024 && cost.memoryCost <= 64 * 1024 &&
    Number.isSafeInteger(cost.timeCost) && cost.timeCost >= 2 && cost.timeCost <= 4 &&
    cost.parallelism === 1;
}

function isCanonicalBase64(value: string, byteLength: number): boolean {
  const bytes = Buffer.from(value, "base64");
  return bytes.length === byteLength &&
    bytes.toString("base64").replace(/=+$/, "") === value;
}

export function isSupportedArgon2idHash(encoded: string): boolean {
  const match = /^\$argon2id\$v=19\$m=([1-9]\d{0,5}),t=([1-9]\d?),p=([1-9]\d?)\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/.exec(encoded);
  if (!match || match[0] !== encoded) return false;
  const [, memory, time, parallelism, salt, tag] = match;
  return isSupportedCost({
    memoryCost: Number(memory),
    timeCost: Number(time),
    parallelism: Number(parallelism),
  }) && isCanonicalBase64(salt, 16) && isCanonicalBase64(tag, 32);
}

export function createArgon2idAdapter(cost: Argon2idCost = ARGON2ID_COST): PasswordHasher {
  if (!isSupportedCost(cost)) throw new Error("Unsupported Argon2id cost");
  const options = {
    memoryCost: cost.memoryCost,
    timeCost: cost.timeCost,
    parallelism: cost.parallelism,
    type: argon2id,
    version: 0x13,
    hashLength: 32,
  } satisfies HashOptions;

  return {
    async hash(password) {
      // The library generates a fresh random 16-byte salt for each call.
      return hash(password, options);
    },

    async verify(password, encodedHash) {
      if (!isSupportedArgon2idHash(encodedHash)) return false;

      // The library reads the original salt and cost from the PHC string.
      // Unexpected native/runtime errors must propagate, not become mismatches.
      return verify(encodedHash, password);
    },
  };
}
