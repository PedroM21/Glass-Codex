import { createArgon2idAdapter, isSupportedArgon2idHash } from "./argon2id-password";
import { isLegacyHash, DUMMY_PASSWORD_HASH, verifyLegacy, type ComparePassword } from "./password";

// The application owns input semantics; the hashing adapter owns crypto.
export type PasswordHasher = {
  hash(password: string): Promise<string>;
  verify(password: string, encodedHash: string): Promise<boolean>;
};

export type LoginResult = "invalid" | "verified" | "upgrade";
export type PasswordService = {
  verifyLogin(password: string, storedHash?: string): Promise<LoginResult>;
  hashNew(password: string): Promise<string>;
  verifyModern(password: string, storedHash: string): Promise<boolean>;
};

export const MODERN_PASSWORD_PREFIX = "gc-nfc-v1:";
const MAX_STORED_HASH_LENGTH = 255;
const MAX_PASSWORD_CODE_UNITS = 4096; // Matches the existing login input bound.

// Reject lone UTF-16 surrogates rather than silently replacing them in UTF-8.
// Length/composition/blocklist policy belongs to the registration boundary.
export function preparePassword(password: string): string | undefined {
  if (!password || password.length > MAX_PASSWORD_CODE_UNITS || !password.isWellFormed()) {
    return undefined;
  }
  const normalized = password.normalize("NFC");
  return normalized.length <= MAX_PASSWORD_CODE_UNITS ? normalized : undefined;
}

// Hash of discarded random bytes, using the default Argon2id profile.
export const DUMMY_ARGON2ID = "$argon2id$v=19$m=19456,t=2,p=1$GRUL3UwjuN2MSPtFpcDHjg$+HNP5AgJJ00FMYPViZqba7TRYyYn5fmErEF4oCXVFqk";

export function createPasswordService(
  hasher: PasswordHasher,
  compareLegacy: ComparePassword = verifyLegacy,
): PasswordService {
  return {
    async verifyLogin(password, storedHash = "") {
      const normalized = preparePassword(password);
      const encoded = storedHash.startsWith(MODERN_PASSWORD_PREFIX)
        ? storedHash.slice(MODERN_PASSWORD_PREFIX.length) : "";
      const modern = normalized !== undefined && isSupportedArgon2idHash(encoded);
      const legacy = isLegacyHash(storedHash);

      // Missing and unsupported rows also do both checks. Only the result
      // for the recognized stored format can authorize a session.
      const bcryptOk = await compareLegacy(password, legacy ? storedHash : DUMMY_PASSWORD_HASH);
      const argonOk = await hasher.verify(normalized ?? "invalid", modern ? encoded : DUMMY_ARGON2ID);
      if (modern && argonOk) return "verified";
      if (!legacy || !bcryptOk) return "invalid";

      // At 72 bytes even an exact-length input may be a longer secret's prefix.
      return normalized === password && Buffer.byteLength(password, "utf8") < 72
        ? "upgrade" : "verified";
    },

    async hashNew(password) {
      const normalized = preparePassword(password);
      if (normalized === undefined) throw new Error("Invalid password input");

      const encodedHash = await hasher.hash(normalized);
      if (!encodedHash) throw new Error("Empty encoded password hash");

      const storedHash = MODERN_PASSWORD_PREFIX + encodedHash;
      if (storedHash.length > MAX_STORED_HASH_LENGTH) {
        throw new Error("Encoded password hash exceeds storage limit");
      }
      return storedHash;
    },

    async verifyModern(password, storedHash) {
      const normalized = preparePassword(password);
      if (normalized === undefined ||
          storedHash.length > MAX_STORED_HASH_LENGTH ||
          !storedHash.startsWith(MODERN_PASSWORD_PREFIX)) {
        return false;
      }

      const encodedHash = storedHash.slice(MODERN_PASSWORD_PREFIX.length);
      if (!encodedHash) return false;

      return hasher.verify(normalized, encodedHash);
    },
  };
}

export const passwordService = createPasswordService(createArgon2idAdapter());
